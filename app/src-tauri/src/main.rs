#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod db;
mod debug;
mod fmt;
mod git;
mod history;
mod laravel;
mod lsp;
mod http;
mod phpcs;
mod phpstan;
mod phpunit;
mod plugins;
mod pty;
mod sftp;
mod sidecar;
mod ssh_tunnel;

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

/// 找出所有出現位置（byte offset）。ci 為 ASCII 大小寫不敏感，命中不重疊。
fn find_all(hay: &str, needle: &str, ci: bool) -> Vec<usize> {
    if needle.is_empty() || needle.len() > hay.len() {
        return Vec::new();
    }
    let (h, n) = (hay.as_bytes(), needle.as_bytes());
    let mut out = Vec::new();
    let mut i = 0;
    while i + n.len() <= h.len() {
        let w = &h[i..i + n.len()];
        let hit = if ci { w.eq_ignore_ascii_case(n) } else { w == n };
        if hit && hay.is_char_boundary(i) {
            out.push(i);
            i += n.len();
        } else {
            i += 1;
        }
    }
    out
}

/// 逗號分隔的 glob 清單（`*.php, !vendor/**`）→ ignore crate 的 Override（whitelist 語意，
/// `!` 開頭為排除）。純檔名模式（不含 `/`）補成 `**/名稱` 讓子目錄也吃得到。
fn build_file_mask(root: &str, mask: &str) -> Result<ignore::overrides::Override, String> {
    let mut builder = ignore::overrides::OverrideBuilder::new(root);
    for part in mask.split(',') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        let (neg, pat) = match part.strip_prefix('!') {
            Some(rest) => ("!", rest),
            None => ("", part),
        };
        let pat = if pat.contains('/') { pat.to_string() } else { format!("**/{pat}") };
        builder.add(&format!("{neg}{pat}")).map_err(|e| format!("檔名模式無效：{e}"))?;
    }
    builder.build().map_err(|e| format!("檔名模式無效：{e}"))
}

