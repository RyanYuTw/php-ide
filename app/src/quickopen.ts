// 快速導航 palette：Cmd+P 模糊開檔、Cmd+Shift+O 全域符號（LSP workspace/symbol）、
// Cmd+E 最近檔案、雙擊 Shift = Search Everywhere（檔案 + 符號 + 全文一起查）。
import { invoke } from "@tauri-apps/api/core";

import type { Editor } from "./editor";
import { LspClient, uriToPath } from "./lsp/client";
import { matches } from "./keybindings";
import { recentFiles } from "./recentfiles";

export type Mode = "files" | "symbols" | "all" | "recent";

interface Item {
  label: string;
  detail: string;
  path: string;
  line: number; // 0-based
  character: number;
  /** Search Everywhere 分組標題（該組第一筆才有） */
  section?: string;
  /** 開啟時是否跳到 line/character（檔案類不用） */
  jump?: boolean;
}

interface SearchHit {
  path: string; // 專案相對路徑
  line: number;
  column: number;
  text: string;
}

interface SymbolInfo {
  name: string;
  kind: number;
  containerName?: string;
  location: { uri: string; range: { start: { line: number; character: number } } };
}

// LSP SymbolKind → 短標籤
const KIND_LABEL: Record<number, string> = {
  5: "class", 6: "method", 7: "prop", 8: "field", 10: "enum",
  11: "iface", 12: "fn", 14: "const", 22: "case",
};

export class QuickOpen {
  private overlay: HTMLElement;
  private input: HTMLInputElement;
  private list: HTMLElement;
  private items: Item[] = [];
  private selected = 0;
  private mode: Mode = "files";
  private root = "";
  private files: string[] | null = null;
  private debounce = 0;

