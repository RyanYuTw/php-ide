//! 外掛系統：多來源 catalog（內建範例／自訂遠端 URL）、下載安裝到
//! `app_data/plugins/<id>/`（plugin.json + main.js）、本機資料夾安裝、啟停/移除。
//! 前端 pluginhost.ts 於啟動時以 `plugin_code` 取回已啟用外掛的程式碼動態載入。
//!
//! 遠端 catalog 格式：JSON 陣列，每筆
//! `{ "id", "name", "description", "version", "icon", "author", "download" }`，
//! `download` 指向單一 main.js（ES module，export function activate(api)）。

use std::io::Read;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

const DOWNLOAD_LIMIT: usize = 1024 * 1024; // main.js 上限 1MB
const CATALOG_LIMIT: usize = 512 * 1024; // 來源索引上限 512KB

// ── 資料結構 ─────────────────────────────────────────

/// 安裝落地的 manifest（plugin.json）。
#[derive(Serialize, Deserialize, Clone)]
pub struct PluginManifest {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default = "default_version")]
    pub version: String,
    #[serde(default = "default_icon")]
    pub icon: String,
    #[serde(default)]
    pub author: Option<String>,
}

fn default_version() -> String {
    "0.0.0".into()
}
fn default_icon() -> String {
    "🔌".into()
}

/// catalog 條目：manifest + 取得方式（builtin 內嵌或 download URL）+ 來源標籤。
#[derive(Serialize, Deserialize, Clone)]
pub struct CatalogEntry {
    #[serde(flatten)]
    pub manifest: PluginManifest,
    #[serde(default)]
    pub download: Option<String>,
    #[serde(default)]
    pub builtin: bool,
    /// 顯示用來源名稱，後端彙整時填入
    #[serde(default)]
    pub source: String,
}

#[derive(Serialize)]
pub struct CatalogResult {
    pub entries: Vec<CatalogEntry>,
    /// 個別來源抓取失敗不擋整體，錯誤逐條回報
    pub errors: Vec<String>,
}

#[derive(Serialize)]
pub struct InstalledInfo {
    #[serde(flatten)]
    pub manifest: PluginManifest,
    pub enabled: bool,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct PluginSource {
    pub name: String,
    pub url: String,
}

#[derive(Serialize, Deserialize, Clone)]
struct StateEntry {
    id: String,
    enabled: bool,
}

// ── 內建範例外掛（展示 runtime API，安裝時直接寫入內嵌程式碼） ──

struct BuiltinPlugin {
    manifest: fn() -> PluginManifest,
    code: &'static str,
}

const HELLO_WORLD_JS: &str = r#"// 外掛示範：Command Palette 指令 + toast + 終端機
export function activate(api) {
  api.addCommand("Hello World（外掛示範）", () => api.toast("Hello from plugin! 🎉"));
  api.addCommand("git status（外掛示範：終端機）", () => api.runInTerminal("git status"));
  api.onFileSaved((path) => {
    // 存檔事件示範：只對 composer.json 提示（避免吵）
    if (path.endsWith("composer.json")) api.toast("composer.json 已儲存，記得 composer install");
  });
}
"#;

const EXTRA_TEMPLATES_JS: &str = r#"// 外掛示範：追加 PHP Live Templates（打縮寫出現在補全清單）
export function activate(api) {
  api.addTemplate("dumpj", "json_encode 除錯輸出", "var_dump(json_encode(${value}, JSON_PRETTY_PRINT));${}");
  api.addTemplate("guard", "early return guard", "if (!${cond}) {\n    return${};\n}\n${}");
  api.addTemplate("nowi", "DateTimeImmutable now", "new \\DateTimeImmutable()${}");
  api.addTemplate("logi", "error_log 訊息", "error_log(${'message'});${}");
}
"#;

fn builtin_plugins() -> Vec<(BuiltinPlugin, PluginManifest)> {
    let defs: Vec<BuiltinPlugin> = vec![
        BuiltinPlugin {
            manifest: || PluginManifest {
                id: "hello-world".into(),
                name: "Hello World 示範".into(),
                description: "外掛 API 示範：Command Palette 指令、toast、送指令進終端機、存檔事件。".into(),
                version: "1.0.0".into(),
                icon: "👋".into(),
                author: Some("open-phpstorm".into()),
            },
            code: HELLO_WORLD_JS,
        },
        BuiltinPlugin {
            manifest: || PluginManifest {
                id: "extra-templates".into(),
                name: "追加 Live Templates".into(),
                description: "示範以外掛追加 PHP 縮寫模板：dumpj / guard / nowi / logi。".into(),
                version: "1.0.0".into(),
                icon: "📋".into(),
                author: Some("open-phpstorm".into()),
            },
            code: EXTRA_TEMPLATES_JS,
        },
    ];
    defs.into_iter().map(|b| {
        let m = (b.manifest)();
        (b, m)
    }).collect()
}

// ── 路徑與狀態檔 ─────────────────────────────────────

fn data_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn plugins_dir(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = data_dir(app)?.join("plugins");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir)
}

