//! Git 整合：spawn git CLI（分支、狀態、行級 diff、commit、遠端操作、歷史、blame）。

use serde::Serialize;
use std::process::Command;

fn git(dir: &str, args: &[&str]) -> Result<String, String> {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        // 憑證走系統 credential helper / ssh-agent；缺憑證直接失敗而非掛在互動提示
        .env("GIT_TERMINAL_PROMPT", "0")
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
            // 保留 porcelain XY 兩碼原樣（X=index、Y=worktree），前端據此分組
            status: l[..2].to_string(),
            path: l[3..].to_string(),
        })
        .collect())
}

#[tauri::command]
pub fn git_stage(root: String, path: String) -> Result<(), String> {
    git(&root, &["add", "--", &path]).map(|_| ())
}

#[tauri::command]
pub fn git_unstage(root: String, path: String) -> Result<(), String> {
    git(&root, &["reset", "-q", "HEAD", "--", &path]).map(|_| ())
}

/// 單檔 unified diff 全文（面板 diff 檢視用）。
/// `staged` 看 index 對 HEAD；否則看 worktree 對 index。
/// untracked 檔 `git diff` 無輸出，退回 no-index 對 /dev/null（整檔算新增）。
#[tauri::command]
pub fn git_diff_unified(root: String, path: String, staged: bool) -> Result<String, String> {
    let out = if staged {
        git(&root, &["diff", "--cached", "--no-color", "--", &path])?
    } else {
        git(&root, &["diff", "--no-color", "--", &path])?
    };
    if !out.is_empty() || staged {
        return Ok(out);
    }
    // 只有 untracked 檔才退回 no-index（已追蹤但無差異的檔就是空 diff）
    if !git(&root, &["ls-files", "--", &path])?.trim().is_empty() {
        return Ok(out);
    }
    let abs = std::path::Path::new(&root).join(&path);
    let out = Command::new("git")
        .arg("-C")
        .arg(&root)
        .args(["diff", "--no-color", "--no-index", "--", "/dev/null"])
        .arg(&abs)
        .output()
        .map_err(|e| e.to_string())?;
    // --no-index 有差異時 exit code 是 1，不算錯誤
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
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

/// commit 已 stage 的變更（stage 與否由面板逐檔控制）；amend 修正上一個 commit。
#[tauri::command]
pub fn git_commit(root: String, message: String, amend: bool) -> Result<String, String> {
    if message.trim().is_empty() {
        return Err("commit 訊息不可為空".into());
    }
    let mut args = vec!["commit", "-m", &message];
    if amend {
        args.push("--amend");
    }
    git(&root, &args).map(|s| s.trim().to_string())
}

/// 上一個 commit 的完整訊息（amend 勾選時預填輸入框）。
#[tauri::command]
pub fn git_last_commit_message(root: String) -> Result<String, String> {
    git(&root, &["log", "-1", "--format=%B"]).map(|s| s.trim().to_string())
}

/// 對 index 套 patch：單一 hunk 的暫存（reverse=false）/取消暫存（reverse=true）。
/// patch 由前端從 unified diff 切出（檔頭 + 單一 @@ 區塊），從 stdin 餵入。
#[tauri::command]
pub fn git_apply_cached(root: String, patch: String, reverse: bool) -> Result<(), String> {
    use std::io::Write;
    use std::process::Stdio;
    let mut args = vec!["-C", &root, "apply", "--cached", "--whitespace=nowarn"];
    if reverse {
        args.push("--reverse");
    }
    args.push("-");
    let mut child = Command::new("git")
        .args(&args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| e.to_string())?;
    child
        .stdin
        .take()
        .expect("stdin piped")
        .write_all(patch.as_bytes())
        .map_err(|e| e.to_string())?; // take 出的 stdin 離開作用域即關閉
    let out = child.wait_with_output().map_err(|e| e.to_string())?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(())
}

#[derive(Serialize, Debug)]
pub struct BranchInfo {
    pub name: String,
    pub current: bool,
}

#[tauri::command]
pub fn git_branches(root: String) -> Result<Vec<BranchInfo>, String> {
    let current = git_branch(root.clone())?;
    let out = git(&root, &["for-each-ref", "refs/heads", "--format=%(refname:short)"])?;
    Ok(out
        .lines()
        .filter(|l| !l.is_empty())
        .map(|l| BranchInfo { name: l.to_string(), current: l == current })
        .collect())
}

/// 切換分支；create 為 true 時建新分支再切過去。
#[tauri::command]
pub fn git_checkout(root: String, branch: String, create: bool) -> Result<(), String> {
    if create {
        git(&root, &["checkout", "-b", &branch]).map(|_| ())
    } else {
        git(&root, &["checkout", &branch]).map(|_| ())
    }
}

/// 目前分支對 upstream 的 ahead/behind；沒有 upstream 回 None。
#[tauri::command]
pub fn git_ahead_behind(root: String) -> Result<Option<(u32, u32)>, String> {
    let Ok(out) = git(&root, &["rev-list", "--left-right", "--count", "HEAD...@{upstream}"]) else {
        return Ok(None); // 無 upstream
    };
    let mut it = out.split_whitespace();
    let ahead = it.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    let behind = it.next().and_then(|s| s.parse().ok()).unwrap_or(0);
    Ok(Some((ahead, behind)))
}

#[tauri::command]
pub fn git_pull(root: String) -> Result<String, String> {
    git(&root, &["pull"]).map(|s| s.trim().to_string())
}

/// push；沒有 upstream 時自動 `push -u origin <branch>`。
#[tauri::command]
pub fn git_push(root: String) -> Result<String, String> {
    match git(&root, &["push"]) {
        Ok(s) => Ok(s.trim().to_string()),
        Err(e) if e.contains("no upstream") || e.contains("--set-upstream") => {
            let branch = git_branch(root.clone())?;
            git(&root, &["push", "-u", "origin", &branch]).map(|s| s.trim().to_string())
        }
        Err(e) => Err(e),
    }
}

#[tauri::command]
pub fn git_fetch(root: String) -> Result<(), String> {
    git(&root, &["fetch", "--prune"]).map(|_| ())
}

#[derive(Serialize, Debug)]
pub struct LogEntry {
    pub hash: String,
    pub date: String,
    pub author: String,
    pub subject: String,
}

/// 單檔提交歷史（--follow 跨改名），最多 200 筆。
#[tauri::command]
pub fn git_log_file(root: String, path: String) -> Result<Vec<LogEntry>, String> {
    let out = git(&root, &[
        "log", "--follow", "-200", "--date=short",
        "--pretty=format:%h%x09%ad%x09%an%x09%s", "--", &path,
    ])?;
    Ok(out
        .lines()
        .filter_map(|l| {
            let mut f = l.splitn(4, '\t');
            Some(LogEntry {
                hash: f.next()?.to_string(),
                date: f.next()?.to_string(),
                author: f.next()?.to_string(),
                subject: f.next().unwrap_or("").to_string(),
            })
        })
        .collect())
}

/// 某次 commit 對單檔的 unified diff（檔案歷史點開用）。
#[tauri::command]
pub fn git_show_commit_file(root: String, hash: String, path: String) -> Result<String, String> {
    git(&root, &["show", "--no-color", "--format=%h %ad %an%n%s%n", "--date=short", &hash, "--", &path])
}

/// 全 repo 提交歷史（Git 面板「Commit 歷史」用），最多 300 筆。
#[tauri::command]
pub fn git_log_repo(root: String) -> Result<Vec<LogEntry>, String> {
    let out = git(&root, &[
        "log", "-300", "--date=short",
        "--pretty=format:%h%x09%ad%x09%an%x09%s",
    ])?;
    Ok(out
        .lines()
        .filter_map(|l| {
            let mut f = l.splitn(4, '\t');
            Some(LogEntry {
                hash: f.next()?.to_string(),
                date: f.next()?.to_string(),
                author: f.next()?.to_string(),
                subject: f.next().unwrap_or("").to_string(),
            })
        })
        .collect())
}

#[derive(Serialize, Debug)]
pub struct GraphRow {
    pub graph: String,   // 該列的分支軌道字元（* | \ / _ 等）
    pub hash: String,    // 空字串＝純連接線列（不可點）
    pub refs: String,    // 分支/標籤裝飾（%d，如 "(HEAD -> main, tag: v1)"）
    pub author: String,
    pub date: String,
    pub subject: String,
}

/// 全 repo（含所有分支）圖形化提交歷史，最多 300 筆。
/// `--graph` 在每列前輸出分支軌道；用 NUL 分隔軌道字元與 commit 中繼資料，
/// 沒有 NUL 的列就是純連接線（合併/分岔）。
#[tauri::command]
pub fn git_log_graph(root: String) -> Result<Vec<GraphRow>, String> {
    let out = git(&root, &[
        "log", "--graph", "--all", "-300", "--date=short",
        "--pretty=format:%x00%h%x1f%d%x1f%an%x1f%ad%x1f%s",
    ])?;
    Ok(out
        .lines()
        .map(|line| match line.split_once('\0') {
            Some((graph, meta)) => {
                let mut f = meta.split('\u{1f}');
                GraphRow {
                    graph: graph.trim_end().to_string(),
                    hash: f.next().unwrap_or("").to_string(),
                    refs: f.next().unwrap_or("").trim().to_string(),
                    author: f.next().unwrap_or("").to_string(),
                    date: f.next().unwrap_or("").to_string(),
                    subject: f.next().unwrap_or("").to_string(),
                }
            }
            None => GraphRow {
                graph: line.trim_end().to_string(),
                hash: String::new(),
                refs: String::new(),
                author: String::new(),
                date: String::new(),
                subject: String::new(),
            },
        })
        .collect())
}

/// 某次 commit 的完整 diff（含變更檔案統計）。
#[tauri::command]
pub fn git_show_commit(root: String, hash: String) -> Result<String, String> {
    git(&root, &[
        "show", "--no-color", "--stat", "--patch",
        "--format=%h %ad %an%n%s%n", "--date=short", &hash,
    ])
}

/// 任意兩個檔案的 unified diff（`--no-index`，不需在 repo 內；有差異時 exit 1 不算錯）。
#[tauri::command]
pub fn git_diff_files(a: String, b: String) -> Result<String, String> {
    let out = Command::new("git")
        .args(["diff", "--no-color", "--no-index", "--"])
        .arg(&a)
        .arg(&b)
        .output()
        .map_err(|e| e.to_string())?;
    // exit 0=相同、1=有差異；其餘才是錯誤
    if !out.status.success() && out.status.code() != Some(1) {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(String::from_utf8_lossy(&out.stdout).into_owned())
}

/// 整檔 blame（工作區內容）。
#[tauri::command]
pub fn git_blame(root: String, path: String) -> Result<String, String> {
    git(&root, &["blame", "--date=short", "--", &path])
}

#[derive(Serialize, Debug)]
pub struct StashEntry {
    pub index: u32,
    pub date: String, // 相對時間（2 hours ago）
    pub message: String,
}

#[tauri::command]
pub fn git_stash_list(root: String) -> Result<Vec<StashEntry>, String> {
    let out = git(&root, &["stash", "list", "--format=%gd%x09%cr%x09%gs"])?;
    Ok(out
        .lines()
        .filter_map(|l| {
            let mut f = l.splitn(3, '\t');
            let index = f.next()?
                .trim_start_matches("stash@{")
                .trim_end_matches('}')
                .parse()
                .ok()?;
            Some(StashEntry {
                index,
                date: f.next()?.to_string(),
                message: f.next().unwrap_or("").to_string(),
            })
        })
        .collect())
}

/// stash 目前全部變更（含 untracked，-u）。
#[tauri::command]
pub fn git_stash_push(root: String, message: Option<String>) -> Result<String, String> {
    let mut args = vec!["stash", "push", "-u"];
    let msg = message.filter(|m| !m.trim().is_empty());
    if let Some(m) = &msg {
        args.extend(["-m", m]);
    }
    git(&root, &args).map(|s| s.trim().to_string())
}

/// 套用 stash；pop 為 true 時套用後刪除該筆。
#[tauri::command]
pub fn git_stash_apply(root: String, index: u32, pop: bool) -> Result<String, String> {
    let sref = format!("stash@{{{index}}}");
    let cmd = if pop { "pop" } else { "apply" };
    git(&root, &["stash", cmd, &sref]).map(|s| s.trim().to_string())
}

#[tauri::command]
pub fn git_stash_drop(root: String, index: u32) -> Result<(), String> {
    git(&root, &["stash", "drop", &format!("stash@{{{index}}}")]).map(|_| ())
}

/// 單筆 stash 的 unified diff（含 untracked 檔）。
#[tauri::command]
pub fn git_stash_show(root: String, index: u32) -> Result<String, String> {
    let sref = format!("stash@{{{index}}}");
    // --include-untracked 需要較新 git；失敗退回不含 untracked 的版本
    git(&root, &["stash", "show", "-p", "--no-color", "--include-untracked", &sref])
        .or_else(|_| git(&root, &["stash", "show", "-p", "--no-color", &sref]))
}

/// 單一 hunk 的還原資訊：gutter 標記位置（與 DiffHunk 同語意）+ HEAD 側原文。
#[derive(Serialize, Debug, PartialEq)]
pub struct HunkDetail {
    pub kind: String, // added | modified | deleted
    pub start: u32,   // 0-based 標記起點（同 parse_hunks 的 start）
    pub count: u32,   // 標記行數（deleted 恆為 1）
    pub old_text: String, // HEAD 側內容（added 為空字串）
}

/// 單檔對 HEAD 的 hunk 明細（gutter「還原變更區塊」用）。
/// 磁碟內容對 HEAD，編輯器未存檔的變更不計——前端要先確認分頁不是 dirty。
#[tauri::command]
pub fn git_hunk_details(path: String) -> Result<Vec<HunkDetail>, String> {
    let dir = std::path::Path::new(&path)
        .parent()
        .ok_or("路徑沒有上層目錄")?
        .to_string_lossy()
        .into_owned();
    let out = git(&dir, &["diff", "--unified=0", "--no-color", "--", &path])?;
    let mut details = Vec::new();
    let mut lines = out.lines().peekable();
    while let Some(line) = lines.next() {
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
        // 標記位置語意與 parse_hunks 一致，前端才能用 gutter 行號對回同一個 hunk
        let (kind, start, count) = if old_count == 0 {
            ("added", new_start.saturating_sub(1), new_count)
        } else if new_count == 0 {
            ("deleted", new_start, 1)
        } else {
            ("modified", new_start.saturating_sub(1), new_count)
        };
        // unified=0：標頭後接連續的 -/+ 內容行（「\ No newline」註記跳過）
        let mut old_lines = Vec::new();
        while let Some(next) = lines.peek() {
            if next.starts_with('-') && !next.starts_with("---") {
                old_lines.push(lines.next().unwrap()[1..].to_string());
            } else if next.starts_with('+') || next.starts_with('\\') {
                lines.next();
            } else {
                break;
            }
        }
        details.push(HunkDetail {
            kind: kind.into(),
            start,
            count,
            old_text: old_lines.join("\n"),
        });
    }
    Ok(details)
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

// ── Tag / Cherry-pick ───────────────────────────────
#[derive(Serialize, Debug)]
pub struct TagEntry {
    pub name: String,
    pub subject: String, // annotated tag 的訊息首行；lightweight tag 為所指 commit 的 subject
}

/// 拒絕 `-` 開頭（防當成 git 旗標）與空白/控制字元（ref 名稱不允許）。
fn valid_ref_name(name: &str) -> bool {
    !name.is_empty()
        && !name.starts_with('-')
        && !name.chars().any(|c| c.is_whitespace() || c.is_control() || c == '~' || c == '^' || c == ':')
}

/// 全 repo 標籤清單（依建立時間新到舊）。
#[tauri::command]
pub fn git_tags(root: String) -> Result<Vec<TagEntry>, String> {
    let out = git(&root, &[
        "tag", "--sort=-creatordate",
        "--format=%(refname:short)%09%(contents:subject)",
    ])?;
    Ok(out
        .lines()
        .filter_map(|l| {
            let mut f = l.splitn(2, '\t');
            let name = f.next()?.to_string();
            if name.is_empty() {
                return None;
            }
            Some(TagEntry { name, subject: f.next().unwrap_or("").to_string() })
        })
        .collect())
}

/// 建立標籤：有訊息則建 annotated（-a -m），否則建 lightweight；target 空則指向 HEAD。
#[tauri::command]
pub fn git_tag_create(
    root: String,
    name: String,
    message: Option<String>,
    target: Option<String>,
) -> Result<(), String> {
    if !valid_ref_name(&name) {
        return Err("標籤名稱不合法".into());
    }
    let target = target.filter(|t| !t.trim().is_empty());
    if let Some(t) = &target {
        if t.starts_with('-') {
            return Err("目標 commit 不合法".into());
        }
    }
    let msg = message.filter(|m| !m.trim().is_empty());
    let mut args: Vec<&str> = vec!["tag"];
    if let Some(m) = &msg {
        args.extend(["-a", &name, "-m", m]);
    } else {
        args.push(&name);
    }
    if let Some(t) = &target {
        args.push(t);
    }
    git(&root, &args).map(|_| ())
}

/// 刪除標籤。
#[tauri::command]
pub fn git_tag_delete(root: String, name: String) -> Result<(), String> {
    if !valid_ref_name(&name) {
        return Err("標籤名稱不合法".into());
    }
    git(&root, &["tag", "-d", &name]).map(|_| ())
}

/// Cherry-pick 指定 commit；衝突時 git 回非零，錯誤訊息帶回前端提示手動處理。
#[tauri::command]
pub fn git_cherry_pick(root: String, hash: String) -> Result<String, String> {
    if hash.is_empty() || hash.starts_with('-') {
        return Err("commit hash 不合法".into());
    }
    git(&root, &["cherry-pick", &hash]).map(|s| s.trim().to_string())
}

fn valid_commit(hash: &str) -> bool {
    !hash.is_empty()
        && !hash.starts_with('-')
        && !hash.chars().any(|c| c.is_whitespace() || c.is_control() || c == ':')
}

/// 合併分支到目前分支。衝突（exit 非零但 MERGE_HEAD 存在）視為成功回傳訊息，
/// 讓前端進解衝突流程；真正失敗才回 Err。
#[tauri::command]
pub fn git_merge(root: String, branch: String, no_ff: bool) -> Result<String, String> {
    if !valid_ref_name(&branch) {
        return Err("分支名稱不合法".into());
    }
    let mut args: Vec<&str> = vec!["merge", "--no-edit"];
    if no_ff {
        args.push("--no-ff");
    }
    args.push("--");
    args.push(&branch);
    let out = Command::new("git")
        .arg("-C")
        .arg(&root)
        .args(&args)
        .env("GIT_TERMINAL_PROMPT", "0")
        .output()
        .map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&out.stdout).into_owned();
    if out.status.success() {
        return Ok(stdout.trim().to_string());
    }
    let stderr = String::from_utf8_lossy(&out.stderr).into_owned();
    // MERGE_HEAD 在 = 進入衝突待解，不算錯誤
    if git(&root, &["rev-parse", "-q", "--verify", "MERGE_HEAD"]).is_ok() {
        Ok(format!("{stdout}{stderr}").trim().to_string())
    } else {
        Err(stderr.trim().to_string())
    }
}

/// 中止進行中的合併（git merge --abort）。
#[tauri::command]
pub fn git_merge_abort(root: String) -> Result<(), String> {
    git(&root, &["merge", "--abort"]).map(|_| ())
}

/// 是否正在合併中（MERGE_HEAD 存在）。
#[tauri::command]
pub fn git_merge_in_progress(root: String) -> Result<bool, String> {
    Ok(git(&root, &["rev-parse", "-q", "--verify", "MERGE_HEAD"]).is_ok())
}

/// Reset 目前分支到指定 commit：mode 為 soft/mixed/hard。
#[tauri::command]
pub fn git_reset(root: String, hash: String, mode: String) -> Result<(), String> {
    if !valid_commit(&hash) {
        return Err("commit hash 不合法".into());
    }
    let flag = match mode.as_str() {
        "soft" => "--soft",
        "mixed" => "--mixed",
        "hard" => "--hard",
        _ => return Err("未知的 reset 模式".into()),
    };
    git(&root, &["reset", flag, &hash]).map(|_| ())
}

/// Revert 指定 commit（產生反向 commit）；no_commit 為 true 則只改工作區不 commit。
#[tauri::command]
pub fn git_revert(root: String, hash: String, no_commit: bool) -> Result<String, String> {
    if !valid_commit(&hash) {
        return Err("commit hash 不合法".into());
    }
    let mut args: Vec<&str> = vec!["revert"];
    if no_commit {
        args.push("--no-commit");
    } else {
        args.push("--no-edit");
    }
    args.push("--");
    args.push(&hash);
    git(&root, &args).map(|s| s.trim().to_string())
}

/// 刪除分支（force 用 -D 強制刪未合併分支）。
#[tauri::command]
pub fn git_branch_delete(root: String, name: String, force: bool) -> Result<(), String> {
    if !valid_ref_name(&name) {
        return Err("分支名稱不合法".into());
    }
    let flag = if force { "-D" } else { "-d" };
    git(&root, &["branch", flag, &name]).map(|_| ())
}

/// 分支改名（branch -m old new）。
#[tauri::command]
pub fn git_branch_rename(root: String, old_name: String, new_name: String) -> Result<(), String> {
    if !valid_ref_name(&old_name) || !valid_ref_name(&new_name) {
        return Err("分支名稱不合法".into());
    }
    git(&root, &["branch", "-m", &old_name, &new_name]).map(|_| ())
}

/// 捨棄單一檔案的變更：把 index 與工作區還原回 HEAD（git checkout HEAD -- path）。
#[tauri::command]
pub fn git_restore(root: String, path: String) -> Result<(), String> {
    if path.is_empty() || path.starts_with('-') {
        return Err("路徑不合法".into());
    }
    git(&root, &["checkout", "HEAD", "--", &path]).map(|_| ())
}

/// 把一條 pattern 附加到專案根 .gitignore（去重，缺檔則建立）。
#[tauri::command]
pub fn git_add_to_gitignore(root: String, pattern: String) -> Result<(), String> {
    let pattern = pattern.trim();
    if pattern.is_empty() || pattern.contains('\n') {
        return Err("pattern 不合法".into());
    }
    let file = std::path::Path::new(&root).join(".gitignore");
    let existing = std::fs::read_to_string(&file).unwrap_or_default();
    if existing.lines().any(|l| l.trim() == pattern) {
        return Ok(()); // 已存在
    }
    let mut content = existing;
    if !content.is_empty() && !content.ends_with('\n') {
        content.push('\n');
    }
    content.push_str(pattern);
    content.push('\n');
    std::fs::write(&file, content).map_err(|e| e.to_string())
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
    fn merge_branch_rename_restore_and_gitignore() {
        let dir = std::env::temp_dir().join(format!("git-merge-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();
        for args in [
            vec!["init", "-q", "-b", "main"],
            vec!["config", "user.email", "t@t"],
            vec!["config", "user.name", "t"],
        ] {
            git(&root, &args).unwrap();
        }
        let file = dir.join("f.txt");
        std::fs::write(&file, "base\n").unwrap();
        git(&root, &["add", "-A"]).unwrap();
        git(&root, &["commit", "-qm", "init"]).unwrap();

        // 在 feature 分支加一行、合回 main（無衝突快進）
        git(&root, &["checkout", "-q", "-b", "feature"]).unwrap();
        std::fs::write(&file, "base\nfeature\n").unwrap();
        git(&root, &["commit", "-qam", "feat"]).unwrap();
        git(&root, &["checkout", "-q", "main"]).unwrap();
        git_merge(root.clone(), "feature".into(), false).unwrap();
        assert!(std::fs::read_to_string(&file).unwrap().contains("feature"));
        assert!(!git_merge_in_progress(root.clone()).unwrap());

        // 分支改名 + 刪除
        git_branch_rename(root.clone(), "feature".into(), "feat2".into()).unwrap();
        git_branch_delete(root.clone(), "feat2".into(), true).unwrap();
        let branches = git_branches(root.clone()).unwrap();
        assert!(branches.iter().all(|b| b.name != "feature" && b.name != "feat2"));

        // 捨棄檔案變更：改壞再 restore 回 HEAD
        std::fs::write(&file, "garbage\n").unwrap();
        git_restore(root.clone(), "f.txt".into()).unwrap();
        assert!(std::fs::read_to_string(&file).unwrap().contains("feature"));

        // .gitignore 去重
        git_add_to_gitignore(root.clone(), "*.log".into()).unwrap();
        git_add_to_gitignore(root.clone(), "*.log".into()).unwrap();
        let ignore = std::fs::read_to_string(dir.join(".gitignore")).unwrap();
        assert_eq!(ignore.matches("*.log").count(), 1, "{ignore}");

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn hunk_details_end_to_end() {
        let dir = std::env::temp_dir().join(format!("git-hunk-test-{}", std::process::id()));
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
        std::fs::write(&file, "a\nb\nc\nd\n").unwrap();
        git(&root, &["add", "-A"]).unwrap();
        git(&root, &["commit", "-qm", "init"]).unwrap();
        // b→B（modified）、刪掉 c（deleted）、尾端加 e（added）
        std::fs::write(&file, "a\nB\nd\ne\n").unwrap();
        let details = git_hunk_details(file.to_string_lossy().into_owned()).unwrap();
        std::fs::remove_dir_all(&dir).ok();
        assert_eq!(details.len(), 2, "{details:?}"); // b→B 與刪 c 相鄰，unified=0 合成一個 hunk
        assert_eq!(details[0].kind, "modified");
        assert_eq!(details[0].start, 1);
        assert_eq!(details[0].old_text, "b\nc");
        assert_eq!(details[1], HunkDetail {
            kind: "added".into(), start: 3, count: 1, old_text: String::new(),
        });
    }

    #[test]
    fn diff_files_no_index_works_outside_repo() {
        let dir = std::env::temp_dir().join(format!("git-noindex-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let a = dir.join("a.txt");
        let b = dir.join("b.txt");
        std::fs::write(&a, "x\n").unwrap();
        std::fs::write(&b, "y\n").unwrap();
        let out = git_diff_files(
            a.to_string_lossy().into_owned(),
            b.to_string_lossy().into_owned(),
        )
        .unwrap();
        std::fs::remove_dir_all(&dir).ok();
        assert!(out.contains("-x") && out.contains("+y"), "{out}");
        // 相同內容 → 空輸出
        assert_eq!(
            git_diff_files("/etc/hosts".into(), "/etc/hosts".into()).unwrap(),
            ""
        );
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
    fn stage_unstage_unified_diff_and_staged_only_commit() {
        let dir = std::env::temp_dir().join(format!("git-panel-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();
        for args in [
            vec!["init", "-q"],
            vec!["config", "user.email", "t@t"],
            vec!["config", "user.name", "t"],
        ] {
            git(&root, &args).unwrap();
        }
        std::fs::write(dir.join("f.txt"), "a\nb\nc\n").unwrap();
        git(&root, &["add", "-A"]).unwrap();
        git(&root, &["commit", "-qm", "init"]).unwrap();

        // 修改已追蹤檔 + 建 untracked 檔
        std::fs::write(dir.join("f.txt"), "a\nB\nc\n").unwrap();
        std::fs::write(dir.join("new.txt"), "hello\n").unwrap();

        // worktree diff 看得到修改
        let diff = git_diff_unified(root.clone(), "f.txt".into(), false).unwrap();
        assert!(diff.contains("-b") && diff.contains("+B"), "{diff}");
        // untracked 檔退回 no-index，整檔算新增
        let diff = git_diff_unified(root.clone(), "new.txt".into(), false).unwrap();
        assert!(diff.contains("+hello"), "{diff}");

        // stage f.txt 後：staged diff 有內容、worktree diff 變空
        git_stage(root.clone(), "f.txt".into()).unwrap();
        let staged = git_diff_unified(root.clone(), "f.txt".into(), true).unwrap();
        assert!(staged.contains("+B"), "{staged}");
        assert!(git_diff_unified(root.clone(), "f.txt".into(), false).unwrap().is_empty());
        let entries = git_status(root.clone()).unwrap();
        assert!(entries.iter().any(|e| e.path == "f.txt" && e.status == "M "), "{entries:?}");

        // unstage 還原，再 stage 後 commit 只收 staged（new.txt 留下）
        git_unstage(root.clone(), "f.txt".into()).unwrap();
        let entries = git_status(root.clone()).unwrap();
        assert!(entries.iter().any(|e| e.path == "f.txt" && e.status == " M"), "{entries:?}");
        git_stage(root.clone(), "f.txt".into()).unwrap();
        git_commit(root.clone(), "staged only".into(), false).unwrap();
        let entries = git_status(root.clone()).unwrap();
        assert_eq!(entries.len(), 1, "{entries:?}");
        assert!(entries[0].path == "new.txt" && entries[0].status == "??", "{entries:?}");

        // amend：改訊息不新增 commit；last_commit_message 讀得到
        assert_eq!(git_last_commit_message(root.clone()).unwrap(), "staged only");
        git_commit(root.clone(), "staged only (amended)".into(), true).unwrap();
        assert_eq!(git_last_commit_message(root.clone()).unwrap(), "staged only (amended)");
        let count = git(&root, &["rev-list", "--count", "HEAD"]).unwrap();
        assert_eq!(count.trim(), "2", "amend 不應新增 commit");

        // 逐 hunk 暫存：改檔案第一行，用 unified diff 當 patch 餵 git_apply_cached
        std::fs::write(dir.join("f.txt"), "CHANGED\nB\n").unwrap();
        let patch = git_diff_unified(root.clone(), "f.txt".into(), false).unwrap();
        git_apply_cached(root.clone(), patch, false).unwrap();
        let staged = git_diff_unified(root.clone(), "f.txt".into(), true).unwrap();
        assert!(staged.contains("+CHANGED"), "{staged}");
        // reverse 取消暫存
        let patch2 = git_diff_unified(root.clone(), "f.txt".into(), true).unwrap();
        git_apply_cached(root.clone(), patch2, true).unwrap();
        assert!(git_diff_unified(root.clone(), "f.txt".into(), true).unwrap().is_empty());

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn branches_checkout_log_and_blame() {
        let dir = std::env::temp_dir().join(format!("git-br-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();
        for args in [
            vec!["init", "-q", "-b", "main"],
            vec!["config", "user.email", "t@t"],
            vec!["config", "user.name", "tester"],
        ] {
            git(&root, &args).unwrap();
        }
        std::fs::write(dir.join("f.txt"), "one\n").unwrap();
        git(&root, &["add", "-A"]).unwrap();
        git(&root, &["commit", "-qm", "first"]).unwrap();

        // 建分支並切換
        git_checkout(root.clone(), "feature".into(), true).unwrap();
        let branches = git_branches(root.clone()).unwrap();
        assert_eq!(branches.len(), 2, "{branches:?}");
        assert!(branches.iter().any(|b| b.name == "feature" && b.current));
        git_checkout(root.clone(), "main".into(), false).unwrap();
        assert_eq!(git_branch(root.clone()).unwrap(), "main");

        // 第二個 commit 後看單檔歷史與該次 diff
        std::fs::write(dir.join("f.txt"), "one\ntwo\n").unwrap();
        git(&root, &["add", "-A"]).unwrap();
        git(&root, &["commit", "-qm", "second"]).unwrap();
        let log = git_log_file(root.clone(), "f.txt".into()).unwrap();
        assert_eq!(log.len(), 2, "{log:?}");
        assert_eq!(log[0].subject, "second");
        assert_eq!(log[0].author, "tester");
        let show = git_show_commit_file(root.clone(), log[0].hash.clone(), "f.txt".into()).unwrap();
        assert!(show.contains("+two"), "{show}");

        // blame 每行都有作者
        let blame = git_blame(root.clone(), "f.txt".into()).unwrap();
        assert_eq!(blame.lines().count(), 2, "{blame}");
        assert!(blame.contains("tester"));

        // 本地 repo 無 upstream：ahead_behind 回 None
        assert_eq!(git_ahead_behind(root.clone()).unwrap(), None);

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn stash_push_list_show_pop_roundtrip() {
        let dir = std::env::temp_dir().join(format!("git-stash-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();
        for args in [
            vec!["init", "-q", "-b", "main"],
            vec!["config", "user.email", "t@t"],
            vec!["config", "user.name", "t"],
        ] {
            git(&root, &args).unwrap();
        }
        std::fs::write(dir.join("f.txt"), "a\n").unwrap();
        git(&root, &["add", "-A"]).unwrap();
        git(&root, &["commit", "-qm", "init"]).unwrap();

        // 修改已追蹤檔 + untracked 檔 → stash 後 working tree 應乾淨
        std::fs::write(dir.join("f.txt"), "a\nb\n").unwrap();
        std::fs::write(dir.join("new.txt"), "x\n").unwrap();
        git_stash_push(root.clone(), Some("wip 測試".into())).unwrap();
        assert!(git_status(root.clone()).unwrap().is_empty());

        let list = git_stash_list(root.clone()).unwrap();
        assert_eq!(list.len(), 1, "{list:?}");
        assert_eq!(list[0].index, 0);
        assert!(list[0].message.contains("wip 測試"), "{list:?}");

        let diff = git_stash_show(root.clone(), 0).unwrap();
        assert!(diff.contains("+b"), "{diff}");

        // pop 還原變更並清掉該筆
        git_stash_apply(root.clone(), 0, true).unwrap();
        let entries = git_status(root.clone()).unwrap();
        assert_eq!(entries.len(), 2, "{entries:?}");
        assert!(git_stash_list(root.clone()).unwrap().is_empty());

        // 再 stash 一次改用 drop 丟棄
        git_stash_push(root.clone(), None).unwrap();
        git_stash_drop(root.clone(), 0).unwrap();
        assert!(git_stash_list(root.clone()).unwrap().is_empty());

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn tag_create_list_delete_and_cherry_pick() {
        let dir = std::env::temp_dir().join(format!("git-tag-test-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let root = dir.to_string_lossy().into_owned();
        for args in [
            vec!["init", "-q", "-b", "main"],
            vec!["config", "user.email", "t@t"],
            vec!["config", "user.name", "t"],
        ] {
            git(&root, &args).unwrap();
        }
        std::fs::write(dir.join("f.txt"), "a\n").unwrap();
        git(&root, &["add", "-A"]).unwrap();
        git(&root, &["commit", "-qm", "init"]).unwrap();

        // annotated + lightweight tag
        git_tag_create(root.clone(), "v1.0".into(), Some("首發".into()), None).unwrap();
        git_tag_create(root.clone(), "nightly".into(), None, None).unwrap();
        let tags = git_tags(root.clone()).unwrap();
        assert_eq!(tags.len(), 2, "{tags:?}");
        let v1 = tags.iter().find(|t| t.name == "v1.0").unwrap();
        assert_eq!(v1.subject, "首發");

        // 非法名稱與旗標走私一律拒
        assert!(git_tag_create(root.clone(), "-x".into(), None, None).is_err());
        assert!(git_tag_create(root.clone(), "bad name".into(), None, None).is_err());

        git_tag_delete(root.clone(), "nightly".into()).unwrap();
        assert_eq!(git_tags(root.clone()).unwrap().len(), 1);

        // 在分支上做一個 commit，cherry-pick 回 main
        git_checkout(root.clone(), "feature".into(), true).unwrap();
        std::fs::write(dir.join("g.txt"), "x\n").unwrap();
        git(&root, &["add", "-A"]).unwrap();
        git(&root, &["commit", "-qm", "add g"]).unwrap();
        let hash = git(&root, &["rev-parse", "HEAD"]).unwrap().trim().to_string();
        git_checkout(root.clone(), "main".into(), false).unwrap();
        assert!(!dir.join("g.txt").exists());
        git_cherry_pick(root.clone(), hash).unwrap();
        assert!(dir.join("g.txt").exists());

        std::fs::remove_dir_all(&dir).ok();
    }

    #[test]
    fn branch_and_status_on_this_repo() {
        let root = env!("CARGO_MANIFEST_DIR").to_string();
        let branch = git_branch(root.clone()).expect("本 repo 應可取分支");
        assert!(!branch.is_empty());
        git_status(root).expect("status 應可執行");
    }
}
