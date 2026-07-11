//! phpls-lsp 子行程橋接：spawn + stdio JSON-RPC 框架 ↔ Tauri 事件。

use std::io::{BufRead, BufReader, Read, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;

use tauri::{AppHandle, Emitter, State};

#[derive(Default)]
pub struct LspState {
    stdin: Mutex<Option<ChildStdin>>,
    child: Mutex<Option<Child>>,
}

/// 找 phpls-lsp 執行檔：環境變數優先，否則找本 app 執行檔旁邊（同 workspace target）。
fn lsp_binary() -> Result<std::path::PathBuf, String> {
    if let Ok(path) = std::env::var("PHPLS_LSP_PATH") {
        return Ok(path.into());
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let sibling = exe.parent().unwrap().join("phpls-lsp");
    if sibling.exists() {
        return Ok(sibling);
    }
    Err(format!("找不到 phpls-lsp（試過 {}），可設 PHPLS_LSP_PATH", sibling.display()))
}

#[tauri::command]
pub fn lsp_start(app: AppHandle, state: State<'_, LspState>) -> Result<(), String> {
    // 重啟前先收掉舊行程
    if let Some(mut old) = state.child.lock().unwrap().take() {
        let _ = old.kill();
    }
    let mut child = Command::new(lsp_binary()?)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|e| e.to_string())?;

    let stdout = child.stdout.take().unwrap();
    *state.stdin.lock().unwrap() = child.stdin.take();
    *state.child.lock().unwrap() = Some(child);

    std::thread::spawn(move || {
        let mut reader = BufReader::new(stdout);
        loop {
            let mut length = 0usize;
            // headers
            loop {
                let mut line = String::new();
                if reader.read_line(&mut line).unwrap_or(0) == 0 {
                    return; // LSP 行程結束
                }
                let line = line.trim();
                if line.is_empty() {
                    break;
                }
                if let Some(v) = line.strip_prefix("Content-Length:") {
                    length = v.trim().parse().unwrap_or(0);
                }
            }
            let mut buf = vec![0u8; length];
            if reader.read_exact(&mut buf).is_err() {
                return;
            }
            if let Ok(text) = String::from_utf8(buf) {
                let _ = app.emit("lsp-message", text);
            }
        }
    });
    Ok(())
}

#[tauri::command]
pub fn lsp_send(state: State<'_, LspState>, payload: String) -> Result<(), String> {
    let mut guard = state.stdin.lock().unwrap();
    let stdin = guard.as_mut().ok_or("LSP 尚未啟動")?;
    let frame = format!("Content-Length: {}\r\n\r\n{}", payload.len(), payload);
    stdin
        .write_all(frame.as_bytes())
        .and_then(|_| stdin.flush())
        .map_err(|e| e.to_string())
}
