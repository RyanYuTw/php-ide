// Problems 面板：PHPStan / PHP_CodeSniffer 診斷 + Rector 預覽。
import { invoke } from "@tauri-apps/api/core";
import { runInTerminal } from "./terminal";
import { toastError } from "./toast";

import type { Editor } from "./editor";
import { toggleToolPanel } from "./toolpanel";

interface PhpstanIssue {
  path: string; // 相對路徑；全域錯誤為空
  line: number; // 0-based
  message: string;
}

interface PhpcsIssue {
  path: string;
  line: number; // 0-based
  severity: string; // error | warning
  message: string;
  source: string;
  fixable: boolean;
}

export class ProblemsPanel {
  private root = "";
  private summaryEl = document.getElementById("problems-summary")!;
  private listEl = document.getElementById("problems-list")!;
  private runBtn = document.getElementById("problems-run") as HTMLButtonElement;
  private phpcsBtn = document.getElementById("problems-phpcs") as HTMLButtonElement;
  private rectorBtn = document.getElementById("problems-rector") as HTMLButtonElement;

  constructor(private editor: Editor) {
    document.getElementById("problems-toggle")!.addEventListener("click", () => {
      toggleToolPanel("problems");
    });
    this.runBtn.addEventListener("click", () => void this.analyze());
    this.phpcsBtn.addEventListener("click", () => void this.runPhpcs());
    this.rectorBtn.addEventListener("click", () => void this.runRector());
  }

  setRoot(root: string): void {
    this.root = root;
  }

  private setBusy(busy: boolean): void {
    this.runBtn.disabled = busy;
    this.phpcsBtn.disabled = busy;
    this.rectorBtn.disabled = busy;
  }

