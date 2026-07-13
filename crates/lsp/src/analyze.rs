//! 針對「當前開啟文件」的輕量分析：use 導入、游標 scope、補全情境、
//! `->` 鏈解析與區域變數型別推導。
//! 補全情境判斷刻意用字串掃描而非 AST——輸入到一半的程式碼語法樹不可靠。

use std::collections::HashMap;

pub use indexer::resolve::{resolve_class, resolve_type_hint};
use tree_sitter::{Node, Parser, Tree};

pub fn parse(src: &str) -> Option<Tree> {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_php::LANGUAGE_PHP.into())
        .ok()?;
    parser.parse(src, None)
}

/// byte offset → LSP Position（line + UTF-16 character），byte_offset 的反向。
pub fn position_at(src: &str, byte: usize) -> (u32, u32) {
    let byte = byte.min(src.len());
    let before = &src[..byte];
    let line = before.bytes().filter(|&b| b == b'\n').count() as u32;
    let line_start = before.rfind('\n').map_or(0, |i| i + 1);
    let character = src[line_start..byte].encode_utf16().count() as u32;
    (line, character)
}

/// LSP Position（行 + UTF-16 code unit）轉 byte offset。
pub fn byte_offset(src: &str, line: u32, character: u32) -> usize {
    let mut offset = 0usize;
    if line > 0 {
        let mut current = 0u32;
        let mut found = false;
        for (i, b) in src.bytes().enumerate() {
            if b == b'\n' {
                current += 1;
                if current == line {
                    offset = i + 1;
                    found = true;
                    break;
                }
            }
        }
        if !found {
            return src.len();
        }
    }
    let rest = &src[offset..];
    let mut units = 0u32;
    for (i, ch) in rest.char_indices() {
        if units >= character || ch == '\n' {
            return offset + i;
        }
        units += ch.len_utf16() as u32;
    }
    src.len()
}

/// 解析文件所有 `use` 導入：別名（或最後一段）→ FQN。
pub fn use_map(src: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    if let Some(tree) = parse(src) {
        indexer::resolve::collect_uses(tree.root_node(), src.as_bytes(), &mut map);
    }
    map
}

#[derive(Debug, Default, PartialEq)]
pub struct Scope {
    pub namespace: String,
    /// 游標所在的 class/interface/trait/enum FQN
    pub class_fqn: Option<String>,
}

/// 游標位置所在的 namespace 與類別。
pub fn scope_at(src: &str, offset: usize) -> Scope {
    let Some(tree) = parse(src) else {
        return Scope::default();
    };
    let root = tree.root_node();
    let bytes = src.as_bytes();

    let mut namespace = String::new();
    let mut cursor = root.walk();
    for child in root.named_children(&mut cursor) {
        if child.kind() != "namespace_definition" {
            continue;
        }
        let name = child
            .child_by_field_name("name")
            .map(|n| node_text(n, bytes))
            .unwrap_or_default();
        if let Some(body) = child.child_by_field_name("body") {
            if body.byte_range().contains(&offset) {
                namespace = name;
                break;
            }
        } else if child.start_byte() <= offset {
            namespace = name;
        }
    }

    let mut class_fqn = None;
    if let Some(mut node) = root.named_descendant_for_byte_range(offset, offset) {
        loop {
            if matches!(
                node.kind(),
                "class_declaration" | "interface_declaration" | "trait_declaration"
                    | "enum_declaration"
            ) {
                if let Some(name) = node.child_by_field_name("name") {
                    class_fqn = Some(indexer::resolve::join_ns(
                        &namespace,
                        &node_text(name, bytes),
                    ));
                }
                break;
            }
            match node.parent() {
                Some(parent) => node = parent,
                None => break,
            }
        }
    }

    Scope {
        namespace,
        class_fqn,
    }
}

/// 找出包住 `[start, end)` 選取範圍的最小函式/方法節點（回傳其 byte range）。
/// 供 Extract Method 決定新方法要插在哪、縮排跟誰看齊。
pub fn enclosing_function(src: &str, start: usize, end: usize) -> Option<(usize, usize)> {
    let tree = parse(src)?;
    let mut node = tree.root_node().named_descendant_for_byte_range(start, end)?;
    loop {
        if matches!(node.kind(), "function_definition" | "method_declaration") {
            return Some((node.start_byte(), node.end_byte()));
        }
        node = node.parent()?;
    }
}

/// 符號宣告處的展示資訊（hover / signature help 用）。
pub struct DeclInfo {
    /// 完整簽名（多行參數壓成一行），如 `public function f(int $a): bool`
    pub signature: String,
    /// 宣告前的 docblock 內文（已去掉 `/** */` 與行首 `*`）
    pub docblock: Option<String>,
}

