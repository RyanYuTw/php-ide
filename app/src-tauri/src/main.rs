#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod db;
mod debug;
mod git;
mod history;
mod lsp;
mod phpunit;
mod plugins;
mod pty;
mod sidecar;

use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::{Emitter, Manager};

/// 前端回報的未存檔狀態，關窗防護用。
#[derive(Default)]
struct UiState {
    dirty: AtomicBool,
}

#[tauri::command]
fn set_dirty(state: tauri::State<'_, UiState>, dirty: bool) {
    state.dirty.store(dirty, Ordering::Relaxed);
}

/// 使用者確認放棄未存檔變更後強制關窗。
#[tauri::command]
fn force_close(window: tauri::WebviewWindow) -> Result<(), String> {
    window.destroy().map_err(|e| e.to_string())
}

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

#[derive(Serialize, Debug)]
struct TodoItem {
    path: String, // 專案相對路徑
    line: u32,    // 0-based
    kind: String, // TODO / FIXME
    text: String,
}

/// 掃描專案註解中的 TODO/FIXME 標記（遵循 .gitignore，跳過二進位與大檔）。
#[tauri::command]
fn todo_scan(root: String) -> Result<Vec<TodoItem>, String> {
    let mut items = Vec::new();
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
            continue;
        }
        let content = String::from_utf8_lossy(&bytes);
        let rel = match e.path().strip_prefix(&root) {
            Ok(p) => p.to_string_lossy().into_owned(),
            Err(_) => continue,
        };
        for (i, line) in content.lines().enumerate() {
            if let Some((kind, text)) = todo_in_line(line) {
                items.push(TodoItem { path: rel.clone(), line: i as u32, kind: kind.into(), text });
                if items.len() >= 1000 {
                    break 'walk;
                }
            }
        }
    }
    Ok(items)
}

/// ASCII 大小寫不敏感搜尋；比中的都是 ASCII bytes，回傳位置必在 char 邊界。
fn find_ci(hay: &str, needle: &str) -> Option<usize> {
    hay.as_bytes()
        .windows(needle.len())
        .position(|w| w.eq_ignore_ascii_case(needle.as_bytes()))
}

