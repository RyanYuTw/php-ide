// Git 面板：staged/unstaged 分組檔案清單、逐檔 stage/unstage、
// 點檔案看 unified diff、面板內 commit（只提交已 stage 的變更）。
// 狀態列仍顯示分支與變更數，點擊開面板。
import { invoke } from "@tauri-apps/api/core";

import type { Editor } from "./editor";
import { toggleToolPanel } from "./toolpanel";

interface StatusEntry {
  status: string; // porcelain XY 兩碼原樣
  path: string;
}

const ST_CLASS: Record<string, string> = {
  M: "git-st-m",
  A: "git-st-a",
  D: "git-st-d",
  R: "git-st-m",
  C: "git-st-a",
  "?": "git-st-u",
};

export class GitPanel {
  private statusEl: HTMLElement;
  private branchEl: HTMLElement;
  private filesEl: HTMLElement;
  private message: HTMLTextAreaElement;
  private commitBtn: HTMLButtonElement;
  private resultEl: HTMLElement;
  private diffView: HTMLElement;
  private diffTitle: HTMLElement;
  private diffBody: HTMLElement;
  private root = "";

  constructor(private editor: Editor) {
    this.statusEl = document.getElementById("status-git")!;
    this.branchEl = document.getElementById("git-branch")!;
    this.filesEl = document.getElementById("git-files")!;
    this.message = document.getElementById("git-message") as HTMLTextAreaElement;
    this.commitBtn = document.getElementById("git-commit-btn") as HTMLButtonElement;
    this.resultEl = document.getElementById("git-result")!;

    this.statusEl.addEventListener("click", () => this.openPanel());
    document.getElementById("git-toggle")!.addEventListener("click", () => {
      if (toggleToolPanel("git")) void this.renderFiles();
    });
    document.getElementById("git-refresh")!.addEventListener("click", () => void this.renderFiles());
    document.getElementById("git-stage-all")!.addEventListener("click", () => void this.stageAll());
    this.commitBtn.addEventListener("click", () => void this.commit());
    this.message.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        void this.commit();
      }
    });

    // Diff 檢視 overlay
    this.diffView = document.createElement("div");
    this.diffView.id = "diffview";
    const header = document.createElement("div");
    header.id = "diffview-header";
    this.diffTitle = document.createElement("span");
    const spacer = document.createElement("span");
    spacer.className = "git-spacer";
    const close = document.createElement("button");
    close.id = "diffview-close";
    close.textContent = "✕";
    close.addEventListener("click", () => this.closeDiff());
    header.append(this.diffTitle, spacer, close);
    this.diffBody = document.createElement("pre");
    this.diffBody.id = "diffview-body";
    this.diffView.append(header, this.diffBody);
    document.body.append(this.diffView);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.diffView.classList.contains("show")) this.closeDiff();
    });

    // 存檔後刷新狀態列與面板
    editor.addSavedListener(() => {
      void this.refresh();
      if (document.body.classList.contains("tool-git")) void this.renderFiles();
    });
  }

  async start(root: string): Promise<void> {
    this.root = root;
    await this.refresh();
  }

  /** 狀態列：分支 + 變更數。非 git repo 就隱藏。 */
  async refresh(): Promise<void> {
    if (!this.root) return;
    try {
      const branch = await invoke<string>("git_branch", { root: this.root });
      const entries = await invoke<StatusEntry[]>("git_status", { root: this.root });
      const changes = entries.length > 0 ? ` · ${entries.length} 變更` : "";
      this.statusEl.textContent = ` ${branch}${changes}`;
      this.statusEl.style.display = "";
      this.branchEl.textContent = ` ${branch}`;
    } catch {
      this.statusEl.textContent = "";
      this.statusEl.style.display = "none";
    }
  }

  private openPanel(): void {
    if (!this.root) return;
    if (!document.body.classList.contains("tool-git")) toggleToolPanel("git");
    void this.renderFiles();
  }

  /** staged / unstaged 兩組檔案清單。 */
  private async renderFiles(): Promise<void> {
    if (!this.root) return;
    await this.refresh();
    let entries: StatusEntry[] = [];
    try {
      entries = await invoke<StatusEntry[]>("git_status", { root: this.root });
    } catch {
      return;
    }
    const staged = entries.filter((e) => e.status[0] !== " " && e.status[0] !== "?");
    const unstaged = entries.filter((e) => e.status[1] !== " " || e.status[0] === "?");

    this.filesEl.replaceChildren();
    if (entries.length === 0) {
      const empty = document.createElement("div");
      empty.className = "git-empty";
      empty.textContent = "沒有變更";
      this.filesEl.append(empty);
      return;
    }
    if (staged.length > 0) {
      this.filesEl.append(this.group("已暫存"));
      for (const e of staged) this.filesEl.append(this.row(e, true));
    }
    if (unstaged.length > 0) {
      this.filesEl.append(this.group("未暫存"));
      for (const e of unstaged) this.filesEl.append(this.row(e, false));
    }
  }

  private group(label: string): HTMLElement {
    const el = document.createElement("div");
    el.className = "git-group";
    el.textContent = label;
    return el;
  }

  private row(e: StatusEntry, staged: boolean): HTMLElement {
    const row = document.createElement("div");
    row.className = "git-row";
    const btn = document.createElement("button");
    btn.className = "git-stage-btn";
    btn.textContent = staged ? "−" : "＋";
    btn.title = staged ? "unstage" : "stage";
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void this.toggleStage(e.path, staged);
    });
    const st = document.createElement("span");
    const letter = staged ? e.status[0] : e.status[1] === " " ? e.status[0] : e.status[1];
    st.className = `git-st ${ST_CLASS[letter] ?? ""}`;
    st.textContent = letter === "?" ? "U" : letter;
    const path = document.createElement("span");
    path.className = "git-path";
    path.textContent = e.path;
    path.title = e.path;
    row.append(btn, st, path);
    row.addEventListener("click", () => void this.showDiff(e.path, staged));
    return row;
  }

  private async toggleStage(path: string, staged: boolean): Promise<void> {
    try {
      await invoke(staged ? "git_unstage" : "git_stage", { root: this.root, path });
    } catch (e) {
      this.resultEl.textContent = `失敗：${e}`;
    }
    await this.renderFiles();
  }

  private async stageAll(): Promise<void> {
    let entries: StatusEntry[] = [];
    try {
      entries = await invoke<StatusEntry[]>("git_status", { root: this.root });
      for (const e of entries) {
        if (e.status[1] !== " " || e.status[0] === "?") {
          await invoke("git_stage", { root: this.root, path: e.path });
        }
      }
    } catch (e) {
      this.resultEl.textContent = `失敗：${e}`;
    }
    await this.renderFiles();
  }

  /** unified diff 上色呈現。 */
  private async showDiff(path: string, staged: boolean): Promise<void> {
    let text = "";
    try {
      text = await invoke<string>("git_diff_unified", { root: this.root, path, staged });
    } catch (e) {
      text = `讀取 diff 失敗：${e}`;
    }
    this.diffTitle.textContent = `${path}${staged ? "（已暫存）" : ""}`;
    this.diffBody.replaceChildren();
    if (!text.trim()) {
      const line = document.createElement("div");
      line.className = "diff-line diff-meta";
      line.textContent = "（沒有差異）";
      this.diffBody.append(line);
    }
    for (const raw of text.split("\n")) {
      const line = document.createElement("div");
      let cls = "";
      if (raw.startsWith("+++") || raw.startsWith("---") || raw.startsWith("diff ")
          || raw.startsWith("index ") || raw.startsWith("new file") || raw.startsWith("deleted")) {
        cls = "diff-meta";
      } else if (raw.startsWith("@@")) {
        cls = "diff-hunk";
      } else if (raw.startsWith("+")) {
        cls = "diff-add";
      } else if (raw.startsWith("-")) {
        cls = "diff-del";
      }
      line.className = `diff-line ${cls}`.trim();
      line.textContent = raw === "" ? " " : raw;
      this.diffBody.append(line);
    }
    this.diffView.classList.add("show");
  }

  private closeDiff(): void {
    this.diffView.classList.remove("show");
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
      await this.renderFiles();
    } catch (e) {
      this.resultEl.textContent = `失敗：${e}`;
    } finally {
      this.commitBtn.disabled = false;
    }
  }
}