/// 從符號的宣告位置（tree-sitter 0-based line/col）擷取簽名與 docblock。
/// `@method` 合成符號的位置落在 docblock 註解內，簽名就是該註解行本身。
pub fn declaration_info(src: &str, line: u32, column: u32) -> Option<DeclInfo> {
    let offset = byte_offset(src, line, column);
    let tree = parse(src)?;
    let mut node = tree
        .root_node()
        .named_descendant_for_byte_range(offset, offset)?;

    if node.kind() == "comment" {
        let sig = src
            .lines()
            .nth(line as usize)?
            .trim()
            .trim_start_matches('*')
            .trim()
            .to_string();
        return Some(DeclInfo { signature: sig, docblock: None });
    }

    loop {
        match node.kind() {
            "function_definition" | "method_declaration" | "class_declaration"
            | "interface_declaration" | "trait_declaration" | "enum_declaration" => {
                let end = node
                    .child_by_field_name("body")
                    .map(|b| b.start_byte())
                    .unwrap_or(node.end_byte());
                return Some(DeclInfo {
                    signature: squash_ws(&src[node.start_byte()..end]),
                    docblock: docblock_before(node, src),
                });
            }
            "property_declaration" | "const_declaration" | "enum_case" => {
                return Some(DeclInfo {
                    signature: squash_ws(&src[node.start_byte()..node.end_byte()]),
                    docblock: docblock_before(node, src),
                });
            }
            _ => node = node.parent()?,
        }
    }
}

/// 節點前一個兄弟若是 `/** */` docblock，取其內文。
fn docblock_before(node: tree_sitter::Node, src: &str) -> Option<String> {
    let prev = node.prev_named_sibling()?;
    if prev.kind() != "comment" {
        return None;
    }
    let text = &src[prev.start_byte()..prev.end_byte()];
    if !text.starts_with("/**") {
        return None;
    }
    let body = text
        .trim_start_matches("/**")
        .trim_end_matches("*/")
        .lines()
        .map(|l| l.trim().trim_start_matches('*').trim())
        .collect::<Vec<_>>()
        .join("\n");
    let body = body.trim().to_string();
    (!body.is_empty()).then_some(body)
}

fn squash_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 游標所在的函式呼叫上下文：回傳 callee 最後一個字元的 offset 與目前參數序號
/// （游標前同層逗號數）。掃不到未配對的 `(` 或跨越 `;` 就回 None。
pub fn call_context(src: &str, offset: usize) -> Option<(usize, u32)> {
    let bytes = src.as_bytes();
    let mut depth = 0i32;
    let mut commas = 0u32;
    let mut i = offset.min(bytes.len());
    let floor = i.saturating_sub(4096); // 呼叫式不會太長，別掃整份文件
    while i > floor {
        i -= 1;
        match bytes[i] {
            b')' | b']' | b'}' => depth += 1,
            b'(' if depth == 0 => {
                let mut j = i;
                while j > 0 && bytes[j - 1].is_ascii_whitespace() {
                    j -= 1;
                }
                if j == 0 {
                    return None;
                }
                return Some((j - 1, commas));
            }
            b'[' | b'{' if depth == 0 => commas = 0, // 內層字面值的逗號不算參數
            b'(' | b'[' | b'{' => depth -= 1,
            b',' if depth == 0 => commas += 1,
            b'"' | b'\'' => {
                // 粗略跳過字串字面值：往回找成對引號
                let quote = bytes[i];
                while i > floor && bytes[i - 1] != quote {
                    i -= 1;
                }
                i = i.saturating_sub(1);
            }
            b';' if depth == 0 => return None,
            _ => {}
        }
    }
    None
}

/// 從簽名字串拆出參數清單（頂層逗號分割）。
pub fn split_params(signature: &str) -> Vec<String> {
    let start = match signature.find('(') {
        Some(i) => i + 1,
        None => return Vec::new(),
    };
    let end = signature.rfind(')').unwrap_or(signature.len());
    if end <= start {
        return Vec::new();
    }
    let inner = &signature[start..end];
    let mut params = Vec::new();
    let mut depth = 0i32;
    let mut cur = String::new();
    for ch in inner.chars() {
        match ch {
            '(' | '[' | '{' => depth += 1,
            ')' | ']' | '}' => depth -= 1,
            ',' if depth == 0 => {
                params.push(cur.trim().to_string());
                cur.clear();
                continue;
            }
            _ => {}
        }
        cur.push(ch);
    }
    if !cur.trim().is_empty() {
        params.push(cur.trim().to_string());
    }
    params
}

/// `->` 鏈的一段：`$this->user->getName()` 拆成 `$this`、`user`、`getName()`。
#[derive(Debug, Clone, PartialEq)]
pub struct ChainSeg {
    pub name: String,
    pub is_call: bool,
}

