// Git 面板：staged/unstaged 分組檔案清單、逐檔 stage/unstage、
// 點檔案看 unified diff、面板內 commit（只提交已 stage 的變更）。
// 狀態列仍顯示分支與變更數，點擊開面板。
import { confirmDialog, promptDialog } from "./dialog";
import { invoke } from "@tauri-apps/api/core";

import { showContextMenu } from "./contextmenu";
import type { Editor } from "./editor";
import { toggleToolPanel } from "./toolpanel";

interface StatusEntry {
  status: string; // porcelain XY 兩碼原樣
  path: string;
}

interface BranchInfo {
  name: string;
  current: boolean;
}

interface LogEntry {
  hash: string;
  date: string;
  author: string;
  subject: string;
}

interface StashEntry {
  index: number;
  date: string; // 相對時間
  message: string;
}

interface TagEntry {
  name: string;
  subject: string;
}

interface GraphRow {
  graph: string;
  hash: string;
  refs: string;
  author: string;
  date: string;
  subject: string;
}

const ST_CLASS: Record<string, string> = {
  M: "git-st-m",
  A: "git-st-a",
  D: "git-st-d",
  R: "git-st-m",
  C: "git-st-a",
  "?": "git-st-u",
};

/** porcelain XY 含 U，或 AA/DD（both added/deleted）都算未合併衝突。 */
function isConflict(status: string): boolean {
  return status[0] === "U" || status[1] === "U" || status === "AA" || status === "DD";
}

export class GitPanel {
  private statusEl: HTMLElement;
  private branchEl: HTMLElement;
  private syncEl: HTMLElement;
  private branchMenu: HTMLElement;
  private stashMenu: HTMLElement;
  private tagMenu: HTMLElement;
  private filesEl: HTMLElement;
  private message: HTMLTextAreaElement;
  private amendCheck: HTMLInputElement;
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

    this.syncEl = document.getElementById("git-sync")!;

