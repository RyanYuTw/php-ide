// File Watchers：存檔時依 glob 比對，符合就把外部指令送進終端機執行
// （例如存 .scss 自動 compile）。設定存 localStorage `fileWatchers:<root>`。
// 認證/路徑一律走終端機的既有 shell，指令由使用者自行填寫。
import { runInTerminal } from "./terminal";
import { toastError, toastInfo } from "./toast";

interface Watcher {
  name: string;
  glob: string; // 例如 *.scss、resources/**/*.js
  command: string; // 可用巨集：$FilePath$ $FileName$ $FileNameWithoutExtension$ $FileDir$ $FileExt$ $ProjectFileDir$
  enabled: boolean;
}

export class FileWatchers {
  private root = "";
  private watchers: Watcher[] = [];

  setRoot(root: string): void {
    this.root = root;
    try {
      this.watchers = JSON.parse(localStorage.getItem(this.key()) ?? "[]");
    } catch {
      this.watchers = [];
    }
  }

  private key(): string {
    return `fileWatchers:${this.root}`;
  }

  private save(): void {
    localStorage.setItem(this.key(), JSON.stringify(this.watchers));
  }

  /** 存檔事件：跑所有符合且啟用的 watcher。 */
  onSaved(path: string): void {
    if (!this.root || !path.startsWith(`${this.root}/`)) return;
    const rel = path.slice(this.root.length + 1);
    for (const w of this.watchers) {
      if (!w.enabled || !w.command.trim()) continue;
      if (!matchGlob(w.glob.trim(), rel)) continue;
      const cmd = this.expand(w.command, path);
      toastInfo(`File Watcher「${w.name || w.glob}」執行`);
      runInTerminal(cmd);
    }
  }

  private expand(command: string, path: string): string {
    const name = path.split("/").pop() ?? "";
    const dir = path.slice(0, path.length - name.length - 1);
    const dot = name.lastIndexOf(".");
    const ext = dot > 0 ? name.slice(dot + 1) : "";
    const base = dot > 0 ? name.slice(0, dot) : name;
    return command
      .replaceAll("$FilePath$", path)
      .replaceAll("$FileName$", name)
      .replaceAll("$FileNameWithoutExtension$", base)
      .replaceAll("$FileDir$", dir)
      .replaceAll("$FileExt$", ext)
      .replaceAll("$ProjectFileDir$", this.root);
  }

  // ── 設定對話框 ─────────────────────────────────────
  openSettings(): void {
    if (!this.root) {
      toastError("尚未開啟專案");
      return;
    }
    const overlay = document.createElement("div");
    overlay.className = "dialog-overlay";
    const box = document.createElement("div");
    box.className = "dialog-box fw-box";
    const msg = document.createElement("div");
    msg.className = "dialog-msg";
    msg.textContent = "File Watchers（存檔自動跑外部指令）";
    const hint = document.createElement("div");
    hint.className = "dialog-sub";
    hint.textContent =
      "巨集：$FilePath$ $FileName$ $FileNameWithoutExtension$ $FileDir$ $FileExt$ $ProjectFileDir$";
    const list = document.createElement("div");
    list.className = "fw-list";

    // 編輯用暫存副本
    const draft: Watcher[] = this.watchers.map((w) => ({ ...w }));

    const render = () => {
      list.replaceChildren();
      draft.forEach((w, i) => {
        const row = document.createElement("div");
        row.className = "fw-row";
        const on = document.createElement("input");
        on.type = "checkbox";
        on.checked = w.enabled;
        on.title = "啟用";
        on.addEventListener("change", () => (w.enabled = on.checked));
        const name = mkInput("名稱", w.name, (v) => (w.name = v));
        const glob = mkInput("glob（*.scss）", w.glob, (v) => (w.glob = v));
        const cmd = mkInput("指令（sass $FilePath$ $FileDir$/out.css）", w.command, (v) => (w.command = v));
        cmd.classList.add("fw-cmd");
        const del = document.createElement("button");
        del.className = "dialog-btn fw-del";
        del.textContent = "✕";
        del.addEventListener("click", () => {
          draft.splice(i, 1);
          render();
        });
        row.append(on, name, glob, cmd, del);
        list.append(row);
      });
      if (!draft.length) {
        const empty = document.createElement("div");
        empty.className = "quickdoc-empty";
        empty.textContent = "尚無 watcher，點「新增」建立";
        list.append(empty);
      }
    };
    render();

    const buttons = document.createElement("div");
    buttons.className = "dialog-buttons";
    const add = document.createElement("button");
    add.className = "dialog-btn";
    add.textContent = "＋ 新增";
    add.addEventListener("click", () => {
      draft.push({ name: "", glob: "*.scss", command: "", enabled: true });
      render();
    });
    const cancel = document.createElement("button");
    cancel.className = "dialog-btn";
    cancel.textContent = "取消";
    const ok = document.createElement("button");
    ok.className = "dialog-btn dialog-btn-primary";
    ok.textContent = "儲存";

    const cleanup = () => overlay.remove();
    cancel.addEventListener("click", cleanup);
    ok.addEventListener("click", () => {
      this.watchers = draft.filter((w) => w.glob.trim());
      this.save();
      cleanup();
    });
    overlay.addEventListener("mousedown", (e) => {
      if (e.target === overlay) cleanup();
    });

    buttons.append(add, cancel, ok);
    box.append(msg, hint, list, buttons);
    overlay.append(box);
    document.body.append(overlay);
  }
}

function mkInput(placeholder: string, value: string, onInput: (v: string) => void): HTMLInputElement {
  const input = document.createElement("input");
  input.className = "dialog-input fw-input";
  input.placeholder = placeholder;
  input.value = value;
  input.spellcheck = false;
  input.addEventListener("input", () => onInput(input.value));
  return input;
}

/** 簡化版 glob：支援 `*`（不跨 /）、`**`（跨層）、`?`；pattern 無 `/` 時只比對檔名。 */
export function matchGlob(pattern: string, relPath: string): boolean {
  const target = pattern.includes("/") ? relPath : relPath.split("/").pop() ?? relPath;
  const re = new RegExp(`^${globToRegExp(pattern)}$`);
  return re.test(target);
}

function globToRegExp(glob: string): string {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        out += ".*";
        i++;
        if (glob[i + 1] === "/") i++; // **/ 吃掉尾斜線
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else if (".+^${}()|[]\\".includes(c)) {
      out += `\\${c}`;
    } else {
      out += c;
    }
  }
  return out;
}
