// Run Configurations：自訂指令（php artisan serve 等）一鍵送進終端機執行。
// 設定以 localStorage 依專案 root 持久化。
import { alertDialog, confirmDialog, promptDialog } from "./dialog";
import { runInTerminal } from "./terminal";

interface RunConfig {
  name: string;
  cmd: string;
}

export class RunConfigBar {
  private root = "";
  private configs: RunConfig[] = [];
  private select = document.getElementById("run-select") as HTMLSelectElement;

  constructor() {
    document.getElementById("run-exec")!.addEventListener("click", () => void this.run());
    document.getElementById("run-add")!.addEventListener("click", () => void this.add());
    document.getElementById("run-del")!.addEventListener("click", () => void this.del());
  }

  setRoot(root: string): void {
    this.root = root;
    try {
      this.configs = JSON.parse(localStorage.getItem(this.key) ?? "[]") as RunConfig[];
    } catch {
      this.configs = [];
    }
    this.render();
  }

  private get key(): string {
    return `runconfigs:${this.root}`;
  }

  private persist(): void {
    if (this.root) localStorage.setItem(this.key, JSON.stringify(this.configs));
  }

  private render(): void {
    this.select.replaceChildren(
      ...this.configs.map((c, i) => {
        const opt = document.createElement("option");
        opt.value = String(i);
        opt.textContent = c.name;
        opt.title = c.cmd;
        return opt;
      }),
    );
    if (!this.configs.length) {
      const opt = document.createElement("option");
      opt.value = "";
      opt.textContent = "（無執行設定）";
      this.select.append(opt);
    }
  }

  private current(): RunConfig | null {
    return this.configs[Number(this.select.value)] ?? null;
  }

  /** 把指令當輸入打進終端機 shell（結尾送 Enter）。 */
  private async run(): Promise<void> {
    if (!this.root) {
      void alertDialog("先開啟資料夾");
      return;
    }
    const cfg = this.current();
    if (!cfg) return;
    try {
      await runInTerminal(cfg.cmd);
    } catch (e) {
      void alertDialog(`執行失敗：${e}`);
    }
  }

  private async add(): Promise<void> {
    if (!this.root) {
      void alertDialog("先開啟資料夾");
      return;
    }
    const name = await promptDialog("設定名稱");
    if (!name) return;
    const cmd = await promptDialog("指令", "php artisan serve");
    if (!cmd) return;
    this.configs.push({ name, cmd });
    this.persist();
    this.render();
    this.select.value = String(this.configs.length - 1);
  }

  private async del(): Promise<void> {
    const idx = Number(this.select.value);
    const cfg = this.configs[idx];
    if (!cfg || !(await confirmDialog(`刪除執行設定「${cfg.name}」？`, { ok: "刪除" }))) return;
    this.configs.splice(idx, 1);
    this.persist();
    this.render();
  }
}
