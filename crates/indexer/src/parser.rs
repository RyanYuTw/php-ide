use std::cell::RefCell;
use std::collections::HashMap;

use tree_sitter::{Node, Parser};

use crate::resolve::{collect_uses, join_ns, resolve_class, resolve_type_hint};
use crate::symbol::{ClassInfo, FileData, Symbol, SymbolKind};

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

struct Ctx {
    ns: String,
    uses: HashMap<String, String>,
}

impl Ctx {
    fn resolve(&self, name: &str) -> String {
        resolve_class(name, &self.ns, &self.uses)
    }

    fn type_hint(&self, node: Node, field: &str, src: &[u8]) -> Option<String> {
        let raw = node.child_by_field_name(field)?.utf8_text(src).ok()?;
        resolve_type_hint(raw, &self.ns, &self.uses)
    }
}

/// 解析單一 PHP 檔案原始碼，抽出符號與類別關係。
pub fn parse_file(src: &str) -> FileData {
    PARSER.with(|cell| {
        let mut parser = cell.borrow_mut();
        let Some(tree) = parser.parse(src, None) else {
            return FileData::default();
        };
        let bytes = src.as_bytes();
        let mut ctx = Ctx {
            ns: String::new(),
            uses: HashMap::new(),
        };
        collect_uses(tree.root_node(), bytes, &mut ctx.uses);
        let mut data = FileData::default();
        collect(tree.root_node(), bytes, &mut ctx, None, &mut data);
        data
    })
}

/// 相容介面：只取符號。
pub fn parse_symbols(src: &str) -> Vec<Symbol> {
    parse_file(src).symbols
}

/// 語法錯誤位置（byte 範圍 + 訊息），供 LSP 診斷用。
#[derive(Debug, PartialEq)]
pub struct SyntaxError {
    pub start: usize,
    pub end: usize,
    pub message: String,
}

pub fn syntax_errors(src: &str) -> Vec<SyntaxError> {
    PARSER.with(|cell| {
        let mut parser = cell.borrow_mut();
        let Some(tree) = parser.parse(src, None) else {
            return Vec::new();
        };
        let mut errors = Vec::new();
        collect_errors(tree.root_node(), &mut errors);
        errors
    })
}

#[cfg(test)]
mod syntax_error_tests {
    use super::*;

    #[test]
    fn clean_file_has_no_errors() {
        assert!(syntax_errors("<?php\nfunction f() { return 1; }\n").is_empty());
    }

    #[test]
    fn broken_file_reports_error_range() {
        let src = "<?php\nfunction f( {\n";
        let errors = syntax_errors(src);
        assert!(!errors.is_empty(), "{errors:?}");
        let e = &errors[0];
        assert!(e.start < e.end && e.end <= src.len(), "{e:?}");
    }

    #[test]
    fn missing_semicolon_reports_missing_node() {
        let errors = syntax_errors("<?php\n$a = 1\n$b = 2;\n");
        assert!(!errors.is_empty(), "{errors:?}");
    }
}

#[cfg(test)]
mod docblock_tests {
    use super::*;

    const FACADE: &str = r#"<?php

namespace Acme\Facades;

use Acme\Routing\Router;

/**
 * 假的 Facade。
 *
 * @method static Router get(string $uri, callable $action)
 * @method void flush()
 * @method static array<int, string> generics()
 * @mixin \Acme\Routing\Router
 */
class Route
{
    public static function __callStatic(string $method, array $args): mixed
    {
        return null;
    }
}
"#;

    #[test]
    fn method_annotations_become_symbols() {
        let data = parse_file(FACADE);
        let get = data
            .symbols
            .iter()
            .find(|s| s.fqn == "Acme\\Facades\\Route::get")
            .expect("@method get 應成為符號");
        assert_eq!(get.kind, SymbolKind::Method);
        assert_eq!(get.type_hint.as_deref(), Some("Acme\\Routing\\Router"));
        assert_eq!(get.line, 9); // 跳轉落在註解行
        let flush = data
            .symbols
            .iter()
            .find(|s| s.fqn == "Acme\\Facades\\Route::flush")
            .expect("非 static 的 @method 也要進索引");
        assert_eq!(flush.type_hint, None); // void 純量不記錄
        let generics = data
            .symbols
            .iter()
            .find(|s| s.fqn == "Acme\\Facades\\Route::generics")
            .expect("泛型回傳型別的 @method 仍要進索引");
        assert_eq!(generics.type_hint, None); // 泛型註記解析不了，保守略過
    }

