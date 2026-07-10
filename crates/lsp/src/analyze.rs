//! 針對「當前開啟文件」的輕量分析：use 導入、游標 scope、補全情境。
//! 補全情境判斷刻意用字串掃描而非 AST——輸入到一半的程式碼語法樹不可靠。

use std::collections::HashMap;

use tree_sitter::{Node, Parser, Tree};

pub fn parse(src: &str) -> Option<Tree> {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_php::LANGUAGE_PHP.into())
        .ok()?;
    parser.parse(src, None)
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

/// 解析文件所有 `use` 導入：別名（或最後一段）→ FQN。含 group use 與 `as` 別名。
pub fn use_map(src: &str) -> HashMap<String, String> {
    let mut map = HashMap::new();
    let Some(tree) = parse(src) else {
        return map;
    };
    collect_uses(tree.root_node(), src.as_bytes(), &mut map);
    map
}

fn collect_uses(node: Node, src: &[u8], map: &mut HashMap<String, String>) {
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        if child.kind() != "namespace_use_declaration" {
            // use 只會出現在頂層或括號式 namespace 本體內
            if matches!(child.kind(), "namespace_definition" | "compound_statement"
                | "declaration_list" | "program")
            {
                collect_uses(child, src, map);
            }
            continue;
        }
        let mut prefix = String::new();
        let mut clauses = Vec::new();
        let mut c = child.walk();
        for n in child.named_children(&mut c) {
            match n.kind() {
                // group use 的共同前綴：use App\Models\{User, Post};
                "namespace_name" => prefix = node_text(n, src),
                "namespace_use_clause" => clauses.push(n),
                "namespace_use_group" => {
                    let mut g = n.walk();
                    for item in n.named_children(&mut g) {
                        clauses.push(item);
                    }
                }
                _ => {}
            }
        }
        for clause in clauses {
            let Some(path_node) = clause.named_child(0) else {
                continue;
            };
            let path = node_text(path_node, src);
            let full = if prefix.is_empty() {
                path.clone()
            } else {
                format!("{prefix}\\{path}")
            };
            let alias = clause
                .child_by_field_name("alias")
                .map(|n| node_text(n, src))
                .unwrap_or_else(|| {
                    path.rsplit('\\').next().unwrap_or(&path).to_string()
                });
            map.insert(alias, full);
        }
    }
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
                    class_fqn = Some(join_ns(&namespace, &node_text(name, bytes)));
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

/// 依 PHP 名稱解析規則把（可能含 namespace 的）類別名解析成 FQN。
pub fn resolve_class(name: &str, namespace: &str, uses: &HashMap<String, String>) -> String {
    if let Some(absolute) = name.strip_prefix('\\') {
        return absolute.to_string();
    }
    if let Some((first, rest)) = name.split_once('\\') {
        if let Some(base) = uses.get(first) {
            return format!("{base}\\{rest}");
        }
        return join_ns(namespace, name);
    }
    if let Some(fqn) = uses.get(name) {
        return fqn.clone();
    }
    join_ns(namespace, name)
}

#[derive(Debug, PartialEq)]
pub enum CompletionCtx {
    /// `$obj->prefix`，object 含 `$`
    Member { object: String, prefix: String },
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
        return CompletionCtx::Member {
            object: token_before(head, head.len() - 2, true, false),
            prefix,
        };
    }
    if head.ends_with("::") {
        return CompletionCtx::Static {
            class: token_before(head, head.len() - 2, false, true),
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
    /// Arrow/DoubleColon 時：`->`/`::` 左側的 token
    pub owner: Option<String>,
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

    let (access, owner) = if start >= 2 && &src[start - 2..start] == "->" {
        (Access::Arrow, Some(token_before(src, start - 2, true, false)))
    } else if start >= 2 && &src[start - 2..start] == "::" {
        (
            Access::DoubleColon,
            Some(token_before(src, start - 2, false, true)),
        )
    } else {
        (Access::Bare, None)
    };

    // 裸名時向左收集 namespace 片段（含開頭的 `\`）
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
    })
}

/// 從 `end`（不含）往左取一個 token。`dollar`/`backslash` 控制可接受的字元。
fn token_before(src: &str, end: usize, dollar: bool, backslash: bool) -> String {
    let bytes = src.as_bytes();
    let mut start = end;
    while start > 0 {
        let b = bytes[start - 1];
        if is_word_byte(b) || (dollar && b == b'$') || (backslash && (b == b'\\' || b == b'$')) {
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

fn join_ns(ns: &str, name: &str) -> String {
    if ns.is_empty() {
        name.to_string()
    } else {
        format!("{ns}\\{name}")
    }
}

fn node_text(node: Node, src: &[u8]) -> String {
    node.utf8_text(src).unwrap_or_default().to_string()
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
    public function show(int $id): void
    {
        $u = new User();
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
        assert_eq!(
            resolve_class("\\Foo\\Bar", "App\\Http", &uses),
            "Foo\\Bar"
        );
        assert_eq!(resolve_class("Local", "App\\Http", &uses), "App\\Http\\Local");
        assert_eq!(
            resolve_class("User\\Sub", "App\\Http", &uses),
            "App\\Models\\User\\Sub"
        );
    }

    #[test]
    fn completion_contexts() {
        assert_eq!(
            completion_context("        $this->ren"),
            CompletionCtx::Member {
                object: "$this".into(),
                prefix: "ren".into()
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
            CompletionCtx::Word {
                prefix: "str_slu".into()
            }
        );
        assert_eq!(completion_context("    "), CompletionCtx::None);
    }

    #[test]
    fn word_at_detects_access() {
        let src = "$this->render(); User::findById($id); new Models\\User();";
        let w = word_at(src, src.find("render").unwrap() + 2).unwrap();
        assert_eq!(w.word, "render");
        assert_eq!(w.access, Access::Arrow);
        assert_eq!(w.owner.as_deref(), Some("$this"));

        let w = word_at(src, src.find("findById").unwrap()).unwrap();
        assert_eq!(w.access, Access::DoubleColon);
        assert_eq!(w.owner.as_deref(), Some("User"));

        let w = word_at(src, src.rfind("User").unwrap()).unwrap();
        assert_eq!(w.access, Access::Bare);
        assert_eq!(w.qualified, "Models\\User");
    }
}
