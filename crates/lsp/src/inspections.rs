//! 靜態檢查（Inspections）：未使用的區域變數、未使用的 use 導入、
//! 回傳型別不符。純粹依賴 AST，寧可漏報也不誤報——函式參數、foreach 綁定、
//! 解構賦值一律不判斷，只認「$x = 表達式;」這種單純賦值當作宣告；
//! 回傳型別只比對字面值，不做型別推導。

use std::collections::{HashMap, HashSet};

use tree_sitter::Node;

use crate::analyze;

pub struct Finding {
    pub start: usize,
    pub end: usize,
    pub message: String,
}

/// 掃整份文件裡的每個 function/method body，找出「只被賦值、從未被讀取」的變數。
pub fn unused_variables(src: &str) -> Vec<Finding> {
    let Some(tree) = analyze::parse(src) else {
        return Vec::new();
    };
    let bytes = src.as_bytes();
    let mut out = Vec::new();
    walk_functions(tree.root_node(), &mut |body| {
        check_body(body, bytes, &mut out);
    });
    out
}

fn walk_functions(node: Node, f: &mut impl FnMut(Node)) {
    if matches!(
        node.kind(),
        "function_definition" | "method_declaration" | "anonymous_function" | "arrow_function"
    ) {
        if let Some(body) = node.child_by_field_name("body") {
            f(body);
        }
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        walk_functions(child, f);
    }
}

fn check_body(body: Node, bytes: &[u8], out: &mut Vec<Finding>) {
    let mut declared: HashMap<String, Vec<(usize, usize)>> = HashMap::new();
    let mut used: HashSet<String> = HashSet::new();
    collect(body, bytes, &mut declared, &mut used, false);
    for (name, occurrences) in declared {
        if name == "$this" || used.contains(&name) {
            continue;
        }
        for (start, end) in occurrences {
            out.push(Finding {
                start,
                end,
                message: format!("未使用的變數 {name}"),
            });
        }
    }
}

/// 遞迴收集 `$var` 出現處，分類成「賦值目標」或「使用」。巢狀 function/method/
/// closure 各自有自己的作用域（`body` 交給外層 `walk_functions` 另外掃，避免跟
/// 外層作用域混在一起），但 closure 的 `use (...)` 捕獲清單、參數預設值等仍留在
/// 外層作用域內正常掃描，捕獲外層變數才不會被誤判成未使用。
fn collect(
    node: Node,
    bytes: &[u8],
    declared: &mut HashMap<String, Vec<(usize, usize)>>,
    used: &mut HashSet<String>,
    is_assign_target: bool,
) {
    if matches!(
        node.kind(),
        "function_definition" | "method_declaration" | "anonymous_function" | "arrow_function"
    ) {
        let body_id = node.child_by_field_name("body").map(|b| b.id());
        let mut cursor = node.walk();
        for child in node.children(&mut cursor) {
            if Some(child.id()) == body_id {
                continue;
            }
            collect(child, bytes, declared, used, false);
        }
        return;
    }

    if node.kind() == "variable_name" {
        let name = node.utf8_text(bytes).unwrap_or_default().to_string();
        if is_assign_target {
            declared.entry(name).or_default().push((node.start_byte(), node.end_byte()));
        } else {
            used.insert(name);
        }
        return;
    }

    if node.kind() == "assignment_expression" {
        if let Some(left) = node.child_by_field_name("left") {
            collect(left, bytes, declared, used, left.kind() == "variable_name");
        }
        if let Some(right) = node.child_by_field_name("right") {
            collect(right, bytes, declared, used, false);
        }
        return;
    }

    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        collect(child, bytes, declared, used, false);
    }
}

