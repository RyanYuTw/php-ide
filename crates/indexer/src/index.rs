use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use dashmap::DashMap;
use ignore::WalkBuilder;
use rayon::prelude::*;

use crate::parser::parse_file;
use crate::symbol::{ClassInfo, FileData, Symbol, SymbolKind};

/// 全專案符號索引。以檔案為單位存放，支援平行建立與單檔增量更新。
#[derive(Default)]
pub struct Index {
    files: DashMap<PathBuf, FileData>,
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
        Ok(self.index_source(path, &src))
    }

    /// 以記憶體中的原始碼索引（編輯器未存檔的 overlay 內容）。
    pub fn index_source(&self, path: &Path, src: &str) -> usize {
        let data = parse_file(src);
        let count = data.symbols.len();
        self.files.insert(path.to_path_buf(), data);
        count
    }

    pub fn remove_file(&self, path: &Path) -> bool {
        self.files.remove(path).is_some()
    }

    /// 以短名稱或 FQN 做不分大小寫的子字串搜尋。
    pub fn query(&self, needle: &str) -> Vec<(PathBuf, Symbol)> {
        let needle = needle.to_lowercase();
        let mut hits = self.collect_matching(|s| {
            s.name.to_lowercase().contains(&needle) || s.fqn.to_lowercase().contains(&needle)
        });
        // 短名稱完全相符優先，其次依 FQN 排序，結果穩定可預期
        hits.sort_by(|(_, a), (_, b)| {
            let a_exact = a.name.to_lowercase() == needle;
            let b_exact = b.name.to_lowercase() == needle;
            b_exact.cmp(&a_exact).then_with(|| a.fqn.cmp(&b.fqn))
        });
        hits
    }

    /// FQN 精確比對（不分大小寫，PHP 類別/函式名不分大小寫）。
    pub fn find_by_fqn(&self, fqn: &str) -> Vec<(PathBuf, Symbol)> {
        let target = fqn.to_lowercase();
        self.collect_matching(|s| s.fqn.to_lowercase() == target)
    }

    /// 短名稱精確比對（不分大小寫）。
    pub fn find_by_name(&self, name: &str) -> Vec<(PathBuf, Symbol)> {
        let target = name.to_lowercase();
        self.collect_matching(|s| s.name.to_lowercase() == target)
    }

    /// 類別的繼承關係。
    pub fn class_info(&self, fqn: &str) -> Option<ClassInfo> {
        let target = fqn.to_lowercase();
        self.files.iter().find_map(|entry| {
            entry
                .value()
                .classes
                .iter()
                .find(|c| c.fqn.to_lowercase() == target)
                .cloned()
        })
    }

    /// 繼承鏈上的所有祖先 FQN（parents + traits + interfaces，BFS、防循環）。
    pub fn ancestors(&self, fqn: &str) -> Vec<String> {
        let mut seen = vec![fqn.to_lowercase()];
        let mut queue = vec![fqn.to_string()];
        let mut out = Vec::new();
        while let Some(current) = queue.pop() {
            let Some(info) = self.class_info(&current) else {
                continue;
            };
            for parent in info
                .parents
                .iter()
                .chain(info.traits.iter())
                .chain(info.interfaces.iter())
                .chain(info.mixins.iter())
            {
                let key = parent.to_lowercase();
                if seen.contains(&key) || seen.len() > 32 {
                    continue;
                }
                seen.push(key);
                out.push(parent.clone());
                queue.push(parent.clone());
            }
        }
        out
    }

    /// 繼承鏈往下的所有子型別 FQN（extends/implements/use trait 指向 `fqn` 的類別，遞移閉包）。
    pub fn subtypes(&self, fqn: &str) -> Vec<String> {
        let target = fqn.to_lowercase();
        // 先建「父 → 直接子」對照，再 BFS 展開
        let mut out: Vec<String> = Vec::new();
        let mut seen = vec![target.clone()];
        let mut queue = vec![target];
        while let Some(current) = queue.pop() {
            for entry in self.files.iter() {
                for info in &entry.value().classes {
                    let is_child = info
                        .parents
                        .iter()
                        .chain(info.interfaces.iter())
                        .chain(info.traits.iter())
                        .any(|p| p.to_lowercase() == current);
                    if !is_child {
                        continue;
                    }
                    let key = info.fqn.to_lowercase();
                    if seen.contains(&key) || seen.len() > 200 {
                        continue;
                    }
                    seen.push(key.clone());
                    out.push(info.fqn.clone());
                    queue.push(key);
                }
            }
        }
        out
    }

    /// 類別（或 interface/trait/enum）的直接成員。
    /// 成員必定與類別宣告同檔，先定位類別再掃該檔即可。
    pub fn members_of(&self, class_fqn: &str) -> Vec<(PathBuf, Symbol)> {
        let prefix = format!("{}::", class_fqn.to_lowercase());
        self.find_by_fqn(class_fqn)
            .into_iter()
            .filter_map(|(path, _)| {
                self.files
                    .get(&path)
                    .map(|e| (path, e.value().symbols.clone()))
            })
            .flat_map(|(path, symbols)| {
                symbols
                    .into_iter()
                    .filter(|s| s.fqn.to_lowercase().starts_with(&prefix))
                    .map(move |s| (path.clone(), s))
                    .collect::<Vec<_>>()
            })
            .collect()
    }

    /// 含繼承鏈的所有成員；子類別覆寫的成員以子類別為準。
    pub fn members_of_inherited(&self, class_fqn: &str) -> Vec<(PathBuf, Symbol)> {
        let mut out = self.members_of(class_fqn);
        let mut names: Vec<String> = out.iter().map(|(_, s)| s.name.to_lowercase()).collect();
        for ancestor in self.ancestors(class_fqn) {
            for (path, sym) in self.members_of(&ancestor) {
                let key = sym.name.to_lowercase();
                if !names.contains(&key) {
                    names.push(key);
                    out.push((path, sym));
                }
            }
        }
        out
    }

    /// 短名稱字首補全（不分大小寫），可限定符號種類。
    pub fn complete(
        &self,
        prefix: &str,
        kinds: Option<&[SymbolKind]>,
        limit: usize,
    ) -> Vec<(PathBuf, Symbol)> {
        let prefix = prefix.to_lowercase();
        let mut hits = Vec::new();
        for entry in self.files.iter() {
            for s in &entry.value().symbols {
                if kinds.is_some_and(|ks| !ks.contains(&s.kind)) {
                    continue;
                }
                if s.name.to_lowercase().starts_with(&prefix) {
                    hits.push((entry.key().clone(), s.clone()));
                    if hits.len() >= limit {
                        return hits;
                    }
                }
            }
        }
        hits
    }

    /// 全專案文字掃描找引用（word boundary 比對）。
    /// `overlays`：編輯器未存檔內容，優先於磁碟。
    pub fn find_references(
        &self,
        word: &str,
        overlays: &HashMap<PathBuf, String>,
        limit: usize,
    ) -> Vec<(PathBuf, u32, u32)> {
        let paths: Vec<PathBuf> = self.files.iter().map(|e| e.key().clone()).collect();
        let mut hits: Vec<(PathBuf, u32, u32)> = paths
            .par_iter()
            .flat_map(|path| {
                let text = match overlays.get(path) {
                    Some(t) => t.clone(),
                    None => match std::fs::read(path) {
                        Ok(b) => String::from_utf8_lossy(&b).into_owned(),
                        Err(_) => return Vec::new(),
                    },
                };
                scan_word(&text, word)
                    .into_iter()
                    .map(|(line, col)| (path.clone(), line, col))
                    .collect::<Vec<_>>()
            })
            .collect();
        hits.sort();
        hits.truncate(limit);
        hits
    }

    fn collect_matching(&self, pred: impl Fn(&Symbol) -> bool) -> Vec<(PathBuf, Symbol)> {
        self.files
            .iter()
            .flat_map(|entry| {
                let path = entry.key().clone();
                entry
                    .value()
                    .symbols
                    .iter()
                    .filter(|s| pred(s))
                    .cloned()
                    .map(|s| (path.clone(), s))
                    .collect::<Vec<_>>()
            })
            .collect()
    }

    pub fn file_count(&self) -> usize {
        self.files.len()
    }

    pub fn symbol_count(&self) -> usize {
        self.files.iter().map(|e| e.value().symbols.len()).sum()
    }
}

