//! SFTP 部署：不重新實作 SSH 協定 —— spawn 系統 `sftp -b -`（batch 從 stdin 餵），
//! 沿用使用者既有的 ~/.ssh/config、ssh-agent、identity file，密碼永遠不經過我們手上
//! （比照 ssh_tunnel.rs 的設計決策，也符合「不明文帶密碼」的安全規範）。
//! ControlMaster/ControlPersist 讓短時間內的多次傳輸重用同一條連線，存檔自動上傳才夠快。

use std::collections::HashSet;
use std::io::Write;
use std::process::{Command, Stdio};

use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
pub struct SftpItem {
    pub local: String,
    pub remote: String,
}

/// 單次上傳的檔案數上限：目錄右鍵誤按整個大專案時擋下來。
const MAX_FILES: usize = 2000;

/// GUI app 的 PATH 不含 homebrew，向登入 shell 問一次 sftp 的完整路徑。
fn sftp_binary() -> Result<String, String> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let out = Command::new(shell)
        .args(["-lc", "command -v sftp"])
        .output()
        .map_err(|e| e.to_string())?;
    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if path.is_empty() {
        return Err("找不到 sftp 指令".into());
    }
    Ok(path)
}

/// batch 檔內路徑加雙引號；sftp 沒有可靠的引號跳脫，含 `"` 或換行的路徑直接拒絕。
fn quoted(path: &str) -> Result<String, String> {
    if path.contains('"') || path.contains('\n') {
        return Err(format!("路徑含不支援的字元：{path}"));
    }
    Ok(format!("\"{path}\""))
}

/// 目錄的每一層祖先（含自身、不含根 `/`），由淺到深，供 `-mkdir` 逐層建立。
fn ancestors(dir: &str) -> Vec<String> {
    let mut list = Vec::new();
    let mut acc = String::new();
    for (i, part) in dir.split('/').enumerate() {
        if part.is_empty() {
            if i == 0 {
                acc.push('/');
            }
            continue;
        }
        if !acc.is_empty() && !acc.ends_with('/') {
            acc.push('/');
        }
        acc.push_str(part);
        list.push(acc.clone());
    }
    list
}

/// 展開本地目錄底下所有檔案（跳過 .git），配對出遠端路徑。
fn collect_dir(local_dir: &str, remote_dir: &str, out: &mut Vec<(String, String)>) -> Result<(), String> {
    let entries = std::fs::read_dir(local_dir).map_err(|e| format!("讀不到目錄 {local_dir}：{e}"))?;
    for entry in entries {
        let entry = entry.map_err(|e| e.to_string())?;
        let name = entry.file_name().to_string_lossy().to_string();
        if name == ".git" {
            continue;
        }
        let local = format!("{local_dir}/{name}");
        let remote = format!("{remote_dir}/{name}");
        if entry.path().is_dir() {
            collect_dir(&local, &remote, out)?;
        } else {
            out.push((local, remote));
        }
    }
    Ok(())
}

/// 產生上傳 batch：每個檔案先逐層 `-mkdir` 遠端上層目錄（`-` 前綴 = 已存在就忽略錯誤），
/// 再 `put -p`。mkdir 去重避免大目錄時 batch 爆量。
fn build_upload_batch(files: &[(String, String)]) -> Result<String, String> {
    let mut lines = Vec::new();
    let mut made: HashSet<String> = HashSet::new();
    for (local, remote) in files {
        if let Some(i) = remote.rfind('/') {
            for dir in ancestors(&remote[..i]) {
                if made.insert(dir.clone()) {
                    lines.push(format!("-mkdir {}", quoted(&dir)?));
                }
            }
        }
        lines.push(format!("put -p {} {}", quoted(local)?, quoted(remote)?));
    }
    Ok(lines.join("\n") + "\n")
}

/// ControlMaster socket 要放只有目前使用者可寫的目錄：/tmp 世界可寫，
/// 可預測的 socket 路徑會被同機其他使用者搶佔（連線劫持）。找不到 HOME 就回 none 放棄重用。
fn control_path() -> String {
    let home = std::env::var("HOME").unwrap_or_default();
    if home.is_empty() {
        return "none".into();
    }
    let dir = format!("{home}/.ssh");
    let _ = std::fs::create_dir_all(&dir);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    format!("{dir}/cm-op-%C")
}

/// host/user 會進 argv：`-` 開頭的值（如 host 填 `-oProxyCommand=...`）等於走私 ssh 旗標，
/// 可執行任意指令。白名單字元 + 拒絕 `-` 開頭；identity 走在 `-i` 後面，也擋 `-` 開頭防呆。
fn validate_target(host: &str, user: &str, identity: &str) -> Result<(), String> {
    let host_ok = !host.is_empty()
        && !host.starts_with('-')
        && host.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-' | ':'));
    if !host_ok {
        return Err(format!("主機名稱不合法：{host}"));
    }
    let user_ok = !user.is_empty()
        && !user.starts_with('-')
        && user.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'));
    if !user_ok {
        return Err(format!("使用者名稱不合法：{user}"));
    }
    if identity.starts_with('-') {
        return Err(format!("私鑰路徑不合法：{identity}"));
    }
    Ok(())
}