  /** 缺工具時的一鍵安裝提示（送 composer 進終端機）。 */
  private renderInstallHint(label: string, pkg: string): void {
    this.summaryEl.textContent = `此專案沒有安裝 ${label}`;
    this.listEl.replaceChildren();
    const hint = document.createElement("div");
    hint.className = "problems-install";
    const btn = document.createElement("button");
    btn.textContent = `安裝到專案（composer require --dev ${pkg}）`;
    btn.addEventListener("click", () => {
      void runInTerminal(`composer require --dev ${pkg}`)
        .then(() => {
          this.summaryEl.textContent = "安裝指令已送進終端機，完成後再重新分析";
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
    this.setBusy(true);
    this.summaryEl.textContent = "PHPStan 分析中…";
    this.listEl.replaceChildren();
    let issues: PhpstanIssue[] = [];
    try {
      issues = await invoke<PhpstanIssue[]>("phpstan_analyze", { root: this.root });
    } catch (e) {
      this.setBusy(false);
      if (`${e}`.includes("NOT_INSTALLED")) {
        this.renderInstallHint("phpstan", "phpstan/phpstan");
      } else {
        this.summaryEl.textContent = `${e}`;
      }
      return;
    }
    this.setBusy(false);
    this.summaryEl.textContent = issues.length ? `PHPStan：${issues.length} 個問題` : "PHPStan ✓ 沒有問題";
    let lastPath = "";
    for (const it of issues) {
      if (it.path !== lastPath) {
        lastPath = it.path;
        this.listEl.append(this.fileHeader(it.path || "（全域）"));
      }
      const row = this.issueRow(it.message, it.path, it.line);
      this.listEl.append(row);
    }
  }

  private async runPhpcs(): Promise<void> {
    if (!this.root) {
      this.summaryEl.textContent = "先開啟資料夾";
      return;
    }
    this.setBusy(true);
    this.summaryEl.textContent = "PHP_CodeSniffer 檢查中…";
    this.listEl.replaceChildren();
    let issues: PhpcsIssue[] = [];
    try {
      issues = await invoke<PhpcsIssue[]>("phpcs_analyze", { root: this.root });
    } catch (e) {
      this.setBusy(false);
      if (`${e}`.includes("NOT_INSTALLED")) {
        this.renderInstallHint("phpcs", "squizlabs/php_codesniffer");
      } else {
        this.summaryEl.textContent = `${e}`;
      }
      return;
    }
    this.setBusy(false);
    const fixable = issues.filter((i) => i.fixable).length;
    this.summaryEl.textContent = issues.length
      ? `phpcs：${issues.length} 個問題${fixable ? `（${fixable} 個可自動修正）` : ""}`
      : "phpcs ✓ 沒有問題";
    let lastPath = "";
    for (const it of issues) {
      if (it.path !== lastPath) {
        lastPath = it.path;
        this.listEl.append(this.fileHeader(it.path, it.path));
      }
      const label = it.source ? `${it.message}  [${it.source}]` : it.message;
      const row = this.issueRow(label, it.path, it.line, it.severity, it.fixable);
      this.listEl.append(row);
    }
  }

  private async runRector(): Promise<void> {
    if (!this.root) {
      this.summaryEl.textContent = "先開啟資料夾";
      return;
    }
    this.setBusy(true);
    this.summaryEl.textContent = "Rector 預覽中（dry-run）…";
    this.listEl.replaceChildren();
    let diff = "";
    try {
      diff = await invoke<string>("rector_preview", { root: this.root });
    } catch (e) {
      this.setBusy(false);
      if (`${e}`.includes("NOT_INSTALLED")) {
        this.renderInstallHint("rector", "rector/rector");
      } else {
        this.summaryEl.textContent = `${e}`;
      }
      return;
    }
    this.setBusy(false);
    this.summaryEl.textContent = "Rector 預覽（尚未套用）";
    // 套用列：在終端機跑真正的 rector process
    const bar = document.createElement("div");
    bar.className = "problems-install";
    const apply = document.createElement("button");
    apply.textContent = "在終端機套用（rector process）";
    apply.addEventListener("click", () => {
      void runInTerminal("vendor/bin/rector process")
        .then(() => this.reloadAfterFix())
        .catch((e) => toastError(`套用失敗：${e}`));
    });
    bar.append(apply);
    this.listEl.append(bar);
    // dry-run 輸出（含 diff）以預格式化區塊呈現
    const pre = document.createElement("pre");
    pre.className = "rector-diff";
    pre.textContent = diff;
    this.listEl.append(pre);
  }

  private fileHeader(text: string, rel?: string): HTMLElement {
    const file = document.createElement("div");
    file.className = "todo-file";
    file.textContent = text || "（全域）";
    if (rel) file.title = rel;
    return file;
  }

  /** 一列診斷：可帶嚴重度色點與「自動修正」按鈕（phpcs fixable）。 */
  private issueRow(
    message: string,
    path: string,
    line: number,
    severity?: string,
    fixable?: boolean,
  ): HTMLElement {
    const row = document.createElement("div");
    row.className = "todo-row";
    const text = document.createElement("span");
    text.className = "todo-text";
    if (severity) {
      const dot = document.createElement("span");
      dot.className = `problems-sev problems-sev-${severity}`;
      dot.textContent = severity === "error" ? "●" : "▲";
      text.append(dot);
    }
    text.append(document.createTextNode(message));
    text.title = path ? `${path}:${line + 1}` : message;
    const ln = document.createElement("span");
    ln.className = "todo-line";
    ln.textContent = path ? String(line + 1) : "";
    row.append(text, ln);
    if (fixable) {
      const fix = document.createElement("button");
      fix.className = "problems-fix-btn";
      fix.textContent = "修正";
      fix.title = "phpcbf 自動修正此檔";
      fix.addEventListener("click", (e) => {
        e.stopPropagation();
        void this.phpcbfFix(path);
      });
      row.append(fix);
    }
    if (path) {
      row.addEventListener("click", () => {
        const abs = `${this.root}/${path}`;
        void this.editor.open(abs, { path: abs, line, character: 0 });
      });
    }
    return row;
  }

  private async phpcbfFix(rel: string): Promise<void> {
    try {
      const msg = await invoke<string>("phpcbf_fix", { root: this.root, path: rel });
      await this.reloadAfterFix();
      this.summaryEl.textContent = `${rel}：${msg}，重新執行 phpcs 以更新清單`;
    } catch (e) {
      toastError(`phpcbf 修正失敗：${e}`);
    }
  }

  /** 工具改動磁碟後把未編輯的分頁重載，並刷新 git 標記。 */
  private async reloadAfterFix(): Promise<void> {
    await this.editor.reloadCleanTabs();
    this.editor.refreshAllGitDiffs();
  }
}
