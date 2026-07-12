//! 靜態檢查（Inspections）：目前只做「未使用的區域變數」。純粹依賴 AST，
//! 寧可漏報也不誤報——函式參數、foreach 綁定、解構賦值一律不判斷，
//! 只認「$x = 表達式;」這種單純賦值當作宣告。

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
}
