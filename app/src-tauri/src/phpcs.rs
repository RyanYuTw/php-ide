//! PHP_CodeSniffer（phpcs / phpcbf）與 Rector 整合。
//! 比照 phpstan.rs：專案 vendor 優先、再向登入 shell 問 PATH，找不到回 NOT_INSTALLED。

use serde::Serialize;
use std::path::Path;
use std::process::Command;

/// 專案 vendor/bin/<name> 優先；再向登入 shell 問 PATH（GUI app 的 PATH 缺
/// homebrew / composer global bin）。找不到回 None。
fn tool_bin(root: &str, name: &str) -> Option<String> {
    let local = Path::new(root).join(format!("vendor/bin/{name}"));
    if local.exists() {
        return Some(local.to_string_lossy().into_owned());
    }
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    if let Ok(out) = Command::new(shell).args(["-lc", &format!("command -v {name}")]).output() {
        let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !path.is_empty() {
            return Some(path);
        }
    }
    None
}

/// 專案有無 phpcs 設定檔（有的話讓 phpcs 自己讀，不硬帶 --standard 與目錄）。
fn has_phpcs_config(root: &str) -> bool {
    ["phpcs.xml", "phpcs.xml.dist", ".phpcs.xml", ".phpcs.xml.dist"]
        .iter()
        .any(|f| Path::new(root).join(f).exists())
}

/// 沒設定檔時要掃的原始碼目錄（都沒有回 None）。
fn source_dirs(root: &str) -> Vec<String> {
    ["src", "app", "lib", "tests"]
        .into_iter()
        .filter(|d| Path::new(root).join(d).is_dir())
        .map(String::from)
        .collect()
}

#[derive(Serialize, Debug)]
pub struct PhpcsIssue {
    pub path: String,    // 專案相對路徑
    pub line: u32,       // 0-based
    pub severity: String, // error | warning
    pub message: String,
    pub source: String,  // sniff 代碼（如 PSR12.Files.LineLength）
    pub fixable: bool,   // phpcbf 可自動修
}

#[tauri::command]
pub fn phpcs_analyze(root: String) -> Result<Vec<PhpcsIssue>, String> {
    let bin = tool_bin(&root, "phpcs").ok_or("NOT_INSTALLED")?;
    let mut cmd = Command::new(bin);
    cmd.current_dir(&root).args(["--report=json", "-q"]);
    if !has_phpcs_config(&root) {
        cmd.arg("--standard=PSR12");
        let dirs = source_dirs(&root);
        if dirs.is_empty() {
            return Err("找不到 phpcs 設定檔，也沒有 src/app/lib/tests 目錄可檢查".into());
        }
        for d in &dirs {
            cmd.arg(d);
        }
    } else {
        cmd.arg(".");
    }
    let out = cmd.output().map_err(|e| format!("phpcs 執行失敗：{e}"))?;
    // exit 0=乾淨、1=有 warning、2=有 error；JSON 都在 stdout。其他碼才算執行失敗
    let stdout = String::from_utf8_lossy(&out.stdout);
    if stdout.trim().is_empty() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    parse_phpcs(&stdout, &root)
}

fn parse_phpcs(json: &str, root: &str) -> Result<Vec<PhpcsIssue>, String> {
    let v: serde_json::Value = serde_json::from_str(json).map_err(|e| e.to_string())?;
    let mut issues = Vec::new();
    let Some(files) = v.get("files").and_then(|f| f.as_object()) else {
        return Ok(issues);
    };
    for (file, info) in files {
        let rel = file.strip_prefix(&format!("{root}/")).unwrap_or(file).to_string();
        let Some(messages) = info.get("messages").and_then(|m| m.as_array()) else { continue };
        for m in messages {
            let severity = match m.get("type").and_then(|t| t.as_str()) {
                Some("ERROR") => "error",
                _ => "warning",
            };
            issues.push(PhpcsIssue {
                path: rel.clone(),
                line: m.get("line").and_then(|l| l.as_u64()).map(|l| l.saturating_sub(1)).unwrap_or(0) as u32,
                severity: severity.into(),
                message: m.get("message").and_then(|s| s.as_str()).unwrap_or("").to_string(),
                source: m.get("source").and_then(|s| s.as_str()).unwrap_or("").to_string(),
                fixable: m.get("fixable").and_then(|b| b.as_bool()).unwrap_or(false),
            });
        }
    }
    Ok(issues)
}

/// phpcbf 自動修正單一檔案（存回磁碟）；回傳修好的訊息摘要。
/// phpcbf exit 1 = 有修正、0 = 無可修；其餘才是錯誤。
#[tauri::command]
pub fn phpcbf_fix(root: String, path: String) -> Result<String, String> {
    let bin = tool_bin(&root, "phpcbf").ok_or("NOT_INSTALLED")?;
    let mut cmd = Command::new(bin);
    cmd.current_dir(&root).args(["-q"]);
    if !has_phpcs_config(&root) {
        cmd.arg("--standard=PSR12");
    }
    cmd.arg(&path);
    let out = cmd.output().map_err(|e| format!("phpcbf 執行失敗：{e}"))?;
    match out.status.code() {
        Some(0) => Ok("沒有可自動修正的問題".into()),
        Some(1) => Ok("已自動修正".into()),
        _ => Err(String::from_utf8_lossy(&out.stderr).trim().to_string()),
    }
}

/// Rector dry-run 預覽：回傳整份 diff 文字（不改磁碟）。需專案有 rector.php。
#[tauri::command]
pub fn rector_preview(root: String) -> Result<String, String> {
    let bin = tool_bin(&root, "rector").ok_or("NOT_INSTALLED")?;
    let has_config = ["rector.php", "rector.php.dist"]
        .iter()
        .any(|f| Path::new(&root).join(f).exists());
    if !has_config {
        return Err("此專案沒有 rector.php 設定檔（請先建立再預覽）".into());
    }
    let out = Command::new(bin)
        .current_dir(&root)
        .args(["process", "--dry-run", "--no-progress-bar", "--no-ansi"])
        .output()
        .map_err(|e| format!("rector 執行失敗：{e}"))?;
    // dry-run 有變更時 exit 非 0（CI 用途）；輸出仍在 stdout
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    if stdout.trim().is_empty() {
        let err = String::from_utf8_lossy(&out.stderr);
        if err.trim().is_empty() {
            return Ok("✓ Rector 沒有建議任何變更".into());
        }
        return Err(err.trim().to_string());
    }
    Ok(stdout)
}

#[cfg(test)]
mod tests {
    #[test]
    fn parses_phpcs_json() {
        let json = r#"{
            "totals": {"errors": 1, "warnings": 1, "fixable": 1},
            "files": {
                "/proj/src/A.php": {"errors": 1, "warnings": 1, "messages": [
                    {"message": "Line too long", "source": "PSR12.Files.LineLength",
                     "severity": 5, "fixable": false, "type": "WARNING", "line": 12, "column": 121},
                    {"message": "Missing brace", "source": "Squiz.X",
                     "severity": 5, "fixable": true, "type": "ERROR", "line": 3, "column": 1}
                ]}
            }
        }"#;
        let issues = super::parse_phpcs(json, "/proj").unwrap();
        assert_eq!(issues.len(), 2, "{issues:?}");
        assert_eq!(issues[0].path, "src/A.php");
        assert_eq!(issues[0].line, 11);
        assert_eq!(issues[0].severity, "warning");
        assert_eq!(issues[1].severity, "error");
        assert!(issues[1].fixable);
    }
}
