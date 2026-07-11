//! 內建終端機：portable-pty 跑使用者 shell，輸出以 base64 事件送前端。

use std::io::{Read, Write};
use std::sync::Mutex;

use base64::Engine;
use portable_pty::{Child, CommandBuilder, MasterPty, PtySize};
use tauri::{AppHandle, Emitter, State};

#[derive(Default)]
pub struct PtyState {
    master: Mutex<Option<Box<dyn MasterPty + Send>>>,
    writer: Mutex<Option<Box<dyn Write + Send>>>,
    child: Mutex<Option<Box<dyn Child + Send + Sync>>>,
}

#[tauri::command]
pub fn pty_spawn(
    app: AppHandle,
    state: State<'_, PtyState>,
    cwd: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    if let Some(mut old) = state.child.lock().unwrap().take() {
        let _ = old.kill();
    }

    let pty = portable_pty::native_pty_system()
        .openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())?;

    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let mut cmd = CommandBuilder::new(shell);
    cmd.arg("-l");
    cmd.cwd(cwd);
    cmd.env("TERM", "xterm-256color");

    let child = pty.slave.spawn_command(cmd).map_err(|e| e.to_string())?;
    let mut reader = pty.master.try_clone_reader().map_err(|e| e.to_string())?;
    *state.writer.lock().unwrap() = Some(pty.master.take_writer().map_err(|e| e.to_string())?);
    *state.master.lock().unwrap() = Some(pty.master);
    *state.child.lock().unwrap() = Some(child);

    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => {
                    let _ = app.emit("pty-exit", ());
                    return;
                }
                Ok(n) => {
                    let b64 = base64::engine::general_purpose::STANDARD.encode(&buf[..n]);
                    let _ = app.emit("pty-output", b64);
                }
            }
        }
    });
    Ok(())
}

#[tauri::command]
pub fn pty_write(state: State<'_, PtyState>, data: String) -> Result<(), String> {
    let mut guard = state.writer.lock().unwrap();
    let writer = guard.as_mut().ok_or("終端機尚未啟動")?;
    writer.write_all(data.as_bytes()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn pty_resize(state: State<'_, PtyState>, cols: u16, rows: u16) -> Result<(), String> {
    let guard = state.master.lock().unwrap();
    let master = guard.as_ref().ok_or("終端機尚未啟動")?;
    master
        .resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 })
        .map_err(|e| e.to_string())
}