/// 未使用的 use 導入：整份文件（含 docblock/註解）都沒出現該別名就回報。
/// 註解也算使用（@var/@param 常引用導入的類別），寧可漏報也不誤報。
pub fn unused_use_imports(src: &str) -> Vec<Finding> {
    let Some(tree) = analyze::parse(src) else {
        return Vec::new();
    };
    let bytes = src.as_bytes();
    let mut imports: Vec<(String, usize, usize)> = Vec::new(); // (別名, clause 範圍)
    let mut used: HashSet<String> = HashSet::new();
    let mut comments: Vec<String> = Vec::new();
    collect_import_usage(tree.root_node(), bytes, &mut imports, &mut used, &mut comments);
    imports
        .into_iter()
        .filter(|(alias, ..)| {
            !used.contains(alias) && !comments.iter().any(|c| contains_word(c, alias))
        })
        .map(|(alias, start, end)| Finding {
            start,
            end,
            message: format!("未使用的導入 {alias}"),
        })
        .collect()
}

fn collect_import_usage(
    node: Node,
    bytes: &[u8],
    imports: &mut Vec<(String, usize, usize)>,
    used: &mut HashSet<String>,
    comments: &mut Vec<String>,
) {
    match node.kind() {
        "namespace_use_declaration" => {
            collect_use_clauses(node, bytes, imports);
            return; // use 宣告本身的名稱不算使用
        }
        "namespace_definition" => {
            // namespace 名稱不算使用，但括號式本體要繼續掃
            if let Some(body) = node.child_by_field_name("body") {
                collect_import_usage(body, bytes, imports, used, comments);
            }
            return;
        }
        "name" => {
            used.insert(node.utf8_text(bytes).unwrap_or_default().to_string());
            return;
        }
        "comment" => {
            comments.push(node.utf8_text(bytes).unwrap_or_default().to_string());
            return;
        }
        _ => {}
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        collect_import_usage(child, bytes, imports, used, comments);
    }
}

/// 逐 clause 收集別名與其 byte 範圍（含 group use 與 `as` 別名）。
fn collect_use_clauses(decl: Node, bytes: &[u8], imports: &mut Vec<(String, usize, usize)>) {
    let mut clauses = Vec::new();
    let mut cursor = decl.walk();
    for n in decl.named_children(&mut cursor) {
        match n.kind() {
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
        let path = path_node.utf8_text(bytes).unwrap_or_default();
        let alias = clause
            .child_by_field_name("alias")
            .and_then(|n| n.utf8_text(bytes).ok())
            .map(str::to_string)
            .unwrap_or_else(|| path.rsplit('\\').next().unwrap_or(path).to_string());
        imports.push((alias, clause.start_byte(), clause.end_byte()));
    }
}

/// `text` 是否含 `word` 這個完整識別字（前後不是英數/底線/反斜線）。
fn contains_word(text: &str, word: &str) -> bool {
    let b = text.as_bytes();
    let is_ident = |c: u8| c.is_ascii_alphanumeric() || c == b'_' || c == b'\\';
    let mut from = 0;
    while let Some(pos) = text[from..].find(word) {
        let start = from + pos;
        let end = start + word.len();
        let before_ok = start == 0 || !is_ident(b[start - 1]);
        let after_ok = end == b.len() || !is_ident(b[end]);
        if before_ok && after_ok {
            return true;
        }
        from = start + 1;
    }
    false
}

/// 回傳型別不符：只在宣告是純量型別組合、且 return 的是字面值時比對，
/// 不做任何推導。宣告含類別/mixed/iterable 等一律不判斷。
pub fn return_type_mismatches(src: &str) -> Vec<Finding> {
    let Some(tree) = analyze::parse(src) else {
        return Vec::new();
    };
    let bytes = src.as_bytes();
    let mut out = Vec::new();
    walk_typed_functions(tree.root_node(), &mut |func| {
        check_returns(func, bytes, &mut out);
    });
    out
}

fn walk_typed_functions(node: Node, f: &mut impl FnMut(Node)) {
    if matches!(node.kind(), "function_definition" | "method_declaration") {
        f(node);
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        walk_typed_functions(child, f);
    }
}

/// 可比對的純量型別集合；出現其他任何 token 就整個函式跳過。
fn scalar_type_set(raw: &str) -> Option<HashSet<&'static str>> {
    let mut set = HashSet::new();
    let trimmed = raw.trim();
    let (nullable, rest) = match trimmed.strip_prefix('?') {
        Some(r) => (true, r),
        None => (false, trimmed),
    };
    if nullable {
        set.insert("null");
    }
    for part in rest.split('|') {
        match part.trim().to_ascii_lowercase().as_str() {
            "int" => set.insert("int"),
            "float" => set.insert("float"),
            "string" => set.insert("string"),
            "bool" | "true" | "false" => set.insert("bool"),
            "array" => set.insert("array"),
            "void" => set.insert("void"),
            "null" => set.insert("null"),
            _ => return None, // 類別、mixed、iterable…不比對
        };
    }
    Some(set)
}

