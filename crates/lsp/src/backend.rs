use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use dashmap::DashMap;
use indexer::{Index, Symbol, SymbolKind};
use serde::{Deserialize, Serialize};
use tower_lsp::jsonrpc::Result;
use tower_lsp::lsp_types::*;
use tower_lsp::{Client, LanguageServer};

use crate::analyze::{self, Access, CompletionCtx};
use crate::refactor;

pub struct Backend {
    client: Client,
    index: Arc<Index>,
    docs: DashMap<Url, String>,
    root: Mutex<Option<PathBuf>>,
}

impl Backend {
    pub fn new(client: Client) -> Self {
        Self {
            client,
            index: Arc::new(Index::new()),
            docs: DashMap::new(),
            root: Mutex::new(None),
        }
    }

    /// 開啟中的文件優先用 overlay 內容，否則讀磁碟。
    fn doc_text(&self, uri: &Url) -> Option<String> {
        if let Some(text) = self.docs.get(uri) {
            return Some(text.clone());
        }
        std::fs::read(uri.to_file_path().ok()?)
            .ok()
            .map(|b| String::from_utf8_lossy(&b).into_owned())
    }

    fn update_doc(&self, uri: Url, text: String) {
        if let Ok(path) = uri.to_file_path() {
            self.index.index_source(&path, &text);
        }
        self.docs.insert(uri, text);
    }

    /// tree-sitter 語法錯誤 + inspections（未使用變數、未使用 use 導入、
    /// 回傳型別不符、未定義類別、未定義方法呼叫）→ publishDiagnostics。
    /// inspections 建立在語法樹上，語法有錯誤時樹不可靠，只送語法錯誤本身、不跑 inspections。
    async fn publish_syntax_diagnostics(&self, uri: Url) {
        let Some(src) = self.docs.get(&uri).map(|d| d.clone()) else {
            return;
        };
        let syntax_errors = indexer::parser::syntax_errors(&src);
        let mut diagnostics: Vec<Diagnostic> = syntax_errors
            .iter()
            .map(|e| {
                let (sl, sc) = analyze::position_at(&src, e.start);
                let (el, ec) = analyze::position_at(&src, e.end);
                Diagnostic {
                    range: Range::new(Position::new(sl, sc), Position::new(el, ec)),
                    severity: Some(DiagnosticSeverity::ERROR),
                    source: Some("phpls".into()),
                    message: e.message.clone(),
                    ..Default::default()
                }
            })
            .collect();
        if syntax_errors.is_empty() {
            diagnostics.extend(finding_diagnostics(&src, crate::inspections::unused_variables(&src), DiagnosticSeverity::WARNING));
            diagnostics.extend(finding_diagnostics(&src, crate::inspections::unused_use_imports(&src), DiagnosticSeverity::WARNING));
            diagnostics.extend(finding_diagnostics(&src, crate::inspections::return_type_mismatches(&src), DiagnosticSeverity::WARNING));
            diagnostics.extend(finding_diagnostics(&src, crate::inspections::typos(&src), DiagnosticSeverity::HINT));
            diagnostics.extend(self.undefined_class_diagnostics(&src));
            diagnostics.extend(self.undefined_method_diagnostics(&src));
        }
        self.client.publish_diagnostics(uri, diagnostics, None).await;
    }

    /// 檔案中引用了索引裡不存在、也不是 PHP 內建的類別
    /// （new X / X:: / extends / implements / instanceof / 類內 use Trait）。
    fn undefined_class_diagnostics(&self, src: &str) -> Vec<Diagnostic> {
        let Some(tree) = analyze::parse(src) else {
            return Vec::new();
        };
        let uses = analyze::use_map(src);
        let mut out = Vec::new();
        self.walk_class_refs(tree.root_node(), src, &uses, &mut out);
        out
    }

