// 快捷鍵自訂：集中 registry + localStorage overrides。
// 全域監聽改用 matches(id, e) 即時生效；CodeMirror keymap 以 cmKey(id) 建構，
// 改動後「新開的分頁」才會套用（既有分頁維持舊鍵，重開即生效）。
// combo 序列化格式："Mod+Shift+KeyP"、"Alt+F12"、"F6"（code 用 KeyboardEvent.code）。

export interface ActionDef {
  id: string;
  label: string;
  section: string;
  def: string;
  /** editor scope 的改動要重開分頁才生效（CM keymap 建在分頁建立時） */
  scope: "global" | "editor";
}

export const ACTIONS: ActionDef[] = [
  { id: "nav.back", label: "回上一個位置", section: "導航", def: "Mod+Alt+ArrowLeft", scope: "global" },
  { id: "nav.forward", label: "到下一個位置", section: "導航", def: "Mod+Alt+ArrowRight", scope: "global" },
  { id: "view.mdPreview", label: "Markdown 預覽", section: "導航", def: "Mod+Shift+KeyV", scope: "global" },
  { id: "quickopen.files", label: "快速開檔", section: "導航", def: "Mod+KeyP", scope: "global" },
  { id: "quickopen.recent", label: "最近開啟的檔案", section: "導航", def: "Mod+KeyE", scope: "global" },
  { id: "quickopen.symbols", label: "跳到符號", section: "導航", def: "Mod+Shift+KeyO", scope: "global" },
  { id: "palette", label: "Command Palette", section: "導航", def: "Mod+Shift+KeyP", scope: "global" },
  { id: "search.text", label: "全文搜尋", section: "導航", def: "Mod+Shift+KeyF", scope: "global" },
  { id: "search.replace", label: "全專案取代", section: "導航", def: "Mod+Shift+KeyR", scope: "global" },
  { id: "structure", label: "檔案結構面板", section: "導航", def: "Mod+F12", scope: "global" },
  { id: "nav.typeHierarchy", label: "型別階層", section: "導航", def: "Mod+Shift+KeyH", scope: "global" },
  { id: "nav.callHierarchy", label: "呼叫階層", section: "導航", def: "Mod+Alt+KeyH", scope: "global" },
  { id: "view.quickDoc", label: "Quick Documentation", section: "導航", def: "F1", scope: "global" },
  { id: "help", label: "快捷鍵一覽", section: "導航", def: "Mod+Slash", scope: "global" },
  { id: "scratch", label: "新增 Scratch 檔案", section: "檔案", def: "Mod+Shift+KeyN", scope: "global" },
  { id: "editor.save", label: "存檔", section: "編輯", def: "Mod+KeyS", scope: "editor" },
  { id: "editor.gotoLine", label: "跳到行", section: "編輯", def: "Mod+KeyL", scope: "editor" },
  { id: "editor.split", label: "分割編輯器", section: "編輯", def: "Mod+Backslash", scope: "editor" },
  { id: "editor.bookmark", label: "加書籤", section: "編輯", def: "F3", scope: "editor" },
  { id: "generate", label: "Generate（constructor/getter…）", section: "編輯", def: "Mod+KeyN", scope: "global" },
  { id: "php.optimizeImports", label: "Optimize Imports", section: "編輯", def: "Mod+Alt+KeyO", scope: "editor" },
  { id: "php.surround", label: "Surround With", section: "編輯", def: "Mod+Alt+KeyT", scope: "editor" },
  { id: "view.zen", label: "Zen Mode（只留編輯器）", section: "導航", def: "Mod+Alt+KeyZ", scope: "global" },
  { id: "ai.trigger", label: "AI 補全手動觸發", section: "編輯", def: "Alt+Backslash", scope: "editor" },
  { id: "lsp.goto", label: "跳到定義", section: "LSP", def: "F12", scope: "editor" },
  { id: "lsp.peek", label: "Peek Definition", section: "LSP", def: "Alt+F12", scope: "editor" },
  { id: "lsp.rename", label: "Rename", section: "LSP", def: "F2", scope: "editor" },
  { id: "lsp.usages", label: "Find Usages", section: "LSP", def: "Shift+F12", scope: "editor" },
  { id: "lsp.format", label: "Reformat Code", section: "LSP", def: "Mod+Alt+KeyL", scope: "editor" },
  { id: "lsp.quickfix", label: "Quick Fix", section: "LSP", def: "Alt+Enter", scope: "editor" },
  { id: "lsp.extractVar", label: "Extract Variable", section: "重構", def: "Mod+Alt+KeyV", scope: "editor" },
  { id: "lsp.extractMethod", label: "Extract Method", section: "重構", def: "Mod+Alt+KeyM", scope: "editor" },
  { id: "lsp.inlineVar", label: "Inline Variable", section: "重構", def: "Mod+Alt+KeyN", scope: "editor" },
  { id: "refactor.moveClass", label: "Move Class", section: "重構", def: "F6", scope: "global" },
  { id: "refactor.changeSig", label: "Change Signature", section: "重構", def: "Mod+F6", scope: "global" },
];

