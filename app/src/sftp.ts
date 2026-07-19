// SFTP 部署：設定存 localStorage `sftp:<root>`（不含密碼——認證走系統 ssh 的
// ~/.ssh/config、ssh-agent、identity file，比照 DB SSH 隧道的安全決策）。
// 存檔自動上傳、檔案樹右鍵手動上傳/下載；傳輸統一排隊，
// 避免多個 sftp 同時搶建 ControlMaster 連線。
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";

import { confirmDialog, promptDialog } from "./dialog";
import { toastError, toastInfo } from "./toast";

interface SftpConfig {
  host: string;
  port: number;
  user: string;
  identity: string;
  remoteRoot: string;
  uploadOnSave: boolean;
}

interface RemoteEntry {
  name: string;
  is_dir: boolean;
  size: number;
}

export class Sftp {
  private root = "";
  private cfg: SftpConfig | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  /** 遠端瀏覽下載覆蓋本地後通知（main.ts 接上分頁重載）。 */
  onLocalChanged?: (local: string) => void;

  setRoot(root: string): void {
    this.root = root;
    try {
      this.cfg = JSON.parse(localStorage.getItem(this.key()) ?? "null") as SftpConfig | null;
    } catch {
      this.cfg = null;
    }
  }

  private key(): string {
    return `sftp:${this.root}`;
  }

  get configured(): boolean {
    return !!(this.cfg?.host && this.cfg.user && this.cfg.remoteRoot);
  }

  /** 專案內路徑 → 遠端路徑；專案外（scratch 檔等）回 null。 */
  remotePath(local: string): string | null {
    if (!this.cfg?.remoteRoot) return null;
    const base = this.cfg.remoteRoot.replace(/\/+$/, "");
    if (local === this.root) return base; // 根目錄整包上傳
    if (!local.startsWith(`${this.root}/`)) return null;
    return `${base}/${local.slice(this.root.length + 1)}`;
  }

  private conn(c: SftpConfig): { host: string; port: number; user: string; identity: string } {
    return { host: c.host, port: c.port, user: c.user, identity: c.identity };
  }