fn load_state(app: &AppHandle) -> Result<Vec<StateEntry>, String> {
    let path = data_dir(app)?.join("plugins.json");
    if !path.exists() {
        return Ok(Vec::new());
    }
    let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

fn save_state(app: &AppHandle, list: &[StateEntry]) -> Result<(), String> {
    let path = data_dir(app)?.join("plugins.json");
    let text = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    std::fs::write(&path, text).map_err(|e| e.to_string())
}

fn set_state(app: &AppHandle, id: &str, enabled: bool) -> Result<(), String> {
    let mut list = load_state(app)?;
    match list.iter_mut().find(|e| e.id == id) {
        Some(e) => e.enabled = enabled,
        None => list.push(StateEntry { id: id.into(), enabled }),
    }
    save_state(app, &list)
}

fn load_sources(app: &AppHandle) -> Result<Vec<PluginSource>, String> {
    let path = data_dir(app)?.join("plugin-sources.json");
    if !path.exists() {
        return Ok(Vec::new());
    }
    let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

fn save_sources(app: &AppHandle, list: &[PluginSource]) -> Result<(), String> {
    let path = data_dir(app)?.join("plugin-sources.json");
    let text = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    std::fs::write(&path, text).map_err(|e| e.to_string())
}

// ── 純函式（可測） ───────────────────────────────────

/// 外掛 id 會成為目錄名，限小寫英數與 -，開頭英數，長度 1–64。
fn validate_id(id: &str) -> Result<(), String> {
    let ok = !id.is_empty()
        && id.len() <= 64
        && id.chars().next().is_some_and(|c| c.is_ascii_lowercase() || c.is_ascii_digit())
        && id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-');
    if ok { Ok(()) } else { Err(format!("外掛 id 不合法：「{id}」（限小寫英數與 -）")) }
}

/// 把 manifest + 程式碼落地成 plugins/<id>/{plugin.json, main.js}（覆蓋即更新）。
fn install_files(root: &Path, manifest: &PluginManifest, code: &str) -> Result<(), String> {
    validate_id(&manifest.id)?;
    let dir = root.join(&manifest.id);
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let json = serde_json::to_string_pretty(manifest).map_err(|e| e.to_string())?;
    std::fs::write(dir.join("plugin.json"), json).map_err(|e| e.to_string())?;
    std::fs::write(dir.join("main.js"), code).map_err(|e| e.to_string())?;
    Ok(())
}

/// 掃描 plugins 目錄下所有已安裝 manifest。
fn read_installed(root: &Path) -> Vec<PluginManifest> {
    let Ok(entries) = std::fs::read_dir(root) else { return Vec::new() };
    let mut out = Vec::new();
    for entry in entries.flatten() {
        let manifest_path = entry.path().join("plugin.json");
        let Ok(text) = std::fs::read_to_string(&manifest_path) else { continue };
        let Ok(m) = serde_json::from_str::<PluginManifest>(&text) else { continue };
        // 目錄名與 manifest id 不一致視為毀損，略過
        if entry.file_name().to_string_lossy() == m.id {
            out.push(m);
        }
    }
    out.sort_by(|a, b| a.name.to_lowercase().cmp(&b.name.to_lowercase()));
    out
}

fn fetch_text(url: &str, limit: usize) -> Result<String, String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("URL 必須以 http:// 或 https:// 開頭".into());
    }
    let agent = ureq::AgentBuilder::new()
        .timeout(std::time::Duration::from_secs(10))
        .build();
    let resp = agent.get(url).call().map_err(|e| e.to_string())?;
    let mut buf = Vec::new();
    resp.into_reader()
        .take(limit as u64 + 1)
        .read_to_end(&mut buf)
        .map_err(|e| e.to_string())?;
    if buf.len() > limit {
        return Err(format!("內容超過大小上限（{} KB）", limit / 1024));
    }
    String::from_utf8(buf).map_err(|_| "內容不是 UTF-8 文字".into())
}