const byId = new Map(ACTIONS.map((a) => [a.id, a]));
const STORE_KEY = "keybindings";

function loadOverrides(): Record<string, string> {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY) ?? "{}");
  } catch {
    return {};
  }
}
let overrides = loadOverrides();

export function bindingOf(id: string): string {
  return overrides[id] ?? byId.get(id)?.def ?? "";
}

export function isOverridden(id: string): boolean {
  return id in overrides;
}

/** combo 為 null 表示還原預設。 */
export function setBinding(id: string, combo: string | null): void {
  if (combo === null) delete overrides[id];
  else overrides[id] = combo;
  localStorage.setItem(STORE_KEY, JSON.stringify(overrides));
}

export function resetAllBindings(): void {
  overrides = {};
  localStorage.removeItem(STORE_KEY);
}

interface Combo {
  mod: boolean;
  shift: boolean;
  alt: boolean;
  code: string;
}

function parseCombo(s: string): Combo {
  const parts = s.split("+");
  return {
    mod: parts.includes("Mod"),
    shift: parts.includes("Shift"),
    alt: parts.includes("Alt"),
    code: parts[parts.length - 1] ?? "",
  };
}

/** 全域 keydown 監聽用：目前綁定是否等於這個按鍵事件（修飾鍵嚴格比對）。 */
export function matches(id: string, e: KeyboardEvent): boolean {
  const c = parseCombo(bindingOf(id));
  return (
    c.code === e.code &&
    c.mod === (e.metaKey || e.ctrlKey) &&
    c.shift === e.shiftKey &&
    c.alt === e.altKey
  );
}

/** 擷取按鍵事件成 combo；純修飾鍵或不合法（無修飾鍵且非 F 鍵）回 null。 */
export function comboFromEvent(e: KeyboardEvent): string | null {
  if (["Meta", "Control", "Shift", "Alt"].includes(e.key)) return null;
  const mod = e.metaKey || e.ctrlKey;
  const fnKey = /^F\d+$/.test(e.code);
  if (!mod && !e.altKey && !fnKey) return null; // 避免綁到一般打字鍵
  const parts: string[] = [];
  if (mod) parts.push("Mod");
  if (e.shiftKey) parts.push("Shift");
  if (e.altKey) parts.push("Alt");
  parts.push(e.code);
  return parts.join("+");
}

/** 同 combo 已被其他動作使用時回傳該動作。 */
export function findConflict(combo: string, exceptId: string): ActionDef | null {
  for (const a of ACTIONS) {
    if (a.id !== exceptId && bindingOf(a.id) === combo) return a;
  }
  return null;
}

// ── 顯示與 CodeMirror keymap 轉換 ─────────────────────
const CODE_NAMES: Record<string, string> = {
  Backslash: "\\", Slash: "/", Period: ".", Comma: ",", Semicolon: ";",
  Quote: "'", BracketLeft: "[", BracketRight: "]", Minus: "-", Equal: "=",
  Backquote: "`", Enter: "Enter", Tab: "Tab", Space: "Space",
  ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓",
};

function keyNameOf(code: string): string {
  if (code.startsWith("Key")) return code.slice(3);
  if (code.startsWith("Digit")) return code.slice(5);
  return CODE_NAMES[code] ?? code;
}

/** 人看的格式：⌘⇧P、⌥F12。 */
export function display(id: string): string {
  const c = parseCombo(bindingOf(id));
  return (c.mod ? "⌘" : "") + (c.shift ? "⇧" : "") + (c.alt ? "⌥" : "") + keyNameOf(c.code);
}

/** CodeMirror keymap 的 key 字串：Mod-Alt-l、Shift-F12、Alt-\。 */
export function cmKey(id: string): string {
  const c = parseCombo(bindingOf(id));
  const name = keyNameOf(c.code);
  const key = /^[A-Z]$/.test(name) ? name.toLowerCase() : name;
  const parts: string[] = [];
  if (c.mod) parts.push("Mod");
  if (c.shift) parts.push("Shift");
  if (c.alt) parts.push("Alt");
  parts.push(key);
  return parts.join("-");
}