  /** 傳輸序列化：前一件做完（無論成敗）才做下一件。 */
  private enqueue<T>(job: () => Promise<T>): Promise<T> {
    const run = this.queue.then(job, job);
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** 上傳檔案或目錄（目錄由 Rust 端展開）。回傳是否成功。 */
  upload(paths: string[]): Promise<boolean> {
    if (!this.configured) {
      toastError("尚未設定 SFTP（Command Palette → SFTP 部署設定）");
      return Promise.resolve(false);
    }
    const items: { local: string; remote: string }[] = [];
    for (const p of paths) {
      const remote = this.remotePath(p);
      if (!remote) {
        toastError(`不在專案底下，無法對應遠端路徑：${p}`);
        continue;
      }
      items.push({ local: p, remote });
    }
    if (items.length === 0) return Promise.resolve(false);
    const cfg = this.cfg!;
    return this.enqueue(async () => {
      try {
        const n = await invoke<number>("sftp_upload", { ...this.conn(cfg), items });
        const what = n === 1 ? items[0]!.local.split("/").pop() : `${n} 個檔案`;
        toastInfo(`SFTP 已上傳 ${what}`);
        return true;
      } catch (e) {
        toastError(`SFTP 上傳失敗：${e}`);
        return false;
      }
    });
  }

  /** 從遠端下載對應檔案覆蓋本地。回傳是否成功（呼叫端負責 reload 分頁）。 */
  download(local: string): Promise<boolean> {
    const remote = this.remotePath(local);
    if (!this.configured || !remote) {
      toastError("尚未設定 SFTP 或檔案不在專案底下");
      return Promise.resolve(false);
    }
    const cfg = this.cfg!;
    return this.enqueue(async () => {
      try {
        await invoke("sftp_download", { ...this.conn(cfg), remote, local });
        toastInfo(`SFTP 已下載 ${local.split("/").pop()}`);
        return true;
      } catch (e) {
        toastError(`SFTP 下載失敗：${e}`);
        return false;
      }
    });
  }

  /** 遠端路徑 → 本地路徑（遠端根目錄底下才對應得到；否則落到專案根下同名）。 */
  private localForRemote(remote: string): string {
    const base = this.cfg?.remoteRoot.replace(/\/+$/, "") ?? "";
    if (remote === base) return this.root;
    if (remote.startsWith(`${base}/`)) return `${this.root}/${remote.slice(base.length + 1)}`;
    return `${this.root}/${remote.split("/").pop()}`;
  }

  /** 遠端目錄瀏覽器 overlay：進出目錄、下載檔案、上傳檔案、新建目錄。 */
  openBrowser(): void {
    if (!this.configured) {
      toastError("尚未設定 SFTP（Command Palette → SFTP 部署設定）");
      return;
    }
    const cfg = this.cfg!;
    const base = cfg.remoteRoot.replace(/\/+$/, "");
    let cwd = base;

    const overlay = document.createElement("div");
    overlay.id = "sftp-browser";
    overlay.className = "sftp-browser-overlay";
    const box = document.createElement("div");
    box.className = "sftp-browser-box";
    const header = document.createElement("div");
    header.className = "sftp-browser-header";
    const pathEl = document.createElement("span");
    pathEl.className = "sftp-browser-path";
    const spacer = document.createElement("span");
    spacer.style.flex = "1";
    const mkBtn = (label: string, title: string, fn: () => void) => {
      const b = document.createElement("button");
      b.className = "sftp-browser-btn";
      b.textContent = label;
      b.title = title;
      b.addEventListener("click", fn);
      return b;
    };
    const list = document.createElement("div");
    list.className = "sftp-browser-list";

    const close = () => overlay.remove();
    const load = async (dir: string) => {
      cwd = dir;
      pathEl.textContent = dir;
      list.replaceChildren();
      list.append(this.browserNote("讀取中…"));
      let entries: RemoteEntry[] = [];
      try {
        entries = await invoke<RemoteEntry[]>("sftp_list", { ...this.conn(cfg), dir });
      } catch (e) {
        list.replaceChildren(this.browserNote(`讀取失敗：${e}`));
        return;
      }
      list.replaceChildren();
      // 上層目錄（不超過遠端根）
      if (dir !== base && dir !== "/") {
        const up = this.browserRow("📁 ..", true);
        up.addEventListener("click", () => void load(dir.slice(0, dir.lastIndexOf("/")) || "/"));
        list.append(up);
      }
      if (entries.length === 0) list.append(this.browserNote("（空目錄）"));
      for (const e of entries) {
        const row = this.browserRow(`${e.is_dir ? "📁" : "📄"} ${e.name}`, e.is_dir);
        const remote = `${dir}/${e.name}`;
        if (e.is_dir) {
          row.addEventListener("click", () => void load(remote));
        } else {
          const size = document.createElement("span");
          size.className = "sftp-browser-size";
          size.textContent = `${e.size}`;
          row.append(size);
          row.addEventListener("click", () => void this.browserDownload(cfg, remote));
        }
        list.append(row);
      }
    };

    header.append(
      pathEl,
      spacer,
      mkBtn("↻", "重新整理", () => void load(cwd)),
      mkBtn("＋目錄", "在此新建目錄", () => void this.browserMkdir(cfg, cwd, () => void load(cwd))),
      mkBtn("⬆ 上傳", "上傳本地檔案到此目錄", () => void this.browserUpload(cfg, cwd, () => void load(cwd))),
      mkBtn("✕", "關閉", close),
    );
    box.append(header, list);
    overlay.append(box);
    overlay.addEventListener("mousedown", (e) => {
      if (e.target === overlay) close();
    });
    document.addEventListener("keydown", function esc(e) {
      if (e.key === "Escape") { close(); document.removeEventListener("keydown", esc); }
    });
    document.body.append(overlay);
    void load(base);
  }

  private browserNote(text: string): HTMLElement {
    const el = document.createElement("div");
    el.className = "sftp-browser-note";
    el.textContent = text;
    return el;
  }

  private browserRow(label: string, isDir: boolean): HTMLElement {
    const row = document.createElement("div");
    row.className = "sftp-browser-row" + (isDir ? " dir" : "");
    const name = document.createElement("span");
    name.className = "sftp-browser-name";
    name.textContent = label;
    row.append(name);
    return row;
  }

  private async browserDownload(cfg: SftpConfig, remote: string): Promise<void> {
    const local = this.localForRemote(remote);
    if (!(await confirmDialog(`下載 ${remote} → ${local}（覆蓋本地）？`, { ok: "下載" }))) return;
    await this.enqueue(async () => {
      try {
        await invoke("sftp_download", { ...this.conn(cfg), remote, local });
        toastInfo(`已下載 ${remote.split("/").pop()}`);
        this.onLocalChanged?.(local);
      } catch (e) {
        toastError(`下載失敗：${e}`);
      }
    });
  }

  private async browserUpload(cfg: SftpConfig, dir: string, done: () => void): Promise<void> {
    const file = await openDialog({ directory: false, title: "選擇要上傳的本地檔案" });
    if (typeof file !== "string") return;
    const remote = `${dir}/${file.split("/").pop()}`;
    await this.enqueue(async () => {
      try {
        await invoke("sftp_upload", { ...this.conn(cfg), items: [{ local: file, remote }] });
        toastInfo(`已上傳 ${file.split("/").pop()}`);
        done();
      } catch (e) {
        toastError(`上傳失敗：${e}`);
      }
    });
  }

  private async browserMkdir(cfg: SftpConfig, dir: string, done: () => void): Promise<void> {
    const name = await promptDialog("新目錄名稱");
    if (!name) return;
    await this.enqueue(async () => {
      try {
        await invoke("sftp_mkdir", { ...this.conn(cfg), dir: `${dir}/${name}` });
        toastInfo(`已建立 ${name}`);
        done();
      } catch (e) {
        toastError(`建立目錄失敗：${e}`);
      }
    });
  }

  /** 編輯器存檔 hook：開了自動上傳才動作；專案外檔案靜默略過。 */
  onSaved(path: string): void {
    if (!this.configured || !this.cfg!.uploadOnSave) return;
    if (!this.remotePath(path)) return;
    void this.upload([path]);
  }

  /** 設定對話框（比照 newclass.ts 的自訂 dialog 模式）。 */
  openSettings(): void {
    if (!this.root) {
      toastError("請先開啟專案資料夾");
      return;
    }
    const overlay = document.createElement("div");
    overlay.className = "dialog-overlay";
    const box = document.createElement("div");
    box.className = "dialog-box";

    const msg = document.createElement("div");
    msg.className = "dialog-msg";
    msg.textContent = "SFTP 部署設定";
    const hint = document.createElement("div");
    hint.className = "dialog-sub";
    hint.textContent = "認證走系統 ssh（~/.ssh/config、ssh-agent、金鑰），不支援密碼欄位。";

    const field = (placeholder: string, value: string): HTMLInputElement => {
      const el = document.createElement("input");
      el.className = "dialog-input";
      el.placeholder = placeholder;
      el.spellcheck = false;
      el.value = value;
      return el;
    };
    const host = field("主機（清空 = 停用 SFTP）", this.cfg?.host ?? "");
    const port = field("埠（預設 22）", this.cfg?.port && this.cfg.port !== 22 ? String(this.cfg.port) : "");
    const user = field("使用者", this.cfg?.user ?? "");
    const identity = field("私鑰路徑（留空用 ssh config / agent）", this.cfg?.identity ?? "");
    const remoteRoot = field("遠端根目錄（如 /var/www/app）", this.cfg?.remoteRoot ?? "");

    const autoLabel = document.createElement("label");
    autoLabel.className = "dialog-check";
    const auto = document.createElement("input");
    auto.type = "checkbox";
    auto.checked = this.cfg?.uploadOnSave ?? false;
    autoLabel.append(auto, document.createTextNode("存檔後自動上傳"));

    const row = document.createElement("div");
    row.className = "dialog-buttons";
    const test = document.createElement("button");
    test.className = "dialog-btn";
    test.textContent = "測試連線";
    const cancel = document.createElement("button");
    cancel.className = "dialog-btn";
    cancel.textContent = "取消";
    const ok = document.createElement("button");
    ok.className = "dialog-btn dialog-btn-primary";
    ok.textContent = "儲存";
    row.append(test, cancel, ok);
    box.append(msg, hint, host, port, user, identity, remoteRoot, autoLabel, row);
    overlay.append(box);

    const finish = () => {
      document.removeEventListener("keydown", trap, true);
      overlay.remove();
    };
    // 對話框開啟期間攔住外部 keydown（比照 dialog.ts）
    const trap = (e: KeyboardEvent) => {
      if (!overlay.contains(e.target as Node)) e.stopPropagation();
    };
    document.addEventListener("keydown", trap, true);

    const readForm = (): SftpConfig => ({
      host: host.value.trim(),
      port: Number.parseInt(port.value, 10) || 22,
      user: user.value.trim(),
      identity: identity.value.trim(),
      remoteRoot: remoteRoot.value.trim(),
      uploadOnSave: auto.checked,
    });

    test.addEventListener("click", async () => {
      const c = readForm();
      if (!c.host || !c.user) {
        toastError("請先填主機與使用者");
        return;
      }
      test.disabled = true;
      test.textContent = "測試中…";
      try {
        const pwd = await invoke<string>("sftp_test", this.conn(c));
        toastInfo(`連線成功（${pwd || "已連上"}）`);
      } catch (e) {
        toastError(`連線失敗：${e}`);
      } finally {
        test.disabled = false;
        test.textContent = "測試連線";
      }
    });
    const save = () => {
      this.cfg = readForm();
      localStorage.setItem(this.key(), JSON.stringify(this.cfg));
      toastInfo(this.configured ? "SFTP 設定已儲存" : "SFTP 已停用（設定不完整）");
      finish();
    };
    cancel.addEventListener("click", finish);
    ok.addEventListener("click", save);
    overlay.addEventListener("mousedown", (e) => {
      if (e.target === overlay) finish();
    });
    box.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.target as HTMLElement).tagName !== "BUTTON") {
        e.preventDefault();
        save();
      } else if (e.key === "Escape") {
        e.preventDefault();
        finish();
      }
    });
    document.body.append(overlay);
    setTimeout(() => host.focus());
  }
}