// ── Tauri commands ───────────────────────────────────

/// 彙整所有來源的 catalog：內建範例 + 每個自訂來源（個別失敗不擋整體）。
#[tauri::command]
pub fn plugin_catalog(app: AppHandle) -> Result<CatalogResult, String> {
    let mut entries: Vec<CatalogEntry> = builtin_plugins()
        .into_iter()
        .map(|(_, m)| CatalogEntry {
            manifest: m,
            download: None,
            builtin: true,
            source: "內建範例".into(),
        })
        .collect();
    let mut errors = Vec::new();
    for src in load_sources(&app)? {
        match fetch_text(&src.url, CATALOG_LIMIT)
            .and_then(|text| serde_json::from_str::<Vec<CatalogEntry>>(&text).map_err(|e| e.to_string()))
        {
            Ok(list) => {
                for mut e in list {
                    if validate_id(&e.manifest.id).is_err() || e.download.is_none() {
                        continue; // 來源資料不合格式的條目直接略過
                    }
                    e.builtin = false;
                    e.source = src.name.clone();
                    entries.push(e);
                }
            }
            Err(e) => errors.push(format!("{}：{}", src.name, e)),
        }
    }
    Ok(CatalogResult { entries, errors })
}

#[tauri::command]
pub fn plugin_installed(app: AppHandle) -> Result<Vec<InstalledInfo>, String> {
    let state = load_state(&app)?;
    let enabled_of = |id: &str| state.iter().find(|e| e.id == id).map_or(true, |e| e.enabled);
    Ok(read_installed(&plugins_dir(&app)?)
        .into_iter()
        .map(|m| InstalledInfo { enabled: enabled_of(&m.id), manifest: m })
        .collect())
}

/// 安裝或更新：builtin 寫內嵌程式碼，其餘從 download URL 抓 main.js。
#[tauri::command]
pub fn plugin_install(app: AppHandle, entry: CatalogEntry) -> Result<(), String> {
    validate_id(&entry.manifest.id)?;
    let code = if entry.builtin {
        builtin_plugins()
            .into_iter()
            .find(|(_, m)| m.id == entry.manifest.id)
            .map(|(b, _)| b.code.to_string())
            .ok_or("找不到此內建外掛")?
    } else {
        let url = entry.download.as_deref().ok_or("此外掛沒有 download URL")?;
        // main.js 抓下來即以完整權限執行；明文 http 可被中間人掉包成任意程式碼（等同 RCE），
        // 故可執行程式碼一律要求 https（catalog 只是 metadata，容忍 http）。
        if !url.starts_with("https://") {
            return Err("外掛程式碼下載必須走 https://（明文連線可被竄改注入程式碼）".into());
        }
        fetch_text(url, DOWNLOAD_LIMIT)?
    };
    install_files(&plugins_dir(&app)?, &entry.manifest, &code)?;
    set_state(&app, &entry.manifest.id, true)
}

/// 從本機資料夾安裝（資料夾內要有 plugin.json 與 main.js）。
#[tauri::command]
pub fn plugin_install_local(app: AppHandle, path: String) -> Result<PluginManifest, String> {
    let dir = PathBuf::from(&path);
    let manifest_text = std::fs::read_to_string(dir.join("plugin.json"))
        .map_err(|_| "資料夾內找不到 plugin.json")?;
    let manifest: PluginManifest =
        serde_json::from_str(&manifest_text).map_err(|e| format!("plugin.json 解析失敗：{e}"))?;
    let code = std::fs::read_to_string(dir.join("main.js"))
        .map_err(|_| "資料夾內找不到 main.js")?;
    if code.len() > DOWNLOAD_LIMIT {
        return Err("main.js 超過 1MB 上限".into());
    }
    install_files(&plugins_dir(&app)?, &manifest, &code)?;
    set_state(&app, &manifest.id, true)?;
    Ok(manifest)
}

