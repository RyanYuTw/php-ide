// Git Merge Conflict：偵測 <<<<<<< / ======= / >>>>>>> 標記區塊，行內顯示
// 取用目前變更/取用傳入變更/取用兩者 按鈕，點擊直接改文件內容（支援 diff3 的 ||||||| 基底段）。
import type { EditorState, Range } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";

type ResolveKind = "ours" | "theirs" | "both";

interface ConflictBlock {
  startLine: number; // <<<<<<< 所在行（1-based）
  baseLine?: number; // ||||||| 所在行（diff3 才有）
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

class ConflictWidget extends WidgetType {
  constructor(private block: ConflictBlock, private resolve: (kind: ResolveKind, block: ConflictBlock) => void) {
    super();
  }

  eq(other: ConflictWidget): boolean {
    return other.block.startLine === this.block.startLine && other.block.endLine === this.block.endLine;
  }

  toDOM(): HTMLElement {
    const bar = document.createElement("div");
    bar.className = "cm-conflict-actions";
    const mk = (label: string, kind: ResolveKind) => {
      const btn = document.createElement("button");
      btn.textContent = label;
      btn.addEventListener("mousedown", (e) => {
        e.preventDefault();
        this.resolve(kind, this.block);
      });
      return btn;
    };
    bar.append(mk("取用目前變更", "ours"), mk("取用傳入變更", "theirs"), mk("取用兩者", "both"));
    return bar;
  }

  ignoreEvent(): boolean {
    return false;
  }
}

function buildDecorations(state: EditorState, resolve: (kind: ResolveKind, block: ConflictBlock) => void): DecorationSet {
  const blocks = findConflictBlocks(state.doc);
  if (blocks.length === 0) return Decoration.none;
  const ranges: Range<Decoration>[] = [];
  const markLine = (n: number, cls: string) => {
    ranges.push(Decoration.line({ class: cls }).range(state.doc.line(n).from));
  };
  for (const block of blocks) {
    ranges.push(
      Decoration.widget({ widget: new ConflictWidget(block, resolve), block: true, side: -1 }).range(
        state.doc.line(block.startLine).from,
      ),
    );
    markLine(block.startLine, "cm-conflict-marker");
    const oursEnd = (block.baseLine ?? block.midLine) - 1;
    for (let l = block.startLine + 1; l <= oursEnd; l++) markLine(l, "cm-conflict-ours");
    if (block.baseLine) {
      markLine(block.baseLine, "cm-conflict-marker");
      for (let l = block.baseLine + 1; l <= block.midLine - 1; l++) markLine(l, "cm-conflict-base");
    }
    markLine(block.midLine, "cm-conflict-marker");
    for (let l = block.midLine + 1; l <= block.endLine - 1; l++) markLine(l, "cm-conflict-theirs");
    markLine(block.endLine, "cm-conflict-marker");
  }
  return Decoration.set(ranges, true);
}

/** 取用區塊內容並取代整個衝突區塊（含頭尾標記行），保留前後文不變。 */
function resolveBlock(view: EditorView, kind: ResolveKind, block: ConflictBlock): void {
  const doc = view.state.doc;
  const oursEnd = (block.baseLine ?? block.midLine) - 1;
  const oursText =
    block.startLine + 1 <= oursEnd
      ? doc.sliceString(doc.line(block.startLine + 1).from, doc.line(oursEnd).to) + "\n"
      : "";
  const theirsStart = block.midLine + 1;
  const theirsText =
    theirsStart <= block.endLine - 1
      ? doc.sliceString(doc.line(theirsStart).from, doc.line(block.endLine - 1).to) + "\n"
      : "";
  const insert = kind === "ours" ? oursText : kind === "theirs" ? theirsText : oursText + theirsText;
  const from = doc.line(block.startLine).from;
  const to = Math.min(doc.line(block.endLine).to + 1, doc.length);
  view.dispatch({ changes: { from, to, insert } });
}

export function mergeConflictExtension() {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildDecorations(view.state, (kind, block) => resolveBlock(view, kind, block));
      }
      update(update: ViewUpdate) {
        if (update.docChanged) {
          this.decorations = buildDecorations(update.state, (kind, block) => resolveBlock(update.view, kind, block));
        }
      }
    },
    { decorations: (v) => v.decorations },
  );
}