/// 只認註解內、有字詞邊界的 TODO/FIXME，避免變數名或一般文字誤報。
fn todo_in_line(line: &str) -> Option<(&'static str, String)> {
    let (kind, pos) = match (find_ci(line, "TODO"), find_ci(line, "FIXME")) {
        (Some(t), Some(f)) if f < t => ("FIXME", f),
        (Some(t), _) => ("TODO", t),
        (None, Some(f)) => ("FIXME", f),
        (None, None) => return None,
    };
    let boundary = |c: char| c.is_alphanumeric() || c == '_';
    if line[..pos].chars().last().is_some_and(boundary) {
        return None;
    }
    if line[pos + kind.len()..].chars().next().is_some_and(boundary) {
        return None;
    }
    let prefix = &line[..pos];
    let in_comment = prefix.contains("//")
        || prefix.contains('#')
        || prefix.contains("/*")
        || line.trim_start().starts_with('*');
    if !in_comment {
        return None;
    }
    let text: String = line[pos..].trim_end().chars().take(200).collect();
    Some((kind, text))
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
    fn todo_in_line_only_matches_comments() {
        use super::todo_in_line;
        assert_eq!(todo_in_line("// TODO: 重構這段"), Some(("TODO", "TODO: 重構這段".to_string())));
        assert_eq!(todo_in_line("# fixme 邊界"), Some(("FIXME", "fixme 邊界".to_string())));
        assert_eq!(todo_in_line(" * TODO docblock"), Some(("TODO", "TODO docblock".to_string())));
        assert_eq!(todo_in_line("/* FIXME here */"), Some(("FIXME", "FIXME here */".to_string())));
        assert_eq!(todo_in_line("$todos = 1; // 清單"), None); // 字詞邊界
        assert_eq!(todo_in_line("function todo() {}"), None); // 不在註解內
        assert_eq!(todo_in_line("// method todoList()"), None); // 邊界
    }

    #[test]
    fn todo_scan_walks_project() {
        let dir = std::env::temp_dir().join(format!("todo-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.php"), "<?php\n// TODO: first\n$x = 1;\n# FIXME second\n").unwrap();
        let items = super::todo_scan(dir.to_string_lossy().into_owned()).unwrap();
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(items.len(), 2, "{items:?}");
        assert_eq!((items[0].line, items[0].kind.as_str()), (1, "TODO"));
        assert_eq!((items[1].line, items[1].kind.as_str()), (3, "FIXME"));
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
        .setup(|app| {
            let handle = app.handle();
            // macOS 的 Cmd+W 是原生選單 Close Window，webview 攔不到；
            // 自訂選單把 Cmd+W 改成「關閉分頁」事件發給前端。
            let app_menu = Submenu::new(
                handle,
                "open-phpstorm",
                true,
            )?;
            app_menu.append_items(&[
                &PredefinedMenuItem::about(handle, None, None)?,
                &PredefinedMenuItem::separator(handle)?,
                &PredefinedMenuItem::hide(handle, None)?,
                &PredefinedMenuItem::hide_others(handle, None)?,
                &PredefinedMenuItem::show_all(handle, None)?,
                &PredefinedMenuItem::separator(handle)?,
                &PredefinedMenuItem::quit(handle, None)?,
            ])?;
            let file_menu = Submenu::new(handle, "檔案", true)?;
            file_menu.append_items(&[
                &MenuItem::with_id(handle, "close-tab", "關閉分頁", true, Some("CmdOrCtrl+W"))?,
                &MenuItem::with_id(handle, "save-all", "全部儲存", true, Some("CmdOrCtrl+Shift+S"))?,
            ])?;
            // 編輯選單的 predefined 項目是 webview 剪貼簿快捷鍵能動的前提
            let edit_menu = Submenu::new(handle, "編輯", true)?;
            edit_menu.append_items(&[
                &PredefinedMenuItem::undo(handle, None)?,
                &PredefinedMenuItem::redo(handle, None)?,
                &PredefinedMenuItem::separator(handle)?,
                &PredefinedMenuItem::cut(handle, None)?,
                &PredefinedMenuItem::copy(handle, None)?,
                &PredefinedMenuItem::paste(handle, None)?,
                &PredefinedMenuItem::select_all(handle, None)?,
            ])?;
            let menu = Menu::with_items(handle, &[&app_menu, &file_menu, &edit_menu])?;
            app.set_menu(menu)?;
            app.on_menu_event(|app, event| match event.id().as_ref() {
                "close-tab" => {
                    let _ = app.emit("menu-close-tab", ());
                }
                "save-all" => {
                    let _ = app.emit("menu-save-all", ());
                }
                _ => {}
            });
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                let state = window.state::<UiState>();
                if state.dirty.load(Ordering::Relaxed) {
                    api.prevent_close();
                    let _ = window.emit("confirm-close", ());
                }
            }
        })
        .manage(UiState::default())
        .manage(lsp::LspState::default())
        .manage(pty::PtyState::default())
        .manage(debug::DbgState::default())
        .manage(sidecar::SidecarState::default())
        .manage(phpunit::PhpUnitState::default())
        .manage(db::DbState::default())
        .invoke_handler(tauri::generate_handler![
            set_dirty,
            force_close,
            list_dir,
            list_files,
            search_text,
            todo_scan,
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
            db::db_connect,
            db::db_disconnect,
            db::db_tables,
            db::db_query,
            history::history_snapshot,
            history::history_list,
            history::history_read,
            history::history_diff,
            git::git_branch,
            git::git_status,
            git::git_diff_file,
            git::git_diff_unified,
            git::git_stage,
            git::git_unstage,
            git::git_commit,
            plugins::plugin_catalog,
            plugins::plugin_installed,
            plugins::plugin_install,
            plugins::plugin_set_enabled,
            plugins::plugin_remove,
            sidecar::claude_start,
            sidecar::claude_send,
            phpunit::phpunit_run,
            phpunit::phpunit_stop,
        ])
        .run(tauri::generate_context!())
        .expect("Tauri 啟動失敗");
}
