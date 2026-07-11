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

/// 快速開檔用：列專案相對路徑（遵循 .gitignore，vendor 等不進清單）。
#[tauri::command]
fn list_files(root: String) -> Result<Vec<String>, String> {
    let mut files = Vec::new();
    for entry in ignore::WalkBuilder::new(&root).build() {
        let Ok(e) = entry else { continue };
        if !e.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        if let Ok(rel) = e.path().strip_prefix(&root) {
            files.push(rel.to_string_lossy().into_owned());
            if files.len() >= 20_000 {
                break;
            }
        }
    }
    Ok(files)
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

#[cfg(test)]
mod tests {
    #[test]
    fn list_files_respects_gitignore() {
        let dir = std::env::temp_dir().join(format!("lf-test-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("vendor")).unwrap();
        std::fs::create_dir_all(dir.join(".git")).unwrap(); // ignore crate 需在 git repo 內才套 .gitignore
        std::fs::write(dir.join(".gitignore"), "vendor/\n").unwrap();
        std::fs::write(dir.join("a.php"), "").unwrap();
        std::fs::write(dir.join("vendor/b.php"), "").unwrap();
        let files = super::list_files(dir.to_string_lossy().into_owned()).unwrap();
        std::fs::remove_dir_all(&dir).ok();
        assert!(files.contains(&"a.php".to_string()), "{files:?}");
        assert!(!files.iter().any(|f| f.starts_with("vendor")), "{files:?}");
    }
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
            list_files,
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
