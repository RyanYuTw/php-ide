// 重構操作的純函式：Inline Variable、Move Class、Change Signature。
// 只算 byte 範圍編輯，不碰 LSP 型別；backend.rs 負責轉成 TextEdit 與跨檔套用。
use tree_sitter::Node;

use crate::analyze;

/// byte 範圍編輯：`[start, end)` 換成 `text`。
pub type ByteEdit = (usize, usize, String);

fn node_text(node: Node, src: &str) -> String {
    src[node.byte_range()].to_string()
}

// ── Inline Variable ─────────────────────────────────

/// 游標在 `$var` 上：找出函式內唯一一次 `$var = expr;` 賦值，
/// 把其後所有使用處換成 expr、刪掉賦值那行。
/// 有重新賦值、遞增、參數、傳參考、字串內插等情況一律回 None（寧可不做也不做錯）。
pub fn inline_variable(src: &str, offset: usize) -> Option<(String, Vec<ByteEdit>)> {
    let (ws, we) = analyze::word_range_at(src, offset)?;
    if ws == 0 || src.as_bytes()[ws - 1] != b'$' {
        return None;
    }
    let var = &src[ws - 1..we]; // 含 $
    let (func_start, func_end) = analyze::enclosing_function(src, ws, we).unwrap_or((0, src.len()));

    let tree = analyze::parse(src)?;
    let mut occurrences: Vec<Node> = Vec::new();
    collect_vars(tree.root_node(), src, var, func_start, func_end, &mut occurrences);

    let mut assignment: Option<Node> = None;
    let mut usages: Vec<Node> = Vec::new();
    for node in &occurrences {
        let parent = node.parent()?;
        match parent.kind() {
            "assignment_expression"
                if parent.child_by_field_name("left").map(|l| l.id()) == Some(node.id()) =>
            {
                // 賦值必須是獨立陳述式（`if ($x = ...)` 這種不處理）
                if parent.parent()?.kind() != "expression_statement" {
                    return None;
                }
                if assignment.is_some() {
                    return None; // 多次賦值，值不唯一
                }
                assignment = Some(parent);
            }
            // 重新賦值/遞增/傳參考/foreach 綁定/參數 → 值會變，不能 inline
            "augmented_assignment_expression" | "reference_assignment_expression"
            | "update_expression" | "by_ref" | "foreach_statement" | "pair"
            | "simple_parameter" | "variadic_parameter" | "property_promotion_parameter" => {
                return None;
            }
            _ => {
                // 字串內插裡的 $var 換成運算式會改變語意
                let mut anc = parent;
                loop {
                    if matches!(anc.kind(), "encapsed_string" | "heredoc" | "shell_command_expression") {
                        return None;
                    }
                    match anc.parent() {
                        Some(p) => anc = p,
                        None => break,
                    }
                }
                usages.push(*node);
            }
        }
    }

    let assignment = assignment?;
    if usages.is_empty() {
        return None;
    }
    // 所有使用處都要在賦值之後（之前有使用代表變數另有來源）
    if usages.iter().any(|u| u.start_byte() < assignment.end_byte()) {
        return None;
    }

    let expr = assignment.child_by_field_name("right")?;
    let mut expr_text = node_text(expr, src);
    if !matches!(
        expr.kind(),
        "variable_name" | "function_call_expression" | "member_call_expression"
            | "scoped_call_expression" | "nullsafe_member_call_expression"
            | "member_access_expression" | "nullsafe_member_access_expression"
            | "subscript_expression" | "class_constant_access_expression"
            | "integer" | "float" | "string" | "encapsed_string" | "boolean" | "null"
            | "name" | "qualified_name" | "array_creation_expression"
            | "parenthesized_expression"
    ) {
        expr_text = format!("({expr_text})");
    }

    // 刪掉整個賦值陳述式：行首只有空白就從行首刪、含行尾換行
    let stmt = assignment.parent()?;
    let mut del_start = stmt.start_byte();
    let line_start = src[..del_start].rfind('\n').map_or(0, |i| i + 1);
    if src[line_start..del_start].trim().is_empty() {
        del_start = line_start;
    }
    let mut del_end = stmt.end_byte();
    if src[del_end..].starts_with('\n') {
        del_end += 1;
    }

    let mut edits: Vec<ByteEdit> = vec![(del_start, del_end, String::new())];
    for u in usages {
        edits.push((u.start_byte(), u.end_byte(), expr_text.clone()));
    }
    edits.sort_by_key(|e| e.0);
    Some((var.to_string(), edits))
}