/// 逐行掃描 `word` 出現位置（前後不得為識別字字元）。回傳 0-based (line, col)。
pub fn scan_word(text: &str, word: &str) -> Vec<(u32, u32)> {
    let mut out = Vec::new();
    if word.is_empty() {
        return out;
    }
    for (line_no, line) in text.lines().enumerate() {
        let mut from = 0;
        while let Some(pos) = line[from..].find(word) {
            let start = from + pos;
            let end = start + word.len();
            let before_ok = start == 0
                || !line.as_bytes()[start - 1].is_ascii_alphanumeric()
                    && line.as_bytes()[start - 1] != b'_';
            let after_ok = end >= line.len()
                || !line.as_bytes()[end].is_ascii_alphanumeric() && line.as_bytes()[end] != b'_';
            if before_ok && after_ok {
                out.push((line_no as u32, start as u32));
            }
            from = end;
        }
    }
    out
}

pub fn is_php(path: &Path) -> bool {
    path.extension()
        .is_some_and(|ext| ext.eq_ignore_ascii_case("php"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// vendor/ 常被 .gitignore 排除，但框架基底類別必須進索引，
    /// 否則跨 vendor 的繼承鏈、補全、undefined-method 檢查全都會斷。
    #[test]
    fn index_dir_includes_gitignored_vendor() {
        let root = std::env::temp_dir().join(format!("phpls-index-test-{}", std::process::id()));
        let vendor = root.join("vendor").join("acme").join("src");
        std::fs::create_dir_all(&vendor).unwrap();
        // ignore crate 預設只在 git repo 內套用 .gitignore，補一個 .git 目錄模擬
        std::fs::create_dir_all(root.join(".git")).unwrap();
        std::fs::write(root.join(".gitignore"), "/vendor/\n").unwrap();
        std::fs::write(
            vendor.join("Base.php"),
            "<?php\nnamespace Acme;\nclass Base {}\n",
        )
        .unwrap();

        let index = Index::new();
        index.index_dir(&root);
        let hits = index.find_by_fqn("Acme\\Base");
        std::fs::remove_dir_all(&root).ok();
        assert_eq!(hits.len(), 1, "被 .gitignore 的 vendor/ 檔案必須照樣索引");
    }

    #[test]
    fn subtypes_follows_extends_and_implements_transitively() {
        let index = Index::new();
        index.index_source(
            Path::new("/x/base.php"),
            "<?php\nnamespace A;\ninterface Shape {}\nclass Base implements Shape {}\nclass Mid extends Base {}\nclass Leaf extends Mid {}\n",
        );
        let mut subs = index.subtypes("A\\Base");
        subs.sort();
        assert_eq!(subs, vec!["A\\Leaf".to_string(), "A\\Mid".to_string()]);
        // 介面的實作者也算子型別
        let ifaces = index.subtypes("A\\Shape");
        assert!(ifaces.contains(&"A\\Base".to_string()), "{ifaces:?}");
        assert!(ifaces.contains(&"A\\Leaf".to_string()), "{ifaces:?}");
    }
}
