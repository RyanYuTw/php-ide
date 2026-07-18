// Surround With（⌘⌥T）：if / foreach / try-catch 等結構包住選取的整行範圍，
// 內容整體多縮一層；套用後選取條件 token 待覆寫。無選取時包目前行。
import { indentUnit } from "@codemirror/language";
import type { EditorView } from "@codemirror/view";

import { showContextMenu } from "./contextmenu";

/** head 接在基準縮排後；tail 內的 \n 之後自動補基準縮排；token 是套用後要選取的片段。 */
interface Tpl {
  label: string;
  head: string;
  tail: string;
  token: string;
}

const TEMPLATES: Tpl[] = [
  { label: "if", head: "if (true) {", tail: "}", token: "true" },
  { label: "if / else", head: "if (true) {", tail: "} else {\n\t\n}", token: "true" },
  { label: "foreach", head: "foreach ($items as $item) {", tail: "}", token: "$items" },
  { label: "for", head: "for ($i = 0; $i < $count; $i++) {", tail: "}", token: "$count" },
  { label: "while", head: "while (true) {", tail: "}", token: "true" },
  { label: "try / catch", head: "try {", tail: "} catch (\\Throwable $e) {\n\t\n}", token: "\\Throwable" },
];

export function surroundWith(view: EditorView): void {
  const state = view.state;
  const sel = state.selection.main;
  const fromLine = state.doc.lineAt(sel.from);
  // 選取結尾剛好落在行首時不把那一行算進來
  const endPos = sel.empty || state.doc.lineAt(sel.to).from !== sel.to ? sel.to : Math.max(sel.from, sel.to - 1);
  const toLine = state.doc.lineAt(endPos);
  const base = /^[ \t]*/.exec(fromLine.text)?.[0] ?? "";
  const unit = state.facet(indentUnit);
  const body = state.doc.sliceString(fromLine.from, toLine.to);
  const indented = body
    .split("\n")
    .map((l) => (l.trim() ? unit + l : l))
    .join("\n");

  const apply = (tpl: Tpl): void => {
    // tail 內的縮排位（\t）換成一層縮排、換行後補基準縮排
    const tail = tpl.tail.replace(/\t/g, unit).replace(/\n/g, `\n${base}`);
    const inserted = `${base}${tpl.head}\n${indented}\n${base}${tail}`;
    const tokenIdx = inserted.indexOf(tpl.token);
    view.dispatch({
      changes: { from: fromLine.from, to: toLine.to, insert: inserted },
      selection:
        tokenIdx >= 0
          ? { anchor: fromLine.from + tokenIdx, head: fromLine.from + tokenIdx + tpl.token.length }
          : { anchor: fromLine.from + inserted.length },
    });
    view.focus();
  };

  const coords = view.coordsAtPos(sel.from);
  showContextMenu(
    coords?.left ?? Math.round(window.innerWidth / 2),
    (coords?.bottom ?? Math.round(window.innerHeight / 3)) + 4,
    TEMPLATES.map((tpl) => ({ label: tpl.label, run: () => apply(tpl) })),
  );
}