fn run_batch(host: &str, port: u16, user: &str, identity: &str, batch: &str) -> Result<String, String> {
    validate_target(host, user, identity)?;
    let sftp = sftp_binary()?;
    let control = format!("ControlPath={}", control_path());
    let mut cmd = Command::new(sftp);
    cmd.args([
        "-b", "-",
        "-o", "BatchMode=yes",
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", "ConnectTimeout=8",
        "-o", "ControlMaster=auto",
        "-o", &control,
        "-o", "ControlPersist=60",
        "-P", &port.to_string(),
    ]);
    if !identity.is_empty() {
        cmd.args(["-i", identity]);
    }
    cmd.arg("--"); // 終止旗標解析，目的地永遠是位置參數
    cmd.arg(format!("{user}@{host}"));
    cmd.stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("無法啟動 sftp：{e}"))?;
    child
        .stdin
        .take()
        .expect("stdin piped")
        .write_all(batch.as_bytes())
        .map_err(|e| format!("寫入 sftp batch 失敗：{e}"))?; // take 出來的 stdin 離開作用域即關閉
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr);
        let detail = if stderr.trim().is_empty() { stdout.trim() } else { stderr.trim() };
        return Err(format!("sftp 失敗（{}）：{detail}", out.status));
    }
    Ok(stdout)
}

/// 測試連線：跑一句 pwd，回傳遠端目前目錄。
#[tauri::command]
pub fn sftp_test(host: String, port: u16, user: String, identity: String) -> Result<String, String> {
    let out = run_batch(&host, port, &user, &identity, "pwd\n")?;
    Ok(out
        .lines()
        .find(|l| !l.starts_with("sftp>"))
        .unwrap_or("")
        .trim()
        .to_string())
}

/// 上傳檔案（目錄項自動展開底下所有檔案），回傳實際上傳的檔案數。
#[tauri::command]
pub fn sftp_upload(
    host: String,
    port: u16,
    user: String,
    identity: String,
    items: Vec<SftpItem>,
) -> Result<u32, String> {
    let mut files: Vec<(String, String)> = Vec::new();
    for item in &items {
        let meta = std::fs::metadata(&item.local).map_err(|e| format!("讀不到 {}：{e}", item.local))?;
        if meta.is_dir() {
            collect_dir(&item.local, &item.remote, &mut files)?;
        } else {
            files.push((item.local.clone(), item.remote.clone()));
        }
    }
    if files.is_empty() {
        return Err("沒有可上傳的檔案".into());
    }
    if files.len() > MAX_FILES {
        return Err(format!("一次上傳 {} 個檔案太多（上限 {MAX_FILES}），請縮小範圍", files.len()));
    }
    let batch = build_upload_batch(&files)?;
    run_batch(&host, port, &user, &identity, &batch)?;
    Ok(files.len() as u32)
}

/// 從遠端下載單一檔案覆蓋本地（上層目錄不存在會先建）。
#[tauri::command]
pub fn sftp_download(
    host: String,
    port: u16,
    user: String,
    identity: String,
    remote: String,
    local: String,
) -> Result<(), String> {
    if let Some(i) = local.rfind('/') {
        std::fs::create_dir_all(&local[..i]).map_err(|e| format!("建立本地目錄失敗：{e}"))?;
    }
    let batch = format!("get {} {}\n", quoted(&remote)?, quoted(&local)?);
    run_batch(&host, port, &user, &identity, &batch)?;
    Ok(())
}

#[derive(Serialize, Debug, PartialEq)]
pub struct RemoteEntry {
    pub name: String,
    pub is_dir: bool,
    pub size: u64,
}

/// 解析 sftp `ls -la` 的長格式輸出成項目清單（跳過 `sftp>` 回音與 `.`/`..`）。
fn parse_ls(out: &str) -> Vec<RemoteEntry> {
    let mut entries = Vec::new();
    for line in out.lines() {
        let line = line.trim_end();
        if line.is_empty() || line.starts_with("sftp>") {
            continue;
        }
        // 長格式：perms links owner group size month day time name
        let first = line.chars().next().unwrap_or(' ');
        if !matches!(first, 'd' | '-' | 'l') {
            continue; // 非長格式列（如 ls 的多欄輸出或提示）跳過
        }
        // perms links owner group size month day time name…（空白可連續，用 split_whitespace 收斂）
        let fields: Vec<&str> = line.split_whitespace().collect();
        if fields.len() < 9 {
            continue;
        }
        let perms = fields[0];
        let size: u64 = fields[4].parse().unwrap_or(0);
        let name = fields[8..].join(" ");
        // 符號連結顯示 `name -> target`，只取名稱部分
        let name = name.split(" -> ").next().unwrap_or(&name).trim().to_string();
        if name == "." || name == ".." || name.is_empty() {
            continue;
        }
        let is_dir = perms.starts_with('d');
        entries.push(RemoteEntry { name, is_dir, size });
    }
    // 目錄在前、名稱排序
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.cmp(&b.name)));
    entries
}

