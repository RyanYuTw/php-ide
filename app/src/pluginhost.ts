// 外掛 runtime：啟動時載入已啟用外掛（blob URL 動態 import ES module），
// 呼叫其 activate(api)。API 面最小可用集：Command Palette 指令、Live Template、
// toast、送指令進終端機、存檔事件。停用/移除時撤下指令與模板（其餘副作用
// 需 reload 才完全清除）。
//
// 信任模型：外掛程式碼與 app 前端同權限執行（同 VS Code extension），
// 安裝遠端外掛前 UI 會先確認。
import { invoke } from "@tauri-apps/api/core";

import { addRuntimeTemplate, removeRuntimeTemplates } from "./livetemplates";
import { runInTerminal } from "./terminal";
import { toastError, toastInfo } from "./toast";

export interface PluginApi {
  /** 註冊 Command Palette 指令 */
  addCommand(label: string, run: () => void): void;
  /** 追加 PHP Live Template（snippet 語法，${} 欄位） */
  addTemplate(abbr: string, detail: string, template: string): void;
  toast(message: string): void;
  toastError(message: string): void;
  /** 把指令打進作用中的終端機分頁執行 */
  runInTerminal(cmd: string): Promise<void>;
  /** 檔案存檔後回呼（絕對路徑） */
  onFileSaved(fn: (path: string) => void): void;
}

interface PluginCommand {
  pluginId: string;
  label: string;
  run: () => void;
}

interface SavedHook {
  pluginId: string;
  fn: (path: string) => void;
}

const commands: PluginCommand[] = [];
const savedHooks: SavedHook[] = [];
const loaded = new Set<string>();

/** Command Palette 用：外掛註冊的指令清單。 */
export function pluginCommands(): { label: string; run: () => void }[] {
  return commands.map((c) => ({ label: `${c.label}`, run: c.run }));
}

/** main.ts 把 editor.addSavedListener 接到這裡。 */
export function notifyFileSaved(path: string): void {
  for (const h of savedHooks) {
    try {
      h.fn(path);
    } catch (e) {
      console.error(`外掛 ${h.pluginId} 的存檔回呼失敗`, e);
    }
  }
}

export function isLoaded(id: string): boolean {
  return loaded.has(id);
}

function makeApi(pluginId: string): PluginApi {
  return {
    addCommand: (label, run) => commands.push({ pluginId, label, run }),
    addTemplate: (abbr, detail, template) => addRuntimeTemplate(pluginId, abbr, detail, template),
    toast: toastInfo,
    toastError,
    runInTerminal,
    onFileSaved: (fn) => savedHooks.push({ pluginId, fn }),
  };
}

/** 載入並執行單一外掛（安裝/啟用當下即生效）。 */
export async function activatePlugin(id: string): Promise<void> {
  if (loaded.has(id)) return;
  const code = await invoke<string>("plugin_code", { id });
  const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
  try {
    const mod = await import(/* @vite-ignore */ url);
    if (typeof mod.activate !== "function") {
      throw new Error("main.js 沒有 export activate(api)");
    }
    mod.activate(makeApi(id));
    loaded.add(id);
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** 停用/移除：撤下此外掛的指令與模板（無法還原的副作用要 reload 清）。 */
export function deactivatePlugin(id: string): void {
  for (let i = commands.length - 1; i >= 0; i--) {
    if (commands[i]!.pluginId === id) commands.splice(i, 1);
  }
  for (let i = savedHooks.length - 1; i >= 0; i--) {
    if (savedHooks[i]!.pluginId === id) savedHooks.splice(i, 1);
  }
  removeRuntimeTemplates(id);
  loaded.delete(id);
}

/** app 啟動時載入全部已啟用外掛；單一外掛失敗不擋其他。 */
export async function loadEnabledPlugins(): Promise<void> {
  let list: { id: string; enabled: boolean }[] = [];
  try {
    list = await invoke<{ id: string; enabled: boolean }[]>("plugin_installed");
  } catch {
    return; // 讀不到狀態就當沒有外掛
  }
  for (const p of list) {
    if (!p.enabled) continue;
    try {
      await activatePlugin(p.id);
    } catch (e) {
      toastError(`外掛「${p.id}」載入失敗：${e instanceof Error ? e.message : e}`);
    }
  }
}
