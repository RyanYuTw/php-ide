// Composer 面板：列出 require/require-dev（對照 composer.lock 的實裝版本），
// install / update / dump-autoload / require 一鍵送進終端機。
import { promptDialog } from "./dialog";
import { invoke } from "@tauri-apps/api/core";
import { runInTerminal } from "./terminal";

import type { Editor } from "./editor";
import { toggleToolPanel } from "./toolpanel";

interface ComposerJson {
  require?: Record<string, string>;
  "require-dev"?: Record<string, string>;
}

interface ComposerLock {
  packages?: { name: string; version: string }[];
  "packages-dev"?: { name: string; version: string }[];
}

export class ComposerPanel {
  private root = "";
  private summaryEl = document.getElementById("composer-summary")!;
  private listEl = document.getElementById("composer-list")!;

  constructor(private editor: Editor) {
    document.getElementById("composer-toggle")!.addEventListener("click", () => {
      if (toggleToolPanel("composer")) void this.refresh();
    });
    document.getElementById("composer-refresh")!.addEventListener("click", () => void this.refresh());
    document.getElementById("composer-install")!.addEventListener("click", () => void this.exec("composer install"));
    document.getElementById("composer-update")!.addEventListener("click", () => void this.exec("composer update"));
    document.getElementById("composer-dump")!.addEventListener("click", () => void this.exec("composer dump-autoload"));
    document.getElementById("composer-require")!.addEventListener("click", async () => {
      const pkg = await promptDialog("套件名稱（加 --dev 裝進 require-dev）");
      if (pkg) void this.exec(`composer require ${pkg}`);
    });
    // composer.json / composer.lock 存檔後刷新
    editor.addSavedListener((path) => {
      if (path.endsWith("composer.json") && document.body.classList.contains("tool-composer")) {
        void this.refresh();
      }
    });
  }

  setRoot(root: string): void {
    this.root = root;
  }

  /** 指令打進終端機執行（跟 Run Configurations 同一條路）。 */
  private async exec(cmd: string): Promise<void> {
    if (!this.root) return;
    try {
      await runInTerminal(cmd);
      this.summaryEl.textContent = `已送出：${cmd}（結果見終端機）`;
    } catch (e) {
      this.summaryEl.textContent = `失敗：${e}`;
    }
  }

  private async refresh(): Promise<void> {
    if (!this.root) {
      this.summaryEl.textContent = "先開啟資料夾";
      return;
    }
    let json: ComposerJson;
    try {
      json = JSON.parse(await invoke<string>("read_file", { path: `${this.root}/composer.json` }));
    } catch {
      this.summaryEl.textContent = "專案沒有 composer.json";
      this.listEl.replaceChildren();
      return;
    }
    const locked = new Map<string, string>();
    try {
      const lock = JSON.parse(
        await invoke<string>("read_file", { path: `${this.root}/composer.lock` })
      ) as ComposerLock;
      for (const p of [...(lock.packages ?? []), ...(lock["packages-dev"] ?? [])]) {
        locked.set(p.name, p.version);
      }
    } catch {
      /* 還沒 install，沒有 lock */
    }

    this.listEl.replaceChildren();
    const sections: [string, Record<string, string> | undefined][] = [
      ["require", json.require],
      ["require-dev", json["require-dev"]],
    ];
    let count = 0;
    for (const [label, deps] of sections) {
      const entries = Object.entries(deps ?? {}).filter(([name]) => name.includes("/"));
      if (entries.length === 0) continue;
      const head = document.createElement("div");
      head.className = "todo-file";
      head.textContent = label;
      this.listEl.append(head);
      for (const [name, constraint] of entries) {
        count++;
        const row = document.createElement("div");
        row.className = "todo-row";
        const text = document.createElement("span");
        text.className = "todo-text";
        text.textContent = name;
        text.title = `約束 ${constraint}`;
        const ver = document.createElement("span");
        ver.className = "todo-line";
        ver.textContent = locked.get(name) ?? constraint;
        row.append(text, ver);
        row.addEventListener("click", () => {
          const path = `${this.root}/composer.json`;
          void this.editor.open(path);
        });
        this.listEl.append(row);
      }
    }
    this.summaryEl.textContent = count
      ? `${count} 個套件${locked.size ? "" : "（尚未 install，顯示版本約束）"}`
      : "composer.json 沒有相依套件";
  }
}
