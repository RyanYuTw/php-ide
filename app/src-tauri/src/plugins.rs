//! 外掛管理殼：內建 catalog 供搜尋，安裝/啟停/移除只操作本機狀態檔，
//! 不下載或執行任意外部程式碼（先建管理介面，之後再串真正的擴充 API）。

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager};

#[derive(Serialize, Clone)]
pub struct PluginMeta {
    pub id: &'static str,
    pub name: &'static str,
    pub description: &'static str,
    pub version: &'static str,
    pub icon: &'static str,
}

const CATALOG: &[PluginMeta] = &[
    PluginMeta {
        id: "composer-panel",
        name: "Composer 面板",
        description: "顯示 composer.json 相依套件，一鍵 require/update。",
        version: "0.1.0",
        icon: "📦",
    },
    PluginMeta {
        id: "php-cs-fixer",
        name: "PHP CS Fixer",
        description: "存檔時依專案規則自動格式化 PHP 程式碼。",
        version: "0.1.0",
        icon: "🧹",
    },
    PluginMeta {
        id: "docker-panel",
        name: "Docker 面板",
        description: "列出並操作專案內的 docker-compose 服務。",
        version: "0.1.0",
        icon: "🐳",
    },
    PluginMeta {
        id: "rest-client",
        name: "REST Client",
        description: "在編輯器內撰寫並送出 HTTP 請求，取代外部 Postman。",
        version: "0.1.0",
        icon: "🌐",
    },
    PluginMeta {
        id: "db-browser",
        name: "Database 瀏覽器",
        description: "連線 MySQL/PostgreSQL，瀏覽資料表結構與資料。",
        version: "0.1.0",
        icon: "🗄️",
    },
    PluginMeta {
        id: "blade-syntax",
        name: "Blade 語法高亮",
        description: "Laravel Blade 樣板（.blade.php）語法上色。",
        version: "0.1.0",
        icon: "🎯",
    },
];

#[tauri::command]
pub fn plugin_catalog() -> Vec<PluginMeta> {
    CATALOG.to_vec()
}

#[derive(Serialize, Deserialize, Clone)]
pub struct InstalledPlugin {
    pub id: String,
    pub enabled: bool,
}

fn state_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let dir = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.join("plugins.json"))
}

fn load_state(app: &AppHandle) -> Result<Vec<InstalledPlugin>, String> {
    let path = state_path(app)?;
    if !path.exists() {
        return Ok(Vec::new());
    }
    let text = std::fs::read_to_string(&path).map_err(|e| e.to_string())?;
    serde_json::from_str(&text).map_err(|e| e.to_string())
}

fn save_state(app: &AppHandle, list: &[InstalledPlugin]) -> Result<(), String> {
    let path = state_path(app)?;
    let text = serde_json::to_string_pretty(list).map_err(|e| e.to_string())?;
    std::fs::write(&path, text).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn plugin_installed(app: AppHandle) -> Result<Vec<InstalledPlugin>, String> {
    load_state(&app)
}

#[tauri::command]
pub fn plugin_install(app: AppHandle, id: String) -> Result<(), String> {
    if !CATALOG.iter().any(|p| p.id == id) {
        return Err("找不到此外掛".into());
    }
    let mut list = load_state(&app)?;
    if list.iter().any(|p| p.id == id) {
        return Err("已安裝".into());
    }
    list.push(InstalledPlugin { id, enabled: true });
    save_state(&app, &list)
}

#[tauri::command]
pub fn plugin_set_enabled(app: AppHandle, id: String, enabled: bool) -> Result<(), String> {
    let mut list = load_state(&app)?;
    let entry = list.iter_mut().find(|p| p.id == id).ok_or("尚未安裝")?;
    entry.enabled = enabled;
    save_state(&app, &list)
}

#[tauri::command]
pub fn plugin_remove(app: AppHandle, id: String) -> Result<(), String> {
    let mut list = load_state(&app)?;
    let before = list.len();
    list.retain(|p| p.id != id);
    if list.len() == before {
        return Err("尚未安裝".into());
    }
    save_state(&app, &list)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn catalog_ids_are_unique() {
        let mut ids: Vec<_> = CATALOG.iter().map(|p| p.id).collect();
        ids.sort();
        ids.dedup();
        assert_eq!(ids.len(), CATALOG.len());
    }
}