    fn walk_class_refs(
        &self,
        node: tree_sitter::Node,
        src: &str,
        uses: &std::collections::HashMap<String, String>,
        out: &mut Vec<Diagnostic>,
    ) {
        match node.kind() {
            "object_creation_expression" => {
                if let Some(n) = node.named_child(0) {
                    self.check_class_ref(n, src, uses, out);
                }
            }
            "scoped_call_expression" | "class_constant_access_expression" => {
                if let Some(n) = node.child_by_field_name("scope").or_else(|| node.named_child(0)) {
                    self.check_class_ref(n, src, uses, out);
                }
            }
            "base_clause" | "class_interface_clause" | "use_declaration" => {
                let mut cursor = node.walk();
                for child in node.named_children(&mut cursor) {
                    self.check_class_ref(child, src, uses, out);
                }
            }
            "binary_expression" => {
                let is_instanceof = (0..node.child_count()).any(|i| {
                    node.child(i)
                        .map(|c| !c.is_named() && c.utf8_text(src.as_bytes()) == Ok("instanceof"))
                        .unwrap_or(false)
                });
                if is_instanceof {
                    if let Some(right) = node.child_by_field_name("right") {
                        self.check_class_ref(right, src, uses, out);
                    }
                }
            }
            _ => {}
        }
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            self.walk_class_refs(child, src, uses, out);
        }
    }

    fn check_class_ref(
        &self,
        name_node: tree_sitter::Node,
        src: &str,
        uses: &std::collections::HashMap<String, String>,
        out: &mut Vec<Diagnostic>,
    ) {
        if !matches!(name_node.kind(), "name" | "qualified_name") {
            return; // 動態類名（$class）、匿名類別等不判斷
        }
        let raw = name_node.utf8_text(src.as_bytes()).unwrap_or_default();
        if matches!(raw, "self" | "static" | "parent" | "class") {
            return;
        }
        let ns = analyze::scope_at(src, name_node.start_byte()).namespace;
        let fqn = analyze::resolve_class(raw, &ns, uses);
        if self.index.class_info(&fqn).is_some() {
            return;
        }
        if !fqn.contains('\\') && is_builtin_class(&fqn) {
            return;
        }
        let (sl, sc) = analyze::position_at(src, name_node.start_byte());
        let (el, ec) = analyze::position_at(src, name_node.end_byte());
        out.push(Diagnostic {
            range: Range::new(Position::new(sl, sc), Position::new(el, ec)),
            severity: Some(DiagnosticSeverity::WARNING),
            source: Some("phpls".into()),
            message: format!("找不到類別 {fqn}"),
            ..Default::default()
        });
    }

    /// 呼叫類別上不存在的方法（`$var->foo()` / `Class::foo()`）。只在能可靠解析出
    /// 目標類別、且該類別（含祖先）已被索引、沒有 __call/__callStatic 魔術方法時
    /// 才回報，避免對動態行為或未索引到的外部類別誤判。
    fn undefined_method_diagnostics(&self, src: &str) -> Vec<Diagnostic> {
        let Some(tree) = analyze::parse(src) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        self.walk_calls(tree.root_node(), src, &mut out);
        out
    }

    fn walk_calls(&self, node: tree_sitter::Node, src: &str, out: &mut Vec<Diagnostic>) {
        match node.kind() {
            "member_call_expression" => self.check_call(src, node, Access::Arrow, out),
            "scoped_call_expression" => self.check_call(src, node, Access::DoubleColon, out),
            _ => {}
        }
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            self.walk_calls(child, src, out);
        }
    }

    fn check_call(&self, src: &str, call: tree_sitter::Node, expect: Access, out: &mut Vec<Diagnostic>) {
        let Some(name_node) = call.child_by_field_name("name") else {
            return;
        };
        if name_node.kind() != "name" {
            return; // 動態方法名（$method、變數）沒有靜態解析的基礎，不判斷
        }
        let offset = name_node.start_byte();
        let Some(word) = analyze::word_at(src, offset) else {
            return;
        };
        if word.access != expect {
            return;
        }
        let class_fqn = match word.access {
            Access::Arrow => self.resolve_chain(src, offset, &word.owner_chain),
            Access::DoubleColon => {
                self.resolve_static_owner(word.owner.as_deref().unwrap_or(""), src, offset)
            }
            Access::Bare => return,
        };
        let Some(class_fqn) = class_fqn else {
            return; // owner 型別不明，不確定就不報
        };
        if self.index.class_info(&class_fqn).is_none() {
            return; // 沒索引到（外部套件/vendor），不確定就不報
        }
        let magic = if word.access == Access::Arrow { "__call" } else { "__callStatic" };
        if !self.find_member(&class_fqn, magic).is_empty() {
            return;
        }
        if !self.find_member(&class_fqn, &word.word).is_empty() {
            return;
        }
        let (sl, sc) = analyze::position_at(src, name_node.start_byte());
        let (el, ec) = analyze::position_at(src, name_node.end_byte());
        out.push(Diagnostic {
            range: Range::new(Position::new(sl, sc), Position::new(el, ec)),
            severity: Some(DiagnosticSeverity::WARNING),
            source: Some("phpls".into()),
            message: format!("{class_fqn} 沒有方法 {}()", word.word),
            ..Default::default()
        });
    }

    /// 把 `::` 左側的 owner token 解析成類別 FQN。
    fn resolve_static_owner(&self, owner: &str, src: &str, offset: usize) -> Option<String> {
        let scope = analyze::scope_at(src, offset);
        match owner {
            "self" | "static" => scope.class_fqn,
            "parent" => {
                let class = scope.class_fqn?;
                self.index.class_info(&class)?.parents.first().cloned()
            }
            _ => Some(analyze::resolve_class(
                owner,
                &scope.namespace,
                &analyze::use_map(src),
            )),
        }
    }

    /// `self`/`static`/`parent` 型別提示 → 具體類別 FQN。
    fn concrete_type(&self, hint: String, owner: &str) -> Option<String> {
        match hint.as_str() {
            "self" | "static" => Some(owner.to_string()),
            "parent" => self.index.class_info(owner)?.parents.first().cloned(),
            _ => Some(hint),
        }
    }

    /// 在類別（含繼承鏈）上找成員，屬性同時嘗試帶 `$` 的 FQN。
    fn find_member(&self, class_fqn: &str, name: &str) -> Vec<(PathBuf, Symbol)> {
        let mut classes = vec![class_fqn.to_string()];
        classes.extend(self.index.ancestors(class_fqn));
        for class in &classes {
            let hits = self.index.find_by_fqn(&format!("{class}::{name}"));
            if !hits.is_empty() {
                return hits;
            }
            let hits = self.index.find_by_fqn(&format!("{class}::${name}"));
            if !hits.is_empty() {
                return hits;
            }
        }
        Vec::new()
    }

    /// 解析 `$var->prop->method()` 這類成員鏈，回傳最後一段的類別 FQN。
    fn resolve_chain(
        &self,
        src: &str,
        offset: usize,
        chain: &[analyze::ChainSeg],
    ) -> Option<String> {
        self.resolve_chain_generic(src, offset, chain, 0).map(|(class, _)| class)
    }

    /// resolve_chain 的 union 版：鏈只有一段（`$x->`）且 `$x` 型別是 if/else 分支合流出的
    /// union（`infer_var_type` 回的 `Foo|Bar`）時，回傳每個分支各自解析到的 class FQN，
    /// 讓成員補全能同時列出兩邊的成員。其餘情況跟 resolve_chain 一樣，只是包成 0/1 元素的 Vec
    /// （鏈更長時，`$x->method()` 之後要走哪個分支已無法靜態判斷，不強行展開）。
    fn resolve_chain_union(
        &self,
        src: &str,
        offset: usize,
        chain: &[analyze::ChainSeg],
    ) -> Vec<String> {
        if let [first] = chain {
            if first.name.starts_with('$') && first.name != "$this" {
                if let Some(raw) = analyze::infer_var_type(src, &first.name, offset) {
                    if raw.contains('|') {
                        let scope = analyze::scope_at(src, offset);
                        let uses = analyze::use_map(src);
                        let classes: Vec<String> = raw
                            .split('|')
                            .filter_map(|t| analyze::resolve_type_hint(t.trim(), &scope.namespace, &uses))
                            .collect();
                        if !classes.is_empty() {
                            return classes;
                        }
                    }
                }
            }
        }
        self.resolve_chain(src, offset, chain).into_iter().collect()
    }

    /// resolve_chain 的泛型版：同時追蹤集合元素型別
    /// （`Collection<User>`、`User[]`），`first()` 等取元素方法會換軌到元素。
    /// `depth` 防 foreach 遞迴（`foreach ($a as $b) foreach ($b as $a)`）。
    fn resolve_chain_generic(
        &self,
        src: &str,
        offset: usize,
        chain: &[analyze::ChainSeg],
        depth: u32,
    ) -> Option<(String, Option<String>)> {
        if depth > 4 {
            return None;
        }
        let scope = analyze::scope_at(src, offset);
        let uses = analyze::use_map(src);
        let first = chain.first()?;

        // 原始型別字串 →（類別 FQN, 元素 FQN）；容器是純量（array 等）時類別為 None
        let resolve_raw = |raw: &str| -> (Option<String>, Option<String>) {
            let (container, elem) = analyze::split_generic(raw);
            let class = analyze::resolve_type_hint(&container, &scope.namespace, &uses);
            let elem = elem.and_then(|e| analyze::resolve_type_hint(&e, &scope.namespace, &uses));
            (class, elem)
        };

        let mut element: Option<String> = None;
        let mut current = if first.name == "$this" {
            scope.class_fqn.clone()?
        } else if first.name.starts_with('$') {
            let raw = analyze::infer_var_type(src, &first.name, offset);
            let (class, elem) = match raw {
                Some(raw) => resolve_raw(&raw),
                // 沒有直接型別：試 foreach 綁定，元素型別就是變數型別
                None => {
                    let (expr_start, expr_end) = analyze::foreach_binding(src, &first.name, offset)?;
                    let expr_chain = analyze::chain_before(src, expr_end);
                    if expr_chain.is_empty() {
                        return None;
                    }
                    let (_, elem) =
                        self.resolve_chain_generic(src, expr_start, &expr_chain, depth + 1)?;
                    (elem, None)
                }
            };
            element = elem;
            match class.as_deref() {
                Some("self") | Some("static") | Some("parent") => scope.class_fqn.clone()?,
                Some(c) => c.to_string(),
                // 容器不是類別（array 等）：鏈到此為止，除非 foreach 已取出元素
                None => {
                    if chain.len() == 1 && element.is_some() {
                        // 讓上層（foreach 遞迴）拿得到元素
                        return Some((String::new(), element));
                    }
                    return None;
                }
            }
        } else if first.is_call {
            // 函式呼叫的回傳型別；未限定名稱找不到時退回全域（PHP 語意）
            let fqn = analyze::resolve_class(&first.name, &scope.namespace, &uses);
            let mut hits = self.index.find_by_fqn(&fqn);
            if hits.is_empty() {
                hits = self.index.find_by_fqn(&first.name);
            }
            let (class, elem) = self.member_type(&hits, &resolve_raw)?;
            element = elem;
            self.concrete_type(class, &fqn)?
        } else {
            return None;
        };

        for seg in &chain[1..] {
            // 集合的取元素方法：型別換軌到元素
            if seg.is_call && element.is_some() && ELEMENT_METHODS.contains(&seg.name.as_str()) {
                current = element.take()?;
                continue;
            }
            let hits = self.find_member(&current, &seg.name);
            let (class, elem) = self.member_type(&hits, &resolve_raw)?;
            element = elem;
            current = self.concrete_type(class, &current)?;
        }
        Some((current, element))
    }

    /// 成員的型別：優先讀宣告處 docblock 的 `@return`/`@var`（含泛型），
    /// 沒有才用索引裡的 type_hint（已是 FQN、無泛型）。
    fn member_type(
        &self,
        hits: &[(PathBuf, Symbol)],
        resolve_raw: &dyn Fn(&str) -> (Option<String>, Option<String>),
    ) -> Option<(String, Option<String>)> {
        for (path, sym) in hits {
            if let Some(raw) = self.symbol_docblock_type(path, sym) {
                // docblock 泛型：容器與元素理應以「宣告檔」的 use 表解析，
                // 但常見情況元素與容器同 namespace 或已 import，先以呼叫端解析
                if raw.contains('<') || raw.ends_with("[]") {
                    match resolve_raw(&raw) {
                        (Some(class), elem) => return Some((class, elem)),
                        // User[]：容器是 array 純量，鏈上仍可用元素（first() 等）
                        (None, Some(elem)) => return Some(("array".into(), Some(elem))),
                        (None, None) => {}
                    }
                }
            }
            if let Some(hint) = sym.type_hint.clone() {
                return Some((hint, None));
            }
        }
        None
    }

    /// 讀符號宣告處的 docblock，抽 `@return`/`@var` 原始型別字串。
    fn symbol_docblock_type(&self, path: &PathBuf, sym: &Symbol) -> Option<String> {
        let uri = Url::from_file_path(path).ok()?;
        let src = self.doc_text(&uri)?;
        let info = analyze::declaration_info(&src, sym.line, sym.column)?;
        analyze::docblock_return_type(&info.docblock?)
    }

    /// 游標下識別字 → 索引中的定義位置候選。
    fn resolve_word(&self, src: &str, offset: usize) -> Vec<(PathBuf, Symbol)> {
        let Some(word) = analyze::word_at(src, offset) else {
            return Vec::new();
        };
        match word.access {
            Access::Arrow | Access::DoubleColon => {
                let class_fqn = match word.access {
                    Access::Arrow => self.resolve_chain(src, offset, &word.owner_chain),
                    _ => self.resolve_static_owner(
                        word.owner.as_deref().unwrap_or(""),
                        src,
                        offset,
                    ),
                };
                if let Some(class_fqn) = class_fqn {
                    let hits = self.find_member(&class_fqn, &word.word);
                    if !hits.is_empty() {
                        return hits;
                    }
                }
                // owner 型別不明（如 $u->getName()）：退回全索引同名成員
                self.index
                    .find_by_name(&word.word)
                    .into_iter()
                    .filter(|(_, s)| {
                        matches!(
                            s.kind,
                            SymbolKind::Method
                                | SymbolKind::Property
                                | SymbolKind::Constant
                                | SymbolKind::EnumCase
                        )
                    })
                    .collect()
            }
            Access::Bare => {
                let scope = analyze::scope_at(src, offset);
                let uses = analyze::use_map(src);
                let fqn = analyze::resolve_class(&word.qualified, &scope.namespace, &uses);
                let mut hits = self.index.find_by_fqn(&fqn);
                if hits.is_empty() {
                    // 全域函式/常數不套 namespace 解析
                    hits = self.index.find_by_fqn(&word.qualified);
                }
                if hits.is_empty() {
                    hits = self.index.find_by_name(&word.word);
                }
                hits
            }
        }
    }

    fn location(path: &PathBuf, sym: &Symbol) -> Option<Location> {
        let uri = Url::from_file_path(path).ok()?;
        let pos = Position::new(sym.line, sym.column);
        Some(Location::new(uri, Range::new(pos, pos)))
    }

    fn completion_item(path: &PathBuf, sym: &Symbol, member_access: bool) -> CompletionItem {
        let kind = match sym.kind {
            SymbolKind::Class => CompletionItemKind::CLASS,
            SymbolKind::Interface => CompletionItemKind::INTERFACE,
            SymbolKind::Trait => CompletionItemKind::CLASS,
            SymbolKind::Enum => CompletionItemKind::ENUM,
            SymbolKind::EnumCase => CompletionItemKind::ENUM_MEMBER,
            SymbolKind::Function => CompletionItemKind::FUNCTION,
            SymbolKind::Method => CompletionItemKind::METHOD,
            SymbolKind::Constant => CompletionItemKind::CONSTANT,
            SymbolKind::Property => CompletionItemKind::PROPERTY,
        };
        // `->` 之後的屬性存取不帶 $
        let label = if member_access && sym.kind == SymbolKind::Property {
            sym.name.trim_start_matches('$').to_string()
        } else {
            sym.name.clone()
        };
        CompletionItem {
            label,
            kind: Some(kind),
            detail: Some(sym.fqn.clone()),
            label_details: Some(CompletionItemLabelDetails {
                detail: None,
                description: path.file_name().map(|f| f.to_string_lossy().into_owned()),
            }),
            ..Default::default()
        }
    }

    /// 頂層補全（類別名／全域字首）：他 namespace 的類別自動附 `use` 導入編輯。
    fn complete_toplevel(
        &self,
        src: &str,
        offset: usize,
        prefix: &str,
        kinds: &[SymbolKind],
    ) -> Vec<CompletionItem> {
        let scope = analyze::scope_at(src, offset);
        let uses = analyze::use_map(src);
        let imported: std::collections::HashSet<&str> =
            uses.values().map(String::as_str).collect();
        // 使用者若打 FQN（含 `\`）就不自動導入
        let want_import = !prefix.contains('\\');

        self.index
            .complete(prefix, Some(kinds), 200)
            .iter()
            .map(|(p, s)| {
                let mut item = Self::completion_item(p, s, false);
                let is_type = matches!(
                    s.kind,
                    SymbolKind::Class | SymbolKind::Interface | SymbolKind::Trait | SymbolKind::Enum
                );
                if want_import && is_type {
                    if let Some((ns, _)) = s.fqn.rsplit_once('\\') {
                        if ns != scope.namespace && !imported.contains(s.fqn.as_str()) {
                            let (line, new_text) = analyze::use_insert_edit(src, &s.fqn);
                            let pos = Position::new(line, 0);
                            item.additional_text_edits = Some(vec![TextEdit {
                                range: Range::new(pos, pos),
                                new_text,
                            }]);
                        }
                    }
                }
                item
            })
            .collect()
    }

    // ── 自訂重構方法（main.rs 以 custom_method 掛上）────────

    /// 編輯器未存檔 overlay：path → 內容。
    fn overlays(&self) -> HashMap<PathBuf, String> {
        self.docs
            .iter()
            .filter_map(|e| Some((e.key().to_file_path().ok()?, e.value().clone())))
            .collect()
    }

    fn byte_edits_to_text_edits(src: &str, edits: &[refactor::ByteEdit]) -> Vec<TextEdit> {
        edits
            .iter()
            .map(|(s, e, text)| {
                let (sl, sc) = analyze::position_at(src, *s);
                let (el, ec) = analyze::position_at(src, *e);
                TextEdit {
                    range: Range::new(Position::new(sl, sc), Position::new(el, ec)),
                    new_text: text.clone(),
                }
            })
            .collect()
    }

    /// Move Class：改 namespace、修全專案 use/FQN 引用，並依 composer PSR-4 算新路徑。
    pub async fn move_class(&self, params: MoveClassParams) -> Result<MoveClassResult> {
        let uri = params.uri;
        let new_ns = params.new_namespace.trim().trim_matches('\\').to_string();
        let ident_ok = |s: &str| {
            !s.is_empty()
                && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
                && !s.starts_with(|c: char| c.is_ascii_digit())
        };
        if new_ns.is_empty() || !new_ns.split('\\').all(ident_ok) {
            return Err(invalid("無效的 namespace"));
        }
        let src = self.doc_text(&uri).ok_or_else(|| invalid("讀不到檔案"))?;
        let (class_name, old_ns) =
            refactor::first_type_decl(&src).ok_or_else(|| invalid("檔案裡沒有類別宣告"))?;
        if old_ns == new_ns {
            return Err(invalid("namespace 未變更"));
        }
        let old_fqn = indexer::resolve::join_ns(&old_ns, &class_name);
        let new_fqn = indexer::resolve::join_ns(&new_ns, &class_name);

        let mut changes: HashMap<Url, Vec<TextEdit>> = HashMap::new();

        // 1. 檔案本身：namespace 行；搬走後原 namespace 鄰居的裸引用要補 use
        let mut own_edits: Vec<refactor::ByteEdit> = Vec::new();
        if let Some(e) = refactor::namespace_edit(&src, &new_ns) {
            own_edits.push(e);
        }
        let uses = analyze::use_map(&src);
        let mut needed: Vec<String> = Vec::new();
        for (raw, _) in refactor::bare_class_refs(&src) {
            if raw == class_name || raw.contains('\\') || uses.contains_key(&raw) {
                continue;
            }
            let resolved = analyze::resolve_class(&raw, &old_ns, &uses);
            if resolved == indexer::resolve::join_ns(&new_ns, &raw) {
                continue; // 新 namespace 的鄰居，搬過去後裸名照樣解析
            }
            if self.index.class_info(&resolved).is_none() {
                continue;
            }
            if !needed.contains(&resolved) {
                needed.push(resolved);
            }
        }
        if !needed.is_empty() {
            let (line, mut text) = analyze::use_insert_edit(&src, &needed[0]);
            for fqn in &needed[1..] {
                text.push_str(&format!("use {fqn};\n"));
            }
            let off = analyze::byte_offset(&src, line, 0);
            own_edits.push((off, off, text));
        }
        changes.insert(uri.clone(), Self::byte_edits_to_text_edits(&src, &own_edits));

        // 2. 其他檔案：FQN 文字替換 + 舊 namespace 鄰居的裸引用補 use 新 FQN
        let overlays = self.overlays();
        let current_path = uri.to_file_path().ok();
        let mut per_file: HashMap<PathBuf, Vec<(u32, u32)>> = HashMap::new();
        for (path, line, col) in self.index.find_references(&class_name, &overlays, 2000) {
            if Some(&path) == current_path.as_ref() {
                continue;
            }
            per_file.entry(path).or_default().push((line, col));
        }
        for (path, positions) in per_file {
            let text = match overlays.get(&path) {
                Some(t) => t.clone(),
                None => match std::fs::read_to_string(&path) {
                    Ok(t) => t,
                    Err(_) => continue,
                },
            };
            let mut edits = refactor::fqn_replace_edits(&text, &old_fqn, &new_fqn);
            let file_uses = analyze::use_map(&text);
            let has_import = file_uses.values().any(|v| v == &old_fqn || v == &new_fqn);
            if !has_import {
                // 舊 namespace 檔案本來不用 use 就能裸用，搬走後要補導入
                let bare = positions.iter().any(|(line, col)| {
                    let off = analyze::byte_offset(&text, *line, *col);
                    let before = off.checked_sub(1).map(|i| text.as_bytes()[i]);
                    if matches!(before, Some(b'\\') | Some(b'$') | Some(b'>')) {
                        return false; // FQN 一部分、變數、成員存取
                    }
                    analyze::scope_at(&text, off).namespace == old_ns
                });
                if bare {
                    let (line, ins) = analyze::use_insert_edit(&text, &new_fqn);
                    let off = analyze::byte_offset(&text, line, 0);
                    edits.push((off, off, ins));
                }
            }
            if edits.is_empty() {
                continue;
            }
            let Ok(file_uri) = Url::from_file_path(&path) else {
                continue;
            };
            changes.insert(file_uri, Self::byte_edits_to_text_edits(&text, &edits));
        }

        let new_path = self.psr4_path(&uri, &new_fqn);
        Ok(MoveClassResult { changes, new_path })
    }

    /// 依 composer.json 的 psr-4 autoload 把 FQN 換算成檔案路徑（找不到對映回 None）。
    fn psr4_path(&self, uri: &Url, fqn: &str) -> Option<String> {
        let file = uri.to_file_path().ok()?;
        let mut dir = file.parent()?;
        let root = loop {
            if dir.join("composer.json").exists() {
                break dir;
            }
            dir = dir.parent()?;
        };
        let raw = std::fs::read_to_string(root.join("composer.json")).ok()?;
        let json: serde_json::Value = serde_json::from_str(&raw).ok()?;
        let mut best: Option<(String, String)> = None;
        for section in ["autoload", "autoload-dev"] {
            let Some(map) = json
                .get(section)
                .and_then(|a| a.get("psr-4"))
                .and_then(|m| m.as_object())
            else {
                continue;
            };
            for (prefix, target) in map {
                let target = match target {
                    serde_json::Value::String(s) => s.clone(),
                    serde_json::Value::Array(a) => match a.first().and_then(|v| v.as_str()) {
                        Some(s) => s.to_string(),
                        None => continue,
                    },
                    _ => continue,
                };
                let mut p = prefix.clone();
                if !p.is_empty() && !p.ends_with('\\') {
                    p.push('\\');
                }
                if fqn.starts_with(&p) && best.as_ref().is_none_or(|(b, _)| p.len() > b.len()) {
                    best = Some((p, target));
                }
            }
        }
        let (prefix, target) = best?;
        let rest = &fqn[prefix.len()..];
        let rel = rest.replace('\\', "/") + ".php";
        let new_path = root.join(target.trim_end_matches('/')).join(rel);
        if new_path == file {
            return None;
        }
        Some(new_path.to_string_lossy().into_owned())
    }

    /// Change Signature 第一步：回報宣告處目前的參數清單。
    pub async fn prepare_change_signature(
        &self,
        params: PrepareChangeSigParams,
    ) -> Result<PrepareChangeSigResult> {
        let src = self.doc_text(&params.uri).ok_or_else(|| invalid("讀不到檔案"))?;
        let offset = analyze::byte_offset(&src, params.position.line, params.position.character);
        let decl = refactor::signature_decl(&src, offset)
            .ok_or_else(|| invalid("游標要放在函式或方法宣告的名稱上"))?;
        Ok(PrepareChangeSigResult {
            name: decl.name,
            params: decl.params,
        })
    }

    /// Change Signature 第二步：改宣告參數，重排全專案呼叫端引數。
    pub async fn change_signature(&self, params: ChangeSigParams) -> Result<ChangeSigResult> {
        let uri = params.uri;
        let src = self.doc_text(&uri).ok_or_else(|| invalid("讀不到檔案"))?;
        let offset = analyze::byte_offset(&src, params.position.line, params.position.character);
        let decl = refactor::signature_decl(&src, offset)
            .ok_or_else(|| invalid("游標要放在函式或方法宣告的名稱上"))?;
        let specs: Vec<refactor::ParamSpec> = params
            .params
            .iter()
            .map(|p| refactor::ParamSpec {
                text: p.text.trim().to_string(),
                source: p.source,
            })
            .filter(|p| !p.text.is_empty())
            .collect();

        let is_ctor = decl.name == "__construct";
        let search_word = if is_ctor {
            let fqn = analyze::scope_at(&src, offset)
                .class_fqn
                .ok_or_else(|| invalid("找不到所屬類別"))?;
            fqn.rsplit('\\').next().unwrap_or_default().to_string()
        } else {
            decl.name.clone()
        };

        let mut per_file: HashMap<PathBuf, Vec<refactor::ByteEdit>> = HashMap::new();
        let current_path = uri.to_file_path().ok();
        let overlays = self.overlays();
        for (path, line, col) in self.index.find_references(&search_word, &overlays, 2000) {
            let same_file = Some(&path) == current_path.as_ref();
            let text = if same_file {
                src.clone()
            } else {
                match overlays.get(&path) {
                    Some(t) => t.clone(),
                    None => match std::fs::read_to_string(&path) {
                        Ok(t) => t,
                        Err(_) => continue,
                    },
                }
            };
            let off = analyze::byte_offset(&text, line, col);
            if same_file && off >= decl.name_start && off < decl.name_end {
                continue; // 宣告處本身
            }
            if let Some(edit) = refactor::call_args_edit(&text, off, &specs, is_ctor) {
                per_file.entry(path).or_default().push(edit);
            }
        }

        let new_content = specs
            .iter()
            .map(|s| s.text.as_str())
            .collect::<Vec<_>>()
            .join(", ");
        let mut changes: HashMap<Url, Vec<TextEdit>> = HashMap::new();
        let mut own_edits = vec![(decl.content_start, decl.content_end, new_content)];
        if let Some(cur) = &current_path {
            own_edits.extend(per_file.remove(cur).unwrap_or_default());
        }
        own_edits.sort_by_key(|e| e.0);
        changes.insert(uri.clone(), Self::byte_edits_to_text_edits(&src, &own_edits));
        for (path, edits) in per_file {
            let text = match overlays.get(&path) {
                Some(t) => t.clone(),
                None => match std::fs::read_to_string(&path) {
                    Ok(t) => t,
                    Err(_) => continue,
                },
            };
            let Ok(file_uri) = Url::from_file_path(&path) else {
                continue;
            };
            changes.insert(file_uri, Self::byte_edits_to_text_edits(&text, &edits));
        }
        Ok(ChangeSigResult { changes })
    }

    /// Safe Delete 檢查：檔案頂層符號在專案其他地方的引用清單。
    pub async fn safe_delete_check(&self, params: SafeDeleteParams) -> Result<SafeDeleteResult> {
        let src = self.doc_text(&params.uri).ok_or_else(|| invalid("讀不到檔案"))?;
        let names: Vec<String> = analyze::document_symbols(&src)
            .into_iter()
            .filter(|s| matches!(s.kind, "class" | "interface" | "trait" | "enum" | "function"))
            .map(|s| s.name)
            .collect();
        let overlays = self.overlays();
        let current_path = params.uri.to_file_path().ok();
        let mut refs: Vec<Location> = Vec::new();
        for name in &names {
            for (path, line, col) in self.index.find_references(name, &overlays, 500) {
                if Some(&path) == current_path.as_ref() {
                    continue;
                }
                let Ok(file_uri) = Url::from_file_path(&path) else {
                    continue;
                };
                refs.push(Location {
                    uri: file_uri,
                    range: Range::new(
                        Position::new(line, col),
                        Position::new(line, col + name.len() as u32),
                    ),
                });
            }
        }
        Ok(SafeDeleteResult { names, refs })
    }

    /// Introduce Variable / Field / Constant：把選取的運算式抽出。
    pub async fn introduce(&self, params: IntroduceParams) -> Result<IntroduceResult> {
        let src = self.doc_text(&params.uri).ok_or_else(|| invalid("讀不到檔案"))?;
        let start = analyze::byte_offset(&src, params.start.line, params.start.character);
        let end = analyze::byte_offset(&src, params.end.line, params.end.character);
        let name = params.name.trim();
        if name.is_empty() {
            return Err(invalid("名稱不可為空"));
        }
        let edits = match params.kind.as_str() {
            "variable" => refactor::introduce_variable(&src, start, end, name),
            "field" => refactor::introduce_field(&src, start, end, name),
            "constant" => refactor::introduce_constant(&src, start, end, name),
            _ => return Err(invalid("未知的 Introduce 種類")),
        }
        .ok_or_else(|| invalid("選取範圍無法抽出（需選一個運算式，Constant 僅限字面值）"))?;
        let mut changes = HashMap::new();
        changes.insert(params.uri.clone(), Self::byte_edits_to_text_edits(&src, &edits));
        Ok(IntroduceResult { changes })
    }

    /// 由 fqn 建一個階層節點（名稱 + 定義位置）。
    fn hierarchy_node(&self, fqn: &str) -> HierarchyNode {
        let short = fqn.rsplit('\\').next().unwrap_or(fqn).to_string();
        let loc = self
            .index
            .find_by_fqn(fqn)
            .into_iter()
            .next()
            .and_then(|(path, sym)| {
                Url::from_file_path(&path).ok().map(|u| (u.to_string(), sym.line))
            });
        HierarchyNode {
            name: short,
            detail: fqn.to_string(),
            uri: loc.as_ref().map(|(u, _)| u.clone()),
            line: loc.map(|(_, l)| l).unwrap_or(0),
        }
    }

    /// Type Hierarchy：游標所在型別的祖先與子型別。
    pub async fn type_hierarchy(
        &self,
        params: TextDocumentPositionParams,
    ) -> Result<Option<TypeHierarchyResult>> {
        let uri = params.text_document.uri;
        let src = self.doc_text(&uri).ok_or_else(|| invalid("讀不到檔案"))?;
        let offset = analyze::byte_offset(&src, params.position.line, params.position.character);
        let fqn = self
            .resolve_word(&src, offset)
            .into_iter()
            .find(|(_, s)| {
                matches!(
                    s.kind,
                    SymbolKind::Class | SymbolKind::Interface | SymbolKind::Trait | SymbolKind::Enum
                )
            })
            .map(|(_, s)| s.fqn);
        let Some(fqn) = fqn else {
            return Ok(None);
        };
        let supertypes = self.index.ancestors(&fqn).iter().map(|f| self.hierarchy_node(f)).collect();
        let subtypes = self.index.subtypes(&fqn).iter().map(|f| self.hierarchy_node(f)).collect();
        Ok(Some(TypeHierarchyResult {
            root: self.hierarchy_node(&fqn),
            supertypes,
            subtypes,
        }))
    }

    /// Call Hierarchy（incoming）：誰呼叫游標所在的方法/函式。
    pub async fn call_hierarchy(
        &self,
        params: TextDocumentPositionParams,
    ) -> Result<Option<CallHierarchyResult>> {
        let uri = params.text_document.uri;
        let src = self.doc_text(&uri).ok_or_else(|| invalid("讀不到檔案"))?;
        let offset = analyze::byte_offset(&src, params.position.line, params.position.character);
        let target = self
            .resolve_word(&src, offset)
            .into_iter()
            .find(|(_, s)| matches!(s.kind, SymbolKind::Method | SymbolKind::Function))
            .map(|(_, s)| s);
        let Some(target) = target else {
            return Ok(None);
        };
        let overlays = self.overlays();
        let mut callers: Vec<CallItem> = Vec::new();
        let mut seen: Vec<(String, u32)> = Vec::new();
        for (path, line, col) in self.index.find_references(&target.name, &overlays, 500) {
            let text = match overlays.get(&path) {
                Some(t) => t.clone(),
                None => std::fs::read_to_string(&path).unwrap_or_default(),
            };
            // 只收「呼叫點」（名稱後面接 `(`）
            let byte = analyze::byte_offset(&text, line, col);
            let after = byte + target.name.len();
            let is_call = text[after..].trim_start().starts_with('(');
            if !is_call {
                continue;
            }
            // 找涵蓋此呼叫點的方法/函式（同檔符號中，行號 <= 呼叫行的最後一個）
            let enclosing = indexer::parser::parse_symbols(&text)
                .into_iter()
                .filter(|s| {
                    matches!(s.kind, SymbolKind::Method | SymbolKind::Function) && s.line <= line
                })
                .max_by_key(|s| s.line);
            let (caller_name, caller_detail) = match &enclosing {
                Some(s) => (s.name.clone(), s.fqn.clone()),
                None => ("（檔案頂層）".to_string(), String::new()),
            };
            let key = (path.to_string_lossy().into_owned(), enclosing.as_ref().map(|s| s.line).unwrap_or(line));
            if seen.contains(&key) {
                continue;
            }
            seen.push(key);
            let Ok(file_uri) = Url::from_file_path(&path) else {
                continue;
            };
            callers.push(CallItem {
                name: caller_name,
                detail: caller_detail,
                uri: file_uri.to_string(),
                line,
                character: col,
            });
        }
        Ok(Some(CallHierarchyResult {
            root: HierarchyNode {
                name: target.name.clone(),
                detail: target.fqn.clone(),
                uri: None,
                line: 0,
            },
            callers,
        }))
    }
}