    this.statusEl.addEventListener("click", () => this.openPanel());
    document.getElementById("git-toggle")!.addEventListener("click", () => {
      if (toggleToolPanel("git")) void this.renderFiles();
    });
    document.getElementById("git-refresh")!.addEventListener("click", () => void this.renderFiles());
    document.getElementById("git-stage-all")!.addEventListener("click", () => void this.stageAll());
    document.getElementById("git-pull")!.addEventListener("click", (e) =>
      void this.remoteOp(e.currentTarget as HTMLButtonElement, "git_pull", "pull"));
    document.getElementById("git-push")!.addEventListener("click", (e) =>
      void this.remoteOp(e.currentTarget as HTMLButtonElement, "git_push", "push"));
    document.getElementById("git-repo-log")!.addEventListener("click", () => void this.showRepoLog());
    document.getElementById("git-graph")!.addEventListener("click", () => void this.showRepoGraph());
    document.getElementById("git-log")!.addEventListener("click", () => void this.showFileLog());
    document.getElementById("git-blame")!.addEventListener("click", () => void this.showBlame());
    this.branchEl.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.toggleBranchMenu();
    });

    // 分支下拉選單（點外面收起）
    this.branchMenu = document.createElement("div");
    this.branchMenu.id = "git-branch-menu";
    document.body.append(this.branchMenu);

    // Stash 下拉選單（結構同分支選單）
    this.stashMenu = document.createElement("div");
    this.stashMenu.id = "git-stash-menu";
    this.stashMenu.className = "git-menu";
    document.body.append(this.stashMenu);
    document.getElementById("git-stash")!.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.toggleStashMenu();
    });

    // 標籤下拉選單（結構同 stash 選單）
    this.tagMenu = document.createElement("div");
    this.tagMenu.id = "git-tag-menu";
    this.tagMenu.className = "git-menu";
    document.body.append(this.tagMenu);
    document.getElementById("git-tags")!.addEventListener("click", (e) => {
      e.stopPropagation();
      void this.toggleTagMenu();
    });

    document.addEventListener("click", () => {
      this.branchMenu.classList.remove("show");
      this.stashMenu.classList.remove("show");
      this.tagMenu.classList.remove("show");
    });
    // Amend：勾選且輸入框為空時，預填上一個 commit 的訊息
    this.amendCheck = document.getElementById("git-amend") as HTMLInputElement;
    this.amendCheck.addEventListener("change", async () => {
      if (this.amendCheck.checked && !this.message.value.trim()) {
        try {
          this.message.value = await invoke<string>("git_last_commit_message", { root: this.root });
        } catch {
          /* 沒有任何 commit 時留空 */
        }
      }
    });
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
      this.branchEl.textContent = ` ${branch} ▾`;
      const sync = await invoke<[number, number] | null>("git_ahead_behind", { root: this.root });
      this.syncEl.textContent = sync ? `${sync[0] ? `↑${sync[0]} ` : ""}${sync[1] ? `↓${sync[1]}` : ""}`.trim() : "";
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
    const conflicts = entries.filter((e) => isConflict(e.status));
    const staged = entries.filter((e) => !isConflict(e.status) && e.status[0] !== " " && e.status[0] !== "?");
    const unstaged = entries.filter(
      (e) => !isConflict(e.status) && (e.status[1] !== " " || e.status[0] === "?"),
    );

    this.filesEl.replaceChildren();
    // 合併進行中：橫幅 + 中止按鈕
    let merging = false;
    try {
      merging = await invoke<boolean>("git_merge_in_progress", { root: this.root });
    } catch {
      merging = false;
    }
    if (merging) {
      const banner = document.createElement("div");
      banner.className = "git-merge-banner";
      const label = document.createElement("span");
      label.textContent = "合併進行中，解決衝突後 commit";
      const abort = document.createElement("button");
      abort.className = "git-stash-btn";
      abort.textContent = "中止合併";
      abort.title = "git merge --abort";
      abort.addEventListener("click", async () => {
        if (!(await confirmDialog("中止合併並還原到合併前狀態？", { ok: "中止合併" }))) return;
        try {
          await invoke("git_merge_abort", { root: this.root });
          this.resultEl.textContent = "已中止合併";
          await this.editor.reloadCleanTabs();
          this.editor.refreshAllGitDiffs();
        } catch (e) {
          this.resultEl.textContent = `中止失敗：${e}`;
        }
        await this.renderFiles();
      });
      banner.append(label, abort);
      this.filesEl.append(banner);
    }
    if (entries.length === 0) {
      if (!merging) {
        const empty = document.createElement("div");
        empty.className = "git-empty";
        empty.textContent = "沒有變更";
        this.filesEl.append(empty);
      }
      return;
    }
    if (conflicts.length > 0) {
      this.filesEl.append(this.group(`合併衝突（${conflicts.length}）`));
      for (const e of conflicts) this.filesEl.append(this.conflictRow(e));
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

  /** 衝突檔：點列開編輯器行內解決，✓ 按鈕標記已解決（git add）。 */
  private conflictRow(e: StatusEntry): HTMLElement {
    const row = document.createElement("div");
    row.className = "git-row git-row-conflict";
    const btn = document.createElement("button");
    btn.className = "git-stage-btn";
    btn.textContent = "✓";
    btn.title = "標記已解決（git add）";
    btn.addEventListener("click", (ev) => {
      ev.stopPropagation();
      void this.toggleStage(e.path, false);
    });
    const st = document.createElement("span");
    st.className = "git-st git-st-c";
    st.textContent = "C";
    const path = document.createElement("span");
    path.className = "git-path";
    path.textContent = e.path;
    path.title = e.path;
    row.append(btn, st, path);
    row.addEventListener("click", () => void this.editor.open(e.path));
    return row;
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
    // 未暫存的檔案可捨棄變更（還原回 HEAD；untracked 則刪檔）
    if (!staged) {
      const untracked = e.status[0] === "?";
      const discard = document.createElement("button");
      discard.className = "git-stage-btn git-discard-btn";
      discard.textContent = "↺";
      discard.title = untracked ? "刪除此未追蹤檔案" : "捨棄變更（還原回 HEAD）";
      discard.addEventListener("click", (ev) => {
        ev.stopPropagation();
        void this.discard(e.path, untracked);
      });
      row.append(discard);
    }
    row.addEventListener("click", () => void this.showDiff(e.path, staged));
    return row;
  }

  /** 捨棄單一檔案變更：tracked 還原回 HEAD、untracked 直接刪除。 */
  private async discard(path: string, untracked: boolean): Promise<void> {
    const label = untracked ? "刪除" : "捨棄";
    if (!(await confirmDialog(`${label}「${path}」的變更？此動作無法復原。`, { ok: label }))) return;
    try {
      if (untracked) await invoke("delete_path", { path: `${this.root}/${path}` });
      else await invoke("git_restore", { root: this.root, path });
      this.resultEl.textContent = `已${label} ${path}`;
      await this.editor.reloadCleanTabs();
      this.editor.refreshAllGitDiffs();
    } catch (e) {
      this.resultEl.textContent = `${label}失敗：${e}`;
    }
    await this.renderFiles();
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

  /** unified diff 上色呈現；工作區/已暫存的檔案 diff 附逐 hunk 暫存按鈕。 */
  private async showDiff(path: string, staged: boolean): Promise<void> {
    let text = "";
    try {
      text = await invoke<string>("git_diff_unified", { root: this.root, path, staged });
    } catch (e) {
      text = `讀取 diff 失敗：${e}`;
    }
    this.diffTitle.textContent = `${path}${staged ? "（已暫存）" : ""}`;
    this.renderUnified(text, {
      label: staged ? "取消暫存此區塊" : "暫存此區塊",
      run: (patch) => void this.applyHunk(patch, staged, path),
    });
  }

  /** 單一 hunk 進出 index；成功後重載檔案清單與 diff。 */
  private async applyHunk(patch: string, reverse: boolean, path: string): Promise<void> {
    try {
      await invoke("git_apply_cached", { root: this.root, patch, reverse });
    } catch (e) {
      this.resultEl.textContent = `區塊${reverse ? "取消暫存" : "暫存"}失敗：${e}`;
      return;
    }
    await this.renderFiles();
    await this.showDiff(path, reverse); // 留在原 diff 檢視（該區塊會消失）
  }

  /** 每個 @@ 區塊切成可獨立 apply 的 patch（檔頭 + 單一 hunk），key = @@ 行的行號。 */
  private splitHunkPatches(text: string): Map<number, string> {
    const patches = new Map<number, string>();
    const lines = text.split("\n");
    const first = lines.findIndex((l) => l.startsWith("@@"));
    if (first === -1) return patches;
    const header = lines.slice(0, first);
    let i = first;
    while (i < lines.length) {
      if (!lines[i]!.startsWith("@@")) {
        i++;
        continue;
      }
      let j = i + 1;
      while (j < lines.length && !lines[j]!.startsWith("@@")) j++;
      const hunk = lines.slice(i, j).filter((l, k, arr) => !(l === "" && k === arr.length - 1));
      patches.set(i, [...header, ...hunk].join("\n") + "\n");
      i = j;
    }
    return patches;
  }

  /** unified diff 上色塞進 diffBody 並打開 overlay；hunkAction 提供時每個 @@ 行加按鈕。 */
  private renderUnified(text: string, hunkAction?: { label: string; run: (patch: string) => void }): void {
    this.diffBody.replaceChildren();
    if (!text.trim()) {
      const line = document.createElement("div");
      line.className = "diff-line diff-meta";
      line.textContent = "（沒有差異）";
      this.diffBody.append(line);
    }
    const hunkPatches = hunkAction ? this.splitHunkPatches(text) : new Map<number, string>();
    for (const [i, raw] of text.split("\n").entries()) {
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
      const patch = hunkPatches.get(i);
      if (hunkAction && patch) {
        const btn = document.createElement("button");
        btn.className = "git-hunk-btn";
        btn.textContent = hunkAction.label;
        btn.addEventListener("click", () => hunkAction.run(patch));
        line.append(btn);
      }
      this.diffBody.append(line);
    }
    this.diffView.classList.add("show");
  }

  private closeDiff(): void {
    this.diffView.classList.remove("show");
  }

  /** pull / push：期間停用按鈕，結果進 resultEl；pull 後重載乾淨分頁。 */
  private async remoteOp(btn: HTMLButtonElement, cmd: string, label: string): Promise<void> {
    if (!this.root) return;
    btn.disabled = true;
    this.resultEl.textContent = `${label} 中…`;
    try {
      const out = await invoke<string>(cmd, { root: this.root });
      this.resultEl.textContent = out.split("\n").pop() || `${label} 完成`;
      if (cmd === "git_pull") {
        await this.editor.reloadCleanTabs();
        this.editor.refreshAllGitDiffs();
      }
      await this.renderFiles();
    } catch (e) {
      this.resultEl.textContent = `${label} 失敗：${e}`;
    } finally {
      btn.disabled = false;
    }
  }

  private async toggleBranchMenu(): Promise<void> {
    if (this.branchMenu.classList.contains("show")) {
      this.branchMenu.classList.remove("show");
      return;
    }
    let branches: BranchInfo[] = [];
    try {
      branches = await invoke<BranchInfo[]>("git_branches", { root: this.root });
    } catch (e) {
      this.resultEl.textContent = `讀分支失敗：${e}`;
      return;
    }
    this.branchMenu.replaceChildren();
    for (const b of branches) {
      const row = document.createElement("div");
      row.className = "git-stash-row";
      const item = document.createElement("div");
      item.className = "git-menu-item" + (b.current ? " current" : "");
      item.textContent = (b.current ? "✓ " : "") + b.name;
      if (!b.current) {
        item.title = "點擊切換到此分支";
        item.addEventListener("click", () => void this.checkout(b.name, false));
      }
      row.append(item);
      const mkBtn = (text: string, title: string, fn: () => void) => {
        const btn = document.createElement("button");
        btn.className = "git-stash-btn";
        btn.textContent = text;
        btn.title = title;
        btn.addEventListener("click", (e) => {
          e.stopPropagation();
          this.branchMenu.classList.remove("show");
          fn();
        });
        return btn;
      };
      if (!b.current) {
        row.append(mkBtn("merge", "合併到目前分支", () => void this.mergeBranch(b.name)));
      }
      row.append(mkBtn("✎", "改名", () => void this.renameBranch(b.name)));
      if (!b.current) {
        row.append(mkBtn("✕", "刪除分支", () => void this.deleteBranch(b.name)));
      }
      this.branchMenu.append(row);
    }
    const create = document.createElement("div");
    create.className = "git-menu-item git-menu-new";
    create.textContent = "＋ 新分支…";
    create.addEventListener("click", async () => {
      const name = await promptDialog("新分支名稱");
      if (name) void this.checkout(name, true);
    });
    this.branchMenu.append(create);

    const rect = this.branchEl.getBoundingClientRect();
    this.branchMenu.style.left = `${rect.left}px`;
    this.branchMenu.style.top = `${rect.bottom + 4}px`;
    this.branchMenu.classList.add("show");
  }

  /** Stash 選單：第一項 stash 目前變更，之後列出既有 stash（點看 diff、pop/apply/drop）。 */
  private async toggleStashMenu(): Promise<void> {
    if (this.stashMenu.classList.contains("show")) {
      this.stashMenu.classList.remove("show");
      return;
    }
    let stashes: StashEntry[] = [];
    try {
      stashes = await invoke<StashEntry[]>("git_stash_list", { root: this.root });
    } catch (e) {
      this.resultEl.textContent = `讀 stash 失敗：${e}`;
      return;
    }
    this.stashMenu.replaceChildren();

    const push = document.createElement("div");
    push.className = "git-menu-item";
    push.textContent = "＋ Stash 目前變更…";
    push.addEventListener("click", async () => {
      this.stashMenu.classList.remove("show");
      const msg = await promptDialog("stash 訊息（可留空）");
      if (msg === null) return;
      void this.stashOp("git_stash_push", { root: this.root, message: msg || null }, "已 stash");
    });
    this.stashMenu.append(push);

    for (const s of stashes) {
      const row = document.createElement("div");
      row.className = "git-stash-row";
      const label = document.createElement("div");
      label.className = "git-menu-item";
      label.textContent = s.message;
      label.title = `stash@{${s.index}} — 點擊檢視 diff`;
      const date = document.createElement("span");
      date.className = "git-stash-date";
      date.textContent = s.date;
      label.append(date);
      label.addEventListener("click", () => void this.showStashDiff(s));
      const mkBtn = (text: string, title: string, fn: () => void) => {
        const b = document.createElement("button");
        b.className = "git-stash-btn";
        b.textContent = text;
        b.title = title;
        b.addEventListener("click", (e) => {
          e.stopPropagation();
          this.stashMenu.classList.remove("show");
          fn();
        });
        return b;
      };
      row.append(
        label,
        mkBtn("pop", "套用並移除", () =>
          void this.stashOp("git_stash_apply", { root: this.root, index: s.index, pop: true }, "已 pop")),
        mkBtn("apply", "套用但保留", () =>
          void this.stashOp("git_stash_apply", { root: this.root, index: s.index, pop: false }, "已套用")),
        mkBtn("✕", "丟棄這筆 stash", async () => {
          if (!(await confirmDialog(`丟棄 stash@{${s.index}}「${s.message}」？`, { ok: "丟棄" }))) return;
          void this.stashOp("git_stash_drop", { root: this.root, index: s.index }, "已丟棄");
        }),
      );
      this.stashMenu.append(row);
    }
    if (stashes.length === 0) {
      const empty = document.createElement("div");
      empty.className = "git-menu-item current";
      empty.textContent = "（沒有 stash）";
      this.stashMenu.append(empty);
    }

    const btn = document.getElementById("git-stash")!;
    const rect = btn.getBoundingClientRect();
    this.stashMenu.style.left = `${Math.max(8, rect.right - 260)}px`;
    this.stashMenu.style.top = `${rect.bottom + 4}px`;
    this.stashMenu.classList.add("show");
  }

  /** stash push/pop/apply/drop 共用：改動磁碟後重載乾淨分頁並刷新面板。 */
  private async stashOp(cmd: string, args: Record<string, unknown>, done: string): Promise<void> {
    try {
      await invoke(cmd, args);
      this.resultEl.textContent = done;
      await this.editor.reloadCleanTabs();
      this.editor.refreshAllGitDiffs();
    } catch (e) {
      this.resultEl.textContent = `失敗：${e}`;
    }
    await this.renderFiles();
  }

  private async showStashDiff(s: StashEntry): Promise<void> {
    this.stashMenu.classList.remove("show");
    let text = "";
    try {
      text = await invoke<string>("git_stash_show", { root: this.root, index: s.index });
    } catch (e) {
      text = `讀取失敗：${e}`;
    }
    this.diffTitle.textContent = `stash@{${s.index}} — ${s.message}`;
    this.renderUnified(text);
  }

  /** 標籤選單：第一項在 HEAD 建立標籤，之後列出既有標籤（點看 commit、✕ 刪除）。 */
  private async toggleTagMenu(): Promise<void> {
    if (this.tagMenu.classList.contains("show")) {
      this.tagMenu.classList.remove("show");
      return;
    }
    let tags: TagEntry[] = [];
    try {
      tags = await invoke<TagEntry[]>("git_tags", { root: this.root });
    } catch (e) {
      this.resultEl.textContent = `讀標籤失敗：${e}`;
      return;
    }
    this.tagMenu.replaceChildren();

    const create = document.createElement("div");
    create.className = "git-menu-item";
    create.textContent = "＋ 在 HEAD 建立標籤…";
    create.addEventListener("click", () => {
      this.tagMenu.classList.remove("show");
      void this.createTag();
    });
    this.tagMenu.append(create);

    for (const t of tags) {
      const row = document.createElement("div");
      row.className = "git-stash-row";
      const label = document.createElement("div");
      label.className = "git-menu-item";
      label.textContent = t.name;
      label.title = t.subject ? `${t.name} — ${t.subject}` : `${t.name} — 點擊檢視 commit`;
      if (t.subject) {
        const sub = document.createElement("span");
        sub.className = "git-stash-date";
        sub.textContent = t.subject;
        label.append(sub);
      }
      label.addEventListener("click", () => void this.showTagCommit(t));
      const del = document.createElement("button");
      del.className = "git-stash-btn";
      del.textContent = "✕";
      del.title = "刪除標籤";
      del.addEventListener("click", async (e) => {
        e.stopPropagation();
        this.tagMenu.classList.remove("show");
        if (!(await confirmDialog(`刪除標籤「${t.name}」？`, { ok: "刪除" }))) return;
        try {
          await invoke("git_tag_delete", { root: this.root, name: t.name });
          this.resultEl.textContent = `已刪除標籤 ${t.name}`;
        } catch (err) {
          this.resultEl.textContent = `刪除失敗：${err}`;
        }
      });
      row.append(label, del);
      this.tagMenu.append(row);
    }
    if (tags.length === 0) {
      const empty = document.createElement("div");
      empty.className = "git-menu-item current";
      empty.textContent = "（沒有標籤）";
      this.tagMenu.append(empty);
    }

    const btn = document.getElementById("git-tags")!;
    const rect = btn.getBoundingClientRect();
    this.tagMenu.style.left = `${Math.max(8, rect.right - 260)}px`;
    this.tagMenu.style.top = `${rect.bottom + 4}px`;
    this.tagMenu.classList.add("show");
  }

  /** 建立標籤：名稱必填，訊息留空建 lightweight、有訊息建 annotated；可指定目標 commit。 */
  private async createTag(target?: string): Promise<void> {
    const name = await promptDialog(target ? `在 ${target} 建立標籤，名稱：` : "標籤名稱（如 v1.0.0）");
    if (!name) return;
    const message = await promptDialog("標籤訊息（留空建立 lightweight tag）");
    if (message === null) return;
    try {
      await invoke("git_tag_create", { root: this.root, name, message: message || null, target: target || null });
      this.resultEl.textContent = `已建立標籤 ${name}`;
    } catch (e) {
      this.resultEl.textContent = `建立標籤失敗：${e}`;
    }
  }

  /** 標籤所指 commit 的完整 diff。 */
  private async showTagCommit(t: TagEntry): Promise<void> {
    this.tagMenu.classList.remove("show");
    let text = "";
    try {
      text = await invoke<string>("git_show_commit", { root: this.root, hash: t.name });
    } catch (e) {
      text = `讀取失敗：${e}`;
    }
    this.diffTitle.textContent = `標籤 ${t.name}${t.subject ? ` — ${t.subject}` : ""}`;
    this.renderUnified(text);
  }

  private async checkout(branch: string, create: boolean): Promise<void> {
    this.branchMenu.classList.remove("show");
    try {
      await invoke("git_checkout", { root: this.root, branch, create });
      this.resultEl.textContent = `已切到 ${branch}`;
      await this.editor.reloadCleanTabs();
      this.editor.refreshAllGitDiffs();
    } catch (e) {
      this.resultEl.textContent = `切換失敗：${e}`;
    }
    await this.renderFiles();
  }

  /** 合併分支到目前分支；衝突則進解衝突流程（面板列出未合併檔）。 */
  private async mergeBranch(branch: string): Promise<void> {
    const noFf = await confirmDialog(`合併「${branch}」到目前分支，要保留合併節點（--no-ff）嗎？`, {
      ok: "保留合併節點",
      cancel: "允許快進",
    });
    try {
      await invoke<string>("git_merge", { root: this.root, branch, noFf });
      await this.editor.reloadCleanTabs();
      this.editor.refreshAllGitDiffs();
      await this.renderFiles();
      const merging = await invoke<boolean>("git_merge_in_progress", { root: this.root });
      this.resultEl.textContent = merging
        ? `合併「${branch}」有衝突，請在面板解決後 commit`
        : `已合併「${branch}」`;
    } catch (e) {
      this.resultEl.textContent = `合併失敗：${e}`;
      await this.renderFiles();
    }
  }

  private async renameBranch(name: string): Promise<void> {
    const newName = await promptDialog(`把分支「${name}」改名為：`, name);
    if (!newName || newName === name) return;
    try {
      await invoke("git_branch_rename", { root: this.root, oldName: name, newName });
      this.resultEl.textContent = `已改名 ${name} → ${newName}`;
    } catch (e) {
      this.resultEl.textContent = `改名失敗：${e}`;
    }
    await this.refresh();
  }

  private async deleteBranch(name: string): Promise<void> {
    if (!(await confirmDialog(`刪除分支「${name}」？`, { ok: "刪除" }))) return;
    try {
      await invoke("git_branch_delete", { root: this.root, name, force: false });
      this.resultEl.textContent = `已刪除分支 ${name}`;
    } catch (e) {
      // 未合併分支 -d 會失敗，詢問是否強制 -D
      if (String(e).includes("not fully merged") || String(e).includes("未")) {
        if (await confirmDialog(`「${name}」尚未完全合併，強制刪除？`, { ok: "強制刪除" })) {
          try {
            await invoke("git_branch_delete", { root: this.root, name, force: true });
            this.resultEl.textContent = `已強制刪除分支 ${name}`;
          } catch (e2) {
            this.resultEl.textContent = `刪除失敗：${e2}`;
          }
        }
      } else {
        this.resultEl.textContent = `刪除失敗：${e}`;
      }
    }
  }

  /** 目前分頁的相對路徑；沒開檔或不在專案內回 null。 */
  private activeRelPath(): string | null {
    const abs = this.editor.activePath;
    if (!abs || !abs.startsWith(this.root + "/")) {
      this.resultEl.textContent = "先開啟一個專案內的檔案";
      return null;
    }
    return abs.slice(this.root.length + 1);
  }

  /** 整個 repo 的提交歷史：點一筆看該次完整 diff；輸入框即時過濾（訊息/作者/hash）。 */
  private async showRepoLog(): Promise<void> {
    if (!this.root) return;
    let log: LogEntry[] = [];
    try {
      log = await invoke<LogEntry[]>("git_log_repo", { root: this.root });
    } catch (e) {
      this.resultEl.textContent = `讀歷史失敗：${e}`;
      return;
    }
    this.diffTitle.replaceChildren();
    const label = document.createElement("span");
    const filter = document.createElement("input");
    filter.className = "git-log-filter";
    filter.placeholder = "過濾：訊息 / 作者 / hash";
    filter.spellcheck = false;
    this.diffTitle.append(label, filter);

    const renderRows = () => {
      const q = filter.value.trim().toLowerCase();
      const shown = q
        ? log.filter((e) =>
            `${e.hash} ${e.author} ${e.subject} ${e.date}`.toLowerCase().includes(q))
        : log;
      label.textContent = q ? `Commit 歷史（${shown.length}/${log.length} 筆）` : `Commit 歷史（${log.length} 筆）`;
      this.diffBody.replaceChildren();
      if (shown.length === 0) {
        const line = document.createElement("div");
        line.className = "diff-line diff-meta";
        line.textContent = q ? "（沒有符合的提交）" : "（沒有提交紀錄）";
        this.diffBody.append(line);
      }
      for (const entry of shown) {
        const row = document.createElement("div");
        row.className = "diff-line git-log-row";
        row.textContent = `${entry.hash}  ${entry.date}  ${entry.author.padEnd(12)}  ${entry.subject}`;
        row.addEventListener("click", () => void this.showRepoCommit(entry));
        this.diffBody.append(row);
      }
    };
    filter.addEventListener("input", renderRows);
    renderRows();
    this.diffView.classList.add("show");
    filter.focus();
  }

  /** 歷史清單點一筆：該 commit 的完整 diff，← 回到清單。 */
  private async showRepoCommit(entry: LogEntry): Promise<void> {
    let text = "";
    try {
      text = await invoke<string>("git_show_commit", { root: this.root, hash: entry.hash });
    } catch (e) {
      text = `讀取失敗：${e}`;
    }
    this.diffTitle.replaceChildren();
    const back = document.createElement("button");
    back.className = "git-back-btn";
    back.textContent = "←";
    back.addEventListener("click", () => void this.showRepoLog());
    const cherry = document.createElement("button");
    cherry.className = "git-hunk-btn";
    cherry.textContent = "Cherry-pick";
    cherry.title = "把這個 commit 套到目前分支";
    cherry.addEventListener("click", () => void this.cherryPick(entry));
    const tag = document.createElement("button");
    tag.className = "git-hunk-btn";
    tag.textContent = "標籤";
    tag.title = "在這個 commit 建立標籤";
    tag.addEventListener("click", () => void this.createTag(entry.hash));
    const revert = document.createElement("button");
    revert.className = "git-hunk-btn";
    revert.textContent = "Revert";
    revert.title = "產生反向 commit 撤銷這個變更";
    revert.addEventListener("click", () => void this.revertCommit(entry));
    const reset = document.createElement("button");
    reset.className = "git-hunk-btn";
    reset.textContent = "Reset 到此";
    reset.title = "把目前分支移到這個 commit";
    reset.addEventListener("click", (ev) => {
      const r = (ev.currentTarget as HTMLElement).getBoundingClientRect();
      showContextMenu(r.left, r.bottom + 2, [
        { label: "Soft（保留變更於暫存區）", run: () => void this.resetTo(entry, "soft") },
        { label: "Mixed（保留變更、取消暫存）", run: () => void this.resetTo(entry, "mixed") },
        { label: "Hard（丟棄所有變更）", run: () => void this.resetTo(entry, "hard") },
      ]);
    });
    this.diffTitle.append(
      back,
      document.createTextNode(` ${entry.hash}  ${entry.subject} `),
      cherry, tag, revert, reset,
    );
    this.renderUnified(text);
  }

  /** Revert：產生反向 commit（衝突則帶回錯誤提示手動解決）。 */
  private async revertCommit(entry: LogEntry): Promise<void> {
    if (!(await confirmDialog(`Revert ${entry.hash}「${entry.subject}」（產生一個反向 commit）？`, { ok: "Revert" }))) {
      return;
    }
    try {
      await invoke("git_revert", { root: this.root, hash: entry.hash, noCommit: false });
      this.resultEl.textContent = `已 revert ${entry.hash}`;
      await this.editor.reloadCleanTabs();
      this.editor.refreshAllGitDiffs();
      await this.renderFiles();
      this.closeDiff();
    } catch (e) {
      this.resultEl.textContent = `Revert 失敗（可能有衝突，請到 Git 面板解決）：${e}`;
      await this.renderFiles();
    }
  }

  /** Reset 目前分支到某 commit；hard 會丟棄變更故二次確認。 */
  private async resetTo(entry: LogEntry, mode: "soft" | "mixed" | "hard"): Promise<void> {
    if (mode === "hard" && !(await confirmDialog(
      `Hard reset 到 ${entry.hash} 會丟棄所有未提交變更，確定？`, { ok: "Hard reset" },
    ))) {
      return;
    }
    try {
      await invoke("git_reset", { root: this.root, hash: entry.hash, mode });
      this.resultEl.textContent = `已 reset（${mode}）到 ${entry.hash}`;
      await this.editor.reloadCleanTabs();
      this.editor.refreshAllGitDiffs();
      await this.renderFiles();
      this.closeDiff();
    } catch (e) {
      this.resultEl.textContent = `Reset 失敗：${e}`;
    }
  }

  /** Cherry-pick 選定 commit；衝突時 git 回錯誤，提示到 Git 面板手動解決。 */
  private async cherryPick(entry: LogEntry): Promise<void> {
    if (!(await confirmDialog(`把 ${entry.hash}「${entry.subject}」cherry-pick 到目前分支？`, { ok: "Cherry-pick" }))) {
      return;
    }
    try {
      await invoke("git_cherry_pick", { root: this.root, hash: entry.hash });
      this.resultEl.textContent = `已 cherry-pick ${entry.hash}`;
      await this.editor.reloadCleanTabs();
      this.editor.refreshAllGitDiffs();
      await this.renderFiles();
      this.closeDiff();
    } catch (e) {
      this.resultEl.textContent = `Cherry-pick 失敗（可能有衝突，請到 Git 面板解決）：${e}`;
      await this.renderFiles();
    }
  }

  /** 分支圖形歷史：ASCII 軌道 + commit 列（有 hash 的可點看 diff），分支/標籤裝飾上色。 */
  private async showRepoGraph(): Promise<void> {
    if (!this.root) return;
    let rows: GraphRow[] = [];
    try {
      rows = await invoke<GraphRow[]>("git_log_graph", { root: this.root });
    } catch (e) {
      this.resultEl.textContent = `讀圖形歷史失敗：${e}`;
      return;
    }
    this.diffTitle.textContent = `分支圖形歷史（${rows.filter((r) => r.hash).length} 筆）`;
    this.diffBody.replaceChildren();
    if (rows.length === 0) {
      const line = document.createElement("div");
      line.className = "diff-line diff-meta";
      line.textContent = "（沒有提交紀錄）";
      this.diffBody.append(line);
    }
    for (const r of rows) {
      const row = document.createElement("div");
      row.className = "diff-line git-graph-row";
      const rail = document.createElement("span");
      rail.className = "git-graph-rail";
      rail.textContent = r.graph;
      row.append(rail);
      if (r.hash) {
        const hash = document.createElement("span");
        hash.className = "git-graph-hash";
        hash.textContent = r.hash;
        row.append(hash, document.createTextNode(" "));
        if (r.refs) {
          const refs = document.createElement("span");
          refs.className = "git-graph-refs";
          refs.textContent = r.refs;
          row.append(refs, document.createTextNode(" "));
        }
        row.append(document.createTextNode(`${r.subject}  `));
        const meta = document.createElement("span");
        meta.className = "git-graph-meta";
        meta.textContent = `${r.author} · ${r.date}`;
        row.append(meta);
        row.classList.add("git-log-row");
        row.addEventListener("click", () =>
          void this.showRepoCommit({ hash: r.hash, date: r.date, author: r.author, subject: r.subject }));
      }
      this.diffBody.append(row);
    }
    this.diffView.classList.add("show");
  }

  /** 任兩檔比較結果（檔案樹「比較」動作用）。 */
  showComparison(title: string, text: string): void {
    this.diffTitle.textContent = title;
    this.renderUnified(text);
  }

  /** 檔案樹右鍵「加到 .gitignore」：以專案相對路徑寫入（目錄補尾斜線）。 */
  async addToGitignore(absPath: string, isDir: boolean): Promise<void> {
    if (!this.root || !absPath.startsWith(`${this.root}/`)) return;
    let pattern = absPath.slice(this.root.length + 1);
    if (isDir) pattern += "/";
    try {
      await invoke("git_add_to_gitignore", { root: this.root, pattern });
      this.resultEl.textContent = `已加入 .gitignore：${pattern}`;
      await this.renderFiles();
    } catch (e) {
      this.resultEl.textContent = `寫入 .gitignore 失敗：${e}`;
    }
  }

  /** 目前檔案的提交歷史：列在 diff overlay，點一筆看該次 diff。 */
  private async showFileLog(): Promise<void> {
    const rel = this.activeRelPath();
    if (!rel) return;
    let log: LogEntry[] = [];
    try {
      log = await invoke<LogEntry[]>("git_log_file", { root: this.root, path: rel });
    } catch (e) {
      this.resultEl.textContent = `讀歷史失敗：${e}`;
      return;
    }
    this.diffTitle.textContent = `${rel} — 歷史（${log.length} 筆）`;
    this.diffBody.replaceChildren();
    if (log.length === 0) {
      const line = document.createElement("div");
      line.className = "diff-line diff-meta";
      line.textContent = "（沒有提交紀錄）";
      this.diffBody.append(line);
    }
    for (const entry of log) {
      const row = document.createElement("div");
      row.className = "diff-line git-log-row";
      row.textContent = `${entry.hash}  ${entry.date}  ${entry.author.padEnd(12)}  ${entry.subject}`;
      row.addEventListener("click", () => void this.showCommitDiff(rel, entry));
      this.diffBody.append(row);
    }
    this.diffView.classList.add("show");
  }

  /** 歷史清單點一筆：該 commit 對此檔的 diff，← 回到清單。 */
  private async showCommitDiff(rel: string, entry: LogEntry): Promise<void> {
    let text = "";
    try {
      text = await invoke<string>("git_show_commit_file", { root: this.root, hash: entry.hash, path: rel });
    } catch (e) {
      text = `讀取失敗：${e}`;
    }
    this.diffTitle.replaceChildren();
    const back = document.createElement("button");
    back.className = "git-back-btn";
    back.textContent = "←";
    back.addEventListener("click", () => void this.showFileLog());
    this.diffTitle.append(back, document.createTextNode(` ${rel} @ ${entry.hash}`));
    this.renderUnified(text);
  }

  /** 目前檔案整檔 blame。 */
  private async showBlame(): Promise<void> {
    const rel = this.activeRelPath();
    if (!rel) return;
    let text = "";
    try {
      text = await invoke<string>("git_blame", { root: this.root, path: rel });
    } catch (e) {
      text = `blame 失敗：${e}`;
    }
    this.diffTitle.textContent = `${rel} — Blame`;
    this.diffBody.replaceChildren();
    for (const raw of text.split("\n")) {
      const line = document.createElement("div");
      line.className = "diff-line";
      line.textContent = raw === "" ? " " : raw;
      this.diffBody.append(line);
    }
    this.diffView.classList.add("show");
  }

  private async commit(): Promise<void> {
    const msg = this.message.value.trim();
    if (!msg) return;
    this.commitBtn.disabled = true;
    try {
      const out = await invoke<string>("git_commit", {
        root: this.root, message: msg, amend: this.amendCheck.checked,
      });
      this.resultEl.textContent = out.split("\n")[0] ?? "已 commit";
      this.message.value = "";
      this.amendCheck.checked = false;
      this.editor.refreshAllGitDiffs();
      await this.renderFiles();
    } catch (e) {
      this.resultEl.textContent = `失敗：${e}`;
    } finally {
      this.commitBtn.disabled = false;
    }
  }
}
