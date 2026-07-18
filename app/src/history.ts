// Local History 面板：列出目前檔案的存檔快照，檢視 diff 並可還原。
import { alertDialog, confirmDialog } from "./dialog";
import { invoke } from "@tauri-apps/api/core";

import type { Editor } from "./editor";
import { toggleToolPanel } from "./toolpanel";

export class HistoryPanel {
  private fileEl = document.getElementById("history-file")!;
  private listEl = document.getElementById("history-list")!;
  private diffEl = document.getElementById("history-diff")!;

  constructor(private editor: Editor) {
    document.getElementById("history-toggle")!.addEventListener("click", () => {
      toggleToolPanel("history");
      if (this.visible) void this.refresh();
    });
    editor.addActivatedListener(() => {
      if (this.visible) void this.refresh();
    });
    editor.addSavedListener(() => {
      if (this.visible) void this.refresh();
    });
  }

  private get visible(): boolean {
    return document.body.classList.contains("tool-history");
  }

  private empty(msg: string): void {
    const div = document.createElement("div");
    div.className = "history-empty";
    div.textContent = msg;
    this.listEl.append(div);
  }

  private async refresh(): Promise<void> {
    this.listEl.replaceChildren();
    this.diffEl.replaceChildren();
    const path = this.editor.activePath;
    this.fileEl.textContent = path ? path.slice(path.lastIndexOf("/") + 1) : "";
    if (!path) {
      this.empty("開啟檔案後顯示快照");
      return;
    }
    let tsList: number[] = [];
    try {
      tsList = await invoke<number[]>("history_list", { path });
    } catch (e) {
      this.empty(`讀取歷史失敗：${e}`);
      return;
    }
    if (!tsList.length) {
      this.empty("尚無快照（存檔時自動建立）");
      return;
    }
    for (const ts of tsList) {
      const row = document.createElement("div");
      row.className = "history-row";
      const time = document.createElement("span");
      time.className = "history-time";
      time.textContent = new Date(ts).toLocaleString("zh-TW", { hour12: false });
      const restore = document.createElement("button");
      restore.className = "history-restore";
      restore.textContent = "還原";
      restore.title = "還原成此快照內容";
      restore.addEventListener("click", (e) => {
        e.stopPropagation();
        void this.restore(path, ts);
      });
      row.append(time, restore);
      row.addEventListener("click", () => void this.showDiff(path, ts));
      this.listEl.append(row);
    }
  }

  /** 快照 → 目前內容的 unified diff 上色呈現（同 Git 面板樣式）。 */
  private async showDiff(path: string, ts: number): Promise<void> {
    let text = "";
    try {
      text = await invoke<string>("history_diff", { path, ts });
    } catch (e) {
      text = `讀取 diff 失敗：${e}`;
    }
    this.diffEl.replaceChildren();
    if (!text.trim()) {
      const line = document.createElement("div");
      line.className = "diff-line diff-meta";
      line.textContent = "（與目前內容相同）";
      this.diffEl.append(line);
      return;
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
      this.diffEl.append(line);
    }
  }

  private async restore(path: string, ts: number): Promise<void> {
    const when = new Date(ts).toLocaleString("zh-TW", { hour12: false });
    if (!(await confirmDialog(`還原成 ${when} 的快照？目前內容會先自動留快照。`, { ok: "還原" }))) return;
    try {
      // 先快照目前內容，讓還原本身也可被還原
      const current = await invoke<string>("read_file", { path });
      await invoke("history_snapshot", { path, content: current });
      const old = await invoke<string>("history_read", { path, ts });
      await this.editor.replaceContent(path, old);
    } catch (e) {
      void alertDialog(`還原失敗：${e}`);
      return;
    }
    void this.refresh();
  }
}