  constructor(private editor: Editor, private lsp: LspClient) {
    this.overlay = document.createElement("div");
    this.overlay.id = "quickopen";
    const box = document.createElement("div");
    box.className = "qo-box";
    this.input = document.createElement("input");
    this.input.spellcheck = false;
    this.list = document.createElement("div");
    this.list.className = "qo-list";
    box.append(this.input, this.list);
    this.overlay.append(box);
    document.body.append(this.overlay);

    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close();
    });
    this.input.addEventListener("input", () => this.onQuery());
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") (e.preventDefault(), this.move(1));
      else if (e.key === "ArrowUp") (e.preventDefault(), this.move(-1));
      else if (e.key === "Enter") (e.preventDefault(), this.pick());
      else if (e.key === "Escape") this.close();
    });

    window.addEventListener(
      "keydown",
      (e) => {
        // 雙擊 Shift → Search Everywhere；夾了其他鍵（如打大寫字母）就重計
        if (e.key === "Shift" && !e.repeat && !e.metaKey && !e.ctrlKey && !e.altKey) {
          const now = Date.now();
          if (now - this.lastShift < 400 && !this.overlay.classList.contains("show")) {
            this.lastShift = 0;
            this.open("all");
            return;
          }
          this.lastShift = now;
          return;
        }
        this.lastShift = 0;
        if (matches("quickopen.symbols", e)) {
          e.preventDefault();
          this.open("symbols");
        } else if (matches("quickopen.files", e)) {
          e.preventDefault();
          this.open("files");
        } else if (matches("quickopen.recent", e)) {
          e.preventDefault();
          this.open("recent");
        }
      },
      true
    );
  }

  private lastShift = 0;

  setRoot(root: string): void {
    this.root = root;
    this.files = null; // 換專案重抓
  }

  open(mode: Mode): void {
    if (!this.root) return;
    if (document.querySelector(".dialog-overlay")) return; // 對話框開啟中不搶焦點
    this.mode = mode;
    this.input.value = "";
    this.input.placeholder =
      mode === "files" ? "輸入檔名…"
      : mode === "symbols" ? "輸入符號名稱…"
      : mode === "recent" ? "最近開啟的檔案…"
      : "Search Everywhere：檔案、符號、全文…";
    this.overlay.classList.add("show");
    this.input.focus();
    void this.onQuery();
  }

  private close(): void {
    this.overlay.classList.remove("show");
    this.items = [];
  }

  private onQuery(): void {
    const q = this.input.value.trim();
    if (this.mode === "files") void this.queryFiles(q);
    else if (this.mode === "recent") void this.queryRecent(q);
    else {
      // 符號/全文查詢會打 LSP 或掃磁碟，稍微 debounce
      window.clearTimeout(this.debounce);
      const run = this.mode === "symbols" ? () => void this.querySymbols(q) : () => void this.queryAll(q);
      this.debounce = window.setTimeout(run, this.mode === "symbols" ? 100 : 150);
    }
  }

  /** Search Everywhere：檔案、符號、全文三路並查，各取前幾筆分組列出。 */
  private async queryAll(q: string): Promise<void> {
    if (!q) {
      this.items = [];
      this.render();
      return;
    }
    if (!this.files) this.files = await invoke<string[]>("list_files", { root: this.root });
    const [symbols, texts] = await Promise.all([
      this.lsp.ready
        ? this.lsp.request<SymbolInfo[] | null>("workspace/symbol", { query: q }).catch(() => null)
        : Promise.resolve(null),
      q.length >= 3
        ? invoke<SearchHit[]>("search_text", { root: this.root, query: q, caseSensitive: false, regexMode: false, fileMask: null })
            .catch(() => [] as SearchHit[])
        : Promise.resolve([] as SearchHit[]),
    ]);
    if (q !== this.input.value.trim()) return; // 已經在打新的查詢

    const scored: { rel: string; score: number }[] = [];
    for (const rel of this.files) {
      const score = fuzzyScore(q, rel);
      if (score !== null) scored.push({ rel, score });
    }
    scored.sort((a, b) => b.score - a.score || a.rel.length - b.rel.length);

    const items: Item[] = [];
    scored.slice(0, 8).forEach(({ rel }, i) => items.push({
      label: rel.split("/").pop()!,
      detail: rel,
      path: `${this.root}/${rel}`,
      line: 0,
      character: 0,
      ...(i === 0 ? { section: "檔案" } : {}),
    }));
    (symbols ?? []).slice(0, 8).forEach((s, i) => {
      const path = uriToPath(s.location.uri);
      const rel = path.startsWith(this.root) ? path.slice(this.root.length + 1) : path;
      const kind = KIND_LABEL[s.kind] ?? "";
      items.push({
        label: `${s.name}${kind ? `  ·${kind}` : ""}`,
        detail: `${s.containerName ? `${s.containerName} — ` : ""}${rel}:${s.location.range.start.line + 1}`,
        path,
        line: s.location.range.start.line,
        character: s.location.range.start.character,
        jump: true,
        ...(i === 0 ? { section: "符號" } : {}),
      });
    });
    texts.slice(0, 8).forEach((h, i) => items.push({
      label: h.text.trim().slice(0, 80),
      detail: `${h.path}:${h.line + 1}`,
      path: `${this.root}/${h.path}`,
      line: h.line,
      character: h.column,
      jump: true,
      ...(i === 0 ? { section: "文字" } : {}),
    }));
    this.items = items;
    this.render();
  }

  private async queryFiles(q: string): Promise<void> {
    if (!this.files) this.files = await invoke<string[]>("list_files", { root: this.root });
    const scored: { rel: string; score: number }[] = [];
    for (const rel of this.files) {
      const score = q ? fuzzyScore(q, rel) : 0;
      if (score !== null) scored.push({ rel, score });
    }
    scored.sort((a, b) => b.score - a.score || a.rel.length - b.rel.length);
    this.items = scored.slice(0, 50).map(({ rel }) => ({
      label: rel.split("/").pop()!,
      detail: rel,
      path: `${this.root}/${rel}`,
      line: 0,
      character: 0,
    }));
    this.render();
  }

  /** ⌘E：最近開啟的檔案（editor.activate 時記錄），可再打字模糊過濾。 */
  private async queryRecent(q: string): Promise<void> {
    if (!this.files) this.files = await invoke<string[]>("list_files", { root: this.root });
    const existing = new Set(this.files);
    const active = this.editor.activePath;
    const rels = recentFiles(this.root)
      .filter((p) => p !== active) // 目前這個檔不用列
      .map((p) => (p.startsWith(`${this.root}/`) ? p.slice(this.root.length + 1) : p))
      .filter((rel) => existing.has(rel)); // 已刪除/改名的略過
    const list = q ? rels.filter((rel) => fuzzyScore(q, rel) !== null) : rels;
    this.items = list.map((rel) => ({
      label: rel.split("/").pop()!,
      detail: rel,
      path: `${this.root}/${rel}`,
      line: 0,
      character: 0,
    }));
    this.render();
  }

  private async querySymbols(q: string): Promise<void> {
    if (!q || !this.lsp.ready) {
      this.items = [];
      this.render();
      return;
    }
    const result = await this.lsp.request<SymbolInfo[] | null>("workspace/symbol", { query: q });
    this.items = (result ?? []).slice(0, 50).map((s) => {
      const path = uriToPath(s.location.uri);
      const rel = path.startsWith(this.root) ? path.slice(this.root.length + 1) : path;
      const kind = KIND_LABEL[s.kind] ?? "";
      return {
        label: `${s.name}${kind ? `  ·${kind}` : ""}`,
        detail: `${s.containerName ? `${s.containerName} — ` : ""}${rel}:${s.location.range.start.line + 1}`,
        path,
        line: s.location.range.start.line,
        character: s.location.range.start.character,
      };
    });
    this.render();
  }

  /** 結果列元素（分組標題不算在內，索引與 items 對齊）。 */
  private rows: HTMLElement[] = [];

  private render(): void {
    this.selected = 0;
    this.list.replaceChildren();
    this.rows = [];
    this.items.forEach((item, i) => {
      if (item.section) {
        const header = document.createElement("div");
        header.className = "qo-section";
        header.textContent = item.section;
        this.list.append(header);
      }
      const row = document.createElement("div");
      row.className = "qo-item";
      const label = document.createElement("span");
      label.textContent = item.label;
      const detail = document.createElement("span");
      detail.className = "qo-detail";
      detail.textContent = item.detail;
      row.append(label, detail);
      row.addEventListener("mousemove", () => this.select(i));
      row.addEventListener("click", () => (this.select(i), this.pick()));
      this.list.append(row);
      this.rows.push(row);
    });
    this.highlight();
  }

  private move(delta: number): void {
    if (this.items.length === 0) return;
    this.select((this.selected + delta + this.items.length) % this.items.length);
    this.rows[this.selected]?.scrollIntoView({ block: "nearest" });
  }

  private select(i: number): void {
    this.selected = i;
    this.highlight();
  }

  private highlight(): void {
    this.rows.forEach((el, i) => el.classList.toggle("active", i === this.selected));
  }

  private pick(): void {
    const item = this.items[this.selected];
    if (!item) return;
    this.close();
    const jump = this.mode === "symbols" || item.jump;
    void this.editor.open(
      item.path,
      jump ? { path: item.path, line: item.line, character: item.character } : undefined
    );
  }
}

/** 子序列模糊比對：不中回 null；連續、路徑段開頭、basename 命中加分。 */
export function fuzzyScore(query: string, text: string): number | null {
  const q = query.toLowerCase();
  const t = text.toLowerCase();
  const base = t.lastIndexOf("/") + 1;
  let score = 0;
  let ti = 0;
  let prev = -2;
  for (const ch of q) {
    const found = t.indexOf(ch, ti);
    if (found === -1) return null;
    score += 1;
    if (found === prev + 1) score += 3; // 連續
    if (found === 0 || t[found - 1] === "/" || t[found - 1] === "_" || t[found - 1] === ".")
      score += 2; // 邊界
    if (found >= base) score += 1; // basename 內
    prev = found;
    ti = found + 1;
  }
  return score;
}