/// 從 `end`（不含，通常指向最後一個 `->` 的起點）往左取出完整成員存取鏈。
pub fn chain_before(src: &str, mut end: usize) -> Vec<ChainSeg> {
    let bytes = src.as_bytes();
    let mut segs = Vec::new();
    loop {
        while end > 0 && bytes[end - 1].is_ascii_whitespace() {
            end -= 1;
        }
        // 方法呼叫：跳過括號配對
        let mut is_call = false;
        if end > 0 && bytes[end - 1] == b')' {
            let mut depth = 0i32;
            while end > 0 {
                match bytes[end - 1] {
                    b')' => depth += 1,
                    b'(' => depth -= 1,
                    _ => {}
                }
                end -= 1;
                if depth == 0 {
                    break;
                }
            }
            is_call = true;
        }
        let stop = end;
        let mut start = end;
        while start > 0 && (is_word_byte(bytes[start - 1]) || bytes[start - 1] == b'$') {
            start -= 1;
        }
        if start == stop {
            segs.clear(); // 鏈頭不是識別字（如 method() 回傳直接再呼叫），放棄
            break;
        }
        segs.push(ChainSeg {
            name: src[start..stop].to_string(),
            is_call,
        });
        end = start;
        if end >= 2 && &src[end - 2..end] == "->" {
            end -= 2;
        } else {
            break;
        }
    }
    segs.reverse();
    segs
}

#[derive(Debug, PartialEq)]
pub enum CompletionCtx {
    /// `$obj->a->b->prefix` 的成員鏈（不含 prefix）
    Member {
        chain: Vec<ChainSeg>,
        prefix: String,
    },
    /// `Name::prefix`
    Static { class: String, prefix: String },
    /// `new prefix`
    ClassName { prefix: String },
    /// 一般識別字字首
    Word { prefix: String },
    None,
}

/// 從游標前的單行內容判斷補全情境。
pub fn completion_context(line_prefix: &str) -> CompletionCtx {
    let bytes = line_prefix.as_bytes();
    let mut i = bytes.len();
    while i > 0 && is_word_byte(bytes[i - 1]) {
        i -= 1;
    }
    let prefix = line_prefix[i..].to_string();
    let head = &line_prefix[..i];

    if head.ends_with("->") {
        let chain = chain_before(head, head.len() - 2);
        if chain.is_empty() {
            return CompletionCtx::None;
        }
        return CompletionCtx::Member { chain, prefix };
    }
    if head.ends_with("::") {
        return CompletionCtx::Static {
            class: token_before(head, head.len() - 2, true),
            prefix,
        };
    }
    let trimmed = head.trim_end();
    if trimmed.ends_with("new")
        && trimmed.len() != head.len()
        && !trimmed[..trimmed.len() - 3].ends_with(|c: char| c.is_alphanumeric() || c == '_')
    {
        return CompletionCtx::ClassName { prefix };
    }
    if prefix.is_empty() {
        CompletionCtx::None
    } else {
        CompletionCtx::Word { prefix }
    }
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Access {
    Bare,
    Arrow,
    DoubleColon,
}

#[derive(Debug)]
pub struct WordRef {
    /// 游標下的識別字（不含 `$` 與 namespace）
    pub word: String,
    /// Bare 時：含 namespace 分隔符的完整 token（如 `Models\User`）
    pub qualified: String,
    pub access: Access,
    /// DoubleColon 時：`::` 左側 token
    pub owner: Option<String>,
    /// Arrow 時：`->` 左側的完整鏈
    pub owner_chain: Vec<ChainSeg>,
}

/// 取出游標下的識別字與其存取方式（`->`、`::` 或裸名）。
pub fn word_at(src: &str, offset: usize) -> Option<WordRef> {
    let bytes = src.as_bytes();
    let len = bytes.len();
    let mut pos = offset.min(len);
    // 游標常落在識別字後一格，往左修正
    if pos >= len || !is_word_byte(bytes[pos]) {
        if pos == 0 || !is_word_byte(bytes[pos - 1]) {
            return None;
        }
        pos -= 1;
    }
    let mut start = pos;
    while start > 0 && is_word_byte(bytes[start - 1]) {
        start -= 1;
    }
    let mut end = pos + 1;
    while end < len && is_word_byte(bytes[end]) {
        end += 1;
    }
    let word = src[start..end].to_string();

    let (access, owner, owner_chain) = if start >= 2 && &src[start - 2..start] == "->" {
        (Access::Arrow, None, chain_before(src, start - 2))
    } else if start >= 2 && &src[start - 2..start] == "::" {
        (
            Access::DoubleColon,
            Some(token_before(src, start - 2, true)),
            Vec::new(),
        )
    } else {
        (Access::Bare, None, Vec::new())
    };

    // 裸名時向左收集 namespace 片段
    let mut qstart = start;
    if access == Access::Bare {
        while qstart > 0 && (is_word_byte(bytes[qstart - 1]) || bytes[qstart - 1] == b'\\') {
            qstart -= 1;
        }
    }
    Some(WordRef {
        word,
        qualified: src[qstart..end].to_string(),
        access,
        owner,
        owner_chain,
    })
}

/// 推導區域變數的型別（回傳未解析的原始型別名）。
/// 依序嘗試：docblock `@var`/`@param` → typed 參數 → `new X()` 賦值。
pub fn infer_var_type(src: &str, var: &str, offset: usize) -> Option<String> {
    if let Some(t) = docblock_type(src, var, offset) {
        return Some(t);
    }
    let tree = parse(src)?;
    let root = tree.root_node();
    let bytes = src.as_bytes();
    let clamped = offset.min(src.len());
    let node = root.named_descendant_for_byte_range(clamped, clamped)?;

    // 由內往外找 enclosing function/method
    let mut func = None;
    let mut cur = Some(node);
    while let Some(n) = cur {
        if matches!(
            n.kind(),
            "function_definition" | "method_declaration" | "anonymous_function" | "arrow_function"
        ) {
            func = Some(n);
            break;
        }
        cur = n.parent();
    }

    // typed 參數
    if let Some(params) = func.and_then(|f| f.child_by_field_name("parameters")) {
        let mut c = params.walk();
        for p in params.named_children(&mut c) {
            if !matches!(p.kind(), "simple_parameter" | "property_promotion_parameter") {
                continue;
            }
            let name = p
                .child_by_field_name("name")
                .map(|n| node_text(n, bytes))
                .unwrap_or_default();
            if name == var {
                if let Some(t) = p.child_by_field_name("type") {
                    return Some(node_text(t, bytes));
                }
            }
        }
    }

    // offset 之前最近的 `$var = new X()` 賦值
    let scope_node = func.unwrap_or(root);
    let mut best: Option<(usize, String)> = None;
    find_new_assignment(scope_node, bytes, var, clamped, &mut best);
    best.map(|(_, t)| t)
}

fn find_new_assignment(
    node: Node,
    src: &[u8],
    var: &str,
    offset: usize,
    best: &mut Option<(usize, String)>,
) {
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        if child.start_byte() >= offset {
            return;
        }
        if child.kind() == "assignment_expression" {
            let left = child
                .child_by_field_name("left")
                .map(|n| node_text(n, src))
                .unwrap_or_default();
            if left == var {
                if let Some(right) = child.child_by_field_name("right") {
                    if right.kind() == "object_creation_expression" {
                        let class = right
                            .named_children(&mut right.walk())
                            .find(|n| matches!(n.kind(), "name" | "qualified_name"))
                            .map(|n| node_text(n, src));
                        if let Some(class) = class {
                            if best.as_ref().is_none_or(|(pos, _)| child.start_byte() > *pos) {
                                *best = Some((child.start_byte(), class));
                            }
                        }
                    }
                }
            }
        }
        find_new_assignment(child, src, var, offset, best);
    }
}