/// return 表達式若是字面值，回傳其型別名。
fn literal_type(node: Node, bytes: &[u8]) -> Option<&'static str> {
    match node.kind() {
        "integer" => Some("int"),
        "float" => Some("float"),
        "string" | "encapsed_string" | "heredoc" | "nowdoc" => Some("string"),
        "boolean" => Some("bool"),
        "null" => Some("null"),
        "array_creation_expression" => Some("array"),
        "unary_op_expression" => {
            let op = node.child(0)?.utf8_text(bytes).ok()?;
            let arg = node.child_by_field_name("argument").or(node.named_child(0))?;
            match op {
                "-" | "+" => match literal_type(arg, bytes)? {
                    t @ ("int" | "float") => Some(t),
                    _ => None,
                },
                "!" => Some("bool"),
                _ => None,
            }
        }
        "parenthesized_expression" => literal_type(node.named_child(0)?, bytes),
        _ => None,
    }
}

fn check_returns(func: Node, bytes: &[u8], out: &mut Vec<Finding>) {
    let Some(ret_node) = func.child_by_field_name("return_type") else {
        return;
    };
    let raw = ret_node.utf8_text(bytes).unwrap_or_default().to_string();
    let Some(declared) = scalar_type_set(&raw) else {
        return;
    };
    let Some(body) = func.child_by_field_name("body") else {
        return;
    };
    collect_returns(body, &mut |ret| {
        let expr = ret.named_child(0);
        match expr {
            None => {
                // 裸 return; —— void（或含 null？不對，void 才合法）以外都缺回傳值
                if !declared.contains("void") && !declared.contains("null") {
                    out.push(Finding {
                        start: ret.start_byte(),
                        end: ret.end_byte(),
                        message: format!("回傳型別不符：宣告 {raw} 但沒有回傳值"),
                    });
                }
            }
            Some(expr) => {
                if declared.contains("void") {
                    out.push(Finding {
                        start: ret.start_byte(),
                        end: ret.end_byte(),
                        message: "宣告 void 的函式不應回傳值".into(),
                    });
                    return;
                }
                let Some(lit) = literal_type(expr, bytes) else {
                    return; // 非字面值不推導
                };
                let ok = declared.contains(lit)
                    || (lit == "int" && declared.contains("float"));
                if !ok {
                    out.push(Finding {
                        start: expr.start_byte(),
                        end: expr.end_byte(),
                        message: format!("回傳型別不符：宣告 {raw} 卻回傳 {lit}"),
                    });
                }
            }
        }
    });
}

