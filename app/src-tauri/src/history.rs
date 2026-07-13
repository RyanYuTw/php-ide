//! Local History：每次存檔留快照於 ~/.open-phpstorm/history，可 diff 與還原。
//! 快照檔名為 epoch 毫秒，每檔上限 50 份，與最新內容相同時不重複存。

use std::path::{Path, PathBuf};

const MAX_SNAPSHOTS: usize = 50;

/// 檔案路徑 → 快照目錄（basename + 路徑雜湊，可讀又避免同名衝突）。
fn snapshot_dir(path: &str) -> Result<PathBuf, String> {
    use std::hash::{Hash, Hasher};
    let home = std::env::var("HOME").map_err(|_| "找不到 HOME".to_string())?;
    let mut h = std::collections::hash_map::DefaultHasher::new();
    path.hash(&mut h);
    let base = Path::new(path)
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".into());
    Ok(PathBuf::from(home)
        .join(".open-phpstorm/history")
        .join(format!("{base}-{:016x}", h.finish())))
}

/// 目錄內快照時間戳，新到舊。
fn list_ts(dir: &Path) -> Vec<u64> {
    let mut ts: Vec<u64> = std::fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .filter_map(|e| e.file_name().to_string_lossy().parse().ok())
                .collect()
        })
        .unwrap_or_default();
    ts.sort_unstable_by(|a, b| b.cmp(a));
    ts
}

fn snapshot_into(dir: &Path, content: &str) -> Result<(), String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    if let Some(latest) = list_ts(dir).first() {
        let same = std::fs::read(dir.join(latest.to_string()))
            .map(|b| b == content.as_bytes())
            .unwrap_or(false);
        if same {
            return Ok(());
        }
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|e| e.to_string())?
        .as_millis() as u64;
    std::fs::write(dir.join(now.to_string()), content).map_err(|e| e.to_string())?;
    for old in list_ts(dir).into_iter().skip(MAX_SNAPSHOTS) {
        std::fs::remove_file(dir.join(old.to_string())).ok();
    }
    Ok(())
}

#[tauri::command]
pub fn history_snapshot(path: String, content: String) -> Result<(), String> {
    snapshot_into(&snapshot_dir(&path)?, &content)
}

#[tauri::command]
pub fn history_list(path: String) -> Result<Vec<u64>, String> {
    Ok(list_ts(&snapshot_dir(&path)?))
}

#[tauri::command]
pub fn history_read(path: String, ts: u64) -> Result<String, String> {
    let bytes = std::fs::read(snapshot_dir(&path)?.join(ts.to_string())).map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&bytes).into_owned())
}

/// 快照 vs 目前磁碟內容的 unified diff（git --no-index；有差異時 exit 1 屬正常）。
#[tauri::command]
pub fn history_diff(path: String, ts: u64) -> Result<String, String> {
    let snap = snapshot_dir(&path)?.join(ts.to_string());
    let out = std::process::Command::new("git")
        .args(["diff", "--no-color", "--no-index", "--"])
        .arg(&snap)
        .arg(&path)
        .output()
        .map_err(|e| e.to_string())?;
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn snapshot_dedupes_and_lists_newest_first() {
        let dir = std::env::temp_dir().join(format!("hist-test-{}", std::process::id()));
        std::fs::remove_dir_all(&dir).ok();
        snapshot_into(&dir, "v1").unwrap();
        snapshot_into(&dir, "v1").unwrap(); // 相同內容不重複存
        std::thread::sleep(std::time::Duration::from_millis(3));
        snapshot_into(&dir, "v2").unwrap();
        let ts = list_ts(&dir);
        assert_eq!(ts.len(), 2, "{ts:?}");
        assert!(ts[0] > ts[1]);
        let newest = std::fs::read_to_string(dir.join(ts[0].to_string())).unwrap();
        assert_eq!(newest, "v2");
        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn snapshot_dir_is_stable_and_distinct() {
        let a = snapshot_dir("/proj/User.php").unwrap();
        let b = snapshot_dir("/proj/sub/User.php").unwrap();
        assert_eq!(a, snapshot_dir("/proj/User.php").unwrap());
        assert_ne!(a, b);
        assert!(a.file_name().unwrap().to_string_lossy().starts_with("User.php-"));
    }
}