/// 列出遠端目錄內容。
#[tauri::command]
pub fn sftp_list(
    host: String,
    port: u16,
    user: String,
    identity: String,
    dir: String,
) -> Result<Vec<RemoteEntry>, String> {
    let batch = format!("ls -la {}\n", quoted(&dir)?);
    let out = run_batch(&host, port, &user, &identity, &batch)?;
    Ok(parse_ls(&out))
}

/// 在遠端建立目錄（逐層）。
#[tauri::command]
pub fn sftp_mkdir(
    host: String,
    port: u16,
    user: String,
    identity: String,
    dir: String,
) -> Result<(), String> {
    let mut lines = Vec::new();
    for d in ancestors(&dir) {
        lines.push(format!("-mkdir {}", quoted(&d)?));
    }
    if lines.is_empty() {
        return Err("目錄路徑不合法".into());
    }
    run_batch(&host, port, &user, &identity, &(lines.join("\n") + "\n"))?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ls_long_format() {
        let out = "sftp> ls -la \"/srv\"\n\
            drwxr-xr-x    5 deploy deploy     4096 Jul 19 10:00 .\n\
            drwxr-xr-x    3 root   root       4096 Jul 01 09:00 ..\n\
            drwxr-xr-x    2 deploy deploy     4096 Jul 19 10:00 src\n\
            -rw-r--r--    1 deploy deploy      128 Jul 19 10:01 index.php\n\
            lrwxrwxrwx    1 deploy deploy       10 Jul 19 10:02 current -> releases/1\n";
        let entries = parse_ls(out);
        assert_eq!(entries.len(), 3, "{entries:?}");
        assert_eq!(entries[0], RemoteEntry { name: "src".into(), is_dir: true, size: 4096 });
        assert!(entries.iter().any(|e| e.name == "index.php" && !e.is_dir && e.size == 128));
        assert!(entries.iter().any(|e| e.name == "current" && !e.is_dir));
    }

    #[test]
    fn ancestors_builds_each_level() {
        assert_eq!(ancestors("/var/www/app"), vec!["/var", "/var/www", "/var/www/app"]);
        assert_eq!(ancestors("www/app"), vec!["www", "www/app"]);
        assert!(ancestors("/").is_empty());
    }

    #[test]
    fn upload_batch_dedupes_mkdir_and_quotes_paths() {
        let files = vec![
            ("/p/src/A.php".into(), "/srv/app/src/A.php".into()),
            ("/p/src/B.php".into(), "/srv/app/src/B.php".into()),
        ];
        let batch = build_upload_batch(&files).unwrap();
        let mkdirs: Vec<&str> = batch.lines().filter(|l| l.starts_with("-mkdir")).collect();
        assert_eq!(mkdirs, vec!["-mkdir \"/srv\"", "-mkdir \"/srv/app\"", "-mkdir \"/srv/app/src\""]);
        assert!(batch.contains("put -p \"/p/src/A.php\" \"/srv/app/src/A.php\""));
        assert!(batch.contains("put -p \"/p/src/B.php\" \"/srv/app/src/B.php\""));
    }

    #[test]
    fn quoted_rejects_double_quote() {
        assert!(quoted("/a/b\"c").is_err());
        assert!(quoted("/a/b c").is_ok());
    }

    #[test]
    fn collect_dir_skips_git() {
        let base = std::env::temp_dir().join(format!("sftp-test-{}", std::process::id()));
        std::fs::create_dir_all(base.join("src")).unwrap();
        std::fs::create_dir_all(base.join(".git")).unwrap();
        std::fs::write(base.join("src/a.php"), "x").unwrap();
        std::fs::write(base.join(".git/config"), "x").unwrap();
        let mut out = Vec::new();
        collect_dir(base.to_str().unwrap(), "/srv/app", &mut out).unwrap();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].1, "/srv/app/src/a.php");
        std::fs::remove_dir_all(&base).unwrap();
    }

    #[test]
    fn validate_rejects_flag_smuggling() {
        assert!(validate_target("-oProxyCommand=evil", "user", "").is_err());
        assert!(validate_target("host", "-oBadUser", "").is_err());
        assert!(validate_target("host", "user", "-oBadId").is_err());
        assert!(validate_target("host with space", "user", "").is_err());
        assert!(validate_target("db.example.com", "deploy-user", "/home/x/.ssh/id_ed25519").is_ok());
        assert!(validate_target("::1", "user", "").is_ok());
    }

    #[test]
    fn run_batch_fails_fast_on_unreachable_host() {
        // 127.0.0.1:1 不會有 sshd：應在 ConnectTimeout 內回錯誤而非卡住
        let result = run_batch("127.0.0.1", 1, "nobody", "", "pwd\n");
        assert!(result.is_err());
    }
}