/// 收集 body 內的 return_statement，不進入巢狀 function/closure。
fn collect_returns(node: Node, f: &mut impl FnMut(Node)) {
    if matches!(
        node.kind(),
        "function_definition" | "method_declaration" | "anonymous_function" | "arrow_function"
    ) {
        return;
    }
    if node.kind() == "return_statement" {
        f(node);
        return;
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        collect_returns(child, f);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn names(src: &str) -> Vec<String> {
        unused_variables(src)
            .iter()
            .map(|f| src[f.start..f.end].to_string())
            .collect()
    }

    #[test]
    fn flags_assigned_but_never_read() {
        let src = "<?php\nfunction f() {\n$x = 1;\necho 'hi';\n}\n";
        assert_eq!(names(src), vec!["$x"]);
    }

    #[test]
    fn does_not_flag_variable_that_is_read() {
        let src = "<?php\nfunction f() {\n$x = 1;\necho $x;\n}\n";
        assert!(names(src).is_empty());
    }

    #[test]
    fn does_not_flag_function_parameters() {
        let src = "<?php\nfunction f($x) {\necho 'noop';\n}\n";
        assert!(names(src).is_empty());
    }

    #[test]
    fn does_not_flag_foreach_bindings() {
        let src = "<?php\nfunction f($items) {\nforeach ($items as $k => $v) {\necho 'noop';\n}\n}\n";
        assert!(names(src).is_empty());
    }

    #[test]
    fn does_not_flag_this() {
        let src = "<?php\nclass Foo {\npublic function f() {\n$this->bar();\n}\n}\n";
        assert!(names(src).is_empty());
    }

    #[test]
    fn nested_closure_checked_independently() {
        let src = "<?php\nfunction f() {\n$used = 1;\n$cb = function () use ($used) {\n$dead = 2;\necho $used;\n};\n$cb();\n}\n";
        assert_eq!(names(src), vec!["$dead"]);
    }

    #[test]
    fn captured_variable_in_use_clause_is_not_flagged() {
        let src = "<?php\nfunction f() {\n$used = 1;\n$cb = function () use ($used) {\necho 'noop';\n};\n$cb();\n}\n";
        assert!(names(src).is_empty());
    }

    fn import_msgs(src: &str) -> Vec<String> {
        unused_use_imports(src).into_iter().map(|f| f.message).collect()
    }

    #[test]
    fn flags_unused_import_but_not_used_ones() {
        let src = "<?php\nnamespace App;\nuse App\\Models\\User;\nuse App\\Models\\Post;\n$u = new User();\n";
        assert_eq!(import_msgs(src), vec!["未使用的導入 Post"]);
    }

    #[test]
    fn alias_and_group_use_and_docblock_usage() {
        let src = "<?php\nnamespace App;\nuse App\\Models\\{User, Post as Article};\nuse App\\Support\\Str;\n/** @var Article $a */\n$a = load();\nUser::make();\n";
        // Article 在 docblock 出現算使用；Str 沒人用
        assert_eq!(import_msgs(src), vec!["未使用的導入 Str"]);
    }

    #[test]
    fn use_function_import_counts_call_usage() {
        let src = "<?php\nnamespace App;\nuse function App\\helpers\\slug;\nuse function App\\helpers\\dump_it;\necho slug('x');\n";
        assert_eq!(import_msgs(src), vec!["未使用的導入 dump_it"]);
    }

    fn ret_msgs(src: &str) -> Vec<String> {
        return_type_mismatches(src).into_iter().map(|f| f.message).collect()
    }

    #[test]
    fn flags_wrong_literal_return_types() {
        let src = "<?php\nfunction a(): int { return \"x\"; }\nfunction b(): void { return 5; }\nfunction c(): string { return; }\n";
        assert_eq!(
            ret_msgs(src),
            vec![
                "回傳型別不符：宣告 int 卻回傳 string",
                "宣告 void 的函式不應回傳值",
                "回傳型別不符：宣告 string 但沒有回傳值",
            ]
        );
    }

    #[test]
    fn accepts_matching_nullable_union_and_widening() {
        let src = "<?php\nfunction a(): ?string { return null; }\nfunction b(): int|string { return 'ok'; }\nfunction c(): float { return 3; }\nfunction d(): bool { return !x(); }\nfunction e(): array { return [1]; }\nfunction f(): int { return -5; }\n";
        assert!(ret_msgs(src).is_empty(), "{:?}", ret_msgs(src));
    }

    #[test]
    fn skips_class_types_and_nested_closures() {
        let src = "<?php\nfunction a(): User { return 'x'; }\nfunction b(): int {\n$cb = function (): string { return 'ok'; };\nreturn $cb() ? 1 : 2;\n}\n";
        assert!(ret_msgs(src).is_empty(), "{:?}", ret_msgs(src));
    }
}
