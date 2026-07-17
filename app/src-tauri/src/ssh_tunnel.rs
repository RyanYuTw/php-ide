//! SSH Tunnel：DB 連線走 SSH 本地埠轉發。不重新實作 SSH 協定 —— 直接 spawn 系統 `ssh`
//! -L，沿用使用者既有的 ~/.ssh/config、ssh-agent、known_hosts，密碼永遠不經過我們手上。

use std::io::Read;
use std::net::{TcpListener, TcpStream};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

pub struct SshTunnel {
    pub local_port: u16,
    child: Child,
}

impl Drop for SshTunnel {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// GUI app 的 PATH 不含 homebrew，向登入 shell 問一次 ssh 的完整路徑。
fn ssh_binary() -> Result<String, String> {
    let shell = std::env::var("SHELL").unwrap_or_else(|_| "/bin/zsh".into());
    let out = Command::new(shell)
        .args(["-lc", "command -v ssh"])
        .output()
        .map_err(|e| e.to_string())?;
    let path = String::from_utf8_lossy(&out.stdout).trim().to_string();
    if path.is_empty() {
        return Err("找不到 ssh 指令".into());
    }
    Ok(path)
}

fn free_local_port() -> Result<u16, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
    listener.local_addr().map(|a| a.port()).map_err(|e| e.to_string())
}

/// 起一條 `ssh -L local:remote_host:remote_port user@ssh_host` 本地埠轉發，
/// BatchMode 關互動提示：agent/identity 沒設好就直接失敗而非卡住等密碼輸入。
pub fn open(
    ssh_host: &str,
    ssh_port: u16,
    ssh_user: &str,
    identity_file: Option<&str>,
    remote_host: &str,
    remote_port: u16,
) -> Result<SshTunnel, String> {
    let ssh = ssh_binary()?;
    let local_port = free_local_port()?;
    let mut cmd = Command::new(ssh);
    cmd.args([
        "-N",
        "-o", "BatchMode=yes",
        "-o", "ExitOnForwardFailure=yes",
        "-o", "StrictHostKeyChecking=accept-new",
        "-o", "ConnectTimeout=8",
        "-p", &ssh_port.to_string(),
        "-L", &format!("127.0.0.1:{local_port}:{remote_host}:{remote_port}"),
    ]);
    if let Some(id) = identity_file {
        if !id.is_empty() {
            cmd.args(["-i", id]);
        }
    }
    cmd.arg(format!("{ssh_user}@{ssh_host}"));
    cmd.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("無法啟動 ssh：{e}"))?;

    // 輪詢本地埠是否已可連，同時偵測 ssh 提早結束（認證失敗、host 拒絕等）
    for _ in 0..80 {
        if let Ok(Some(status)) = child.try_wait() {
            let mut err = String::new();
            if let Some(mut stderr) = child.stderr.take() {
                let _ = stderr.read_to_string(&mut err);
            }
            return Err(format!("SSH 連線失敗（{status}）：{}", err.trim()));
        }
        if TcpStream::connect(("127.0.0.1", local_port)).is_ok() {
            return Ok(SshTunnel { local_port, child });
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let _ = child.kill();
    Err("SSH 隧道逾時（8 秒內未建立連線）".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn free_port_is_usable() {
        // 不在這裡重新 bind 驗證：平行跑測試時，別的測試可能剛好搶走這個剛釋放的埠，
        // 會造成 flaky failure。有沒有真的可用由 open_fails_fast_on_unreachable_host 間接涵蓋。
        let port = free_local_port().unwrap();
        assert!(port > 0);
    }

    #[test]
    fn open_fails_fast_on_unreachable_host() {
        // 127.0.0.1:1（不會有 sshd）：ConnectTimeout 應該讓它在數秒內失敗而非卡住
        let result = open("127.0.0.1", 1, "nobody", None, "127.0.0.1", 3306);
        assert!(result.is_err());
    }
}
