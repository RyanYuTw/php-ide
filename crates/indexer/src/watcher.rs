use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::mpsc;
use std::time::{Duration, Instant};

use notify::RecursiveMode;
use notify_debouncer_full::new_debouncer;

use crate::index::{is_php, Index};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum UpdateKind {
    Indexed,
    Removed,
}

/// 監控目錄下 PHP 檔案變動並增量更新索引。阻塞執行，每次更新呼叫 `on_change`。
pub fn watch(
    index: &Index,
    root: &Path,
    mut on_change: impl FnMut(&Path, UpdateKind, Duration),
) -> anyhow::Result<()> {
    let (tx, rx) = mpsc::channel();
    let mut debouncer = new_debouncer(Duration::from_millis(50), None, tx)?;
    debouncer.watch(root, RecursiveMode::Recursive)?;

    for result in rx {
        let events = match result {
            Ok(events) => events,
            Err(errors) => {
                for err in errors {
                    eprintln!("watch 錯誤：{err}");
                }
                continue;
            }
        };
        // 同批事件去重，避免同一檔案重複解析
        let paths: HashSet<PathBuf> = events
            .iter()
            .flat_map(|ev| ev.paths.iter().cloned())
            .filter(|p| is_php(p))
            .collect();
        for path in paths {
            let start = Instant::now();
            if path.exists() {
                if index.index_file(&path).is_ok() {
                    on_change(&path, UpdateKind::Indexed, start.elapsed());
                }
            } else if index.remove_file(&path) {
                on_change(&path, UpdateKind::Removed, start.elapsed());
            }
        }
    }
    Ok(())
}
