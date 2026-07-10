use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use dashmap::DashMap;
use ignore::WalkBuilder;
use rayon::prelude::*;

use crate::parser::parse_symbols;
use crate::symbol::Symbol;

/// 全專案符號索引。以檔案為單位存放，支援平行建立與單檔增量更新。
#[derive(Default)]
pub struct Index {
    files: DashMap<PathBuf, Vec<Symbol>>,
}

#[derive(Debug)]
pub struct IndexStats {
    pub files: usize,
    pub symbols: usize,
    pub errors: usize,
    pub elapsed: Duration,
}

impl Index {
    pub fn new() -> Self {
        Self::default()
    }

    /// 掃描目錄下所有 .php 檔並平行建立索引。
    /// 不遵循 .gitignore（vendor/ 通常被 ignore，但必須納入索引）。
    pub fn index_dir(&self, root: &Path) -> IndexStats {
        let start = Instant::now();
        let paths: Vec<PathBuf> = WalkBuilder::new(root)
            .git_ignore(false)
            .git_global(false)
            .git_exclude(false)
            .hidden(true)
            .filter_entry(|entry| {
                let name = entry.file_name();
                name != "node_modules" && name != ".git"
            })
            .build()
            .filter_map(Result::ok)
            .filter(|e| e.file_type().is_some_and(|t| t.is_file()))
            .map(|e| e.into_path())
            .filter(|p| is_php(p))
            .collect();

        let errors = AtomicUsize::new(0);
        paths.par_iter().for_each(|path| {
            if self.index_file(path).is_err() {
                errors.fetch_add(1, Ordering::Relaxed);
            }
        });

        IndexStats {
            files: self.files.len(),
            symbols: self.symbol_count(),
            errors: errors.into_inner(),
            elapsed: start.elapsed(),
        }
    }

    /// 索引（或重新索引）單一檔案，回傳符號數。
    pub fn index_file(&self, path: &Path) -> anyhow::Result<usize> {
        let bytes = std::fs::read(path)?;
        let src = String::from_utf8_lossy(&bytes);
        let symbols = parse_symbols(&src);
        let count = symbols.len();
        self.files.insert(path.to_path_buf(), symbols);
        Ok(count)
    }

    pub fn remove_file(&self, path: &Path) -> bool {
        self.files.remove(path).is_some()
    }

    /// 以短名稱或 FQN 做不分大小寫的子字串搜尋。
    pub fn query(&self, needle: &str) -> Vec<(PathBuf, Symbol)> {
        let needle = needle.to_lowercase();
        let mut hits: Vec<(PathBuf, Symbol)> = self
            .files
            .iter()
            .flat_map(|entry| {
                let path = entry.key().clone();
                entry
                    .value()
                    .iter()
                    .filter(|s| {
                        s.name.to_lowercase().contains(&needle)
                            || s.fqn.to_lowercase().contains(&needle)
                    })
                    .cloned()
                    .map(|s| (path.clone(), s))
                    .collect::<Vec<_>>()
            })
            .collect();
        // 短名稱完全相符優先，其次依 FQN 排序，結果穩定可預期
        hits.sort_by(|(_, a), (_, b)| {
            let a_exact = a.name.to_lowercase() == needle;
            let b_exact = b.name.to_lowercase() == needle;
            b_exact.cmp(&a_exact).then_with(|| a.fqn.cmp(&b.fqn))
        });
        hits
    }

    pub fn file_count(&self) -> usize {
        self.files.len()
    }

    pub fn symbol_count(&self) -> usize {
        self.files.iter().map(|e| e.value().len()).sum()
    }
}

pub fn is_php(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("php"))
}
