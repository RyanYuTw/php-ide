//! PHPStan 整合：spawn 專案的 vendor/bin/phpstan（沒有就找 PATH），
//! JSON 輸出解析成 Problems 面板要的清單。

use serde::Serialize;
use std::path::Path;
use std::process::Command;

#[derive(Serialize, Debug)]
pub struct PhpstanIssue {
    pub path: String, // 專案相對路徑；全域錯誤為空字串
    pub line: u32,    // 0-based；檔案層級錯誤為 0
    pub message: String,
}

/// 專案 vendor 優先；再向登入 shell 問 PATH（GUI app 的 PATH 沒有
/// homebrew / composer global bin）；最後試 PATH 裸名。找不到回 None。
fn phpstan_bin(root: &str) -> Option<String> {
    let local = Path::new(root).join("vendor/bin/phpstan");
    if local.exists() {
        return Some(local.to_string_lossy().into_owned());
    }
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    if let Ok(out) = Command::new(shell).args(["-lc", "command -v phpstan"]).output() {
        let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
        if !path.is_empty() {
            return Some(path);
        }
    }
    None
}

#[tauri::command]
pub fn phpstan_analyze(root: String) -> Result<Vec<PhpstanIssue>, String> {
    // 前端認 NOT_INSTALLED 前綴顯示一鍵安裝按鈕
    let bin = phpstan_bin(&root).ok_or("NOT_INSTALLED")?;
    let mut cmd = Command::new(bin);
    cmd.current_dir(&root)
        .args(["analyse", "--error-format=json", "--no-progress"]);

    // 專案沒有 phpstan 設定檔時，退回分析常見原始碼目錄
    let has_config = ["phpstan.neon", "phpstan.neon.dist", "phpstan.dist.neon"]
        .iter()
        .any(|f| Path::new(&root).join(f).exists());
    if !has_config {
        let dirs: Vec<&str> = ["src", "app", "lib", "tests"]
            .into_iter()
            .filter(|d| Path::new(&root).join(d).is_dir())
            .collect();
        if dirs.is_empty() {
            return Err("找不到 phpstan 設定檔，也沒有 src/app/lib/tests 目錄可分析".into());
        }
        cmd.args(&dirs);
    }

    let out = cmd.output().map_err(|e| format!("phpstan 執行失敗：{e}"))?;
    // exit 0 = 乾淨、1 = 有問題（JSON 照樣在 stdout）；其他碼才是執行失敗
    let stdout = String::from_utf8_lossy(&out.stdout);
    if stdout.trim().is_empty() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    parse_output(&stdout, &root)
}

fn parse_output(json: &str, root: &str) -> Result<Vec<PhpstanIssue>, String> {
    let v: serde_json::Value = serde_json::from_str(json).map_err(|e| e.to_string())?;
    let mut issues = Vec::new();
    if let Some(files) = v.get("files").and_then(|f| f.as_object()) {
        for (file, info) in files {
            let rel = file
                .strip_prefix(&format!("{root}/"))
                .unwrap_or(file)
                .to_string();
            let Some(messages) = info.get("messages").and_then(|m| m.as_array()) else { continue };
            for m in messages {
                issues.push(PhpstanIssue {
                    path: rel.clone(),
                    line: m.get("line").and_then(|l| l.as_u64()).map(|l| l.saturating_sub(1)).unwrap_or(0) as u32,
                    message: m.get("message").and_then(|s| s.as_str()).unwrap_or("").to_string(),
                });
            }
        }
    }
    // 全域錯誤（設定錯、autoload 失敗等）
    if let Some(errors) = v.get("errors").and_then(|e| e.as_array()) {
        for e in errors {
            if let Some(s) = e.as_str() {
                issues.push(PhpstanIssue { path: String::new(), line: 0, message: s.to_string() });
            }
        }
    }
    Ok(issues)
}

#[cfg(test)]
mod tests {
    #[test]
    fn parses_phpstan_json() {
        let json = r#"{
            "totals": {"errors": 1, "file_errors": 2},
            "files": {
                "/proj/src/A.php": {"errors": 2, "messages": [
                    {"message": "Undefined variable: $x", "line": 10, "ignorable": true},
                    {"message": "Method foo() has no return type", "line": 3, "ignorable": true}
                ]}
            },
            "errors": ["Invalid config"]
        }"#;
        let issues = super::parse_output(json, "/proj").unwrap();
        assert_eq!(issues.len(), 3, "{issues:?}");
        assert_eq!(issues[0].path, "src/A.php");
        assert_eq!(issues[0].line, 9);
        assert!(issues[2].path.is_empty() && issues[2].message == "Invalid config");
    }
}
