// Git 面板：狀態列顯示分支與變更數，點擊開簡易 commit 對話框（stage 全部）。
import { invoke } from "@tauri-apps/api/core";

import type { Editor } from "./editor";

interface StatusEntry {
  status: string;
  path: string;
}

export class GitPanel {
  private statusEl: HTMLElement;
  private toggleBtn: HTMLElement;
  private overlay: HTMLElement;
  private fileList: HTMLElement;
  private message: HTMLTextAreaElement;
  private commitBtn: HTMLButtonElement;
  private resultEl: HTMLElement;
  private root = "";

  constructor(private editor: Editor) {
    this.statusEl = document.getElementById("status-git")!;
    this.statusEl.addEventListener("click", () => void this.openDialog());
    this.toggleBtn = document.getElementById("git-toggle")!;
    this.toggleBtn.addEventListener("click", () => void this.openDialog());

    this.overlay = document.createElement("div");
    this.overlay.id = "gitcommit";
    const box = document.createElement("div");
    box.className = "qo-box";
    const title = document.createElement("div");
    title.className = "git-title";
    title.textContent = "Commit（stage 全部變更）";
    this.fileList = document.createElement("div");
    this.fileList.className = "qo-list git-files";
    this.message = document.createElement("textarea");
    this.message.rows = 3;
    this.message.placeholder = "commit 訊息…（Cmd+Enter 送出）";
    this.commitBtn = document.createElement("button");
    this.commitBtn.textContent = "Commit";
    this.resultEl = document.createElement("div");
    this.resultEl.className = "git-result";
    box.append(title, this.fileList, this.message, this.commitBtn, this.resultEl);
    this.overlay.append(box);
    document.body.append(this.overlay);

    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close();
    });
    this.message.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.close();
      else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        void this.commit();
      }
    });
    this.commitBtn.addEventListener("click", () => void this.commit());

    // 存檔後刷新變更數
    editor.onSaved = () => void this.refresh();
  }

  async start(root: string): Promise<void> {
    this.root = root;
    await this.refresh();
  }

  async refresh(): Promise<void> {
    if (!this.root) return;
    try {
      const branch = await invoke<string>("git_branch", { root: this.root });
      const entries = await invoke<StatusEntry[]>("git_status", { root: this.root });
      const changes = entries.length > 0 ? ` · ${entries.length} 變更` : "";
      this.statusEl.textContent = ` ${branch}${changes}`;
      this.statusEl.style.display = "";
    } catch {
      this.statusEl.textContent = "";
      this.statusEl.style.display = "none"; // 非 git repo
    }
  }

  private async openDialog(): Promise<void> {
    if (!this.root) return;
    this.resultEl.textContent = "";
    this.fileList.replaceChildren();
    let entries: StatusEntry[] = [];
    try {
      entries = await invoke<StatusEntry[]>("git_status", { root: this.root });
    } catch {
      return;
    }
    if (entries.length === 0) {
      const empty = document.createElement("div");
      empty.className = "qo-empty";
      empty.textContent = "沒有變更";
      this.fileList.append(empty);
    }
    for (const e of entries) {
      const row = document.createElement("div");
      row.className = "qo-item";
      const st = document.createElement("span");
      st.className = "qo-detail";
      st.textContent = e.status || "?";
      const p = document.createElement("span");
      p.className = "qo-text";
      p.textContent = e.path;
      row.append(st, p);
      this.fileList.append(row);
    }
    this.overlay.classList.add("show");
    this.toggleBtn.classList.add("active");
    this.message.focus();
  }

  private close(): void {
    this.overlay.classList.remove("show");
    this.toggleBtn.classList.remove("active");
  }

  private async commit(): Promise<void> {
    const msg = this.message.value.trim();
    if (!msg) return;
    this.commitBtn.disabled = true;
    try {
      const out = await invoke<string>("git_commit", { root: this.root, message: msg });
      this.resultEl.textContent = out.split("\n")[0] ?? "已 commit";
      this.message.value = "";
      this.editor.refreshAllGitDiffs();
      await this.refresh();
      setTimeout(() => this.close(), 900);
    } catch (e) {
      this.resultEl.textContent = `失敗：${e}`;
    } finally {
      this.commitBtn.disabled = false;
    }
  }
}
