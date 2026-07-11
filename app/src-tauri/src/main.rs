#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod debug;
mod lsp;
mod pty;
mod sidecar;

use serde::Serialize;

#[derive(Serialize)]
struct DirEntry {
    name: String,
    path: String,
    is_dir: bool,
}

#[tauri::command]
fn list_dir(path: String) -> Result<Vec<DirEntry>, String> {
    let mut entries: Vec<DirEntry> = std::fs::read_dir(&path)
        .map_err(|e| e.to_string())?
        .flatten()
        .map(|e| DirEntry {
            name: e.file_name().to_string_lossy().into_owned(),
            path: e.path().to_string_lossy().into_owned(),
            is_dir: e.file_type().map(|t| t.is_dir()).unwrap_or(false),
        })
        .filter(|e| e.name != ".git")
        .collect();
    // 目錄在前，各自按名稱排序
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.to_lowercase().cmp(&b.name.to_lowercase())));
    Ok(entries)
}

#[tauri::command]
fn read_file(path: String) -> Result<String, String> {
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

#[tauri::command]
fn write_file(path: String, content: String) -> Result<(), String> {
    std::fs::write(&path, content).map_err(|e| e.to_string())
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(lsp::LspState::default())
        .manage(pty::PtyState::default())
        .manage(debug::DbgState::default())
        .manage(sidecar::SidecarState::default())
        .invoke_handler(tauri::generate_handler![
            list_dir,
            read_file,
            write_file,
            lsp::lsp_start,
            lsp::lsp_send,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            debug::dbg_listen,
            debug::dbg_send,
            sidecar::claude_start,
            sidecar::claude_send,
        ])
        .run(tauri::generate_context!())
        .expect("Tauri 啟動失敗");
}