/// 全域文字搜尋：子字串或 regex 比對（可切大小寫敏感）、可選檔名 glob 過濾，
/// 遵循 .gitignore，跳過二進位與大檔。
#[tauri::command]
fn search_text(
    root: String,
    query: String,
    case_sensitive: bool,
    regex_mode: bool,
    file_mask: Option<String>,
) -> Result<Vec<SearchHit>, String> {
    if query.is_empty() {
        return Ok(Vec::new());
    }
    let re = if regex_mode {
        Some(
            regex::RegexBuilder::new(&query)
                .case_insensitive(!case_sensitive)
                .build()
                .map_err(|e| format!("regex 語法錯誤：{e}"))?,
        )
    } else {
        None
    };
    let mut walk = ignore::WalkBuilder::new(&root);
    if let Some(mask) = file_mask.as_deref().filter(|m| !m.trim().is_empty()) {
        walk.overrides(build_file_mask(&root, mask)?);
    }
    let mut hits = Vec::new();
    'walk: for entry in walk.build() {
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
            let cols: Vec<usize> = match &re {
                Some(re) => re.find_iter(line).map(|m| m.start()).collect(),
                None => find_all(line, &query, !case_sensitive),
            };
            for byte_col in cols {
                let column = line[..byte_col].chars().count() as u32;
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

/// 全專案取代（未開啟分頁的檔案走這裡）：整檔取代後寫回，回傳取代筆數。
/// regex 模式的 replacement 支援 `$1` 群組引用。
#[tauri::command]
fn replace_in_file(
    path: String,
    query: String,
    replacement: String,
    case_sensitive: bool,
    regex_mode: bool,
) -> Result<u32, String> {
    let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    if regex_mode {
        let re = regex::RegexBuilder::new(&query)
            .case_insensitive(!case_sensitive)
            .build()
            .map_err(|e| format!("regex 語法錯誤：{e}"))?;
        let count = re.find_iter(&text).count() as u32;
        if count == 0 {
            return Ok(0);
        }
        let out = re.replace_all(&text, replacement.as_str());
        std::fs::write(&path, out.as_bytes()).map_err(|e| e.to_string())?;
        return Ok(count);
    }
    let positions = find_all(&text, &query, !case_sensitive);
    if positions.is_empty() {
        return Ok(0);
    }
    let mut out = String::with_capacity(text.len());
    let mut last = 0;
    for &p in &positions {
        out.push_str(&text[last..p]);
        out.push_str(&replacement);
        last = p + query.len();
    }
    out.push_str(&text[last..]);
    std::fs::write(&path, out).map_err(|e| e.to_string())?;
    Ok(positions.len() as u32)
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

/// 二進位檔（圖片預覽用）以 base64 回傳；20MB 上限防前端 data URI 爆記憶體。
#[tauri::command]
fn read_file_base64(path: String) -> Result<String, String> {
    let bytes = std::fs::read(&path).map_err(|e| e.to_string())?;
    if bytes.len() > 20 * 1024 * 1024 {
        return Err(format!("檔案超過 20MB（{} bytes），不預覽", bytes.len()));
    }
    use base64::Engine;
    Ok(base64::engine::general_purpose::STANDARD.encode(bytes))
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

/// Scratch 檔案：建在 app data 目錄的 scratches/，與專案無關的暫存草稿。
#[tauri::command]
fn scratch_create(app: tauri::AppHandle, ext: String) -> Result<String, String> {
    // 副檔名白名單字元，防路徑跳脫
    if ext.is_empty() || !ext.chars().all(|c| c.is_ascii_alphanumeric()) {
        return Err("不合法的副檔名".into());
    }
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("scratches");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    for n in 1..10000 {
        let p = dir.join(format!("scratch_{n}.{ext}"));
        if !p.exists() {
            std::fs::write(&p, "").map_err(|e| e.to_string())?;
            return Ok(p.to_string_lossy().into_owned());
        }
    }
    Err("scratch 檔案過多，請清理 app data 的 scratches/ 目錄".into())
}

#[tauri::command]
fn create_dir(path: String) -> Result<(), String> {
    std::fs::create_dir(&path).map_err(|e| e.to_string())
}

/// 遞迴建目錄（已存在不算錯）；Move Class 搬檔到新 namespace 目錄用。
#[tauri::command]
fn ensure_dir(path: String) -> Result<(), String> {
    std::fs::create_dir_all(&path).map_err(|e| e.to_string())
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
        let hits =
            super::search_text(dir.to_string_lossy().into_owned(), "GETNAME".into(), false, false, None).unwrap();
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].path, "a.php");
        assert_eq!(hits[0].line, 1);
        assert_eq!(hits[0].column, 9);
        assert!(hits[0].text.contains("getName"));
    }

    #[test]
    fn search_text_case_sensitive_and_multiple_per_line() {
        let dir = std::env::temp_dir().join(format!("st-cs-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("a.php"), "<?php\n$name = getName(); // name Name\n").unwrap();
        let root = dir.to_string_lossy().into_owned();
        let ci = super::search_text(root.clone(), "name".into(), false, false, None).unwrap();
        assert_eq!(ci.len(), 4, "{ci:?}"); // $name、getName、name、Name
        let cs = super::search_text(root, "name".into(), true, false, None).unwrap();
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(cs.len(), 2, "{cs:?}"); // $name、註解 name
        assert_eq!((cs[0].line, cs[0].column), (1, 1));
    }

    #[test]
    fn replace_in_file_rewrites_all_matches() {
        let dir = std::env::temp_dir().join(format!("rp-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("a.php");
        std::fs::write(&file, "<?php\n$oldName = 1; echo $oldName; // OLDNAME\n").unwrap();
        let path = file.to_string_lossy().into_owned();
        let n = super::replace_in_file(path.clone(), "oldName".into(), "newName".into(), true, false).unwrap();
        assert_eq!(n, 2);
        let text = std::fs::read_to_string(&file).unwrap();
        assert!(text.contains("$newName = 1; echo $newName; // OLDNAME"), "{text}");
        let n = super::replace_in_file(path, "OLDNAME".into(), "done".into(), false, false).unwrap();
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(n, 1);
    }

    #[test]
    fn search_text_regex_and_file_mask() {
        let dir = std::env::temp_dir().join(format!("st-re-test-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("sub")).unwrap();
        std::fs::write(dir.join("a.php"), "<?php\nfunction getName() {}\nfunction getEmail() {}\n").unwrap();
        std::fs::write(dir.join("b.js"), "function getName() {}\n").unwrap();
        std::fs::write(dir.join("sub").join("c.php"), "<?php\nfunction getAge() {}\n").unwrap();
        let root = dir.to_string_lossy().into_owned();

        // regex：get\w+ 三個 php/js 檔共 4 筆
        let hits = super::search_text(root.clone(), r"get\w+".into(), true, true, None).unwrap();
        assert_eq!(hits.len(), 4, "{hits:?}");

        // 檔名過濾：*.php 只剩 php 檔（含子目錄），js 檔被濾掉
        let hits =
            super::search_text(root.clone(), "getName".into(), true, false, Some("*.php".into())).unwrap();
        assert_eq!(hits.len(), 1, "{hits:?}");
        assert_eq!(hits[0].path, "a.php");

        // 排除模式：*.php 但 !sub/** 濾掉子目錄
        let hits = super::search_text(
            root.clone(), r"function".into(), true, true, Some("*.php, !sub/**".into()),
        ).unwrap();
        assert_eq!(hits.len(), 2, "{hits:?}");
        assert!(hits.iter().all(|h| h.path == "a.php"), "{hits:?}");

        // 壞 regex 回錯誤而非 panic
        let err = super::search_text(root, "[".into(), true, true, None);
        std::fs::remove_dir_all(&dir).ok();
        assert!(err.is_err());
    }

    #[test]
    fn replace_in_file_regex_with_groups() {
        let dir = std::env::temp_dir().join(format!("rp-re-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let file = dir.join("a.php");
        std::fs::write(&file, "<?php\n$user->getName();\n$user->getEmail();\n").unwrap();
        let path = file.to_string_lossy().into_owned();
        let n = super::replace_in_file(path, r"get(\w+)\(\)".into(), "fetch$1()".into(), true, true).unwrap();
        let text = std::fs::read_to_string(&file).unwrap();
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(n, 2);
        assert!(text.contains("fetchName()") && text.contains("fetchEmail()"), "{text}");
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
            replace_in_file,
            fmt::csfixer_format,
            laravel::laravel_scan,
            phpstan::phpstan_analyze,
            phpcs::phpcs_analyze,
            phpcs::phpcbf_fix,
            phpcs::rector_preview,
            http::http_request,
            todo_scan,
            read_file,
            read_file_base64,
            write_file,
            create_file,
            create_dir,
            scratch_create,
            ensure_dir,
            rename_path,
            delete_path,
            lsp::lsp_start,
            lsp::lsp_send,
            pty::pty_spawn,
            pty::pty_write,
            pty::pty_resize,
            pty::pty_kill,
            debug::dbg_listen,
            debug::dbg_send,
            db::db_connect,
            db::db_disconnect,
            db::db_tables,
            db::db_query,
            db::db_primary_keys,
            db::db_update_cell,
            db::db_delete_row,
            db::db_insert_row,
            history::history_snapshot,
            history::history_list,
            history::history_read,
            history::history_diff,
            git::git_branch,
            git::git_branches,
            git::git_checkout,
            git::git_ahead_behind,
            git::git_pull,
            git::git_push,
            git::git_fetch,
            git::git_log_file,
            git::git_show_commit_file,
            git::git_log_repo,
            git::git_log_graph,
            git::git_show_commit,
            git::git_diff_files,
            git::git_hunk_details,
            git::git_blame,
            git::git_stash_list,
            git::git_stash_push,
            git::git_stash_apply,
            git::git_stash_drop,
            git::git_stash_show,
            git::git_status,
            git::git_diff_file,
            git::git_diff_unified,
            git::git_stage,
            git::git_unstage,
            git::git_commit,
            git::git_last_commit_message,
            git::git_apply_cached,
            git::git_tags,
            git::git_tag_create,
            git::git_tag_delete,
            git::git_cherry_pick,
            git::git_merge,
            git::git_merge_abort,
            git::git_merge_in_progress,
            git::git_reset,
            git::git_revert,
            git::git_branch_delete,
            git::git_branch_rename,
            git::git_restore,
            git::git_add_to_gitignore,
            plugins::plugin_catalog,
            plugins::plugin_installed,
            plugins::plugin_install,
            plugins::plugin_install_local,
            plugins::plugin_set_enabled,
            plugins::plugin_remove,
            plugins::plugin_code,
            plugins::plugin_sources,
            plugins::plugin_source_add,
            plugins::plugin_source_remove,
            sftp::sftp_test,
            sftp::sftp_upload,
            sftp::sftp_download,
            sftp::sftp_list,
            sftp::sftp_mkdir,
            sidecar::claude_start,
            sidecar::claude_send,
            phpunit::phpunit_run,
            phpunit::phpunit_stop,
            phpunit::phpunit_read_coverage,
        ])
        .run(tauri::generate_context!())
        .expect("Tauri 啟動失敗");
}
