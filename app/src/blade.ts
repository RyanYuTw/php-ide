// Blade 模板支援：.blade.php 疊在 php()（HTML+PHP）語言之上，
// 用 decoration 標亮 Blade 專屬語法（指令、echo、註解），再加指令補全。
// 不寫完整 Lezer grammar——Blade 語法是行內小片段，正規式掃描就夠。
import type { Completion, CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import { RangeSetBuilder } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
} from "@codemirror/view";

export function isBladePath(path: string): boolean {
  return path.endsWith(".blade.php");
}

export interface BladeSpan {
  from: number;
  to: number;
  type: "comment" | "echo" | "directive";
}

/** 掃出 Blade 語法範圍，已排序且互不重疊（註解 > echo > 指令優先）。 */
export function scanBlade(text: string): BladeSpan[] {
  const spans: BladeSpan[] = [];
  const overlaps = (from: number, to: number) =>
    spans.some((s) => from < s.to && to > s.from);
  const push = (from: number, to: number, type: BladeSpan["type"]) => {
    if (!overlaps(from, to)) spans.push({ from, to, type });
  };

  for (const m of text.matchAll(/\{\{--[\s\S]*?--\}\}/g)) {
    push(m.index, m.index + m[0].length, "comment");
  }
  for (const m of text.matchAll(/\{!![\s\S]*?!!\}/g)) {
    push(m.index, m.index + m[0].length, "echo");
  }
  for (const m of text.matchAll(/\{\{[\s\S]*?\}\}/g)) {
    push(m.index, m.index + m[0].length, "echo");
  }
  // @directive：前一字元不可為識別字或 @（@@ 是跳脫、email 不誤中）
  for (const m of text.matchAll(/(^|[^\w@])(@[a-zA-Z]\w*)/g)) {
    const from = m.index + m[1].length;
    push(from, from + m[2].length, "directive");
  }
  return spans.sort((a, b) => a.from - b.from);
}

const bladeTheme = EditorView.baseTheme({
  ".cm-blade-directive": { color: "#c678dd" },
  ".cm-blade-echo": { color: "#56b6c2" },
  ".cm-blade-comment": { color: "#5c6370", fontStyle: "italic" },
});

const DECO = {
  comment: Decoration.mark({ class: "cm-blade-comment" }),
  echo: Decoration.mark({ class: "cm-blade-echo" }),
  directive: Decoration.mark({ class: "cm-blade-directive" }),
};

function buildDecorations(view: EditorView): DecorationSet {
  const builder = new RangeSetBuilder<Decoration>();
  for (const span of scanBlade(view.state.doc.toString())) {
    builder.add(span.from, span.to, DECO[span.type]);
  }
  return builder.finish();
}

export function bladeHighlight() {
  const plugin = ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildDecorations(view);
      }
      update(update: ViewUpdate) {
        if (update.docChanged) this.decorations = buildDecorations(update.view);
      }
    },
    { decorations: (v) => v.decorations },
  );
  return [bladeTheme, plugin];
}

const DIRECTIVES = [
  "if", "elseif", "else", "endif", "unless", "endunless", "isset", "endisset",
  "empty", "endempty", "foreach", "endforeach", "forelse", "endforelse",
  "for", "endfor", "while", "endwhile", "continue", "break",
  "switch", "case", "default", "endswitch",
  "extends", "section", "endsection", "show", "yield", "parent",
  "include", "includeIf", "includeWhen", "includeUnless", "each",
  "component", "endcomponent", "slot", "endslot", "props",
  "push", "endpush", "prepend", "endprepend", "stack", "once", "endonce",
  "auth", "endauth", "guest", "endguest", "can", "cannot", "endcan", "endcannot",
  "csrf", "method", "error", "enderror", "php", "endphp", "json", "vite",
  "class", "style", "checked", "selected", "disabled", "required", "readonly",
];

const DIRECTIVE_OPTIONS: Completion[] = DIRECTIVES.map((d) => ({
  label: `@${d}`,
  type: "keyword",
}));

/** 打 `@` 時補全 Blade 指令（只掛在 .blade.php 的編輯器上）。 */
export function bladeCompletionSource(ctx: CompletionContext): CompletionResult | null {
  const word = ctx.matchBefore(/@\w*/);
  if (!word && !ctx.explicit) return null;
  return {
    from: word?.from ?? ctx.pos,
    options: DIRECTIVE_OPTIONS,
    validFor: /^@\w*$/,
  };
}