    #[test]
    fn mixin_recorded_as_inheritance_source() {
        let data = parse_file(FACADE);
        assert_eq!(data.classes[0].mixins, vec!["Acme\\Routing\\Router"]);
    }

    #[test]
    fn plain_comment_or_no_docblock_yields_nothing() {
        let src = "<?php\n// @method static Foo bar()\nclass A {}\nclass B {}\n";
        let data = parse_file(src);
        assert!(data.symbols.iter().all(|s| !s.fqn.contains("::bar")));
        assert!(data.classes.iter().all(|c| c.mixins.is_empty()));
    }
}

fn collect_errors(node: Node, out: &mut Vec<SyntaxError>) {
    if out.len() >= 100 {
        return; // 壞掉的大檔別刷爆
    }
    if node.is_error() {
        out.push(SyntaxError {
            start: node.start_byte(),
            end: node.end_byte().max(node.start_byte() + 1),
            message: "語法錯誤".into(),
        });
        return; // ERROR 內部不再深入，避免重複回報
    }
    if node.is_missing() {
        out.push(SyntaxError {
            start: node.start_byte(),
            end: node.end_byte().max(node.start_byte() + 1),
            message: format!("缺少 {}", node.kind()),
        });
        return;
    }
    if !node.has_error() {
        return; // 子樹沒錯誤就不用走
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        collect_errors(child, out);
    }
}

fn collect(node: Node, src: &[u8], ctx: &mut Ctx, container: Option<&str>, out: &mut FileData) {
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        match child.kind() {
            "namespace_definition" => {
                let name = field_text(child, "name", src).unwrap_or_default();
                if let Some(body) = child.child_by_field_name("body") {
                    // 括號式 namespace：只作用於本體內
                    let saved = std::mem::replace(&mut ctx.ns, name);
                    collect(body, src, ctx, None, out);
                    ctx.ns = saved;
                } else {
                    // 陳述式 namespace：作用於檔案後續所有內容
                    ctx.ns = name;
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
                let fqn = join_ns(&ctx.ns, &name);
                out.symbols
                    .push(make_symbol(kind, name, fqn.clone(), child, None));
                let mut info = class_info(child, src, ctx, &fqn);
                collect_docblock(child, src, ctx, &fqn, &mut info, out);
                out.classes.push(info);
                if let Some(body) = child.child_by_field_name("body") {
                    collect(body, src, ctx, Some(&fqn), out);
                }
            }
            "function_definition" => {
                // 不深入函式本體：略過匿名類別與巢狀函式
                if let Some(name) = field_text(child, "name", src) {
                    let fqn = join_ns(&ctx.ns, &name);
                    let hint = ctx.type_hint(child, "return_type", src);
                    out.symbols
                        .push(make_symbol(SymbolKind::Function, name, fqn, child, hint));
                }
            }
            "method_declaration" => {
                if let (Some(name), Some(owner)) = (field_text(child, "name", src), container) {
                    let fqn = format!("{owner}::{name}");
                    let hint = ctx.type_hint(child, "return_type", src);
                    out.symbols
                        .push(make_symbol(SymbolKind::Method, name, fqn, child, hint));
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
                        None => join_ns(&ctx.ns, &name),
                    };
                    out.symbols
                        .push(make_symbol(SymbolKind::Constant, name, fqn, element, None));
                }
            }
            "property_declaration" => {
                let hint = ctx.type_hint(child, "type", src);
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
                    out.symbols.push(make_symbol(
                        SymbolKind::Property,
                        name,
                        fqn,
                        element,
                        hint.clone(),
                    ));
                }
            }
            "enum_case" => {
                if let (Some(name), Some(owner)) = (field_text(child, "name", src), container) {
                    let fqn = format!("{owner}::{name}");
                    out.symbols
                        .push(make_symbol(SymbolKind::EnumCase, name, fqn, child, None));
                }
            }
            _ => collect(child, src, ctx, container, out),
        }
    }
}

