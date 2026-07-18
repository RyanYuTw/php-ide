// Live Templates：pubf / fore / ife 等縮寫，Tab 跳欄位（CM snippet）。
import {
  type CompletionContext,
  type CompletionResult,
  snippetCompletion,
} from "@codemirror/autocomplete";

// ${} 佔位欄位以 Tab 依序跳；最後停在 ${} 空欄位
const TEMPLATES = [
  ["pubf", "public function", "public function ${name}(${})\n{\n    ${}\n}"],
  ["prif", "private function", "private function ${name}(${})\n{\n    ${}\n}"],
  ["prof", "protected function", "protected function ${name}(${})\n{\n    ${}\n}"],
  ["pusf", "public static function", "public static function ${name}(${})\n{\n    ${}\n}"],
  ["prsf", "private static function", "private static function ${name}(${})\n{\n    ${}\n}"],
  ["fore", "foreach (…as $item)", "foreach (${$iterable} as ${$item}) {\n    ${}\n}"],
  ["forek", "foreach (…as $key => $value)", "foreach (${$iterable} as ${$key} => ${$value}) {\n    ${}\n}"],
  ["forr", "for (…)", "for ($${i} = 0; $${i} < ${count}; $${i}++) {\n    ${}\n}"],
  ["if", "if (…)", "if (${cond}) {\n    ${}\n}"],
  ["ife", "if (…) else", "if (${cond}) {\n    ${}\n} else {\n    ${}\n}"],
  ["ifn", "if (!…)", "if (!${cond}) {\n    ${}\n}"],
  ["whl", "while (…)", "while (${cond}) {\n    ${}\n}"],
  ["swi", "switch (…)", "switch (${value}) {\n    case ${case}:\n        ${}\n        break;\n    default:\n        break;\n}"],
  ["mat", "match (…)", "match (${value}) {\n    ${cond} => ${},\n    default => ${},\n}"],
  ["try", "try / catch", "try {\n    ${}\n} catch (${\\Throwable} $e) {\n    ${}\n}"],
  ["thr", "throw new …", "throw new ${\\RuntimeException}(${'message'});"],
  ["ret", "return", "return ${};"],
  ["ec", "echo", "echo ${};"],
  ["vd", "var_dump + die", "var_dump(${}); die();"],
  ["lam", "closure", "function (${}) use (${}) {\n    ${}\n}"],
  ["arf", "arrow function", "fn (${}) => ${}"],
  ["cst", "class 常數", "public const ${NAME} = ${value};"],
  ["prop", "typed 屬性", "private ${type} $${name};"],
] as const;

const OPTIONS = TEMPLATES.map(([label, detail, tpl]) =>
  snippetCompletion(tpl, { label, detail, type: "keyword", boost: -1 })
);

// ── 外掛追加的模板（pluginhost API addTemplate）────────
interface RuntimeTemplate {
  pluginId: string;
  completion: ReturnType<typeof snippetCompletion>;
}
const runtime: RuntimeTemplate[] = [];

export function addRuntimeTemplate(pluginId: string, label: string, detail: string, tpl: string): void {
  runtime.push({
    pluginId,
    completion: snippetCompletion(tpl, { label, detail: `${detail}（外掛）`, type: "keyword", boost: -1 }),
  });
}

/** 外掛停用/移除時撤下它的模板。 */
export function removeRuntimeTemplates(pluginId: string): void {
  for (let i = runtime.length - 1; i >= 0; i--) {
    if (runtime[i]!.pluginId === pluginId) runtime.splice(i, 1);
  }
}

/** PHP live template 補全來源：接在 LSP 補全前面一起餵給 autocompletion。 */
export function liveTemplateSource(ctx: CompletionContext): CompletionResult | null {
  const word = ctx.matchBefore(/[a-z]+/);
  if (!word || (word.from === word.to && !ctx.explicit)) return null;
  const options = runtime.length ? [...OPTIONS, ...runtime.map((r) => r.completion)] : OPTIONS;
  return { from: word.from, options, validFor: /^[a-z]*$/ };
}
