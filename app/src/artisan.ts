// Laravel Artisan 快捷選單：專案根有 artisan 檔時 run-bar 顯示按鈕，
// 常用指令一鍵送進終端機；make:* 先問名稱。
import { invoke } from "@tauri-apps/api/core";

import { showContextMenu, type CtxItem } from "./contextmenu";
import { promptDialog } from "./dialog";
import { runInTerminal } from "./terminal";
import { toastError } from "./toast";

const COMMANDS: [string, string][] = [
  ["serve（開發伺服器）", "php artisan serve"],
  ["route:list", "php artisan route:list"],
  ["migrate", "php artisan migrate"],
  ["migrate:fresh --seed", "php artisan migrate:fresh --seed"],
  ["db:seed", "php artisan db:seed"],
  ["cache:clear", "php artisan cache:clear"],
  ["config:clear", "php artisan config:clear"],
  ["optimize:clear", "php artisan optimize:clear"],
  ["queue:work", "php artisan queue:work"],
  ["tinker", "php artisan tinker"],
];

const MAKE_KINDS = ["model", "controller", "migration", "seeder", "request", "middleware", "command"];

export class ArtisanMenu {
  private btn = document.getElementById("artisan-menu") as HTMLButtonElement;

  constructor() {
    this.btn.addEventListener("click", () => this.open());
  }

  /** 開資料夾時檢查根目錄有沒有 artisan，決定按鈕顯示。 */
  async setRoot(root: string): Promise<void> {
    try {
      const entries = await invoke<{ name: string; is_dir: boolean }[]>("list_dir", { path: root });
      this.btn.style.display = entries.some((e) => e.name === "artisan" && !e.is_dir) ? "" : "none";
    } catch {
      this.btn.style.display = "none";
    }
  }

  private open(): void {
    const rect = this.btn.getBoundingClientRect();
    const items: CtxItem[] = [
      ...COMMANDS.map(([label, cmd]) => ({ label, run: () => void this.exec(cmd) })),
      { separator: true as const },
      ...MAKE_KINDS.map((kind) => ({
        label: `make:${kind}…`,
        run: async () => {
          const name = await promptDialog(`make:${kind} 名稱`);
          if (!name) return;
          // 指令會直接打進 shell，名稱限制在安全字元內（類名/路徑）
          if (!/^[\w\\/.-]+$/.test(name)) {
            toastError(`名稱含不允許的字元：「${name}」`);
            return;
          }
          void this.exec(`php artisan make:${kind} ${name}`);
        },
      })),
    ];
    showContextMenu(rect.left, rect.bottom + 4, items);
  }

  private async exec(cmd: string): Promise<void> {
    try {
      await runInTerminal(cmd);
    } catch (e) {
      toastError(`執行失敗：${e}`);
    }
  }
}