fn collect_vars<'t>(
    node: Node<'t>,
    src: &str,
    var: &str,
    start: usize,
    end: usize,
    out: &mut Vec<Node<'t>>,
) {
    if node.end_byte() < start || node.start_byte() > end {
        return;
    }
    if node.kind() == "variable_name" && node_text(node, src) == var
        && node.start_byte() >= start && node.end_byte() <= end
    {
        out.push(node);
        return;
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        collect_vars(child, src, var, start, end, out);
    }
}

// ── Move Class ──────────────────────────────────────

/// 檔案的第一個型別宣告：（名稱, namespace）。
pub fn first_type_decl(src: &str) -> Option<(String, String)> {
    let tree = analyze::parse(src)?;
    let root = tree.root_node();
    let mut stack = vec![root];
    while let Some(node) = stack.pop() {
        if matches!(
            node.kind(),
            "class_declaration" | "interface_declaration" | "trait_declaration" | "enum_declaration"
        ) {
            let name = node.child_by_field_name("name")?;
            let ns = analyze::scope_at(src, node.start_byte()).namespace;
            return Some((node_text(name, src), ns));
        }
        let mut cursor = node.walk();
        // 用倒序 push 保持文件順序
        let children: Vec<Node> = node.named_children(&mut cursor).collect();
        for child in children.into_iter().rev() {
            stack.push(child);
        }
    }
    None
}

/// 把檔案的 namespace 宣告改成 `new_ns`；沒有宣告就插在 `<?php` 之後。
pub fn namespace_edit(src: &str, new_ns: &str) -> Option<ByteEdit> {
    if let Some(tree) = analyze::parse(src) {
        let root = tree.root_node();
        let mut cursor = root.walk();
        for child in root.named_children(&mut cursor) {
            if child.kind() == "namespace_definition" {
                let name = child.child_by_field_name("name")?;
                return Some((name.start_byte(), name.end_byte(), new_ns.to_string()));
            }
        }
    }
    let php = src.find("<?php")?;
    let line_end = src[php..].find('\n').map_or(src.len(), |i| php + i + 1);
    Some((line_end, line_end, format!("\nnamespace {new_ns};\n")))
}

/// 全文找 `old_fqn` 的完整出現處（前後都不能是識別字或更長 FQN 的一部分）換成 `new_fqn`。
/// 涵蓋 `use A\B;`、`\A\B::x()`、docblock 型別等文字形式。
pub fn fqn_replace_edits(src: &str, old_fqn: &str, new_fqn: &str) -> Vec<ByteEdit> {
    let bytes = src.as_bytes();
    let needle = old_fqn.as_bytes();
    let mut edits = Vec::new();
    let mut i = 0;
    while i + needle.len() <= bytes.len() {
        if &bytes[i..i + needle.len()] != needle {
            i += 1;
            continue;
        }
        let after = i + needle.len();
        let ok_before = if i == 0 {
            true
        } else {
            match bytes[i - 1] {
                b'\\' => {
                    // 根限定 `\A\B` 可換；更長 FQN 的尾巴 `X\A\B` 不能換
                    i < 2 || !is_ident_byte(bytes[i - 2])
                }
                c => !is_ident_byte(c),
            }
        };
        let ok_after = after >= bytes.len() || (!is_ident_byte(bytes[after]) && bytes[after] != b'\\');
        if ok_before && ok_after {
            edits.push((i, after, new_fqn.to_string()));
            i = after;
        } else {
            i += 1;
        }
    }
    edits
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_'
}

/// 檔內所有「裸名稱」類別引用（new X / X:: / extends / implements / use Trait /
/// instanceof / 型別標註）：（名稱, byte offset）。qualified 與 `\` 開頭的不算。
pub fn bare_class_refs(src: &str) -> Vec<(String, usize)> {
    let Some(tree) = analyze::parse(src) else {
        return Vec::new();
    };
    let mut out = Vec::new();
    walk_bare_refs(tree.root_node(), src, &mut out);
    out
}

