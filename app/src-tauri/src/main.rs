#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod debug;
mod git;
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

#[derive(Serialize, Debug)]
struct SearchHit {
    path: String, // 專案相對路徑
    line: u32,    // 0-based
    column: u32,  // 0-based
    text: String,
}

/// 全域文字搜尋：大小寫不敏感子字串，遵循 .gitignore，跳過二進位與大檔。
#[tauri::command]
fn search_text(root: String, query: String) -> Result<Vec<SearchHit>, String> {
    let needle = query.to_lowercase();
    if needle.is_empty() {
        return Ok(Vec::new());
    }
    let mut hits = Vec::new();
    'walk: for entry in ignore::WalkBuilder::new(&root).build() {
        let Ok(e) = entry else { continue };
        if !e.file_type().is_some_and(|t| t.is_file()) {
            continue;
        }
        if e.metadata().map(|m| m.len() > 1_000_000).unwrap_or(true) {
            continue;
        }
        let Ok(bytes) = std::fs::read(e.path()) else { continue };
        if bytes.contains(&0) {
            continue; // 二進位
        }
        let content = String::from_utf8_lossy(&bytes);
        let rel = match e.path().strip_prefix(&root) {
            Ok(p) => p.to_string_lossy().into_owned(),
            Err(_) => continue,
        };
        for (i, line) in content.lines().enumerate() {
            let lower = line.to_lowercase();
            if let Some(byte_col) = lower.find(&needle) {
                let column = lower[..byte_col].chars().count() as u32;
                hits.push(SearchHit {
                    path: rel.clone(),
                    line: i as u32,
                    column,
                    text: line.trim().chars().take(200).collect(),
                });
                if hits.len() >= 500 {
                    break 'walk;
                }
            }
        }
    }
    Ok(hits)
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

#[tauri::command]
fn create_file(path: String) -> Result<(), String> {
    if std::path::Path::new(&path).exists() {
        return Err("已存在同名檔案".into());
    }
    std::fs::write(&path, "").map_err(|e| e.to_string())
}

#[tauri::command]
fn create_dir(path: String) -> Result<(), String> {
    std::fs::create_dir(&path).map_err(|e| e.to_string())
}

#[tauri::command]
fn rename_path(from: String, to: String) -> Result<(), String> {
    if std::path::Path::new(&to).exists() {
        return Err("目標已存在".into());
    }
    std::fs::rename(&from, &to).map_err(|e| e.to_string())
}

/// 刪除檔案或整個目錄（不可復原，由前端確認）。
#[tauri::command]
fn delete_path(path: String) -> Result<(), String> {
    let meta = std::fs::symlink_metadata(&path).map_err(|e| e.to_string())?;
    if meta.is_dir() {
        std::fs::remove_dir_all(&path).map_err(|e| e.to_string())
    } else {
        std::fs::remove_file(&path).map_err(|e| e.to_string())
    }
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

    #[test]
    fn search_text_finds_case_insensitive() {
        let dir = std::env::temp_dir().join(format!("st-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.php"), "<?php\nfunction getName() {}\n").unwrap();
        std::fs::write(dir.join("b.bin"), [0u8, 1, 2]).unwrap();
        let hits = super::search_text(dir.to_string_lossy().into_owned(), "GETNAME".into()).unwrap();
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].path, "a.php");
        assert_eq!(hits[0].line, 1);
        assert_eq!(hits[0].column, 9);
        assert!(hits[0].text.contains("getName"));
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
            search_text,
            read_file,
            write_file,
            create_file,
            create_dir,
            rename_path,
            delete_path,
            lsp::lsp_start,
            lsp::lsp_send,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            debug::dbg_listen,
            debug::dbg_send,
            git::git_branch,
            git::git_status,
            git::git_diff_file,
            git::git_commit,
            sidecar::claude_start,
            sidecar::claude_send,
        ])
        .run(tauri::generate_context!())
        .expect("Tauri 啟動失敗");
}