/// 掃 docblock 註解：`@var Type $var`（取 offset 前最近一筆）與 `@param Type $var`。
fn docblock_type(src: &str, var: &str, offset: usize) -> Option<String> {
    let head = &src[..offset.min(src.len())];
    let mut result = None;
    for tag in ["@var", "@param"] {
        let mut from = 0;
        while let Some(pos) = head[from..].find(tag) {
            let after = &head[from + pos + tag.len()..];
            from += pos + tag.len();
            let mut parts = after.split_whitespace();
            let (Some(ty), Some(name)) = (parts.next(), parts.next()) else {
                continue;
            };
            if name == var && ty.chars().next().is_some_and(|c| c != '$') {
                result = Some(ty.to_string()); // 持續覆寫 → 最近一筆
            }
        }
        if result.is_some() {
            return result;
        }
    }
    None
}

/// 從 `end`（不含）往左取一個 token（word/`$`，`with_ns` 時含 `\`）。
fn token_before(src: &str, end: usize, with_ns: bool) -> String {
    let bytes = src.as_bytes();
    let mut start = end;
    while start > 0 {
        let b = bytes[start - 1];
        if is_word_byte(b) || b == b'$' || (with_ns && b == b'\\') {
            start -= 1;
        } else {
            break;
        }
    }
    src[start..end].to_string()
}

fn is_word_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

fn node_text(node: Node, src: &[u8]) -> String {
    node.utf8_text(src).unwrap_or_default().to_string()
}

/// byte offset → LSP Position（UTF-16 code units）。
pub fn position_of(src: &str, offset: usize) -> (u32, u32) {
    let offset = offset.min(src.len());
    let line = src[..offset].matches('\n').count() as u32;
    let line_start = src[..offset].rfind('\n').map_or(0, |i| i + 1);
    let character = src[line_start..offset].encode_utf16().count() as u32;
    (line, character)
}

/// 游標下識別字的 byte 範圍（供 rename 用）。
pub fn word_range_at(src: &str, offset: usize) -> Option<(usize, usize)> {
    let bytes = src.as_bytes();
    let len = bytes.len();
    let mut pos = offset.min(len);
    if pos >= len || !is_word_byte(bytes[pos]) {
        if pos == 0 || !is_word_byte(bytes[pos - 1]) {
            return None;
        }
        pos -= 1;
    }
    let mut start = pos;
    while start > 0 && is_word_byte(bytes[start - 1]) {
        start -= 1;
    }
    let mut end = pos + 1;
    while end < len && is_word_byte(bytes[end]) {
        end += 1;
    }
    Some((start, end))
}

