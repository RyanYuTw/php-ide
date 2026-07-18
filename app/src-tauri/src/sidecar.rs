//! Claude sidecar 橋接：spawn Node 跑 Agent SDK，stdin/stdout 走 JSON lines。
//!
//! Tauri 沒有 Node runtime，Agent SDK 只有 Node 版，故以子行程承載；
//! 協定內容（SDK 訊息、權限請求）由前端解析，這裡只做行framing。

use std::io::{BufRead, BufReader, Write};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::Mutex;

use tauri::path::BaseDirectory;
use tauri::{AppHandle, Emitter, Manager, State};

#[derive(Default)]
pub struct SidecarState {
    stdin: Mutex<Option<ChildStdin>>,
    child: Mutex<Option<Child>>,
}

/// GUI app 的 PATH 不含 homebrew，向登入 shell 問一次 node 的完整路徑。
fn node_binary() -> Result<String, String> {
    if let Ok(path) = std::env::var("NODE_BIN") {
        return Ok(path);
    }
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let out = Command::new(shell)
        .args(["-lc", "command -v node"])
        .output()
        .map_err(|e| e.to_string())?;
    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if path.is_empty() {
        return Err("找不到 node，請安裝 Node.js 或設 NODE_BIN".into());
    }
    Ok(path)
}

/// 打包後腳本在 Resource 目錄；開發模式下 current_exe 在 target/debug/，
/// workspace 根即其上兩層。
fn sidecar_script(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    if let Ok(path) = std::env::var("CLAUDE_SIDECAR_PATH") {
        return Ok(path.into());
    }
    if let Ok(bundled) = app
        .path()
        .resolve("sidecar/claude.mjs", BaseDirectory::Resource)
    {
        if bundled.exists() {
            return Ok(bundled);
        }
    }
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    let script = exe
        .ancestors()
        .nth(3)
        .map(|root| root.join("app/sidecar/claude.mjs"))
        .filter(|p| p.exists());
    script.ok_or_else(|| "找不到 sidecar 腳本，可設 CLAUDE_SIDECAR_PATH".into())
}

/// 向登入 shell 解析環境變數（GUI app 繼承不到 shell 的 export，比照 node 慣例）。
fn env_via_login_shell(name: &str) -> Option<String> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let out = Command::new(shell)
        .args(["-lc", &format!("printf %s \"${name}\"")])
        .output()
        .ok()?;
    let value = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!value.is_empty()).then_some(value)
}

/// 讀 macOS Keychain 的 generic password（`security add-generic-password -s <service>` 存的）。
fn keychain_secret(service: &str) -> Option<String> {
    let out = Command::new("security")
        .args(["find-generic-password", "-w", "-s", service])
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    let value = String::from_utf8_lossy(&out.stdout).trim().to_string();
    (!value.is_empty()).then_some(value)
}

/// AI inline 補全的供應商 API key 解析鏈：環境變數（直接繼承）→ 登入 shell →
/// Keychain（service 同變數名，或使用者既有的 ai-reporter.* 命名）。
fn resolve_api_key(name: &str) -> Option<String> {
    if std::env::var(name).is_ok_and(|v| !v.is_empty()) {
        return None; // 子行程會直接繼承，不用另外塞
    }
    env_via_login_shell(name)
        .or_else(|| keychain_secret(name))
        .or_else(|| keychain_secret(&format!("ai-reporter.{name}")))
}

fn phpls_binary() -> Option<std::path::PathBuf> {
    if let Ok(path) = std::env::var("PHPLS_BIN") {
        return Some(path.into());
    }
    let exe = std::env::current_exe().ok()?;
    let sibling = exe.parent()?.join("phpls");
    sibling.exists().then_some(sibling)
}

#[tauri::command]
pub fn claude_start(
    app: AppHandle,
    state: State<'_, SidecarState>,
    cwd: String,
    resume: Option<String>,
) -> Result<(), String> {
    if let Some(mut old) = state.child.lock().unwrap().take() {
        let _ = old.kill();
    }
    let mut cmd = Command::new(node_binary()?);
    cmd.arg(sidecar_script(&app)?).arg(&cwd);
    if let Some(session) = resume.filter(|s| !s.is_empty()) {
        cmd.arg(session);
    }
    cmd.current_dir(&cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(phpls) = phpls_binary() {
        cmd.env("PHPLS_BIN", phpls);
    }
    for name in ["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "GEMINI_API_KEY", "GOOGLE_API_KEY"] {
        if let Some(value) = resolve_api_key(name) {
            cmd.env(name, value);
        }
    }
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;

    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    *state.stdin.lock().unwrap() = child.stdin.take();
    *state.child.lock().unwrap() = Some(child);

    let app_out = app.clone();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let _ = app_out.emit("claude-message", line);
        }
        let _ = app_out.emit("claude-exit", ());
    });
    // sidecar 的診斷輸出（SDK 警告等）進 app log，不進協定
    std::thread::spawn(move || {
        for line in BufReader::new(stderr).lines().map_while(Result::ok) {
            eprintln!("[claude-sidecar] {line}");
        }
    });
    Ok(())
}

#[tauri::command]
pub fn claude_send(state: State<'_, SidecarState>, payload: String) -> Result<(), String> {
    let mut guard = state.stdin.lock().unwrap();
    let stdin = guard.as_mut().ok_or("Claude sidecar 尚未啟動")?;
    stdin
        .write_all(payload.as_bytes())
        .and_then(|_| stdin.write_all(b"\n"))
        .and_then(|_| stdin.flush())
        .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_node_via_login_shell() {
        let path = node_binary().expect("測試環境應有 node");
        assert!(path.contains("node"), "{path}");
        assert!(std::path::Path::new(&path).exists(), "{path}");
    }

    /// 機器相關：此機的 Keychain 存有 ai-reporter.GEMINI_API_KEY，
    /// 解析鏈（shell 沒 export 時退到 Keychain）應能拿到。只驗證存在，不輸出內容。
    #[test]
    fn resolves_gemini_key_via_keychain_fallback() {
        assert!(resolve_api_key("GEMINI_API_KEY").is_some());
    }
}
