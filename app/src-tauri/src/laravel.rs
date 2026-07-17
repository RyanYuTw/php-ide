//! Laravel 支援：掃 views / route 名稱 / config 鍵 / .env 鍵，
//! 供前端補全與字串跳轉。非 Laravel 專案（沒有 artisan）回空。

use serde::Serialize;
use std::path::Path;

#[derive(Serialize, Debug, Default)]
pub struct LaravelIndex {
    pub views: Vec<Item>,
    pub routes: Vec<Item>,
    pub configs: Vec<Item>,
    pub envs: Vec<Item>,
}

#[derive(Serialize, Debug)]
pub struct Item {
    pub name: String,
    pub path: String, // 專案相對路徑
    pub line: u32,    // 0-based
}

#[tauri::command]
pub fn laravel_scan(root: String) -> LaravelIndex {
    let base = Path::new(&root);
    if !base.join("artisan").exists() {
        return LaravelIndex::default();
    }
    LaravelIndex {
        views: scan_views(base),
        routes: scan_routes(base),
        configs: scan_configs(base),
        envs: scan_env(base),
    }
}

/// resources/views/**/*.blade.php → `admin.users.index`
fn scan_views(base: &Path) -> Vec<Item> {
    let dir = base.join("resources/views");
    let mut out = Vec::new();
    let mut stack = vec![dir.clone()];
    while let Some(d) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&d) else { continue };
        for e in entries.flatten() {
            let p = e.path();
            if p.is_dir() {
                stack.push(p);
            } else if p.to_string_lossy().ends_with(".blade.php") {
                let Ok(rel) = p.strip_prefix(&dir) else { continue };
                let name = rel
                    .to_string_lossy()
                    .trim_end_matches(".blade.php")
                    .replace('/', ".");
                let path = p.strip_prefix(base).unwrap_or(&p).to_string_lossy().into_owned();
                out.push(Item { name, path, line: 0 });
            }
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// routes/*.php 裡的 ->name('xxx')
fn scan_routes(base: &Path) -> Vec<Item> {
    let dir = base.join("routes");
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(&dir) else { return out };
    for e in entries.flatten() {
        let p = e.path();
        if p.extension().is_none_or(|x| x != "php") {
            continue;
        }
        let Ok(content) = std::fs::read_to_string(&p) else { continue };
        let path = p.strip_prefix(base).unwrap_or(&p).to_string_lossy().into_owned();
        for (i, line) in content.lines().enumerate() {
            let mut rest = line;
            while let Some(pos) = rest.find("->name(") {
                rest = &rest[pos + "->name(".len()..];
                if let Some(name) = quoted_prefix(rest) {
                    out.push(Item { name: name.into(), path: path.clone(), line: i as u32 });
                }
            }
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// config/*.php 檔名為第一層鍵；頂層陣列鍵（4 空白縮排的 'key' =>）為第二層。
fn scan_configs(base: &Path) -> Vec<Item> {
    let dir = base.join("config");
    let mut out = Vec::new();
    let Ok(entries) = std::fs::read_dir(&dir) else { return out };
    for e in entries.flatten() {
        let p = e.path();
        if p.extension().is_none_or(|x| x != "php") {
            continue;
        }
        let Some(stem) = p.file_stem().map(|s| s.to_string_lossy().into_owned()) else { continue };
        let path = p.strip_prefix(base).unwrap_or(&p).to_string_lossy().into_owned();
        out.push(Item { name: stem.clone(), path: path.clone(), line: 0 });
        let Ok(content) = std::fs::read_to_string(&p) else { continue };
        for (i, line) in content.lines().enumerate() {
            // 只認頂層鍵：正好 4 空白縮排接引號鍵與 =>
            let Some(body) = line.strip_prefix("    ") else { continue };
            if body.starts_with(' ') {
                continue;
            }
            let Some(key) = quoted_prefix(body) else { continue };
            if body[key.len() + 2..].trim_start().starts_with("=>") {
                out.push(Item { name: format!("{stem}.{key}"), path: path.clone(), line: i as u32 });
            }
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// .env 的 KEY=（含 .env.example 補漏）
fn scan_env(base: &Path) -> Vec<Item> {
    let mut out: Vec<Item> = Vec::new();
    for file in [".env", ".env.example"] {
        let p = base.join(file);
        let Ok(content) = std::fs::read_to_string(&p) else { continue };
        for (i, line) in content.lines().enumerate() {
            let line = line.trim();
            if line.starts_with('#') {
                continue;
            }
            let Some((key, _)) = line.split_once('=') else { continue };
            let key = key.trim();
            if key.is_empty() || !key.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
                continue;
            }
            if out.iter().any(|it| it.name == key) {
                continue; // .env 優先，example 只補漏
            }
            out.push(Item { name: key.into(), path: file.into(), line: i as u32 });
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

/// `'foo')…` / `"foo")…` 開頭的引號字串內容。
fn quoted_prefix(s: &str) -> Option<&str> {
    let mut chars = s.chars();
    let quote = chars.next()?;
    if quote != '\'' && quote != '"' {
        return None;
    }
    s[1..].split(quote).next().filter(|inner| !inner.is_empty())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scans_laravel_project_layout() {
        let dir = std::env::temp_dir().join(format!("laravel-test-{}", std::process::id()));
        std::fs::create_dir_all(dir.join("resources/views/admin")).unwrap();
        std::fs::create_dir_all(dir.join("routes")).unwrap();
        std::fs::create_dir_all(dir.join("config")).unwrap();
        std::fs::write(dir.join("artisan"), "").unwrap();
        std::fs::write(dir.join("resources/views/welcome.blade.php"), "").unwrap();
        std::fs::write(dir.join("resources/views/admin/users.blade.php"), "").unwrap();
        std::fs::write(
            dir.join("routes/web.php"),
            "<?php\nRoute::get('/', fn () => 1)->name('home');\nRoute::post('/x', fn () => 1)->name(\"x.store\");\n",
        )
        .unwrap();
        std::fs::write(
            dir.join("config/app.php"),
            "<?php\nreturn [\n    'name' => env('APP_NAME'),\n    'debug' => false,\n        'nested' => true,\n];\n",
        )
        .unwrap();
        std::fs::write(dir.join(".env"), "APP_NAME=demo\n# comment\nDB_HOST=127.0.0.1\n").unwrap();

        let idx = laravel_scan(dir.to_string_lossy().into_owned());
        std::fs::remove_dir_all(&dir).ok();

        let names = |v: &Vec<Item>| v.iter().map(|i| i.name.clone()).collect::<Vec<_>>();
        assert_eq!(names(&idx.views), ["admin.users", "welcome"]);
        assert_eq!(names(&idx.routes), ["home", "x.store"]);
        assert_eq!(names(&idx.configs), ["app", "app.debug", "app.name"]); // nested 縮排 8 空白不收
        assert_eq!(names(&idx.envs), ["APP_NAME", "DB_HOST"]);
        assert_eq!(idx.routes[0].line, 1);
        assert_eq!(idx.configs[1].line, 3);
    }

    #[test]
    fn non_laravel_project_returns_empty() {
        let dir = std::env::temp_dir().join(format!("nonlaravel-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let idx = laravel_scan(dir.to_string_lossy().into_owned());
        std::fs::remove_dir_all(&dir).ok();
        assert!(idx.views.is_empty() && idx.routes.is_empty());
    }
}