/// 算出插入 `use FQN;` 的位置與文字：優先接在最後一條 use 之後，
/// 其次 namespace 宣告後，再退到 `<?php` 後。
pub fn use_insert_edit(src: &str, fqn: &str) -> (u32, String) {
    let mut ns_line: Option<u32> = None;
    let mut last_use: Option<u32> = None;
    for (i, line) in src.lines().enumerate() {
        let t = line.trim_start();
        if t.starts_with("namespace ") {
            ns_line = Some(i as u32);
        } else if t.starts_with("use ") {
            last_use = Some(i as u32);
        } else if t.starts_with("class ")
            || t.starts_with("abstract ")
            || t.starts_with("final ")
            || t.starts_with("interface ")
            || t.starts_with("trait ")
            || t.starts_with("enum ")
            || t.starts_with("function ")
        {
            break;
        }
    }
    if let Some(line) = last_use {
        (line + 1, format!("use {fqn};\n"))
    } else if let Some(line) = ns_line {
        (line + 1, format!("\nuse {fqn};\n"))
    } else {
        (1, format!("\nuse {fqn};\n"))
    }
}

/// File Structure / documentSymbol 用的階層符號。
pub struct DocSymbol {
    pub name: String,
    /// 補充資訊：方法/函式的參數與回傳型別、屬性/常數的型別
    pub detail: Option<String>,
    /// class | interface | trait | enum | function | method | constructor |
    /// property | const | case
    pub kind: &'static str,
    /// 整個宣告的 byte 範圍
    pub start: usize,
    pub end: usize,
    /// 名稱本身的 byte 範圍（跳轉目標）
    pub sel_start: usize,
    pub sel_end: usize,
    pub children: Vec<DocSymbol>,
}

/// 文件的階層結構：類別/介面/trait/enum 與其成員、頂層函式。
pub fn document_symbols(src: &str) -> Vec<DocSymbol> {
    let Some(tree) = parse(src) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    collect_doc_symbols(tree.root_node(), src.as_bytes(), &mut out);
    out
}

fn collect_doc_symbols(node: Node, bytes: &[u8], out: &mut Vec<DocSymbol>) {
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        match child.kind() {
            "class_declaration" | "interface_declaration" | "trait_declaration"
            | "enum_declaration" => {
                let kind = match child.kind() {
                    "interface_declaration" => "interface",
                    "trait_declaration" => "trait",
                    "enum_declaration" => "enum",
                    _ => "class",
                };
                if let Some(mut sym) = named_symbol(child, bytes, kind) {
                    if let Some(body) = child.child_by_field_name("body") {
                        collect_doc_symbols(body, bytes, &mut sym.children);
                    }
                    out.push(sym);
                }
            }
            "function_definition" => {
                if let Some(mut sym) = named_symbol(child, bytes, "function") {
                    sym.detail = callable_detail(child, bytes);
                    out.push(sym);
                }
            }
            "method_declaration" => {
                if let Some(mut sym) = named_symbol(child, bytes, "method") {
                    if sym.name == "__construct" {
                        sym.kind = "constructor";
                    }
                    sym.detail = callable_detail(child, bytes);
                    out.push(sym);
                }
            }
            "property_declaration" => {
                let ty = child
                    .child_by_field_name("type")
                    .map(|t| node_text(t, bytes));
                let mut c = child.walk();
                for el in child.named_children(&mut c) {
                    if el.kind() != "property_element" {
                        continue;
                    }
                    let Some(name_node) = el.named_child(0) else {
                        continue;
                    };
                    out.push(DocSymbol {
                        name: node_text(name_node, bytes),
                        detail: ty.clone(),
                        kind: "property",
                        start: child.start_byte(),
                        end: child.end_byte(),
                        sel_start: name_node.start_byte(),
                        sel_end: name_node.end_byte(),
                        children: Vec::new(),
                    });
                }
            }
            "const_declaration" => {
                let mut c = child.walk();
                for el in child.named_children(&mut c) {
                    if el.kind() != "const_element" {
                        continue;
                    }
                    let Some(name_node) = el.named_child(0) else {
                        continue;
                    };
                    out.push(DocSymbol {
                        name: node_text(name_node, bytes),
                        detail: None,
                        kind: "const",
                        start: child.start_byte(),
                        end: child.end_byte(),
                        sel_start: name_node.start_byte(),
                        sel_end: name_node.end_byte(),
                        children: Vec::new(),
                    });
                }
            }
            "enum_case" => {
                if let Some(sym) = named_symbol(child, bytes, "case") {
                    out.push(sym);
                }
            }
            // namespace 本體、頂層 if 區塊等透明往下掃；函式本體不會進來
            // （function/method 在上面已整個接走，不遞迴其 body）
            _ => collect_doc_symbols(child, bytes, out),
        }
    }
}

/// 有 `name` field 的宣告 → DocSymbol 骨架。
fn named_symbol(node: Node, bytes: &[u8], kind: &'static str) -> Option<DocSymbol> {
    let name_node = node.child_by_field_name("name")?;
    Some(DocSymbol {
        name: node_text(name_node, bytes),
        detail: None,
        kind,
        start: node.start_byte(),
        end: node.end_byte(),
        sel_start: name_node.start_byte(),
        sel_end: name_node.end_byte(),
        children: Vec::new(),
    })
}

