// Postfix 補全：$expr->if 展開成 if ($expr) { … } 等後綴模板（PhpStorm 慣例）。
// 與 LSP 成員補全同時列出（boost 靠後），snippet 的 ${} 欄位以 Tab 跳。
import {
  type CompletionContext,
  type CompletionResult,
  snippet,
} from "@codemirror/autocomplete";

// [label, detail, template builder]；模板行首 \t 由 snippet 換成當前縮排單位
const TEMPLATES: [string, string, (e: string) => string][] = [
  ["if", "if (expr)", (e) => `if (${e}) {\n\t\${}\n}`],
  ["ifnot", "if (!expr)", (e) => `if (!${e}) {\n\t\${}\n}`],
  ["null", "if (expr === null)", (e) => `if (${e} === null) {\n\t\${}\n}`],
  ["notnull", "if (expr !== null)", (e) => `if (${e} !== null) {\n\t\${}\n}`],
  ["foreach", "foreach (expr as $item)", (e) => `foreach (${e} as \${\$item}) {\n\t\${}\n}`],
  ["return", "return expr;", (e) => `return ${e};\${}`],
  ["echo", "echo expr;", (e) => `echo ${e};\${}`],
  ["dump", "var_dump(expr);", (e) => `var_dump(${e});\${}`],
  ["dd", "var_dump + die", (e) => `var_dump(${e}); die();\${}`],
];

// $var 加上任意 ->prop / ->method() / [index] 鏈，結尾是 -> 加打到一半的字
const EXPR_RE = /\$\w+(?:->\w+(?:\(\))?|\[[^[\]]*\])*->(\w*)$/;

/** PHP 分頁的 postfix 補全來源（editor.ts 接進 extraCompletions）。 */
export function postfixSource(ctx: CompletionContext): CompletionResult | null {
  const m = ctx.matchBefore(EXPR_RE);
  if (!m) return null;
  const arrow = m.text.lastIndexOf("->");
  if (arrow <= 0) return null;
  const expr = m.text.slice(0, arrow);
  // 模板內的 ${ 會被 snippet 當欄位，運算式含 "${" 時放棄（PHP 裡極罕見）
  if (expr.includes("${")) return null;
  return {
    from: m.from + arrow + 2,
    options: TEMPLATES.map(([label, detail, tpl]) => ({
      label,
      detail,
      type: "keyword",
      boost: -2,
      apply: (view, completion, _from, to) => snippet(tpl(expr))(view, completion, m.from, to),
    })),
    validFor: /^\w*$/,
  };
}
