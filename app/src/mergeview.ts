// 三方合併衝突檢視：把目前檔案的每個衝突區塊以「目前 / base / 傳入」三欄並排，
// 逐區塊「取用」按鈕直接改回編輯器內容（inline 標記由 merge.ts 提供，這裡是並排總覽）。
import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";

type ResolveKind = "ours" | "base" | "theirs" | "both";

interface ConflictBlock {
  startLine: number; // <<<<<<< （1-based）
  baseLine?: number; // |||||||（diff3 才有）
  midLine: number; // =======
  endLine: number; // >>>>>>>
}

function findConflictBlocks(doc: EditorState["doc"]): ConflictBlock[] {
  const blocks: ConflictBlock[] = [];
  let start: number | null = null;
  let base: number | undefined;
  let mid: number | null = null;
  for (let i = 1; i <= doc.lines; i++) {
    const text = doc.line(i).text;
    if (text.startsWith("<<<<<<<")) {
      start = i;
      base = undefined;
      mid = null;
    } else if (start !== null && mid === null && text.startsWith("|||||||")) {
      base = i;
    } else if (start !== null && text === "=======") {
      mid = i;
    } else if (start !== null && mid !== null && text.startsWith(">>>>>>>")) {
      blocks.push({ startLine: start, baseLine: base, midLine: mid, endLine: i });
      start = null;
      base = undefined;
      mid = null;
    }
  }
  return blocks;
}

/** 三段文字（含末端換行），base 只有 diff3 衝突才有。 */
function sides(doc: EditorState["doc"], b: ConflictBlock): { ours: string; base: string; theirs: string } {
  const slice = (fromLine: number, toLine: number) =>
    fromLine <= toLine ? doc.sliceString(doc.line(fromLine).from, doc.line(toLine).to) : "";
  const oursEnd = (b.baseLine ?? b.midLine) - 1;
  const ours = slice(b.startLine + 1, oursEnd);
  const base = b.baseLine ? slice(b.baseLine + 1, b.midLine - 1) : "";
  const theirs = slice(b.midLine + 1, b.endLine - 1);
  return { ours, base, theirs };
}

function resolve(view: EditorView, b: ConflictBlock, kind: ResolveKind): void {
  const doc = view.state.doc;
  const s = sides(doc, b);
  const withNl = (t: string) => (t ? t + "\n" : "");
  const insert =
    kind === "ours" ? withNl(s.ours)
    : kind === "base" ? withNl(s.base)
    : kind === "theirs" ? withNl(s.theirs)
    : withNl(s.ours) + withNl(s.theirs);
  const from = doc.line(b.startLine).from;
  const to = Math.min(doc.line(b.endLine).to + 1, doc.length);
  view.dispatch({ changes: { from, to, insert } });
}

export function hasConflicts(view: EditorView): boolean {
  return findConflictBlocks(view.state.doc).length > 0;
}

/** 開啟三方檢視 overlay；解完自動重繪，無衝突即提示。 */
export function showMergeView(view: EditorView): void {
  const overlay = document.createElement("div");
  overlay.className = "mergeview-overlay";
  const box = document.createElement("div");
  box.className = "mergeview-box";
  const header = document.createElement("div");
  header.className = "mergeview-header";
  const title = document.createElement("span");
  const spacer = document.createElement("span");
  spacer.style.flex = "1";
  const close = document.createElement("button");
  close.className = "mergeview-close";
  close.textContent = "✕";
  const body = document.createElement("div");
  body.className = "mergeview-body";
  header.append(title, spacer, close);
  box.append(header, body);
  overlay.append(box);

  const done = () => {
    document.removeEventListener("keydown", esc);
    overlay.remove();
  };
  const esc = (e: KeyboardEvent) => {
    if (e.key === "Escape") done();
  };
  close.addEventListener("click", done);
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) done();
  });
  document.addEventListener("keydown", esc);

  const render = () => {
    const blocks = findConflictBlocks(view.state.doc);
    title.textContent = `合併衝突檢視（${blocks.length} 處）`;
    body.replaceChildren();
    if (blocks.length === 0) {
      const note = document.createElement("div");
      note.className = "mergeview-note";
      note.textContent = "✓ 已無衝突";
      body.append(note);
      return;
    }
    blocks.forEach((b, idx) => {
      const s = sides(view.state.doc, b);
      const block = document.createElement("div");
      block.className = "mergeview-conflict";
      const bar = document.createElement("div");
      bar.className = "mergeview-bar";
      bar.append(document.createTextNode(`衝突 ${idx + 1}（行 ${b.startLine}–${b.endLine}）`));
      const btns = document.createElement("span");
      btns.className = "mergeview-btns";
      const mk = (label: string, kind: ResolveKind) => {
        const btn = document.createElement("button");
        btn.textContent = label;
        btn.addEventListener("click", () => {
          resolve(view, b, kind);
          render(); // 行號位移，重新解析
        });
        return btn;
      };
      btns.append(mk("取用目前", "ours"));
      if (b.baseLine) btns.append(mk("取用 base", "base"));
      btns.append(mk("取用傳入", "theirs"), mk("取用兩者", "both"));
      bar.append(btns);

      const cols = document.createElement("div");
      cols.className = "mergeview-cols" + (b.baseLine ? " three" : "");
      cols.append(mergeCol("目前變更", s.ours, "ours"));
      if (b.baseLine) cols.append(mergeCol("base（共同祖先）", s.base, "base"));
      cols.append(mergeCol("傳入變更", s.theirs, "theirs"));

      block.append(bar, cols);
      body.append(block);
    });
  };
  render();
  document.body.append(overlay);
}

function mergeCol(label: string, text: string, cls: string): HTMLElement {
  const col = document.createElement("div");
  col.className = `mergeview-col ${cls}`;
  const h = document.createElement("div");
  h.className = "mergeview-col-h";
  h.textContent = label;
  const pre = document.createElement("pre");
  pre.className = "mergeview-col-body";
  pre.textContent = text || "（空）";
  col.append(h, pre);
  return col;
}