/// `(參數): 回傳型別`，多行參數壓成一行。
fn callable_detail(node: Node, bytes: &[u8]) -> Option<String> {
    let params = node
        .child_by_field_name("parameters")
        .map(|p| squash_ws(&node_text(p, bytes)))
        .unwrap_or_else(|| "()".into());
    let ret = node
        .child_by_field_name("return_type")
        .map(|r| format!(": {}", node_text(r, bytes)))
        .unwrap_or_default();
    Some(format!("{params}{ret}"))
}

/// 「移除未使用的導入」的刪除範圍。`clause` 是 use clause 的 byte 範圍。
/// 整行只有這一條 import 就刪整行；group use 成員則連相鄰逗號一起刪。
pub fn remove_import_edit(src: &str, clause: (usize, usize)) -> (usize, usize) {
    let (start, end) = clause;
    let line_start = src[..start].rfind('\n').map_or(0, |i| i + 1);
    let line_end = src[start..].find('\n').map_or(src.len(), |i| start + i);
    let line = &src[line_start..line_end];
    let t = line.trim();
    if t.starts_with("use ") && t.ends_with(';') && !t.contains('{') {
        // 獨立的一行 use（含 `use A, B;` 只有單一 clause 的情況）
        let del_end = if line_end < src.len() { line_end + 1 } else { line_end };
        return (line_start, del_end);
    }
    // group use 成員：吃掉後面的逗號與空白，否則吃掉前面的逗號
    let bytes = src.as_bytes();
    let mut e = end;
    while e < bytes.len() && (bytes[e] as char).is_whitespace() {
        e += 1;
    }
    if e < bytes.len() && bytes[e] == b',' {
        e += 1;
        while e < bytes.len() && bytes[e] == b' ' {
            e += 1;
        }
        return (start, e);
    }
    let mut s = start;
    while s > 0 && (bytes[s - 1] as char).is_whitespace() {
        s -= 1;
    }
    if s > 0 && bytes[s - 1] == b',' {
        s -= 1;
    }
    (s, end)
}

/// 「移除未使用的變數」的編輯：`var_start` 是賦值左側 `$x` 的起點。
/// 右側含呼叫（可能有副作用）就只刪 `$x = `，否則刪整個敘述（含整行）。
/// 回傳 (刪除起點, 刪除終點, 是否保留右側)。
pub fn remove_assignment_edit(src: &str, var_start: usize) -> Option<(usize, usize, bool)> {
    let tree = parse(src)?;
    let mut node = tree
        .root_node()
        .named_descendant_for_byte_range(var_start, var_start + 1)?;
    let assign = loop {
        if node.kind() == "assignment_expression" {
            break node;
        }
        node = node.parent()?;
    };
    let right = assign.child_by_field_name("right")?;
    if subtree_has_call(right) {
        return Some((assign.start_byte(), right.start_byte(), true));
    }
    // 刪整個敘述；若敘述獨占一行，連縮排與換行一起刪
    let stmt = assign.parent().filter(|p| p.kind() == "expression_statement")?;
    let (start, end) = (stmt.start_byte(), stmt.end_byte());
    let line_start = src[..start].rfind('\n').map_or(0, |i| i + 1);
    let line_end = src[start..].find('\n').map_or(src.len(), |i| start + i);
    if src[line_start..start].trim().is_empty() && src[end..line_end].trim().is_empty() {
        let del_end = if line_end < src.len() { line_end + 1 } else { line_end };
        return Some((line_start, del_end, false));
    }
    Some((start, end, false))
}

fn subtree_has_call(node: Node) -> bool {
    if matches!(
        node.kind(),
        "function_call_expression" | "member_call_expression" | "scoped_call_expression"
            | "object_creation_expression" | "nullsafe_member_call_expression"
    ) {
        return true;
    }
    let mut cursor = node.walk();
    let found = node.children(&mut cursor).any(subtree_has_call);
    found
}

#[cfg(test)]
mod quickfix_tests {
    use super::*;

    #[test]
    fn removes_whole_use_line() {
        let src = "<?php\nnamespace A;\nuse App\\Models\\Post;\nuse App\\Models\\User;\n$u = new User();\n";
        let clause_start = src.find("App\\Models\\Post").unwrap();
        let (s, e) = remove_import_edit(src, (clause_start, clause_start + "App\\Models\\Post".len()));
        assert_eq!(&src[s..e], "use App\\Models\\Post;\n");
    }

    #[test]
    fn removes_group_use_member_with_comma() {
        let src = "<?php\nuse App\\Models\\{User, Post};\nnew User();\n";
        let start = src.find("Post").unwrap();
        let (s, e) = remove_import_edit(src, (start, start + 4));
        assert_eq!(&src[s..e], ", Post", "{}", &src[s..e]);
        let start = src.find("User").unwrap();
        let (s, e) = remove_import_edit(src, (start, start + 4));
        assert_eq!(&src[s..e], "User, ");
    }

    #[test]
    fn removes_assignment_statement_whole_line() {
        let src = "<?php\nfunction f() {\n    $dead = 1 + 2;\n    echo 'hi';\n}\n";
        let var = src.find("$dead").unwrap();
        let (s, e, kept) = remove_assignment_edit(src, var).unwrap();
        assert!(!kept);
        assert_eq!(&src[s..e], "    $dead = 1 + 2;\n");
    }

