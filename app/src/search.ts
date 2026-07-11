// 全域文字搜尋：Cmd+Shift+F 開啟，Rust 端 walk + 比對，點擊跳轉。
import { invoke } from "@tauri-apps/api/core";

import type { Editor } from "./editor";

interface SearchHit {
  path: string; // 專案相對路徑
  line: number; // 0-based
  column: number;
  text: string;
}

export class TextSearch {
  private overlay: HTMLElement;
  private input: HTMLInputElement;
  private list: HTMLElement;
  private hits: SearchHit[] = [];
  private selected = 0;
  private root = "";
  private debounce = 0;
  private seq = 0;

  constructor(private editor: Editor) {
    this.overlay = document.createElement("div");
    this.overlay.id = "textsearch";
    const box = document.createElement("div");
    box.className = "qo-box";
    this.input = document.createElement("input");
    this.input.spellcheck = false;
    this.input.placeholder = "搜尋專案全文…";
    this.list = document.createElement("div");
    this.list.className = "qo-list";
    box.append(this.input, this.list);
    this.overlay.append(box);
    document.body.append(this.overlay);

    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close();
    });
    this.input.addEventListener("input", () => {
      window.clearTimeout(this.debounce);
      this.debounce = window.setTimeout(() => void this.search(), 250);
    });
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") (e.preventDefault(), this.move(1));
      else if (e.key === "ArrowUp") (e.preventDefault(), this.move(-1));
      else if (e.key === "Enter") (e.preventDefault(), this.pick());
      else if (e.key === "Escape") this.close();
    });

    window.addEventListener(
      "keydown",
      (e) => {
        if ((e.metaKey || e.ctrlKey) && e.shiftKey && e.code === "KeyF") {
          e.preventDefault();
          this.open();
        }
      },
      true
    );
  }

  setRoot(root: string): void {
    this.root = root;
  }

  private open(): void {
    if (!this.root) return;
    this.overlay.classList.add("show");
    this.input.focus();
    this.input.select();
  }

  private close(): void {
    this.overlay.classList.remove("show");
  }

  private async search(): Promise<void> {
    const query = this.input.value;
    const seq = ++this.seq;
    if (query.trim().length < 2) {
      this.hits = [];
      this.render();
      return;
    }
    const hits = await invoke<SearchHit[]>("search_text", { root: this.root, query });
    if (seq !== this.seq) return; // 已有更新的查詢
    this.hits = hits;
    this.render();
  }

  private render(): void {
    this.selected = 0;
    this.list.replaceChildren();
    this.hits.forEach((hit, i) => {
      const row = document.createElement("div");
      row.className = "qo-item";
      const loc = document.createElement("span");
      loc.className = "qo-detail";
      loc.textContent = `${hit.path}:${hit.line + 1}`;
      const text = document.createElement("span");
      text.className = "qo-text";
      text.textContent = hit.text;
      row.append(loc, text);
      row.addEventListener("mousemove", () => this.select(i));
      row.addEventListener("click", () => (this.select(i), this.pick()));
      this.list.append(row);
    });
    if (this.hits.length === 0 && this.input.value.trim().length >= 2) {
      const empty = document.createElement("div");
      empty.className = "qo-empty";
      empty.textContent = "沒有結果";
      this.list.append(empty);
    }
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
    [...this.list.children].forEach((el, i) =>
      el.classList.toggle("active", i === this.selected)
    );
  }

  private pick(): void {
    const hit = this.hits[this.selected];
    if (!hit) return;
    this.close();
    const path = `${this.root}/${hit.path}`;
    void this.editor.open(path, { path, line: hit.line, character: hit.column });
  }
}
