// TODO 面板：掃描專案註解中的 TODO/FIXME，列出並可點擊跳轉。
import { invoke } from "@tauri-apps/api/core";

import type { Editor } from "./editor";
import { toggleToolPanel } from "./toolpanel";

interface TodoItem {
  path: string;
  line: number; // 0-based
  kind: string; // TODO / FIXME
  text: string;
}

export class TodoPanel {
  private root = "";
  private summaryEl = document.getElementById("todo-summary")!;
  private listEl = document.getElementById("todo-list")!;

  constructor(private editor: Editor) {
    document.getElementById("todo-toggle")!.addEventListener("click", () => {
      toggleToolPanel("todo");
      if (document.body.classList.contains("tool-todo")) void this.refresh();
    });
    document.getElementById("todo-refresh")!.addEventListener("click", () => void this.refresh());
    editor.addSavedListener(() => {
      if (document.body.classList.contains("tool-todo")) void this.refresh();
    });
  }

  setRoot(root: string): void {
    this.root = root;
  }

  private async refresh(): Promise<void> {
    if (!this.root) {
      this.summaryEl.textContent = "先開啟資料夾";
      return;
    }
    let items: TodoItem[] = [];
    try {
      items = await invoke<TodoItem[]>("todo_scan", { root: this.root });
    } catch (e) {
      this.summaryEl.textContent = `掃描失敗：${e}`;
      return;
    }
    this.summaryEl.textContent = items.length ? `${items.length} 個待辦標記` : "沒有 TODO/FIXME";
    this.listEl.replaceChildren();
    let lastPath = "";
    for (const it of items) {
      if (it.path !== lastPath) {
        lastPath = it.path;
        const file = document.createElement("div");
        file.className = "todo-file";
        file.textContent = it.path;
        this.listEl.append(file);
      }
      const row = document.createElement("div");
      row.className = "todo-row";
      const kind = document.createElement("span");
      kind.className = `todo-kind todo-${it.kind.toLowerCase()}`;
      kind.textContent = it.kind;
      const text = document.createElement("span");
      text.className = "todo-text";
      text.textContent = it.text;
      text.title = `${it.path}:${it.line + 1}`;
      const ln = document.createElement("span");
      ln.className = "todo-line";
      ln.textContent = String(it.line + 1);
      row.append(kind, text, ln);
      row.addEventListener("click", () => {
        const path = `${this.root}/${it.path}`;
        void this.editor.open(path, { path, line: it.line, character: 0 });
      });
      this.listEl.append(row);
    }
  }
}