    #[test]
    fn keeps_rhs_call_with_side_effects() {
        let src = "<?php\nfunction f() {\n    $dead = doWork(1);\n}\n";
        let var = src.find("$dead").unwrap();
        let (s, e, kept) = remove_assignment_edit(src, var).unwrap();
        assert!(kept);
        assert_eq!(&src[s..e], "$dead = ");
    }
}

#[cfg(test)]
mod doc_symbol_tests {
    use super::*;

    #[test]
    fn nested_class_members_and_top_level_function() {
        let src = "<?php\nnamespace App;\nclass User {\n    public const ROLE = 'a';\n    private ?string $email = null;\n    public function __construct() {}\n    public function getName(int $x): string {\n        $f = function () { return 1; };\n        return 'n';\n    }\n}\nfunction helper(): void {}\n";
        let syms = document_symbols(src);
        assert_eq!(syms.len(), 2, "頂層應是 User 與 helper");
        let user = &syms[0];
        assert_eq!((user.name.as_str(), user.kind), ("User", "class"));
        let kinds: Vec<_> = user.children.iter().map(|c| (c.name.as_str(), c.kind)).collect();
        assert_eq!(
            kinds,
            vec![
                ("ROLE", "const"),
                ("$email", "property"),
                ("__construct", "constructor"),
                ("getName", "method"),
            ]
        );
        let get_name = &user.children[3];
        assert_eq!(get_name.detail.as_deref(), Some("(int $x): string"));
        assert!(get_name.children.is_empty(), "方法內的 closure 不應出現");
        assert_eq!((syms[1].name.as_str(), syms[1].kind), ("helper", "function"));
    }

    #[test]
    fn enum_and_interface() {
        let src = "<?php\nenum Status: string {\n    case Active = 'a';\n    public function label(): string { return 'x'; }\n}\ninterface Nameable {\n    public function name(): string;\n}\n";
        let syms = document_symbols(src);
        assert_eq!((syms[0].name.as_str(), syms[0].kind), ("Status", "enum"));
        assert_eq!(
            syms[0].children.iter().map(|c| c.kind).collect::<Vec<_>>(),
            vec!["case", "method"]
        );
        assert_eq!((syms[1].name.as_str(), syms[1].kind), ("Nameable", "interface"));
        assert_eq!(syms[1].children[0].kind, "method");
    }
}

#[cfg(test)]
mod decl_info_tests {
    use super::*;

    const SRC: &str = "<?php\nclass Foo\n{\n    /**\n     * 存檔並回傳結果。\n     *\n     * @return bool 是否成功\n     */\n    public function save(\n        int $flags,\n        ?string $note = null,\n    ): bool {\n        return true;\n    }\n}\n";

    #[test]
    fn signature_squashes_multiline_params_and_extracts_docblock() {
        // save 的 method_declaration 起點在第 8 行（0-based）
        let info = declaration_info(SRC, 8, 4).unwrap();
        assert_eq!(
            info.signature,
            "public function save( int $flags, ?string $note = null, ): bool"
        );
        let doc = info.docblock.unwrap();
        assert!(doc.contains("存檔並回傳結果。"), "{doc}");
        assert!(doc.contains("@return bool"), "{doc}");
    }

    #[test]
    fn at_method_annotation_line_is_its_own_signature() {
        let src = "<?php\n/**\n * @method static Foo make(int $x)\n */\nclass F {}\n";
        let info = declaration_info(src, 2, 3).unwrap();
        assert_eq!(info.signature, "@method static Foo make(int $x)");
        assert!(info.docblock.is_none());
    }

    #[test]
    fn call_context_counts_top_level_commas_only() {
        let src = "<?php\nf($a, [1, 2], ";
        let (callee_end, commas) = call_context(src, src.len()).unwrap();
        assert_eq!(&src[callee_end..callee_end + 1], "f");
        assert_eq!(commas, 2);
    }

    #[test]
    fn call_context_ignores_commas_in_strings_and_stops_at_semicolon() {
        let src = "<?php\ng('a,b', ";
        let (_, commas) = call_context(src, src.len()).unwrap();
        assert_eq!(commas, 1);
        assert!(call_context("<?php\n$x = 1; ", 11).is_none());
    }