fn walk_bare_refs(node: Node, src: &str, out: &mut Vec<(String, usize)>) {
    let mut push = |n: Node| {
        if n.kind() == "name" {
            let text = node_text(n, src);
            if !matches!(text.as_str(), "self" | "static" | "parent" | "class") {
                out.push((text, n.start_byte()));
            }
        }
    };
    match node.kind() {
        "object_creation_expression" => {
            if let Some(n) = node.named_child(0) {
                push(n);
            }
        }
        "scoped_call_expression" | "class_constant_access_expression" => {
            if let Some(n) = node.child_by_field_name("scope").or_else(|| node.named_child(0)) {
                push(n);
            }
        }
        "base_clause" | "class_interface_clause" | "use_declaration" => {
            let mut cursor = node.walk();
            for child in node.named_children(&mut cursor) {
                push(child);
            }
        }
        "named_type" => {
            if let Some(n) = node.named_child(0) {
                push(n);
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
                    push(right);
                }
            }
        }
        _ => {}
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        walk_bare_refs(child, src, out);
    }
}

// ── Change Signature ────────────────────────────────

/// 宣告處的簽名資訊：游標要在 function/method 宣告的名稱上。
pub struct SigDecl {
    pub name: String,
    /// 每個參數的完整文字（含型別、預設值）
    pub params: Vec<String>,
    /// 括號內文（不含括號）的 byte 範圍
    pub content_start: usize,
    pub content_end: usize,
    /// 名稱本身的 byte 範圍（過濾 references 時排除宣告處）
    pub name_start: usize,
    pub name_end: usize,
}

pub fn signature_decl(src: &str, offset: usize) -> Option<SigDecl> {
    let tree = analyze::parse(src)?;
    let node = tree.root_node().named_descendant_for_byte_range(offset, offset)?;
    if node.kind() != "name" {
        return None;
    }
    let decl = node.parent()?;
    if !matches!(decl.kind(), "function_definition" | "method_declaration") {
        return None;
    }
    if decl.child_by_field_name("name").map(|n| n.id()) != Some(node.id()) {
        return None;
    }
    let params_node = decl.child_by_field_name("parameters")?;
    let mut cursor = params_node.walk();
    let params: Vec<String> = params_node
        .named_children(&mut cursor)
        .map(|p| normalize_ws(&node_text(p, src)))
        .collect();
    Some(SigDecl {
        name: node_text(node, src),
        params,
        content_start: params_node.start_byte() + 1,
        content_end: params_node.end_byte() - 1,
        name_start: node.start_byte(),
        name_end: node.end_byte(),
    })
}

