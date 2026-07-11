//! Git 整合：spawn git CLI（分支、狀態、行級 diff、commit）。

use serde::Serialize;
use std::process::Command;

fn git(dir: &str, args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

#[tauri::command]
pub fn git_branch(root: String) -> Result<String, String> {
    git(&root, &["rev-parse", "--abbrev-ref", "HEAD"]).map(|s| s.trim().to_string())
}

#[derive(Serialize, Debug)]
pub struct StatusEntry {
    pub status: String, // porcelain XY
    pub path: String,
}

#[tauri::command]
pub fn git_status(root: String) -> Result<Vec<StatusEntry>, String> {
    let out = git(&root, &["status", "--porcelain"])?;
    Ok(out
        .lines()
        .filter(|l| l.len() > 3)
        .map(|l| StatusEntry {
            status: l[..2].trim().to_string(),
            path: l[3..].to_string(),
        })
        .collect())
}

#[derive(Serialize, Debug, PartialEq)]
pub struct DiffHunk {
    pub kind: String, // added | modified | deleted
    pub start: u32,   // 0-based，新檔行號
    pub count: u32,
}

/// 單檔對 HEAD 的行級變更（磁碟內容，未存檔的編輯不計）。
#[tauri::command]
pub fn git_diff_file(path: String) -> Result<Vec<DiffHunk>, String> {
    let dir = std::path::Path::new(&path)
        .parent()
        .ok_or("路徑沒有上層目錄")?
        .to_string_lossy()
        .into_owned();
    let out = git(&dir, &["diff", "--unified=0", "--no-color", "--", &path])?;
    Ok(parse_hunks(&out))
}

/// 簡易 commit：stage 全部再 commit。
#[tauri::command]
pub fn git_commit(root: String, message: String) -> Result<String, String> {
    if message.trim().is_empty() {
        return Err("commit 訊息不可為空".into());
    }
    git(&root, &["add", "-A"])?;
    git(&root, &["commit", "-m", &message]).map(|s| s.trim().to_string())
}

/// 解析 `@@ -a[,b] +c[,d] @@` hunk 標頭。
fn parse_hunks(diff: &str) -> Vec<DiffHunk> {
    let mut hunks = Vec::new();
    for line in diff.lines() {
        if !line.starts_with("@@") {
            continue;
        }
        let mut tokens = line.split(' ');
        let (Some(minus), Some(plus)) = (
            tokens.clone().find(|t| t.starts_with('-')),
            tokens.find(|t| t.starts_with('+')),
        ) else {
            continue;
        };
        let (_, old_count) = parse_range(&minus[1..]);
        let (new_start, new_count) = parse_range(&plus[1..]);
        let (kind, start, count) = if old_count == 0 {
            ("added", new_start.saturating_sub(1), new_count)
        } else if new_count == 0 {
            // +c,0 的 c 是刪除點前一行（1-based，0 = 檔頭），標在其下一行（0-based 即 c）
            ("deleted", new_start, 1)
        } else {
            ("modified", new_start.saturating_sub(1), new_count)
        };
        hunks.push(DiffHunk { kind: kind.into(), start, count });
    }
    hunks
}

/// "12,3" → (12,3)；"12" → (12,1)
fn parse_range(s: &str) -> (u32, u32) {
    match s.split_once(',') {
        Some((a, b)) => (a.parse().unwrap_or(0), b.parse().unwrap_or(0)),
        None => (s.parse().unwrap_or(0), 1),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_hunk_headers() {
        let diff = "\
--- a/f.php
+++ b/f.php
@@ -3,0 +4,2 @@ ctx
+new line
+new line
@@ -10,2 +12,2 @@
-old
+new
@@ -20,3 +21,0 @@
-gone
";
        let hunks = parse_hunks(diff);
        assert_eq!(hunks.len(), 3, "{hunks:?}");
        assert_eq!(hunks[0], DiffHunk { kind: "added".into(), start: 3, count: 2 });
        assert_eq!(hunks[1], DiffHunk { kind: "modified".into(), start: 11, count: 2 });
        assert_eq!(hunks[2].kind, "deleted");
    }

    #[test]
    fn diff_file_end_to_end() {
        let dir = std::env::temp_dir().join(format!("git-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();
        for args in [
            vec!["init", "-q"],
            vec!["config", "user.email", "t@t"],
            vec!["config", "user.name", "t"],
        ] {
            git(&root, &args).unwrap();
        }
        let file = dir.join("f.txt");
        std::fs::write(&file, "a\nb\nc\n").unwrap();
        git(&root, &["add", "-A"]).unwrap();
        git(&root, &["commit", "-qm", "init"]).unwrap();
        std::fs::write(&file, "a\nB\nc\nd\n").unwrap();
        let hunks = git_diff_file(file.to_string_lossy().into_owned()).unwrap();
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(hunks.len(), 2, "{hunks:?}");
        assert_eq!(hunks[0], DiffHunk { kind: "modified".into(), start: 1, count: 1 });
        assert_eq!(hunks[1], DiffHunk { kind: "added".into(), start: 3, count: 1 });
    }

    #[test]
    fn branch_and_status_on_this_repo() {
        let root = env!("CARGO_MANIFEST_DIR").to_string();
        let branch = git_branch(root.clone()).expect("本 repo 應可取分支");
        assert!(!branch.is_empty());
        git_status(root).expect("status 應可執行");
    }
}
