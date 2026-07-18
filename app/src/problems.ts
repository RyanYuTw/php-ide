// Problems 面板：跑 PHPStan（專案 vendor 或全域），列出問題點擊跳轉。
import { invoke } from "@tauri-apps/api/core";
import { runInTerminal } from "./terminal";

import type { Editor } from "./editor";
import { toggleToolPanel } from "./toolpanel";

interface PhpstanIssue {
  path: string; // 相對路徑；全域錯誤為空
  line: number; // 0-based
  message: string;
}

export class ProblemsPanel {
  private root = "";
  private summaryEl = document.getElementById("problems-summary")!;
  private listEl = document.getElementById("problems-list")!;
  private runBtn = document.getElementById("problems-run") as HTMLButtonElement;

  constructor(private editor: Editor) {
    document.getElementById("problems-toggle")!.addEventListener("click", () => {
      toggleToolPanel("problems");
    });
    this.runBtn.addEventListener("click", () => void this.analyze());
  }

  setRoot(root: string): void {
    this.root = root;
  }

  /** 專案與全域都沒有 phpstan：給一鍵安裝（送進終端機跑 composer）。 */
  private renderInstallHint(): void {
    this.summaryEl.textContent = "此專案沒有安裝 phpstan";
    this.listEl.replaceChildren();
    const hint = document.createElement("div");
    hint.className = "problems-install";
    const btn = document.createElement("button");
    btn.textContent = "安裝到專案（composer require --dev phpstan/phpstan）";
    btn.addEventListener("click", () => {
      void runInTerminal("composer require --dev phpstan/phpstan")
        .then(() => {
          this.summaryEl.textContent = "安裝指令已送進終端機，完成後再按「▶ 分析」";
        })
        .catch((e) => {
          this.summaryEl.textContent = `失敗：${e}`;
        });
    });
    hint.append(btn);
    this.listEl.append(hint);
  }

  private async analyze(): Promise<void> {
    if (!this.root) {
      this.summaryEl.textContent = "先開啟資料夾";
      return;
    }
    this.runBtn.disabled = true;
    this.summaryEl.textContent = "PHPStan 分析中…";
    this.listEl.replaceChildren();
    let issues: PhpstanIssue[] = [];
    try {
      issues = await invoke<PhpstanIssue[]>("phpstan_analyze", { root: this.root });
    } catch (e) {
      this.runBtn.disabled = false;
      if (`${e}`.includes("NOT_INSTALLED")) {
        this.renderInstallHint();
      } else {
        this.summaryEl.textContent = `${e}`;
      }
      return;
    }
    this.runBtn.disabled = false;
    this.summaryEl.textContent = issues.length ? `${issues.length} 個問題` : "✓ 沒有問題";
    let lastPath = "";
    for (const it of issues) {
      if (it.path !== lastPath) {
        lastPath = it.path;
        const file = document.createElement("div");
        file.className = "todo-file";
        file.textContent = it.path || "（全域）";
        this.listEl.append(file);
      }
      const row = document.createElement("div");
      row.className = "todo-row";
      const text = document.createElement("span");
      text.className = "todo-text";
      text.textContent = it.message;
      text.title = it.path ? `${it.path}:${it.line + 1}` : it.message;
      const ln = document.createElement("span");
      ln.className = "todo-line";
      ln.textContent = it.path ? String(it.line + 1) : "";
      row.append(text, ln);
      if (it.path) {
        row.addEventListener("click", () => {
          const path = `${this.root}/${it.path}`;
          void this.editor.open(path, { path, line: it.line, character: 0 });
        });
      }
      this.listEl.append(row);
    }
  }
}
