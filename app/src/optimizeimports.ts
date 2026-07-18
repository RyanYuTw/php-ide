// Optimize Imports（⌘⌥O）：移除未使用的 use、排序（class → function → const，字母序）。
// 只處理頂層單行 use（group use 與縮排的 trait use 不動）；use 行之間夾有
// 註解等其他內容時只刪不排，避免弄壞相對位置。
import type { EditorView } from "@codemirror/view";

import { toastInfo } from "./toast";

interface UseLine {
  lineNo: number; // 1-based
  kind: number; // 0 class、1 function、2 const（排序群組）
  fqn: string;
  alias: string; // 檔內實際使用的名稱（as 別名或 FQN 最後一段）
  text: string;
}

const USE_RE = /^use\s+(function\s+|const\s+)?([\w\\]+)(?:\s+as\s+(\w+))?\s*;\s*$/;

export function optimizeImports(view: EditorView): boolean {
  const doc = view.state.doc;
  const uses: UseLine[] = [];
  for (let i = 1; i <= doc.lines; i++) {
    const m = USE_RE.exec(doc.line(i).text);
    if (!m) continue;
    uses.push({
      lineNo: i,
      kind: m[1] ? (m[1].startsWith("function") ? 1 : 2) : 0,
      fqn: m[2]!,
      alias: m[3] ?? m[2]!.split("\\").pop()!,
      text: doc.line(i).text,
    });
  }
  if (uses.length === 0) {
    toastInfo("沒有可整理的 use 陳述式");
    return false;
  }

  // 使用判定：扣掉 use 行本身，檔內其他地方是否還出現別名（PHP 類名不分大小寫）
  const useLineSet = new Set(uses.map((u) => u.lineNo));
  let rest = "";
  for (let i = 1; i <= doc.lines; i++) {
    if (!useLineSet.has(i)) rest += `${doc.line(i).text}\n`;
  }
  const used = uses.filter((u) => new RegExp(`\\b${escapeRe(u.alias)}\\b`, "i").test(rest));
  const removed = uses.length - used.length;

  const first = uses[0]!.lineNo;
  const last = uses[uses.length - 1]!.lineNo;
  const contiguous = last - first + 1 === uses.length;

  if (contiguous) {
    const sorted = [...used].sort(
      (a, b) => a.kind - b.kind || a.fqn.toLowerCase().localeCompare(b.fqn.toLowerCase()),
    );
    const block = sorted.map((u) => u.text).join("\n");
    const from = doc.line(first).from;
    const to = doc.line(last).to;
    if (block === doc.sliceString(from, to)) {
      toastInfo("use 已是整理好的狀態");
      return false;
    }
    // 全部未使用時連同結尾換行一起刪掉
    view.dispatch({
      changes: block ? { from, to, insert: block } : { from, to: Math.min(to + 1, doc.length) },
    });
  } else {
    const unused = uses.filter((u) => !used.includes(u));
    if (unused.length === 0) {
      toastInfo("use 行之間夾有其他內容，僅支援移除未使用（目前沒有）");
      return false;
    }
    view.dispatch({
      changes: unused.map((u) => {
        const line = doc.line(u.lineNo);
        return { from: line.from, to: Math.min(line.to + 1, doc.length) };
      }),
    });
  }
  toastInfo(removed > 0 ? `已移除 ${removed} 個未使用的 use` : "use 已重新排序");
  return true;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
