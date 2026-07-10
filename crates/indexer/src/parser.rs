use std::cell::RefCell;

use tree_sitter::{Node, Parser};

use crate::symbol::{Symbol, SymbolKind};

thread_local! {
    // tree-sitter Parser 非 Sync，rayon 平行解析時每執行緒各持一份
    static PARSER: RefCell<Parser> = RefCell::new(new_parser());
}

fn new_parser() -> Parser {
    let mut parser = Parser::new();
    parser
        .set_language(&tree_sitter_php::LANGUAGE_PHP.into())
        .expect("載入 PHP grammar 失敗");
    parser
}

/// 解析單一 PHP 檔案原始碼，抽出所有頂層與類別成員符號。
pub fn parse_symbols(src: &str) -> Vec<Symbol> {
    PARSER.with(|cell| {
        let mut parser = cell.borrow_mut();
        let Some(tree) = parser.parse(src, None) else {
            return Vec::new();
        };
        let mut out = Vec::new();
        let mut ns = String::new();
        collect(tree.root_node(), src.as_bytes(), &mut ns, None, &mut out);
        out
    })
}

fn collect(
    node: Node,
    src: &[u8],
    ns: &mut String,
    container: Option<&str>,
    out: &mut Vec<Symbol>,
) {
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        match child.kind() {
            "namespace_definition" => {
                let name = field_text(child, "name", src).unwrap_or_default();
                if let Some(body) = child.child_by_field_name("body") {
                    // 括號式 namespace：只作用於本體內
                    let mut inner_ns = name;
                    collect(body, src, &mut inner_ns, None, out);
                } else {
                    // 陳述式 namespace：作用於檔案後續所有內容
                    *ns = name;
                }
            }
            "class_declaration" | "interface_declaration" | "trait_declaration"
            | "enum_declaration" => {
                let Some(name) = field_text(child, "name", src) else {
                    continue;
                };
                let kind = match child.kind() {
                    "class_declaration" => SymbolKind::Class,
                    "interface_declaration" => SymbolKind::Interface,
                    "trait_declaration" => SymbolKind::Trait,
                    _ => SymbolKind::Enum,
                };
                let fqn = join_ns(ns, &name);
                out.push(make_symbol(kind, name, fqn.clone(), child));
                if let Some(body) = child.child_by_field_name("body") {
                    collect(body, src, ns, Some(&fqn), out);
                }
            }
            "function_definition" => {
                // 不深入函式本體：略過匿名類別與巢狀函式
                if let Some(name) = field_text(child, "name", src) {
                    let fqn = join_ns(ns, &name);
                    out.push(make_symbol(SymbolKind::Function, name, fqn, child));
                }
            }
            "method_declaration" => {
                if let (Some(name), Some(owner)) = (field_text(child, "name", src), container) {
                    let fqn = format!("{owner}::{name}");
                    out.push(make_symbol(SymbolKind::Method, name, fqn, child));
                }
            }
            "const_declaration" => {
                let mut c = child.walk();
                for element in child.named_children(&mut c) {
                    if element.kind() != "const_element" {
                        continue;
                    }
                    let Some(name_node) = element.named_child(0) else {
                        continue;
                    };
                    let name = node_text(name_node, src);
                    let fqn = match container {
                        Some(owner) => format!("{owner}::{name}"),
                        None => join_ns(ns, &name),
                    };
                    out.push(make_symbol(SymbolKind::Constant, name, fqn, element));
                }
            }
            "property_declaration" => {
                let mut c = child.walk();
                for element in child.named_children(&mut c) {
                    if element.kind() != "property_element" {
                        continue;
                    }
                    let Some(name) = field_text(element, "name", src) else {
                        continue;
                    };
                    let fqn = match container {
                        Some(owner) => format!("{owner}::{name}"),
                        None => name.clone(),
                    };
                    out.push(make_symbol(SymbolKind::Property, name, fqn, element));
                }
            }
            "enum_case" => {
                if let (Some(name), Some(owner)) = (field_text(child, "name", src), container) {
                    let fqn = format!("{owner}::{name}");
                    out.push(make_symbol(SymbolKind::EnumCase, name, fqn, child));
                }
            }
            _ => collect(child, src, ns, container, out),
        }
    }
}

fn make_symbol(kind: SymbolKind, name: String, fqn: String, node: Node) -> Symbol {
    let pos = node.start_position();
    Symbol {
        name,
        fqn,
        kind,
        line: pos.row as u32,
        column: pos.column as u32,
    }
}

fn join_ns(ns: &str, name: &str) -> String {
    if ns.is_empty() {
        name.to_string()
    } else {
        format!("{ns}\\{name}")
    }
}

fn field_text(node: Node, field: &str, src: &[u8]) -> Option<String> {
    node.child_by_field_name(field)
        .map(|n| node_text(n, src))
}

fn node_text(node: Node, src: &[u8]) -> String {
    node.utf8_text(src).unwrap_or_default().to_string()
}
