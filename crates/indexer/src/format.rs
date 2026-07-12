//! 簡易重新縮排：依括號巢狀深度重排每行縮排，不做 token 級別的排版
//! （不補/刪空白、不對齊運算子），也不依賴外部 php-cs-fixer。
//!
//! 字串／heredoc／nowdoc／註解／HTML（`<?php` 外的 text 節點）內容視為
//! 不透光區塊：起始位置落在裡面的整行原樣保留，避免破壞語意相關空白。

use tree_sitter::{Node, Parser};

/// 語法有錯誤就直接回傳原文，避免用不完整的樹亂縮排。
/// `indent` 是每一層縮排要重複的字串（例如 `"    "` 或 `"\t"`），由呼叫端依使用者
/// 的編輯器設定決定。
pub fn reformat(src: &str, indent: &str) -> String {
    let mut parser = Parser::new();
    if parser.set_language(&tree_sitter_php::LANGUAGE_PHP.into()).is_err() {
        return src.to_string();
    }
    let Some(tree) = parser.parse(src, None) else {
        return src.to_string();
    };
    if tree.root_node().has_error() {
        return src.to_string();
    }

    let mut opaque = Vec::new();
    collect_opaque(tree.root_node(), &mut opaque);
    let is_opaque_at = |byte: usize| opaque.iter().any(|&(s, e)| byte >= s && byte < e);

    let mut depth: i32 = 0;
    let mut out = String::with_capacity(src.len());
    let mut pos = 0usize;

    for raw_line in split_lines_inclusive(src) {
        let line_start = pos;
        pos += raw_line.len();
        let no_eol = raw_line.trim_end_matches(['\n', '\r']);
        let eol = &raw_line[no_eol.len()..];

        if is_opaque_at(line_start) {
            out.push_str(raw_line);
            continue;
        }

        let content = no_eol.trim();
        if content.is_empty() {
            out.push_str(eol);
            continue;
        }
        let starts_close = matches!(content.as_bytes()[0], b'}' | b')' | b']');
        let line_depth = if starts_close { (depth - 1).max(0) } else { depth.max(0) };
        out.push_str(&indent.repeat(line_depth as usize));
        out.push_str(content);
        out.push_str(eol);

        // 排除 opaque 字元，掃這行的括號淨變化供下一行使用
        let mut offset = line_start + (no_eol.len() - no_eol.trim_start().len());
        for ch in content.chars() {
            if !is_opaque_at(offset) {
                match ch {
                    '{' | '(' | '[' => depth += 1,
                    '}' | ')' | ']' => depth -= 1,
                    _ => {}
                }
            }
            offset += ch.len_utf8();
        }
    }
    out
}

fn collect_opaque(node: Node, out: &mut Vec<(usize, usize)>) {
    if matches!(
        node.kind(),
        "comment" | "string" | "encapsed_string" | "heredoc" | "nowdoc" | "text"
    ) {
        out.push((node.start_byte(), node.end_byte()));
        return;
    }
    let mut cursor = node.walk();
    for child in node.children(&mut cursor) {
        collect_opaque(child, out);
    }
}

/// `str::lines()` 會吃掉換行字元，這裡保留原始換行（含行尾 CRLF）以便原樣輸出。
fn split_lines_inclusive(src: &str) -> Vec<&str> {
    let mut out = Vec::new();
    let mut start = 0;
    let bytes = src.as_bytes();
    for i in 0..bytes.len() {
        if bytes[i] == b'\n' {
            out.push(&src[start..=i]);
            start = i + 1;
        }
    }
    if start < src.len() {
        out.push(&src[start..]);
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reindents_misaligned_class_body() {
        let src = "<?php\nclass Foo {\npublic function bar() {\nreturn 1;\n}\n}\n";
        let expected = "<?php\nclass Foo {\n    public function bar() {\n        return 1;\n    }\n}\n";
        assert_eq!(reformat(src, "    "), expected);
    }

    #[test]
    fn idempotent_on_already_formatted_code() {
        let src = "<?php\nclass Foo\n{\n    public function bar(): int\n    {\n        return 1;\n    }\n}\n";
        assert_eq!(reformat(src, "    "), src);
    }

    #[test]
    fn leaves_braces_inside_strings_untouched() {
        let src = "<?php\nfunction f() {\n$x = \"a{b}c\";\nreturn $x;\n}\n";
        let out = reformat(src, "    ");
        assert!(out.contains("\"a{b}c\""), "{out}");
        assert_eq!(out, "<?php\nfunction f() {\n    $x = \"a{b}c\";\n    return $x;\n}\n");
    }

    #[test]
    fn leaves_heredoc_body_untouched() {
        let src = "<?php\nfunction f() {\n$x = <<<EOT\nline one\n   line two\nEOT;\nreturn $x;\n}\n";
        let out = reformat(src, "    ");
        assert!(out.contains("line one\n   line two\n"), "{out}");
    }

    #[test]
    fn returns_source_unchanged_on_syntax_error() {
        let src = "<?php\nfunction f( {\n";
        assert_eq!(reformat(src, "    "), src);
    }

    #[test]
    fn dedents_closing_brace_before_else() {
        let src = "<?php\nif (true) {\necho 1;\n} else {\necho 2;\n}\n";
        let out = reformat(src, "    ");
        assert_eq!(out, "<?php\nif (true) {\n    echo 1;\n} else {\n    echo 2;\n}\n");
    }

    #[test]
    fn respects_custom_indent_unit() {
        let src = "<?php\nclass Foo {\npublic function bar() {\nreturn 1;\n}\n}\n";
        assert_eq!(
            reformat(src, "  "),
            "<?php\nclass Foo {\n  public function bar() {\n    return 1;\n  }\n}\n"
        );
        assert_eq!(
            reformat(src, "\t"),
            "<?php\nclass Foo {\n\tpublic function bar() {\n\t\treturn 1;\n\t}\n}\n"
        );
    }
}
