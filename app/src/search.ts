// 全域文字搜尋與取代：Cmd+Shift+F 搜尋、Cmd+Shift+R 取代，Rust 端 walk + 比對，點擊跳轉。
import { confirmDialog } from "./dialog";
import { invoke } from "@tauri-apps/api/core";

import type { Editor } from "./editor";
import { matches } from "./keybindings";

interface SearchHit {
  path: string; // 專案相對路徑
  line: number; // 0-based
  column: number;
  text: string;
}

export class TextSearch {
  private overlay: HTMLElement;
  private input: HTMLInputElement;
  private replaceRow: HTMLElement;
  private replaceInput: HTMLInputElement;
  private caseBtn: HTMLButtonElement;
  private regexBtn: HTMLButtonElement;
  private maskInput: HTMLInputElement;
  private status: HTMLElement;
  private list: HTMLElement;
  private hits: SearchHit[] = [];
  private selected = 0;
  private root = "";
  private debounce = 0;
  private seq = 0;
  private caseSensitive = false;
  private regexMode = false;

  constructor(private editor: Editor) {
    this.overlay = document.createElement("div");
    this.overlay.id = "textsearch";
    const box = document.createElement("div");
    box.className = "qo-box";

    const searchRow = document.createElement("div");
    searchRow.className = "ts-row";
    this.input = document.createElement("input");
    this.input.spellcheck = false;
    this.input.placeholder = "搜尋專案全文…";
    this.caseBtn = document.createElement("button");
    this.caseBtn.className = "ts-toggle";
    this.caseBtn.textContent = "Aa";
    this.caseBtn.title = "大小寫敏感";
    this.caseBtn.addEventListener("click", () => {
      this.caseSensitive = !this.caseSensitive;
      this.caseBtn.classList.toggle("on", this.caseSensitive);
      this.input.focus();
      void this.search();
    });
    this.regexBtn = document.createElement("button");
    this.regexBtn.className = "ts-toggle";
    this.regexBtn.textContent = ".*";
    this.regexBtn.title = "Regex 模式";
    this.regexBtn.addEventListener("click", () => {
      this.regexMode = !this.regexMode;
      this.regexBtn.classList.toggle("on", this.regexMode);
      this.input.focus();
      void this.search();
    });
    searchRow.append(this.input, this.caseBtn, this.regexBtn);

    const maskRow = document.createElement("div");
    maskRow.className = "ts-row";
    this.maskInput = document.createElement("input");
    this.maskInput.spellcheck = false;
    this.maskInput.placeholder = "檔名過濾：*.php, src/**, !vendor/**（逗號分隔，選填）";
    maskRow.append(this.maskInput);

    this.replaceRow = document.createElement("div");
    this.replaceRow.className = "ts-row ts-replace";
    this.replaceInput = document.createElement("input");
    this.replaceInput.spellcheck = false;
    this.replaceInput.placeholder = "取代為…";
    const replaceBtn = document.createElement("button");
    replaceBtn.className = "ts-action";
    replaceBtn.textContent = "全部取代";
    replaceBtn.addEventListener("click", () => void this.replaceAll());
    this.replaceRow.append(this.replaceInput, replaceBtn);

    this.status = document.createElement("div");
    this.status.className = "ts-status";

    this.list = document.createElement("div");
    this.list.className = "qo-list";
    box.append(searchRow, maskRow, this.replaceRow, this.status, this.list);
    this.overlay.append(box);
    document.body.append(this.overlay);

    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close();
    });
    const queueSearch = () => {
      window.clearTimeout(this.debounce);
      this.debounce = window.setTimeout(() => void this.search(), 250);
    };
    this.input.addEventListener("input", queueSearch);
    this.maskInput.addEventListener("input", queueSearch);
    this.maskInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.close();
    });
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") (e.preventDefault(), this.move(1));
      else if (e.key === "ArrowUp") (e.preventDefault(), this.move(-1));
      else if (e.key === "Enter") (e.preventDefault(), this.pick());
      else if (e.key === "Escape") this.close();
    });
    this.replaceInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") (e.preventDefault(), void this.replaceAll());
      else if (e.key === "Escape") this.close();
    });

    window.addEventListener(
      "keydown",
      (e) => {
        if (matches("search.text", e)) {
          e.preventDefault();
          this.open(false);
        } else if (matches("search.replace", e)) {
          e.preventDefault();
          this.open(true);
        }
      },
      true
    );
  }

  setRoot(root: string): void {
    this.root = root;
  }

  open(replace: boolean): void {
    if (!this.root) return;
    this.replaceRow.classList.toggle("show", replace);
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
    this.status.textContent = "搜尋中…";
    let hits: SearchHit[];
    try {
      hits = await invoke<SearchHit[]>("search_text", {
        root: this.root,
        query,
        caseSensitive: this.caseSensitive,
        regexMode: this.regexMode,
        fileMask: this.maskInput.value.trim() || null,
      });
    } catch (e) {
      if (seq !== this.seq) return;
      this.hits = [];
      this.render();
      this.status.textContent = `${e}`; // regex/檔名模式語法錯誤
      return;
    }
    if (seq !== this.seq) return; // 已有更新的查詢
    this.hits = hits;
    this.render();
  }

  /** 取代命中清單涵蓋的檔案（每檔整檔取代；清單截斷在 500 筆，未列出的檔案不會動）。 */
  private async replaceAll(): Promise<void> {
    const query = this.input.value;
    if (query.trim().length < 2 || this.hits.length === 0) return;
    const paths = [...new Set(this.hits.map((h) => h.path))];
    const files = paths.length;
    const capped = this.hits.length >= 500 ? "\n（清單達 500 筆上限，只處理已列出的檔案）" : "";
    const go = await confirmDialog(
      `在 ${files} 個檔案中取代「${query}」→「${this.replaceInput.value}」？${capped}`,
      { ok: "全部取代" },
    );
    if (!go) return;
    const count = await this.editor.replaceInFiles(
      paths.map((p) => `${this.root}/${p}`),
      query,
      this.replaceInput.value,
      this.caseSensitive,
      this.regexMode
    );
    this.status.textContent = `已取代 ${count} 處（${files} 個檔案）`;
    await this.search(); // 重新整理清單，正常情況應歸零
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
    if (this.hits.length > 0) {
      const files = new Set(this.hits.map((h) => h.path)).size;
      this.status.textContent =
        `${this.hits.length}${this.hits.length >= 500 ? "+" : ""} 筆命中（${files} 個檔案）`;
    } else {
      this.status.textContent = "";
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