#[tauri::command]
pub fn plugin_set_enabled(app: AppHandle, id: String, enabled: bool) -> Result<(), String> {
    if !plugins_dir(&app)?.join(&id).join("plugin.json").exists() {
        return Err("尚未安裝".into());
    }
    set_state(&app, &id, enabled)
}

#[tauri::command]
pub fn plugin_remove(app: AppHandle, id: String) -> Result<(), String> {
    validate_id(&id)?; // id 進路徑前先驗證，防目錄跳脫
    let dir = plugins_dir(&app)?.join(&id);
    if !dir.exists() {
        return Err("尚未安裝".into());
    }
    std::fs::remove_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut list = load_state(&app)?;
    list.retain(|e| e.id != id);
    save_state(&app, &list)
}

/// 已啟用外掛的 main.js（pluginhost 載入用）；停用中拒絕回傳。
#[tauri::command]
pub fn plugin_code(app: AppHandle, id: String) -> Result<String, String> {
    validate_id(&id)?;
    let state = load_state(&app)?;
    let enabled = state.iter().find(|e| e.id == id).map_or(true, |e| e.enabled);
    if !enabled {
        return Err("外掛已停用".into());
    }
    std::fs::read_to_string(plugins_dir(&app)?.join(&id).join("main.js"))
        .map_err(|_| "找不到外掛程式碼".into())
}

// ── 來源管理 ─────────────────────────────────────────

#[tauri::command]
pub fn plugin_sources(app: AppHandle) -> Result<Vec<PluginSource>, String> {
    load_sources(&app)
}

#[tauri::command]
pub fn plugin_source_add(app: AppHandle, name: String, url: String) -> Result<(), String> {
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Err("來源 URL 必須以 http:// 或 https:// 開頭".into());
    }
    let name = if name.trim().is_empty() { url.clone() } else { name.trim().to_string() };
    let mut list = load_sources(&app)?;
    if list.iter().any(|s| s.url == url) {
        return Err("此來源已存在".into());
    }
    list.push(PluginSource { name, url });
    save_sources(&app, &list)
}

#[tauri::command]
pub fn plugin_source_remove(app: AppHandle, url: String) -> Result<(), String> {
    let mut list = load_sources(&app)?;
    let before = list.len();
    list.retain(|s| s.url != url);
    if list.len() == before {
        return Err("找不到此來源".into());
    }
    save_sources(&app, &list)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn builtin_ids_unique_and_valid() {
        let plugins = builtin_plugins();
        let mut ids: Vec<_> = plugins.iter().map(|(_, m)| m.id.clone()).collect();
        for id in &ids {
            validate_id(id).unwrap();
        }
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), plugins.len());
    }

    #[test]
    fn id_validation_rejects_traversal_and_bad_chars() {
        assert!(validate_id("hello-world").is_ok());
        assert!(validate_id("a1").is_ok());
        assert!(validate_id("").is_err());
        assert!(validate_id("-lead").is_err());
        assert!(validate_id("UPPER").is_err());
        assert!(validate_id("has space").is_err());
        assert!(validate_id("../escape").is_err());
        assert!(validate_id("dot.dot").is_err());
        assert!(validate_id(&"x".repeat(65)).is_err());
    }

    #[test]
    fn install_and_read_roundtrip() {
        let root = std::env::temp_dir().join(format!("phpstorm-plugin-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(&root).unwrap();

        let m = PluginManifest {
            id: "demo".into(),
            name: "Demo".into(),
            description: "d".into(),
            version: "1.2.3".into(),
            icon: "🔌".into(),
            author: None,
        };
        install_files(&root, &m, "export function activate() {}").unwrap();
        let listed = read_installed(&root);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, "demo");
        assert_eq!(listed[0].version, "1.2.3");
        // 覆蓋安裝＝更新
        let m2 = PluginManifest { version: "2.0.0".into(), ..m };
        install_files(&root, &m2, "// v2").unwrap();
        let listed = read_installed(&root);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].version, "2.0.0");
        assert_eq!(
            std::fs::read_to_string(root.join("demo/main.js")).unwrap(),
            "// v2"
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn read_installed_skips_mismatched_dir() {
        let root = std::env::temp_dir().join(format!("phpstorm-plugin-mm-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        let dir = root.join("wrong-name");
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("plugin.json"),
            r#"{"id":"other","name":"X"}"#,
        )
        .unwrap();
        assert!(read_installed(&root).is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }
}