    #[test]
    fn split_params_handles_nested_defaults() {
        let sig = "function f(int $a, array $b = [1, 2], ?User $c = null): void";
        assert_eq!(
            split_params(sig),
            vec!["int $a", "array $b = [1, 2]", "?User $c = null"]
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const DOC: &str = r#"<?php

namespace App\Http;

use App\Models\User;
use App\Enums\Status as St;
use App\Models\{Post, Tag as T};
use function App\Support\str_slugify;

class UserController
{
    public function show(int $id, User $request): void
    {
        $u = new User();
        /** @var Post $doc */
        $doc->save();
    }
}
"#;

    #[test]
    fn parses_use_map_with_alias_and_group() {
        let uses = use_map(DOC);
        assert_eq!(uses["User"], "App\\Models\\User");
        assert_eq!(uses["St"], "App\\Enums\\Status");
        assert_eq!(uses["Post"], "App\\Models\\Post");
        assert_eq!(uses["T"], "App\\Models\\Tag");
        assert_eq!(uses["str_slugify"], "App\\Support\\str_slugify");
    }

    #[test]
    fn scope_inside_method() {
        let offset = DOC.find("$u = new").unwrap();
        let scope = scope_at(DOC, offset);
        assert_eq!(scope.namespace, "App\\Http");
        assert_eq!(scope.class_fqn.as_deref(), Some("App\\Http\\UserController"));
    }

    #[test]
    fn resolves_class_names() {
        let uses = use_map(DOC);
        assert_eq!(resolve_class("User", "App\\Http", &uses), "App\\Models\\User");
        assert_eq!(resolve_class("St", "App\\Http", &uses), "App\\Enums\\Status");
        assert_eq!(resolve_class("\\Foo\\Bar", "App\\Http", &uses), "Foo\\Bar");
        assert_eq!(resolve_class("Local", "App\\Http", &uses), "App\\Http\\Local");
    }

    #[test]
    fn completion_contexts() {
        assert_eq!(
            completion_context("        $this->ren"),
            CompletionCtx::Member {
                chain: vec![ChainSeg { name: "$this".into(), is_call: false }],
                prefix: "ren".into()
            }
        );
        assert_eq!(
            completion_context("$this->user->getName()->fo"),
            CompletionCtx::Member {
                chain: vec![
                    ChainSeg { name: "$this".into(), is_call: false },
                    ChainSeg { name: "user".into(), is_call: false },
                    ChainSeg { name: "getName".into(), is_call: true },
                ],
                prefix: "fo".into()
            }
        );
        assert_eq!(
            completion_context("        User::find"),
            CompletionCtx::Static {
                class: "User".into(),
                prefix: "find".into()
            }
        );
        assert_eq!(
            completion_context("$u = new Us"),
            CompletionCtx::ClassName { prefix: "Us".into() }
        );
        assert_eq!(
            completion_context("        str_slu"),
            CompletionCtx::Word { prefix: "str_slu".into() }
        );
        assert_eq!(completion_context("    "), CompletionCtx::None);
    }

    #[test]
    fn word_at_detects_access() {
        let src = "$this->render(); User::findById($id); new Models\\User();";
        let w = word_at(src, src.find("render").unwrap() + 2).unwrap();
        assert_eq!(w.word, "render");
        assert_eq!(w.access, Access::Arrow);
        assert_eq!(w.owner_chain, vec![ChainSeg { name: "$this".into(), is_call: false }]);

        let w = word_at(src, src.find("findById").unwrap()).unwrap();
        assert_eq!(w.access, Access::DoubleColon);
        assert_eq!(w.owner.as_deref(), Some("User"));

        let w = word_at(src, src.rfind("User").unwrap()).unwrap();
        assert_eq!(w.access, Access::Bare);
        assert_eq!(w.qualified, "Models\\User");
    }

    #[test]
    fn computes_use_insert_edit() {
        // 已有 use → 接在最後一條之後
        let (line, text) = use_insert_edit(DOC, "App\\Contracts\\Repository");
        let last_use_line = DOC
            .lines()
            .enumerate()
            .filter(|(_, l)| l.trim_start().starts_with("use "))
            .map(|(i, _)| i as u32)
            .last()
            .unwrap();
        assert_eq!(line, last_use_line + 1);
        assert_eq!(text, "use App\\Contracts\\Repository;\n");

        // 只有 namespace → 其後插入
        let src = "<?php\n\nnamespace X;\n\nclass A {}\n";
        let (line, text) = use_insert_edit(src, "Y\\Z");
        assert_eq!(line, 3);
        assert!(text.starts_with('\n'));

        // 純腳本 → <?php 後
        let (line, _) = use_insert_edit("<?php\necho 1;\n", "Y\\Z");
        assert_eq!(line, 1);
    }

    #[test]
    fn word_range_and_position_roundtrip() {
        let offset = DOC.find("save").unwrap();
        let (start, end) = word_range_at(DOC, offset + 2).unwrap();
        assert_eq!(&DOC[start..end], "save");
        let (line, ch) = position_of(DOC, start);
        assert_eq!(byte_offset(DOC, line, ch), start);
    }

    #[test]
    fn infers_var_types() {
        // new 賦值
        let offset = DOC.len();
        assert_eq!(infer_var_type(DOC, "$u", offset).as_deref(), Some("User"));
        // typed 參數
        assert_eq!(
            infer_var_type(DOC, "$request", DOC.find("$u = new").unwrap()).as_deref(),
            Some("User")
        );
        // docblock @var
        assert_eq!(
            infer_var_type(DOC, "$doc", DOC.find("$doc->save").unwrap()).as_deref(),
            Some("Post")
        );
        // 賦值在 offset 之後 → 不算
        assert_eq!(infer_var_type(DOC, "$u", DOC.find("$u = new").unwrap()), None);
    }
}
