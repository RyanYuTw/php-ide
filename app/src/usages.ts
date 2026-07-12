// Find Usages 結果面板：LSP textDocument/references 回傳位置 → 讀檔取行內容顯示。
import { invoke } from "@tauri-apps/api/core";

import type { Editor } from "./editor";
import { uriToPath } from "./lsp/client";

interface LspLocation {
  uri: string;
  range: { start: { line: number; character: number } };
}

interface UsageHit {
  path: string; // 絕對路徑
  line: number; // 0-based
  character: number;
  text: string;
}

export class UsagesPanel {
  private overlay: HTMLElement;
  private titleEl: HTMLElement;
  private list: HTMLElement;
  private hits: UsageHit[] = [];
  private selected = 0;
  private root = "";

  constructor(private editor: Editor) {
    this.overlay = document.createElement("div");
    this.overlay.id = "usages";
    const box = document.createElement("div");
    box.className = "qo-box";
    this.titleEl = document.createElement("div");
    this.titleEl.className = "git-title";
    this.list = document.createElement("div");
    this.list.className = "qo-list";
    box.append(this.titleEl, this.list);
    this.overlay.append(box);
    document.body.append(this.overlay);

    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close();
    });
    window.addEventListener("keydown", (e) => {
      if (!this.overlay.classList.contains("show")) return;
      if (e.key === "Escape") this.close();
      else if (e.key === "ArrowDown") (e.preventDefault(), this.move(1));
      else if (e.key === "ArrowUp") (e.preventDefault(), this.move(-1));
      else if (e.key === "Enter") (e.preventDefault(), this.pick());
    });
  }

  setRoot(root: string): void {
    this.root = root;
  }

  async show(word: string, locations: LspLocation[]): Promise<void> {
    const raw = locations.map((l) => ({
      path: uriToPath(l.uri),
      line: l.range.start.line,
      character: l.range.start.character,
    }));
    const paths = [...new Set(raw.map((r) => r.path))];
    const contents = new Map<string, string[]>();
    await Promise.all(
      paths.map(async (p) => {
        try {
          contents.set(p, (await invoke<string>("read_file", { path: p })).split("\n"));
        } catch {
          contents.set(p, []);
        }
      }),
    );
    this.hits = raw
      .map((r) => ({ ...r, text: (contents.get(r.path)?.[r.line] ?? "").trim().slice(0, 200) }))
      .sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);

    this.titleEl.textContent = `「${word}」的參照（${this.hits.length}）`;
    this.selected = 0;
    this.render();
    this.overlay.classList.add("show");
  }

  private close(): void {
    this.overlay.classList.remove("show");
  }

  private render(): void {
    this.list.replaceChildren();
    if (this.hits.length === 0) {
      const empty = document.createElement("div");
      empty.className = "qo-empty";
      empty.textContent = "沒有找到參照";
      this.list.append(empty);
      return;
    }
    this.hits.forEach((hit, i) => {
      const row = document.createElement("div");
      row.className = "qo-item";
      const loc = document.createElement("span");
      loc.className = "qo-detail";
      const display = this.root && hit.path.startsWith(`${this.root}/`)
        ? hit.path.slice(this.root.length + 1)
        : hit.path;
      loc.textContent = `${display}:${hit.line + 1}`;
      const text = document.createElement("span");
      text.className = "qo-text";
      text.textContent = hit.text;
      row.append(loc, text);
      row.addEventListener("mousemove", () => this.select(i));
      row.addEventListener("click", () => (this.select(i), this.pick()));
      this.list.append(row);
    });
    this.highlight();
  }

  private move(delta: number): void {
    if (this.hits.length === 0) return;
    this.select((this.selected + delta + this.hits.length) % this.hits.length);
    this.list.children[this.selected]?.scrollIntoView({ block: "nearest" });
  }

  private select(i: number): void {
    this.selected = i;
    this.highlight();
  }

  private highlight(): void {
    [...this.list.children].forEach((el, i) => el.classList.toggle("active", i === this.selected));
  }

  private pick(): void {
    const hit = this.hits[this.selected];
    if (!hit) return;
    this.close();
    void this.editor.open(hit.path, { path: hit.path, line: hit.line, character: hit.character });
  }
}
