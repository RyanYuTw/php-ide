// 書籤：path → { 1-based 行號 → 行內容摘要 }，localStorage 依專案 root 持久化。
// F3 切換由 editor.ts 的 keymap 呼叫 toggle；面板列出全部並可跳轉/刪除。
import { confirmDialog } from "./dialog";
import type { Editor } from "./editor";
import { toggleToolPanel } from "./toolpanel";

type ChangeListener = (path: string, line: number, on: boolean) => void;

class BookmarkStore {
  private map = new Map<string, Map<number, string>>();
  private listeners: ChangeListener[] = [];
  private key = "";

  setRoot(root: string): void {
    this.key = `bookmarks:${root}`;
    this.map.clear();
    try {
      const raw = JSON.parse(localStorage.getItem(this.key) ?? "[]") as [string, number, string][];
      for (const [path, line, text] of raw) {
        if (!this.map.has(path)) this.map.set(path, new Map());
        this.map.get(path)!.set(line, text);
      }
    } catch {
      // 壞資料當作沒有書籤
    }
  }

  toggle(path: string, line: number, text: string): boolean {
    let m = this.map.get(path);
    if (!m) {
      m = new Map();
      this.map.set(path, m);
    }
    const on = !m.has(line);
    if (on) m.set(line, text.trim().slice(0, 120));
    else m.delete(line);
    this.persist();
    for (const fn of this.listeners) fn(path, line, on);
    return on;
  }

  remove(path: string, line: number): void {
    if (this.map.get(path)?.delete(line)) {
      this.persist();
      for (const fn of this.listeners) fn(path, line, false);
    }
  }

  clear(): void {
    const items = this.all();
    this.map.clear();
    this.persist();
    for (const [path, line] of items) {
      for (const fn of this.listeners) fn(path, line, false);
    }
  }

  linesFor(path: string): number[] {
    return [...(this.map.get(path)?.keys() ?? [])];
  }

  all(): [string, number, string][] {
    const out: [string, number, string][] = [];
    for (const [path, m] of [...this.map].sort((a, b) => a[0].localeCompare(b[0]))) {
      for (const [line, text] of [...m].sort((a, b) => a[0] - b[0])) out.push([path, line, text]);
    }
    return out;
  }

  onChange(fn: ChangeListener): void {
    this.listeners.push(fn);
  }

  private persist(): void {
    if (!this.key) return;
    const flat: [string, number, string][] = [];
    for (const [p, m] of this.map) for (const [l, t] of m) flat.push([p, l, t]);
    localStorage.setItem(this.key, JSON.stringify(flat));
  }
}

export const bookmarks = new BookmarkStore();

export class BookmarksPanel {
  private root = "";
  private listEl = document.getElementById("bookmarks-list")!;

  constructor(private editor: Editor) {
    document.getElementById("bookmarks-toggle")!.addEventListener("click", () => {
      toggleToolPanel("bookmarks");
      this.render();
    });
    document.getElementById("bookmarks-clear")!.addEventListener("click", async () => {
      if (bookmarks.all().length && (await confirmDialog("清除全部書籤？", { ok: "清除" }))) {
        bookmarks.clear();
      }
    });
    bookmarks.onChange(() => {
      if (document.body.classList.contains("tool-bookmarks")) this.render();
    });
  }

  setRoot(root: string): void {
    this.root = root;
    bookmarks.setRoot(root);
    this.render();
  }

  private render(): void {
    this.listEl.replaceChildren();
    const items = bookmarks.all();
    if (!items.length) {
      const div = document.createElement("div");
      div.className = "bookmarks-empty";
      div.textContent = "尚無書籤（在編輯器按 F3 加入）";
      this.listEl.append(div);
      return;
    }
    let lastPath = "";
    for (const [path, line, text] of items) {
      if (path !== lastPath) {
        lastPath = path;
        const file = document.createElement("div");
        file.className = "bookmarks-file";
        file.textContent = path.startsWith(this.root) ? path.slice(this.root.length + 1) : path;
        this.listEl.append(file);
      }
      const row = document.createElement("div");
      row.className = "bookmarks-row";
      const ln = document.createElement("span");
      ln.className = "bookmarks-line";
      ln.textContent = String(line);
      const label = document.createElement("span");
      label.className = "bookmarks-text";
      label.textContent = text || "（空行）";
      label.title = `${path}:${line}`;
      const del = document.createElement("button");
      del.className = "bookmarks-del";
      del.textContent = "✕";
      del.title = "移除書籤";
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        bookmarks.remove(path, line);
      });
      row.append(ln, label, del);
      row.addEventListener("click", () => {
        void this.editor.open(path, { path, line: line - 1, character: 0 });
      });
      this.listEl.append(row);
    }
  }
}