fn normalize_ws(s: &str) -> String {
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// 新參數清單的一項：`text` 是完整參數文字，`source` 是它在舊清單的 index（新增為 -1）。
pub struct ParamSpec {
    pub text: String,
    pub source: i64,
}

/// 參數文字裡的預設值（頂層 `=` 之後）。
pub fn param_default(text: &str) -> Option<String> {
    let mut depth = 0i32;
    let bytes = text.as_bytes();
    for (i, &b) in bytes.iter().enumerate() {
        match b {
            b'(' | b'[' | b'{' => depth += 1,
            b')' | b']' | b'}' => depth -= 1,
            b'=' if depth == 0 => {
                // 排除 => 與 ==（參數文字裡不該出現，防衛一下）
                if bytes.get(i + 1) == Some(&b'>') || bytes.get(i + 1) == Some(&b'=') {
                    continue;
                }
                return Some(text[i + 1..].trim().to_string());
            }
            _ => {}
        }
    }
    None
}

/// 呼叫端引數重排：`offset` 是呼叫處函式名稱（或 `new` 的類別名）的起點。
/// 回傳 arguments 整段（含括號）的替換編輯；不是呼叫、或引數不需變動時回 None。
pub fn call_args_edit(src: &str, offset: usize, specs: &[ParamSpec], is_ctor: bool) -> Option<ByteEdit> {
    let tree = analyze::parse(src)?;
    let node = tree.root_node().named_descendant_for_byte_range(offset, offset)?;
    if node.kind() != "name" {
        return None;
    }
    // name 可能包在 qualified_name 裡（New\Ns\Cls）
    let mut holder = node;
    if let Some(p) = holder.parent() {
        if p.kind() == "qualified_name" {
            holder = p;
        }
    }
    let call = holder.parent()?;
    let is_call_site = match call.kind() {
        "function_call_expression" => {
            !is_ctor && call.child_by_field_name("function").map(|n| n.id()) == Some(holder.id())
        }
        "member_call_expression" | "scoped_call_expression" | "nullsafe_member_call_expression" => {
            !is_ctor && call.child_by_field_name("name").map(|n| n.id()) == Some(holder.id())
        }
        "object_creation_expression" => is_ctor,
        _ => false,
    };
    if !is_call_site {
        return None;
    }
    let args_node = call
        .child_by_field_name("arguments")
        .or_else(|| {
            let mut cursor = call.walk();
            let found = call.named_children(&mut cursor).find(|c| c.kind() == "arguments");
            found
        })?;
    let mut cursor = args_node.walk();
    let old_args: Vec<String> = args_node
        .named_children(&mut cursor)
        .filter(|c| c.kind() == "argument")
        .map(|c| node_text(c, src))
        .collect();

    // 逐項組新引數：來自舊引數的直接搬字，新參數（或舊呼叫端省略的）用預設值補
    let mut new_args: Vec<(String, bool)> = Vec::new(); // (text, 是否補出來的)
    for spec in specs {
        let idx = spec.source;
        if idx >= 0 && (idx as usize) < old_args.len() {
            new_args.push((old_args[idx as usize].clone(), false));
        } else {
            let filler = param_default(&spec.text).unwrap_or_else(|| "null".into());
            new_args.push((filler, true));
        }
    }
    // 尾端補出來的直接省略（維持可選參數省略的呼叫習慣）
    while new_args.last().is_some_and(|(_, synthetic)| *synthetic) {
        new_args.pop();
    }
    let texts: Vec<String> = new_args.into_iter().map(|(t, _)| t).collect();
    if texts == old_args {
        return None;
    }
    Some((
        args_node.start_byte(),
        args_node.end_byte(),
        format!("({})", texts.join(", ")),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn apply(src: &str, edits: &[ByteEdit]) -> String {
        let mut out = src.to_string();
        let mut sorted: Vec<&ByteEdit> = edits.iter().collect();
        sorted.sort_by_key(|e| std::cmp::Reverse(e.0));
        for (start, end, text) in sorted {
            out.replace_range(*start..*end, text);
        }
        out
    }

    #[test]
    fn inline_variable_replaces_usages_and_removes_declaration() {
        let src = "<?php\nfunction f() {\n    $sum = $a + $b;\n    echo $sum;\n    return $sum * 2;\n}\n";
        let offset = src.find("echo $sum").unwrap() + 6;
        let (var, edits) = inline_variable(src, offset).unwrap();
        assert_eq!(var, "$sum");
        let out = apply(src, &edits);
        assert!(!out.contains("$sum"), "{out}");
        assert!(out.contains("echo ($a + $b);"), "{out}");
        assert!(out.contains("return ($a + $b) * 2;"), "{out}");
    }

    #[test]
    fn inline_variable_simple_expr_needs_no_parens() {
        let src = "<?php\nfunction f() {\n    $u = getUser();\n    return $u->name;\n}\n";
        let offset = src.find("$u->name").unwrap() + 1;
        let (_, edits) = inline_variable(src, offset).unwrap();
        let out = apply(src, &edits);
        assert!(out.contains("return getUser()->name;"), "{out}");
    }

    #[test]
    fn inline_variable_bails_on_reassignment_and_interpolation() {
        let src = "<?php\nfunction f() {\n    $x = 1;\n    $x = 2;\n    return $x;\n}\n";
        assert!(inline_variable(src, src.rfind("$x").unwrap() + 1).is_none());
        let src2 = "<?php\nfunction f() {\n    $x = a();\n    echo \"v: $x\";\n}\n";
        assert!(inline_variable(src2, src2.find("$x").unwrap() + 1).is_none());
    }

    #[test]
    fn namespace_edit_and_type_decl() {
        let src = "<?php\n\nnamespace App\\Models;\n\nclass User {}\n";
        let (name, ns) = first_type_decl(src).unwrap();
        assert_eq!((name.as_str(), ns.as_str()), ("User", "App\\Models"));
        let (s, e, text) = namespace_edit(src, "App\\Entities").unwrap();
        assert_eq!(&src[s..e], "App\\Models");
        assert_eq!(text, "App\\Entities");
        // 無 namespace 宣告 → 插在 <?php 行後
        let bare = "<?php\nclass A {}\n";
        let (s2, e2, text2) = namespace_edit(bare, "X").unwrap();
        assert_eq!(s2, e2);
        assert!(text2.contains("namespace X;"));
    }

    #[test]
    fn fqn_replace_matches_whole_fqn_only() {
        let src = "use App\\Models\\User;\n\\App\\Models\\User::x();\nApp\\Models\\UserRepository $r;\nFoo\\App\\Models\\User $y;\n@param App\\Models\\User $u\n";
        let edits = fqn_replace_edits(src, "App\\Models\\User", "Domain\\User");
        let out = apply(src, &edits);
        assert!(out.contains("use Domain\\User;"), "{out}");
        assert!(out.contains("\\Domain\\User::x();"), "{out}");
        assert!(out.contains("App\\Models\\UserRepository $r;"), "{out}");
        assert!(out.contains("Foo\\App\\Models\\User $y;"), "{out}");
        assert!(out.contains("@param Domain\\User $u"), "{out}");
    }

    #[test]
    fn bare_class_refs_finds_various_contexts() {
        let src = "<?php\nnamespace A;\nclass C extends Base implements Iface {\n    use Helper;\n    function f(Dep $d): Ret {\n        $x = new Other();\n        if ($x instanceof Kind) { return Sta::go(); }\n    }\n}\n";
        let refs = bare_class_refs(src);
        let names: Vec<&str> = refs.iter().map(|(n, _)| n.as_str()).collect();
        for expected in ["Base", "Iface", "Helper", "Dep", "Ret", "Other", "Kind", "Sta"] {
            assert!(names.contains(&expected), "缺 {expected}：{names:?}");
        }
    }

    #[test]
    fn signature_decl_and_call_rewrite() {
        let src = "<?php\nclass A {\n    public function go(int $a, string $b = 'x') {}\n}\n$a->go(1, 'y');\n$a->go(2);\n";
        let decl = signature_decl(src, src.find("go(int").unwrap()).unwrap();
        assert_eq!(decl.name, "go");
        assert_eq!(decl.params, vec!["int $a", "string $b = 'x'"]);

        // 交換參數並新增一個含預設值的參數
        let specs = vec![
            ParamSpec { text: "string $b = 'x'".into(), source: 1 },
            ParamSpec { text: "int $a".into(), source: 0 },
            ParamSpec { text: "bool $flag = false".into(), source: -1 },
        ];
        let call1 = src.find("go(1").unwrap();
        let (s, e, text) = call_args_edit(src, call1, &specs, false).unwrap();
        assert_eq!(&src[s..e], "(1, 'y')");
        assert_eq!(text, "('y', 1)"); // 尾端的新參數用不到就省略

        // 呼叫端省略了可選參數 $b → 用預設值補中間
        let call2 = src.rfind("go(2").unwrap();
        let (_, _, text2) = call_args_edit(src, call2, &specs, false).unwrap();
        assert_eq!(text2, "('x', 2)");
    }

    #[test]
    fn call_rewrite_handles_constructor() {
        let src = "<?php\n$u = new User(1, 'a');\n";
        let specs = vec![
            ParamSpec { text: "string $name".into(), source: 1 },
            ParamSpec { text: "int $id".into(), source: 0 },
        ];
        let offset = src.find("User").unwrap();
        let (_, _, text) = call_args_edit(src, offset, &specs, true).unwrap();
        assert_eq!(text, "('a', 1)");
    }

    #[test]
    fn param_default_extraction() {
        assert_eq!(param_default("int $x = 3"), Some("3".into()));
        assert_eq!(param_default("array $a = [1, 2]"), Some("[1, 2]".into()));
        assert_eq!(param_default("int $x"), None);
    }
}