fn invalid(msg: &str) -> tower_lsp::jsonrpc::Error {
    tower_lsp::jsonrpc::Error::invalid_params(msg.to_string())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveClassParams {
    pub uri: Url,
    pub new_namespace: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MoveClassResult {
    pub changes: HashMap<Url, Vec<TextEdit>>,
    pub new_path: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareChangeSigParams {
    pub uri: Url,
    pub position: Position,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PrepareChangeSigResult {
    pub name: String,
    pub params: Vec<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeSigParamSpec {
    pub text: String,
    pub source: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeSigParams {
    pub uri: Url,
    pub position: Position,
    pub params: Vec<ChangeSigParamSpec>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeSigResult {
    pub changes: HashMap<Url, Vec<TextEdit>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SafeDeleteParams {
    pub uri: Url,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SafeDeleteResult {
    pub names: Vec<String>,
    pub refs: Vec<Location>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IntroduceParams {
    pub uri: Url,
    pub start: Position,
    pub end: Position,
    /// "variable" | "field" | "constant"
    pub kind: String,
    pub name: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct IntroduceResult {
    pub changes: HashMap<Url, Vec<TextEdit>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HierarchyNode {
    pub name: String,
    pub detail: String,
    pub uri: Option<String>,
    pub line: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TypeHierarchyResult {
    pub root: HierarchyNode,
    pub supertypes: Vec<HierarchyNode>,
    pub subtypes: Vec<HierarchyNode>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallItem {
    pub name: String,
    pub detail: String,
    pub uri: String,
    pub line: u32,
    pub character: u32,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CallHierarchyResult {
    pub root: HierarchyNode,
    pub callers: Vec<CallItem>,
}

/// 集合上「取出單一元素」的方法：回傳型別換軌到泛型元素。
/// 涵蓋 Laravel Collection 與一般 ArrayAccess 慣例。
const ELEMENT_METHODS: &[&str] = &[
    "first", "last", "find", "firstWhere", "firstOrFail", "sole", "pop", "shift", "get",
    "random", "current", "offsetGet",
];

const TYPE_KINDS: &[SymbolKind] = &[
    SymbolKind::Class,
    SymbolKind::Interface,
    SymbolKind::Trait,
    SymbolKind::Enum,
];
const WORD_KINDS: &[SymbolKind] = &[
    SymbolKind::Class,
    SymbolKind::Interface,
    SymbolKind::Trait,
    SymbolKind::Enum,
    SymbolKind::Function,
    SymbolKind::Constant,
];

/// 選取的敘述抽取為新的 private method，原處換成 `$this->extracted(...)`。
/// 選取範圍內出現的 `$變數`（除了 `$this`）當成新方法的參數；不處理選取範圍
/// 計算出、選取範圍之後還會用到的區域變數（回傳值），這種情況需使用者自行調整。
/// analyze::DocSymbol → LSP DocumentSymbol（byte 範圍 → Position）。
#[allow(deprecated)] // DocumentSymbol.deprecated 欄位本身標記 deprecated，仍必填
fn to_document_symbol(src: &str, s: analyze::DocSymbol) -> DocumentSymbol {
    let range = |start: usize, end: usize| {
        let (sl, sc) = analyze::position_at(src, start);
        let (el, ec) = analyze::position_at(src, end);
        Range::new(Position::new(sl, sc), Position::new(el, ec))
    };
    let kind = match s.kind {
        "interface" => tower_lsp::lsp_types::SymbolKind::INTERFACE,
        "trait" => tower_lsp::lsp_types::SymbolKind::CLASS,
        "enum" => tower_lsp::lsp_types::SymbolKind::ENUM,
        "function" => tower_lsp::lsp_types::SymbolKind::FUNCTION,
        "method" => tower_lsp::lsp_types::SymbolKind::METHOD,
        "constructor" => tower_lsp::lsp_types::SymbolKind::CONSTRUCTOR,
        "property" => tower_lsp::lsp_types::SymbolKind::PROPERTY,
        "const" => tower_lsp::lsp_types::SymbolKind::CONSTANT,
        "case" => tower_lsp::lsp_types::SymbolKind::ENUM_MEMBER,
        _ => tower_lsp::lsp_types::SymbolKind::CLASS,
    };
    DocumentSymbol {
        name: s.name,
        detail: s.detail,
        kind,
        tags: None,
        deprecated: None,
        range: range(s.start, s.end),
        selection_range: range(s.sel_start, s.sel_end),
        children: if s.children.is_empty() {
            None
        } else {
            Some(s.children.into_iter().map(|c| to_document_symbol(src, c)).collect())
        },
    }
}

/// 刪除 `[start, end)` byte 範圍的 Quick Fix CodeAction。
fn delete_action(
    src: &str,
    uri: &Url,
    title: String,
    start: usize,
    end: usize,
) -> CodeActionOrCommand {
    let (sl, sc) = analyze::position_at(src, start);
    let (el, ec) = analyze::position_at(src, end);
    let edit = TextEdit {
        range: Range::new(Position::new(sl, sc), Position::new(el, ec)),
        new_text: String::new(),
    };
    let mut changes = std::collections::HashMap::new();
    changes.insert(uri.clone(), vec![edit]);
    CodeActionOrCommand::CodeAction(CodeAction {
        title,
        kind: Some(CodeActionKind::QUICKFIX),
        edit: Some(WorkspaceEdit {
            changes: Some(changes),
            ..Default::default()
        }),
        ..Default::default()
    })
}

/// inspections::Finding → LSP Diagnostic。
fn finding_diagnostics(
    src: &str,
    findings: Vec<crate::inspections::Finding>,
    severity: DiagnosticSeverity,
) -> Vec<Diagnostic> {
    findings
        .into_iter()
        .map(|f| {
            let (sl, sc) = analyze::position_at(src, f.start);
            let (el, ec) = analyze::position_at(src, f.end);
            Diagnostic {
                range: Range::new(Position::new(sl, sc), Position::new(el, ec)),
                severity: Some(severity),
                source: Some("phpls".into()),
                message: f.message,
                ..Default::default()
            }
        })
        .collect()
}

/// 常見 PHP 內建/擴充類別（無 namespace）。索引裡沒有但屬於這份清單就不報
/// 「找不到類別」，寧可漏報也不誤報。
fn is_builtin_class(name: &str) -> bool {
    const BUILTIN_CLASSES: &[&str] = &[
        // 核心
        "stdClass", "Closure", "Generator", "Fiber", "WeakMap", "WeakReference", "Attribute",
        "Stringable", "Traversable", "Iterator", "IteratorAggregate", "ArrayAccess", "Countable",
        "Serializable", "JsonSerializable", "UnitEnum", "BackedEnum", "SensitiveParameter",
        "Override", "AllowDynamicProperties", "ReturnTypeWillChange", "Deprecated",
        // 錯誤與例外
        "Throwable", "Exception", "Error", "TypeError", "ValueError", "ArgumentCountError",
        "ArithmeticError", "DivisionByZeroError", "ParseError", "CompileError", "AssertionError",
        "UnhandledMatchError", "ErrorException", "RuntimeException", "LogicException",
        "InvalidArgumentException", "OutOfRangeException", "OutOfBoundsException",
        "LengthException", "DomainException", "RangeException", "UnexpectedValueException",
        "BadFunctionCallException", "BadMethodCallException", "OverflowException",
        "UnderflowException", "JsonException",
        // 日期時間
        "DateTime", "DateTimeImmutable", "DateTimeInterface", "DateTimeZone", "DateInterval",
        "DatePeriod",
        // SPL
        "ArrayObject", "ArrayIterator", "SplStack", "SplQueue", "SplObjectStorage",
        "SplFixedArray", "SplPriorityQueue", "SplHeap", "SplMinHeap", "SplMaxHeap",
        "SplDoublyLinkedList", "SplFileInfo", "SplFileObject", "SplTempFileObject",
        "SplSubject", "SplObserver", "DirectoryIterator", "FilesystemIterator",
        "RecursiveDirectoryIterator", "RecursiveIteratorIterator", "RecursiveArrayIterator",
        "IteratorIterator", "CallbackFilterIterator", "FilterIterator", "LimitIterator",
        "AppendIterator", "MultipleIterator", "NoRewindIterator", "CachingIterator",
        "InfiniteIterator", "EmptyIterator", "GlobIterator", "RegexIterator",
        "OuterIterator", "RecursiveIterator", "SeekableIterator",
        // Reflection
        "ReflectionClass", "ReflectionObject", "ReflectionMethod", "ReflectionFunction",
        "ReflectionProperty", "ReflectionParameter", "ReflectionNamedType", "ReflectionUnionType",
        "ReflectionIntersectionType", "ReflectionAttribute", "ReflectionEnum",
        "ReflectionEnumBackedCase", "ReflectionException", "ReflectionClassConstant",
        // 常見擴充
        "PDO", "PDOStatement", "PDOException", "mysqli", "mysqli_result", "mysqli_stmt",
        "mysqli_sql_exception", "DOMDocument", "DOMElement", "DOMNode", "DOMNodeList",
        "DOMXPath", "DOMAttr", "DOMText", "DOMException", "SimpleXMLElement",
        "SimpleXMLIterator", "XMLReader", "XMLWriter", "CurlHandle", "CurlMultiHandle",
        "CURLFile", "finfo", "Phar", "PharData", "ZipArchive", "GdImage", "Redis", "Memcached",
        "SessionHandler", "SessionHandlerInterface", "SoapClient", "SoapServer", "SoapFault",
        "NumberFormatter", "IntlDateFormatter", "Collator", "Locale", "MessageFormatter",
        "Transliterator", "IntlTimeZone", "IntlCalendar", "IntlChar", "IntlBreakIterator",
    ];
    BUILTIN_CLASSES.iter().any(|b| b.eq_ignore_ascii_case(name))
}

fn extract_method_action(src: &str, uri: &Url, start: usize, end: usize) -> Option<CodeActionOrCommand> {
    let (func_start, func_end) = analyze::enclosing_function(src, start, end)?;
    if start < func_start || end > func_end {
        return None;
    }

    // 選取範圍展開成整行，避免切到一半的敘述
    let line_start = src[..start].rfind('\n').map_or(0, |i| i + 1);
    let line_end = src[end..].find('\n').map_or(src.len(), |i| end + i + 1);
    let selected = &src[line_start..line_end];
    if selected.trim().is_empty() {
        return None;
    }

    let call_indent: String = selected.chars().take_while(|c| *c == ' ' || *c == '\t').collect();
    let func_line_start = src[..func_start].rfind('\n').map_or(0, |i| i + 1);
    let func_indent: String = src[func_line_start..func_start]
        .chars()
        .take_while(|c| *c == ' ' || *c == '\t')
        .collect();

    let params = scan_variables(selected);
    let arg_list = params.join(", ");
    let call_stmt = format!("{call_indent}$this->extracted({arg_list});\n");
    let body = if selected.ends_with('\n') {
        selected.to_string()
    } else {
        format!("{selected}\n")
    };
    let new_method =
        format!("\n\n{func_indent}private function extracted({arg_list})\n{func_indent}{{\n{body}{func_indent}}}\n");

    let (rl, rc) = analyze::position_at(src, line_start);
    let (rel, rec) = analyze::position_at(src, line_end);
    let (il, ic) = analyze::position_at(src, func_end);
    let mut changes = std::collections::HashMap::new();
    changes.insert(
        uri.clone(),
        vec![
            TextEdit {
                range: Range::new(Position::new(rl, rc), Position::new(rel, rec)),
                new_text: call_stmt,
            },
            TextEdit {
                range: Range::new(Position::new(il, ic), Position::new(il, ic)),
                new_text: new_method,
            },
        ],
    );

    Some(CodeActionOrCommand::CodeAction(CodeAction {
        title: "Extract Method".into(),
        kind: Some(CodeActionKind::REFACTOR_EXTRACT),
        edit: Some(WorkspaceEdit {
            changes: Some(changes),
            ..Default::default()
        }),
        ..Default::default()
    }))
}

/// 掃描文字中出現的 `$變數`（排除 `$this`）當作新方法參數，依首次出現順序去重。
/// 若變數第一次出現就是單純賦值目標（`$x = ...`，非 `==`），視為區塊內區域變數、
/// 不當參數——這是最常見也最要緊的情況，其餘（例如 foreach 的 key/value 綁定）
/// 未特別處理，交給使用者自行調整。
fn scan_variables(text: &str) -> Vec<String> {
    let bytes = text.as_bytes();
    let mut vars = Vec::new();
    let mut seen = std::collections::HashSet::new();
    let mut locals = std::collections::HashSet::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'$' {
            let start = i;
            let mut j = i + 1;
            while j < bytes.len() && (bytes[j].is_ascii_alphanumeric() || bytes[j] == b'_') {
                j += 1;
            }
            if j > start + 1 {
                let name = &text[start..j];
                if name != "$this" && !locals.contains(name) {
                    let mut k = j;
                    while k < bytes.len() && (bytes[k] == b' ' || bytes[k] == b'\t') {
                        k += 1;
                    }
                    let is_assign_target =
                        bytes.get(k) == Some(&b'=') && bytes.get(k + 1) != Some(&b'=');
                    if is_assign_target {
                        locals.insert(name.to_string());
                    } else if seen.insert(name.to_string()) {
                        vars.push(name.to_string());
                    }
                }
                i = j;
                continue;
            }
        }
        i += 1;
    }
    vars
}

#[tower_lsp::async_trait]
impl LanguageServer for Backend {
    async fn initialize(&self, params: InitializeParams) -> Result<InitializeResult> {
        if let Some(root) = params.root_uri.and_then(|u| u.to_file_path().ok()) {
            *self.root.lock().unwrap() = Some(root);
        }
        Ok(InitializeResult {
            server_info: Some(ServerInfo {
                name: "phpls".into(),
                version: Some(env!("CARGO_PKG_VERSION").into()),
            }),
            capabilities: ServerCapabilities {
                text_document_sync: Some(TextDocumentSyncCapability::Kind(
                    TextDocumentSyncKind::FULL,
                )),
                completion_provider: Some(CompletionOptions {
                    trigger_characters: Some(
                        [">", ":", "\\", "$"].iter().map(|s| s.to_string()).collect(),
                    ),
                    ..Default::default()
                }),
                definition_provider: Some(OneOf::Left(true)),
                references_provider: Some(OneOf::Left(true)),
                document_highlight_provider: Some(OneOf::Left(true)),
                document_formatting_provider: Some(OneOf::Left(true)),
                code_action_provider: Some(CodeActionProviderCapability::Simple(true)),
                hover_provider: Some(HoverProviderCapability::Simple(true)),
                signature_help_provider: Some(SignatureHelpOptions {
                    trigger_characters: Some(vec!["(".into(), ",".into()]),
                    retrigger_characters: None,
                    work_done_progress_options: Default::default(),
                }),
                workspace_symbol_provider: Some(OneOf::Left(true)),
                inlay_hint_provider: Some(OneOf::Left(true)),
                document_symbol_provider: Some(OneOf::Left(true)),
                rename_provider: Some(OneOf::Right(RenameOptions {
                    prepare_provider: Some(true),
                    work_done_progress_options: Default::default(),
                })),
                ..Default::default()
            },
        })
    }

    async fn initialized(&self, _: InitializedParams) {
        let root = self.root.lock().unwrap().clone();
        let Some(root) = root else { return };
        let index = Arc::clone(&self.index);
        let client = self.client.clone();
        let watch_root = root.clone();
        tokio::task::spawn_blocking(move || index.index_dir(&root))
            .await
            .map(|stats| async move {
                client
                    .log_message(
                        MessageType::INFO,
                        format!(
                            "索引完成：{} 檔案、{} 符號，耗時 {:.2?}",
                            stats.files, stats.symbols, stats.elapsed
                        ),
                    )
                    .await;
            })
            .unwrap()
            .await;
        // 磁碟變動（rename 寫回、git 操作、composer）自動增量更新索引
        let index = Arc::clone(&self.index);
        std::thread::spawn(move || {
            let _ = indexer::watcher::watch(&index, &watch_root, |_, _, _| {});
        });
    }

    async fn shutdown(&self) -> Result<()> {
        Ok(())
    }

    async fn did_open(&self, params: DidOpenTextDocumentParams) {
        self.update_doc(params.text_document.uri.clone(), params.text_document.text);
        self.publish_syntax_diagnostics(params.text_document.uri).await;
    }

    async fn did_change(&self, params: DidChangeTextDocumentParams) {
        // FULL sync：最後一筆變更即完整內容
        if let Some(change) = params.content_changes.into_iter().last() {
            self.update_doc(params.text_document.uri.clone(), change.text);
            self.publish_syntax_diagnostics(params.text_document.uri).await;
        }
    }

    async fn did_close(&self, params: DidCloseTextDocumentParams) {
        self.docs.remove(&params.text_document.uri);
        // 清掉該檔診斷
        self.client
            .publish_diagnostics(params.text_document.uri, Vec::new(), None)
            .await;
    }

    async fn completion(&self, params: CompletionParams) -> Result<Option<CompletionResponse>> {
        let uri = params.text_document_position.text_document.uri;
        let pos = params.text_document_position.position;
        let Some(src) = self.doc_text(&uri) else {
            return Ok(None);
        };
        let offset = analyze::byte_offset(&src, pos.line, pos.character);
        let line_start = src[..offset].rfind('\n').map_or(0, |i| i + 1);
        let ctx = analyze::completion_context(&src[line_start..offset]);

        let starts_with =
            |s: &Symbol, p: &str| s.name.to_lowercase().starts_with(&p.to_lowercase())
                || s.name
                    .trim_start_matches('$')
                    .to_lowercase()
                    .starts_with(&p.to_lowercase());

        let items: Vec<CompletionItem> = match ctx {
            CompletionCtx::Member { chain, prefix } => {
                let class_fqns = self.resolve_chain_union(&src, offset, &chain);
                if class_fqns.is_empty() {
                    return Ok(None);
                }
                // union 型別（if/else 分支合流）會有多個 class，成員合併、同名只留一份
                let mut seen = std::collections::HashSet::new();
                class_fqns
                    .iter()
                    .flat_map(|fqn| self.index.members_of_inherited(fqn))
                    .filter(|(_, s)| starts_with(s, &prefix) && seen.insert(s.name.clone()))
                    .map(|(p, s)| Self::completion_item(&p, &s, true))
                    .collect()
            }
            CompletionCtx::Static { class, prefix } => {
                let Some(class_fqn) = self.resolve_static_owner(&class, &src, offset) else {
                    return Ok(None);
                };
                self.index
                    .members_of_inherited(&class_fqn)
                    .iter()
                    .filter(|(_, s)| starts_with(s, &prefix))
                    .map(|(p, s)| Self::completion_item(p, s, false))
                    .collect()
            }
            CompletionCtx::ClassName { prefix } => {
                self.complete_toplevel(&src, offset, &prefix, TYPE_KINDS)
            }
            CompletionCtx::Word { prefix } => {
                self.complete_toplevel(&src, offset, &prefix, WORD_KINDS)
            }
            CompletionCtx::None => return Ok(None),
        };
        Ok(Some(CompletionResponse::Array(items)))
    }

    async fn goto_definition(
        &self,
        params: GotoDefinitionParams,
    ) -> Result<Option<GotoDefinitionResponse>> {
        let uri = params.text_document_position_params.text_document.uri;
        let pos = params.text_document_position_params.position;
        let Some(src) = self.doc_text(&uri) else {
            return Ok(None);
        };
        let offset = analyze::byte_offset(&src, pos.line, pos.character);
        let locations: Vec<Location> = self
            .resolve_word(&src, offset)
            .iter()
            .filter_map(|(p, s)| Self::location(p, s))
            .collect();
        if locations.is_empty() {
            Ok(None)
        } else {
            Ok(Some(GotoDefinitionResponse::Array(locations)))
        }
    }

    async fn references(&self, params: ReferenceParams) -> Result<Option<Vec<Location>>> {
        let uri = params.text_document_position.text_document.uri;
        let pos = params.text_document_position.position;
        let Some(src) = self.doc_text(&uri) else {
            return Ok(None);
        };
        let offset = analyze::byte_offset(&src, pos.line, pos.character);
        let Some(word) = analyze::word_at(&src, offset) else {
            return Ok(None);
        };
        // 未存檔的 overlay 內容優先於磁碟
        let overlays: std::collections::HashMap<PathBuf, String> = self
            .docs
            .iter()
            .filter_map(|e| Some((e.key().to_file_path().ok()?, e.value().clone())))
            .collect();
        let locations: Vec<Location> = self
            .index
            .find_references(&word.word, &overlays, 500)
            .into_iter()
            .filter_map(|(path, line, col)| {
                let uri = Url::from_file_path(&path).ok()?;
                let start = Position::new(line, col);
                let end = Position::new(line, col + word.word.len() as u32);
                Some(Location::new(uri, Range::new(start, end)))
            })
            .collect();
        Ok(Some(locations))
    }

    async fn formatting(&self, params: DocumentFormattingParams) -> Result<Option<Vec<TextEdit>>> {
        let uri = params.text_document.uri;
        let Some(src) = self.doc_text(&uri) else {
            return Ok(None);
        };
        let indent = if params.options.insert_spaces {
            " ".repeat(params.options.tab_size.max(1) as usize)
        } else {
            "\t".to_string()
        };
        let formatted = indexer::reformat(&src, &indent);
        if formatted == src {
            return Ok(None);
        }
        let (el, ec) = analyze::position_at(&src, src.len());
        Ok(Some(vec![TextEdit {
            range: Range::new(Position::new(0, 0), Position::new(el, ec)),
            new_text: formatted,
        }]))
    }

    /// 同檔反白：只掃當前文件內容，不查整個索引（比 references 輕量）。
    async fn document_highlight(
        &self,
        params: DocumentHighlightParams,
    ) -> Result<Option<Vec<DocumentHighlight>>> {
        let uri = params.text_document_position_params.text_document.uri;
        let pos = params.text_document_position_params.position;
        let Some(src) = self.doc_text(&uri) else {
            return Ok(None);
        };
        let offset = analyze::byte_offset(&src, pos.line, pos.character);
        let Some(word) = analyze::word_at(&src, offset) else {
            return Ok(None);
        };
        let highlights: Vec<DocumentHighlight> = indexer::scan_word(&src, &word.word)
            .into_iter()
            .map(|(line, col)| DocumentHighlight {
                range: Range::new(
                    Position::new(line, col),
                    Position::new(line, col + word.word.len() as u32),
                ),
                kind: Some(DocumentHighlightKind::TEXT),
            })
            .collect();
        Ok(Some(highlights))
    }

    /// Quick Fix：游標在未 import 的類別名上時，補建議 use 語句。
    async fn code_action(&self, params: CodeActionParams) -> Result<Option<CodeActionResponse>> {
        let uri = params.text_document.uri;
        let Some(src) = self.doc_text(&uri) else {
            return Ok(None);
        };
        let start = analyze::byte_offset(&src, params.range.start.line, params.range.start.character);
        let end = analyze::byte_offset(&src, params.range.end.line, params.range.end.character);
        // 有選取範圍（非游標單點）：只提供 Extract Method，不理會 import 建議
        if start != end {
            return Ok(extract_method_action(&src, &uri, start, end).map(|a| vec![a]));
        }
        let offset = start;
        let mut actions: Vec<CodeActionOrCommand> = Vec::new();

        // Inline Variable：游標在變數上、函式內只有一次賦值時可行
        if let Some((var, edits)) = refactor::inline_variable(&src, offset) {
            let mut changes = HashMap::new();
            changes.insert(uri.clone(), Self::byte_edits_to_text_edits(&src, &edits));
            actions.push(CodeActionOrCommand::CodeAction(CodeAction {
                title: format!("Inline Variable：{var}"),
                kind: Some(CodeActionKind::REFACTOR_INLINE),
                edit: Some(WorkspaceEdit {
                    changes: Some(changes),
                    ..Default::default()
                }),
                ..Default::default()
            }));
        }

        // Quick Fix：游標落在「未使用的導入」clause 所在行 → 移除該導入
        for f in crate::inspections::unused_use_imports(&src) {
            let line_start = src[..f.start].rfind('\n').map_or(0, |i| i + 1);
            let line_end = src[f.start..].find('\n').map_or(src.len(), |i| f.start + i);
            if !(line_start..=line_end).contains(&offset) {
                continue;
            }
            let (s, e) = analyze::remove_import_edit(&src, (f.start, f.end));
            actions.push(delete_action(&src, &uri, format!("移除{}", f.message), s, e));
        }

        // Quick Fix：游標落在「未使用的變數」上 → 刪除賦值（右側有呼叫就保留右側）
        for f in crate::inspections::unused_variables(&src) {
            if !(f.start..=f.end).contains(&offset) {
                continue;
            }
            let Some((s, e, kept)) = analyze::remove_assignment_edit(&src, f.start) else {
                continue;
            };
            let title = if kept {
                format!("移除{}（保留右側呼叫）", f.message)
            } else {
                format!("移除{}", f.message)
            };
            actions.push(delete_action(&src, &uri, title, s, e));
        }

        // Import 建議：游標下是解析不到的裸名稱 → 插入 use 導入
        'import: {
            let Some(word) = analyze::word_at(&src, offset) else {
                break 'import;
            };
            if word.access != Access::Bare {
                break 'import;
            }
            let scope = analyze::scope_at(&src, offset);
            let uses = analyze::use_map(&src);
            let resolved = analyze::resolve_class(&word.qualified, &scope.namespace, &uses);
            if !self.index.find_by_fqn(&resolved).is_empty() {
                break 'import; // 已經能正確解析，不用 import
            }
            let candidates: Vec<Symbol> = self
                .index
                .find_by_name(&word.word)
                .into_iter()
                .map(|(_, s)| s)
                .filter(|s| TYPE_KINDS.contains(&s.kind))
                .collect();
            for sym in candidates.iter().take(5) {
                let (line, new_text) = analyze::use_insert_edit(&src, &sym.fqn);
                let ins = Position::new(line, 0);
                let mut changes = std::collections::HashMap::new();
                changes.insert(uri.clone(), vec![TextEdit { range: Range::new(ins, ins), new_text }]);
                actions.push(CodeActionOrCommand::CodeAction(CodeAction {
                    title: format!("Import {}", sym.fqn),
                    kind: Some(CodeActionKind::QUICKFIX),
                    edit: Some(WorkspaceEdit {
                        changes: Some(changes),
                        ..Default::default()
                    }),
                    ..Default::default()
                }));
            }
        }
        Ok((!actions.is_empty()).then_some(actions))
    }

    async fn prepare_rename(
        &self,
        params: TextDocumentPositionParams,
    ) -> Result<Option<PrepareRenameResponse>> {
        let Some(src) = self.doc_text(&params.text_document.uri) else {
            return Ok(None);
        };
        let offset = analyze::byte_offset(&src, params.position.line, params.position.character);
        let Some((start, end)) = analyze::word_range_at(&src, offset) else {
            return Ok(None);
        };
        let (sl, sc) = analyze::position_of(&src, start);
        let (el, ec) = analyze::position_of(&src, end);
        Ok(Some(PrepareRenameResponse::Range(Range::new(
            Position::new(sl, sc),
            Position::new(el, ec),
        ))))
    }

    async fn rename(&self, params: RenameParams) -> Result<Option<WorkspaceEdit>> {
        let uri = params.text_document_position.text_document.uri;
        let pos = params.text_document_position.position;
        let new_name = params.new_name.trim_start_matches('$').to_string();
        if new_name.is_empty()
            || !new_name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
            || new_name.chars().next().is_some_and(|c| c.is_ascii_digit())
        {
            return Err(tower_lsp::jsonrpc::Error::invalid_params("無效的識別字"));
        }
        let Some(src) = self.doc_text(&uri) else {
            return Ok(None);
        };
        let offset = analyze::byte_offset(&src, pos.line, pos.character);
        let Some((start, end)) = analyze::word_range_at(&src, offset) else {
            return Ok(None);
        };
        let word = &src[start..end];
        // 區域變數（$ 開頭）只改本檔，其餘全專案文字比對（與 references 同語意）
        let is_variable = start > 0 && src.as_bytes()[start - 1] == b'$';
        let current_path = uri.to_file_path().ok();

        let overlays: std::collections::HashMap<PathBuf, String> = self
            .docs
            .iter()
            .filter_map(|e| Some((e.key().to_file_path().ok()?, e.value().clone())))
            .collect();
        let mut changes: std::collections::HashMap<Url, Vec<TextEdit>> = Default::default();
        for (path, line, col) in self.index.find_references(word, &overlays, 2000) {
            if is_variable && Some(&path) != current_path.as_ref() {
                continue;
            }
            let Ok(file_uri) = Url::from_file_path(&path) else {
                continue;
            };
            changes.entry(file_uri).or_default().push(TextEdit {
                range: Range::new(
                    Position::new(line, col),
                    Position::new(line, col + word.len() as u32),
                ),
                new_text: new_name.clone(),
            });
        }
        if changes.is_empty() {
            return Ok(None);
        }
        Ok(Some(WorkspaceEdit {
            changes: Some(changes),
            ..Default::default()
        }))
    }

    async fn document_symbol(
        &self,
        params: DocumentSymbolParams,
    ) -> Result<Option<DocumentSymbolResponse>> {
        let Some(src) = self.doc_text(&params.text_document.uri) else {
            return Ok(None);
        };
        let symbols = analyze::document_symbols(&src)
            .into_iter()
            .map(|s| to_document_symbol(&src, s))
            .collect();
        Ok(Some(DocumentSymbolResponse::Nested(symbols)))
    }

    async fn hover(&self, params: HoverParams) -> Result<Option<Hover>> {
        let uri = params.text_document_position_params.text_document.uri;
        let pos = params.text_document_position_params.position;
        let Some(src) = self.doc_text(&uri) else {
            return Ok(None);
        };
        let offset = analyze::byte_offset(&src, pos.line, pos.character);
        let hits = self.resolve_word(&src, offset);
        let Some((path, sym)) = hits.first() else {
            return Ok(None);
        };

        // 宣告處完整簽名 + docblock
        let target = Url::from_file_path(path).ok().and_then(|u| self.doc_text(&u));
        let info = target
            .as_deref()
            .and_then(|text| analyze::declaration_info(text, sym.line, sym.column));
        let signature = info
            .as_ref()
            .map(|i| i.signature.clone())
            .unwrap_or_default();
        let mut value = format!(
            "```php\n{signature}\n```\n**{}** `{}`",
            sym.kind.label(),
            sym.fqn,
        );
        if let Some(doc) = info.and_then(|i| i.docblock) {
            value.push_str(&format!("\n\n---\n\n{doc}"));
        }
        value.push_str(&format!("\n\n{}:{}", path.display(), sym.line + 1));
        Ok(Some(Hover {
            contents: HoverContents::Markup(MarkupContent {
                kind: MarkupKind::Markdown,
                value,
            }),
            range: None,
        }))
    }

    async fn signature_help(&self, params: SignatureHelpParams) -> Result<Option<SignatureHelp>> {
        let uri = params.text_document_position_params.text_document.uri;
        let pos = params.text_document_position_params.position;
        let Some(src) = self.doc_text(&uri) else {
            return Ok(None);
        };
        let offset = analyze::byte_offset(&src, pos.line, pos.character);
        let Some((callee_end, active_param)) = analyze::call_context(&src, offset) else {
            return Ok(None);
        };
        let hits = self.resolve_word(&src, callee_end);
        let Some((path, sym)) = hits
            .iter()
            .find(|(_, s)| matches!(s.kind, SymbolKind::Method | SymbolKind::Function))
        else {
            return Ok(None);
        };
        let Some(info) = Url::from_file_path(path)
            .ok()
            .and_then(|u| self.doc_text(&u))
            .and_then(|text| analyze::declaration_info(&text, sym.line, sym.column))
        else {
            return Ok(None);
        };
        let parameters: Vec<ParameterInformation> = analyze::split_params(&info.signature)
            .into_iter()
            .map(|p| ParameterInformation {
                label: ParameterLabel::Simple(p),
                documentation: None,
            })
            .collect();
        if parameters.is_empty() {
            return Ok(None);
        }
        Ok(Some(SignatureHelp {
            signatures: vec![SignatureInformation {
                label: info.signature,
                documentation: info.docblock.map(|d| {
                    Documentation::MarkupContent(MarkupContent {
                        kind: MarkupKind::PlainText,
                        value: d,
                    })
                }),
                parameters: Some(parameters),
                active_parameter: Some(active_param),
            }],
            active_signature: Some(0),
            active_parameter: Some(active_param),
        }))
    }

    /// 參數名 inlay hints：掃文件所有呼叫端，解析 callee 的參數名，
    /// 在每個位置引數前標 `name:`。同名變數（`$user` 對 `$user`）與具名引數不標。
    async fn inlay_hint(&self, params: InlayHintParams) -> Result<Option<Vec<InlayHint>>> {
        let uri = params.text_document.uri;
        let Some(src) = self.doc_text(&uri) else {
            return Ok(None);
        };
        let range_start = analyze::byte_offset(&src, params.range.start.line, params.range.start.character);
        let range_end = analyze::byte_offset(&src, params.range.end.line, params.range.end.character);

        let mut hints = Vec::new();
        for site in analyze::call_arg_sites(&src) {
            // 呼叫整段落在要求範圍外就跳過
            let first = site.args.first().map(|a| a.start).unwrap_or(0);
            let last = site.args.last().map(|a| a.start).unwrap_or(0);
            if last < range_start || first > range_end {
                continue;
            }

            let hits = self.resolve_word(&src, site.callee_offset);
            let found = if site.is_new {
                hits.iter()
                    .find(|(_, s)| matches!(s.kind, SymbolKind::Class))
                    .and_then(|(_, cls)| {
                        self.find_member(&cls.fqn, "__construct").into_iter().next()
                    })
            } else {
                hits.into_iter()
                    .find(|(_, s)| matches!(s.kind, SymbolKind::Method | SymbolKind::Function))
            };
            let Some((path, sym)) = found else { continue };
            let Some(info) = Url::from_file_path(&path)
                .ok()
                .and_then(|u| self.doc_text(&u))
                .and_then(|text| analyze::declaration_info(&text, sym.line, sym.column))
            else {
                continue;
            };
            let param_names: Vec<(Option<String>, bool)> = analyze::split_params(&info.signature)
                .iter()
                .map(|p| (analyze::param_var_name(p), p.contains("...")))
                .collect();

            for (i, arg) in site.args.iter().enumerate() {
                let Some((name, variadic)) = param_names.get(i) else {
                    break; // 引數比參數多（呼叫端寫錯或解析失準），不再標
                };
                if *variadic {
                    break; // 之後的引數都收進變長參數，逐一標名稱沒有意義
                }
                let Some(name) = name else { continue };
                if arg.skip || arg.start < range_start || arg.start > range_end {
                    continue;
                }
                if arg.text.trim() == format!("${name}") {
                    continue; // 引數就是同名變數，提示是噪音
                }
                let (line, character) = analyze::position_at(&src, arg.start);
                hints.push(InlayHint {
                    position: Position::new(line, character),
                    label: InlayHintLabel::String(format!("{name}:")),
                    kind: Some(InlayHintKind::PARAMETER),
                    text_edits: None,
                    tooltip: None,
                    padding_left: None,
                    padding_right: Some(true),
                    data: None,
                });
            }
            if hints.len() >= 500 {
                break; // 巨型檔案保底，避免回應爆量
            }
        }
        Ok(Some(hints))
    }

    async fn symbol(
        &self,
        params: WorkspaceSymbolParams,
    ) -> Result<Option<Vec<SymbolInformation>>> {
        let hits = self.index.query(&params.query);
        let infos = hits
            .iter()
            .take(200)
            .filter_map(|(path, sym)| {
                let kind = match sym.kind {
                    SymbolKind::Class => tower_lsp::lsp_types::SymbolKind::CLASS,
                    SymbolKind::Interface => tower_lsp::lsp_types::SymbolKind::INTERFACE,
                    SymbolKind::Trait => tower_lsp::lsp_types::SymbolKind::CLASS,
                    SymbolKind::Enum => tower_lsp::lsp_types::SymbolKind::ENUM,
                    SymbolKind::EnumCase => tower_lsp::lsp_types::SymbolKind::ENUM_MEMBER,
                    SymbolKind::Function => tower_lsp::lsp_types::SymbolKind::FUNCTION,
                    SymbolKind::Method => tower_lsp::lsp_types::SymbolKind::METHOD,
                    SymbolKind::Constant => tower_lsp::lsp_types::SymbolKind::CONSTANT,
                    SymbolKind::Property => tower_lsp::lsp_types::SymbolKind::PROPERTY,
                };
                #[allow(deprecated)]
                Some(SymbolInformation {
                    name: sym.name.clone(),
                    kind,
                    tags: None,
                    deprecated: None,
                    location: Self::location(path, sym)?,
                    container_name: sym
                        .fqn
                        .rsplit_once(['\\', ':'])
                        .map(|(head, _)| head.trim_end_matches(':').to_string()),
                })
            })
            .collect();
        Ok(Some(infos))
    }
}

#[cfg(test)]
mod extract_method_tests {
    use super::*;

    fn edits(src: &str, start: usize, end: usize) -> Vec<TextEdit> {
        let uri = Url::parse("file:///tmp/x.php").unwrap();
        let Some(CodeActionOrCommand::CodeAction(action)) = extract_method_action(src, &uri, start, end)
        else {
            panic!("預期回傳 CodeAction");
        };
        action.edit.unwrap().changes.unwrap().remove(&uri).unwrap()
    }

    #[test]
    fn assigned_var_is_not_a_parameter() {
        let src = "<?php\n\nclass Calc\n{\n    public function run(): void\n    {\n        $a = 1;\n        $b = $a + 2;\n        echo $b;\n    }\n}\n";
        let start = analyze::byte_offset(src, 7, 8); // "$b = $a + 2;" 開頭
        let end = analyze::byte_offset(src, 8, 16); // "echo $b;" 結尾
        let edits = edits(src, start, end);
        let call = edits.iter().find(|e| e.new_text.contains("$this->extracted(")).unwrap();
        assert_eq!(call.new_text.trim(), "$this->extracted($a);");
        let def = edits.iter().find(|e| e.new_text.contains("private function extracted")).unwrap();
        assert!(def.new_text.contains("$b = $a + 2;"), "{}", def.new_text);
        assert!(def.new_text.contains("echo $b;"), "{}", def.new_text);
    }

    #[test]
    fn selection_outside_any_function_yields_no_action() {
        let src = "<?php\n\nclass Calc\n{\n    public $x = 1;\n}\n";
        let start = analyze::byte_offset(src, 4, 4);
        let end = analyze::byte_offset(src, 4, 15);
        let uri = Url::parse("file:///tmp/x.php").unwrap();
        assert!(extract_method_action(src, &uri, start, end).is_none());
    }
}
