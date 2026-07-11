// 快速導航 palette：Cmd+P 模糊開檔、Cmd+Shift+O 全域符號（LSP workspace/symbol）。
import { invoke } from "@tauri-apps/api/core";

import type { Editor } from "./editor";
import { LspClient, uriToPath } from "./lsp/client";

type Mode = "files" | "symbols";

interface Item {
  label: string;
  detail: string;
  path: string;
  line: number; // 0-based
  character: number;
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
        if (!(e.metaKey || e.ctrlKey)) return;
        if (e.shiftKey && e.code === "KeyO") {
          e.preventDefault();
          this.open("symbols");
        } else if (!e.shiftKey && e.code === "KeyP") {
          e.preventDefault();
          this.open("files");
        }
      },
      true
    );
  }

  setRoot(root: string): void {
    this.root = root;
    this.files = null; // 換專案重抓
  }

  private open(mode: Mode): void {
    if (!this.root) return;
    this.mode = mode;
    this.input.value = "";
    this.input.placeholder = mode === "files" ? "輸入檔名…" : "輸入符號名稱…";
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
    else {
      // 符號查詢打 LSP，稍微 debounce
      window.clearTimeout(this.debounce);
      this.debounce = window.setTimeout(() => void this.querySymbols(q), 100);
    }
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

  private render(): void {
    this.selected = 0;
    this.list.replaceChildren();
    this.items.forEach((item, i) => {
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
    });
    this.highlight();
  }

  private move(delta: number): void {
    if (this.items.length === 0) return;
    this.select((this.selected + delta + this.items.length) % this.items.length);
    this.list.children[this.selected]?.scrollIntoView({ block: "nearest" });
  }

  private select(i: number): void {
    this.selected = i;
    this.highlight();
  }

  private highlight(): void {
    [...this.list.children].forEach((el, i) =>
      el.classList.toggle("active", i === this.selected)
    );
  }

  private pick(): void {
    const item = this.items[this.selected];
    if (!item) return;
    this.close();
    void this.editor.open(
      item.path,
      this.mode === "symbols"
        ? { path: item.path, line: item.line, character: item.character }
        : undefined
    );
  }
}

/** 子序列模糊比對：不中回 null；連續、路徑段開頭、basename 命中加分。 */
function fuzzyScore(query: string, text: string): number | null {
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
