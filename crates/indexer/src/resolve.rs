//! PHP 名稱解析：use 導入表與類別名 → FQN 的解析規則。
//! indexer（索引時解析 extends/型別）與 LSP（游標解析）共用。

use std::collections::HashMap;

use tree_sitter::Node;

/// 從語法樹收集所有 `use` 導入：別名（或最後一段）→ FQN。含 group use 與 `as`。
pub fn collect_uses(node: Node, src: &[u8], map: &mut HashMap<String, String>) {
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        if child.kind() != "namespace_use_declaration" {
            // use 只會出現在頂層或括號式 namespace 本體內
            if matches!(
                child.kind(),
                "namespace_definition" | "compound_statement" | "declaration_list" | "program"
            ) {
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
                .unwrap_or_else(|| path.rsplit('\\').next().unwrap_or(&path).to_string());
            map.insert(alias, full);
        }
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

const BUILTIN_TYPES: &[&str] = &[
    "int", "float", "string", "bool", "array", "object", "mixed", "void", "null", "never",
    "callable", "iterable", "false", "true", "resource",
];

/// 型別宣告原文（`?User`、`User|null`、`\Foo\Bar`）→ 可解析的類別名。
/// 純量與特殊型別回傳 None；`self`/`static`/`parent` 原樣保留給呼叫端處理。
pub fn normalize_type(raw: &str) -> Option<String> {
    let first = raw
        .trim()
        .trim_start_matches('?')
        .split(['|', '&'])
        .map(str::trim)
        .find(|t| !t.eq_ignore_ascii_case("null"))?
        .to_string();
    if BUILTIN_TYPES.iter().any(|b| first.eq_ignore_ascii_case(b)) {
        return None;
    }
    Some(first)
}

/// 索引時把型別宣告解析成 FQN（`self`/`static`/`parent` 保留原樣）。
pub fn resolve_type_hint(
    raw: &str,
    namespace: &str,
    uses: &HashMap<String, String>,
) -> Option<String> {
    let name = normalize_type(raw)?;
    if matches!(name.as_str(), "self" | "static" | "parent") {
        return Some(name);
    }
    Some(resolve_class(&name, namespace, uses))
}

pub fn join_ns(ns: &str, name: &str) -> String {
    if ns.is_empty() {
        name.to_string()
    } else {
        format!("{ns}\\{name}")
    }
}

fn node_text(node: Node, src: &[u8]) -> String {
    node.utf8_text(src).unwrap_or_default().to_string()
}
