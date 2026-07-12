//! PHPUnit 執行橋接：spawn `phpunit --teamcity`，逐行 framing 丟給前端解析。
//!
//! 協定內容（##teamcity[...] 事件）由前端解析，這裡只負責找執行檔與行 framing。

use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;

use tauri::{AppHandle, Emitter, State};

#[derive(Default)]
pub struct PhpUnitState {
    child: Mutex<Option<Child>>,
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

/// 執行測試：`file` 為空跑整個專案（依 phpunit.xml），否則只跑該檔。
#[tauri::command]
pub fn phpunit_run(
    app: AppHandle,
    state: State<'_, PhpUnitState>,
    root: String,
    file: Option<String>,
) -> Result<(), String> {
    if let Some(mut old) = state.child.lock().unwrap().take() {
        let _ = old.kill();
    }
    let mut cmd = Command::new(phpunit_binary(&root)?);
    cmd.arg("--teamcity")
        .current_dir(&root)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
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

#[cfg(test)]
mod tests {
    use super::*;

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