/// 解析 extends / implements / use trait，名稱在索引時就解析成 FQN。
fn class_info(node: Node, src: &[u8], ctx: &Ctx, fqn: &str) -> ClassInfo {
    let mut info = ClassInfo {
        fqn: fqn.to_string(),
        ..Default::default()
    };
    let mut cursor = node.walk();
    for child in node.named_children(&mut cursor) {
        match child.kind() {
            "base_clause" => {
                let mut c = child.walk();
                for n in child.named_children(&mut c) {
                    info.parents.push(ctx.resolve(&node_text(n, src)));
                }
            }
            "class_interface_clause" => {
                let mut c = child.walk();
                for n in child.named_children(&mut c) {
                    info.interfaces.push(ctx.resolve(&node_text(n, src)));
                }
            }
            _ => {}
        }
    }
    if let Some(body) = node.child_by_field_name("body") {
        let mut c = body.walk();
        for member in body.named_children(&mut c) {
            if member.kind() == "use_declaration" {
                let mut m = member.walk();
                for n in member.named_children(&mut m) {
                    if matches!(n.kind(), "name" | "qualified_name") {
                        info.traits.push(ctx.resolve(&node_text(n, src)));
                    }
                }
            }
        }
    }
    info
}

/// 類別前的 docblock：`@method [static] [型別] 名稱(...)` 宣告成合成方法符號
/// （Laravel Facade 的 `@method static Router get(...)` 即由此進索引，跳轉會落在
/// 註解行），`@mixin ClassName` 併入 ClassInfo 視同繼承來源。
fn collect_docblock(
    node: Node,
    src: &[u8],
    ctx: &Ctx,
    fqn: &str,
    info: &mut ClassInfo,
    out: &mut FileData,
) {
    let Some(comment) = node.prev_named_sibling().filter(|n| n.kind() == "comment") else {
        return;
    };
    let text = node_text(comment, src);
    if !text.starts_with("/**") {
        return;
    }
    let start = comment.start_position();
    for (line_idx, line) in text.lines().enumerate() {
        let trimmed = line.trim_start().trim_start_matches('*').trim_start();
        if let Some(rest) = tag_rest(trimmed, "@method") {
            let Some((sig, _)) = rest.split_once('(') else {
                continue;
            };
            let mut tokens: Vec<&str> = sig.split_whitespace().collect();
            let Some(name) = tokens.pop().filter(|n| is_identifier(n)) else {
                continue;
            };
            // name 之前、"static" 以外的最後一個 token 是回傳型別（可能沒有）
            let hint = tokens
                .iter()
                .rev()
                .find(|t| **t != "static" && is_type_like(t))
                .and_then(|raw| resolve_type_hint(raw, &ctx.ns, &ctx.uses));
            let column = line.find("@method").unwrap_or(0)
                + if line_idx == 0 { start.column } else { 0 };
            out.symbols.push(Symbol {
                name: name.to_string(),
                fqn: format!("{fqn}::{name}"),
                kind: SymbolKind::Method,
                line: (start.row + line_idx) as u32,
                column: column as u32,
                type_hint: hint,
            });
        } else if let Some(rest) = tag_rest(trimmed, "@mixin") {
            if let Some(class) = rest.split_whitespace().next().filter(|c| is_type_like(c)) {
                info.mixins.push(ctx.resolve(class));
            }
        }
    }
}

/// docblock 行是否以 `tag` 開頭（後面必須是空白，避免 `@methodX` 誤中）。
fn tag_rest<'a>(line: &'a str, tag: &str) -> Option<&'a str> {
    line.strip_prefix(tag)
        .filter(|rest| rest.starts_with(char::is_whitespace))
        .map(str::trim_start)
}

fn is_identifier(s: &str) -> bool {
    !s.is_empty() && s.chars().all(|c| c.is_alphanumeric() || c == '_')
}

/// 型別 token 的保守判斷：排除泛型註記（`array<int, string>`）等解析不了的形式。
fn is_type_like(s: &str) -> bool {
    !s.is_empty()
        && s.chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '_' | '\\' | '?' | '|' | '&'))
}

fn make_symbol(
    kind: SymbolKind,
    name: String,
    fqn: String,
    node: Node,
    type_hint: Option<String>,
) -> Symbol {
    let pos = node.start_position();
    Symbol {
        name,
        fqn,
        kind,
        line: pos.row as u32,
        column: pos.column as u32,
        type_hint,
    }
}

fn field_text(node: Node, field: &str, src: &[u8]) -> Option<String> {
    node.child_by_field_name(field).map(|n| node_text(n, src))
}

fn node_text(node: Node, src: &[u8]) -> String {
    node.utf8_text(src).unwrap_or_default().to_string()
}
