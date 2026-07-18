//! PHPUnit 執行橋接：spawn `phpunit --teamcity`，逐行 framing 丟給前端解析。
//!
//! 協定內容（##teamcity[...] 事件）由前端解析，這裡只負責找執行檔與行 framing。

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};

#[derive(Default)]
pub struct PhpUnitState {
    child: Mutex<Option<Child>>,
}

/// clover 覆蓋率輸出路徑（run 與 read 共用；一次一個專案，固定檔名即可）。
fn coverage_path() -> PathBuf {
    std::env::temp_dir().join("open-phpstorm-coverage.xml")
}

/// 專案內 vendor/bin/phpunit 優先；否則看 PHPUNIT_BIN，最後向登入 shell 問 PATH。
fn phpunit_binary(root: &str) -> Result<String, String> {
    let vendor = Path::new(root).join("vendor/bin/phpunit");
    if vendor.exists() {
        return Ok(vendor.to_string_lossy().into_owned());
    }
    if let Ok(bin) = std::env::var("PHPUNIT_BIN") {
        if !bin.is_empty() {
            return Ok(bin);
        }
    }
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let out = Command::new(shell)
        .args(["-lc", "command -v phpunit"])
        .output()
        .map_err(|e| e.to_string())?;
    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if path.is_empty() {
        return Err("找不到 phpunit，請執行 composer require --dev phpunit/phpunit 或設定 PHPUNIT_BIN".into());
    }
    Ok(path)
}

/// 執行測試：`file` 為空跑整個專案（依 phpunit.xml），否則只跑該檔；
/// `filter` 有值時附 `--filter`（gutter ▶ 單一測試用，值為 regex 片段）。
#[tauri::command]
pub fn phpunit_run(
    app: AppHandle,
    state: State<'_, PhpUnitState>,
    root: String,
    file: Option<String>,
    filter: Option<String>,
    coverage: Option<bool>,
) -> Result<(), String> {
    if let Some(mut old) = state.child.lock().unwrap().take() {
        let _ = old.kill();
    }
    let mut cmd = Command::new(phpunit_binary(&root)?);
    cmd.arg("--teamcity")
        .current_dir(&root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if coverage.unwrap_or(false) {
        // 需要 Xdebug 或 pcov；缺驅動時 phpunit 會警告且不產生 clover，read 端再回報
        let p = coverage_path();
        let _ = std::fs::remove_file(&p); // 清掉上一輪，避免讀到舊資料
        cmd.arg("--coverage-clover").arg(&p);
    }
    if let Some(f) = filter.filter(|f| !f.is_empty()) {
        cmd.arg("--filter").arg(f);
    }
    if let Some(f) = file.filter(|f| !f.is_empty()) {
        cmd.arg(f);
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("啟動 phpunit 失敗：{e}"))?;

    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    *state.child.lock().unwrap() = Some(child);

    let app_out = app.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let _ = app_out.emit("phpunit-line", line);
        }
        let _ = app_out.emit("phpunit-exit", ());
    });
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            let _ = app.emit("phpunit-stderr", line);
        }
    });
    Ok(())
}

#[tauri::command]
pub fn phpunit_stop(state: State<'_, PhpUnitState>) -> Result<(), String> {
    if let Some(mut child) = state.child.lock().unwrap().take() {
        child.kill().map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[derive(Serialize)]
pub struct FileCoverage {
    file: String,
    covered: Vec<u32>,
    uncovered: Vec<u32>,
}

/// 解析上一輪 --coverage-clover 產出的 XML → 每檔已/未覆蓋行。
/// clover 是簡單的行導向 XML，用 regex 解析免加 XML 相依。
#[tauri::command]
pub fn phpunit_read_coverage() -> Result<Vec<FileCoverage>, String> {
    let path = coverage_path();
    let xml = std::fs::read_to_string(&path)
        .map_err(|_| "找不到覆蓋率資料，請確認已安裝 Xdebug 或 pcov（coverage 需要覆蓋率驅動）".to_string())?;
    Ok(parse_clover(&xml))
}

fn parse_clover(xml: &str) -> Vec<FileCoverage> {
    // (?s) 讓 . 跨行；file 內容非貪婪抓到對應 </file>
    let file_re = regex::Regex::new(r#"(?s)<file\b[^>]*\bname="([^"]+)"[^>]*>(.*?)</file>"#).unwrap();
    let line_re = regex::Regex::new(r#"<line\b[^>]*\bnum="(\d+)"[^>]*\bcount="(\d+)""#).unwrap();
    let mut out = Vec::new();
    for fcap in file_re.captures_iter(xml) {
        let file = fcap[1].to_string();
        let mut covered = Vec::new();
        let mut uncovered = Vec::new();
        for lcap in line_re.captures_iter(&fcap[2]) {
            let num: u32 = lcap[1].parse().unwrap_or(0);
            let count: u32 = lcap[2].parse().unwrap_or(0);
            if num == 0 {
                continue;
            }
            if count > 0 {
                covered.push(num);
            } else {
                uncovered.push(num);
            }
        }
        if !covered.is_empty() || !uncovered.is_empty() {
            out.push(FileCoverage { file, covered, uncovered });
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_clover_splits_covered_and_uncovered() {
        let xml = r#"<?xml version="1.0"?>
<coverage>
  <project>
    <file name="/srv/app/Foo.php">
      <line num="10" type="method" count="2"/>
      <line num="11" type="stmt" count="5"/>
      <line num="14" type="stmt" count="0"/>
    </file>
    <file name="/srv/app/Bar.php">
      <line num="3" type="stmt" count="0"/>
    </file>
  </project>
</coverage>"#;
        let cov = parse_clover(xml);
        assert_eq!(cov.len(), 2);
        let foo = cov.iter().find(|c| c.file.ends_with("Foo.php")).unwrap();
        assert_eq!(foo.covered, vec![10, 11]);
        assert_eq!(foo.uncovered, vec![14]);
        let bar = cov.iter().find(|c| c.file.ends_with("Bar.php")).unwrap();
        assert!(bar.covered.is_empty());
        assert_eq!(bar.uncovered, vec![3]);
    }

    #[test]
    fn prefers_project_vendor_binary() {
        let dir = std::env::temp_dir().join(format!("pu-test-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("vendor/bin")).unwrap();
        std::fs::write(dir.join("vendor/bin/phpunit"), "#!/bin/sh\necho ok\n").unwrap();
        let bin = phpunit_binary(dir.to_string_lossy().as_ref()).unwrap();
        std::fs::remove_dir_all(&dir).ok();
        assert!(bin.ends_with("vendor/bin/phpunit"), "{bin}");
    }
}
