// IDE 偏好設定：字體大小、縮排、存檔時自動格式化。純前端 localStorage 儲存
// （比照 chat.ts 既有慣例），不經 Rust／Tauri IPC。
import { openKeymapEditor } from "./keymapeditor";
export type Theme = "dark" | "light";

export interface Settings {
  fontSize: number;
  /** 編輯器字型（CSS font-family 語法）；空字串用預設等寬字型堆疊 */
  fontFamily: string;
  tabSize: number;
  insertSpaces: boolean;
  formatOnSave: boolean;
  autoSave: boolean;
  trimTrailingOnSave: boolean;
  theme: Theme;
  wordWrap: boolean;
  showWhitespace: boolean;
  inlayHints: boolean;
  minimap: boolean;
  aiComplete: boolean;
  aiCompleteModel: string;
}

const DEFAULTS: Settings = {
  fontSize: 13,
  fontFamily: "",
  tabSize: 4,
  insertSpaces: true,
  formatOnSave: false,
  autoSave: false,
  trimTrailingOnSave: false,
  theme: "dark",
  wordWrap: false,
  showWhitespace: false,
  inlayHints: true,
  minimap: true,
  // 需要 Anthropic API 認證（ANTHROPIC_API_KEY 或 ant auth login），故預設關
  aiComplete: false,
  aiCompleteModel: "claude-opus-4-8",
};
const KEY = "settings";

export function getSettings(): Settings {
  try {
    return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(KEY) ?? "{}") };
  } catch {
    return { ...DEFAULTS };
  }
}

type Listener = (s: Settings) => void;
const listeners = new Set<Listener>();

/** 訂閱設定變更（例如新分頁要用新的 tabSize 建立編輯器）。 */
export function onSettingsChange(fn: Listener): void {
  listeners.add(fn);
}

function applySettings(s: Settings): void {
  document.documentElement.style.setProperty("--editor-font-size", `${s.fontSize}px`);
  const fam = s.fontFamily.trim();
  if (fam) document.documentElement.style.setProperty("--editor-font-family", fam);
  else document.documentElement.style.removeProperty("--editor-font-family");
  // 淺色主題以 data-theme 屬性切換 :root 變數（style.css [data-theme="light"] 區塊）
  document.documentElement.dataset.theme = s.theme;
  for (const fn of listeners) fn(s);
}

function saveSettings(s: Settings): void {
  localStorage.setItem(KEY, JSON.stringify(s));
  applySettings(s);
}

/** 部分更新（字級縮放快捷鍵等外部呼叫用），走同一條 saveSettings 通知鏈。 */
export function updateSettings(partial: Partial<Settings>): void {
  saveSettings({ ...getSettings(), ...partial });
}

// 開機立即套用一次（字體大小是 CSS 變數，開分頁前套用也沒差）。
applySettings(getSettings());

// ⌘+ / ⌘− / ⌘0：即時縮放編輯器字體（8–32px，⌘0 回預設）
window.addEventListener(
  "keydown",
  (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey) return;
    const s = getSettings();
    if (e.code === "Equal") updateSettings({ fontSize: Math.min(32, s.fontSize + 1) });
    else if (e.code === "Minus") updateSettings({ fontSize: Math.max(8, s.fontSize - 1) });
    else if (e.code === "Digit0") updateSettings({ fontSize: DEFAULTS.fontSize });
    else return;
    e.preventDefault(); // 擋掉 webview 自己的頁面縮放
  },
  true,
);

export class SettingsPanel {
  private overlay = document.createElement("div");
  private toggleBtn = document.getElementById("settings-toggle")!;

  constructor() {
    this.overlay.id = "settings";
    this.overlay.innerHTML = `
      <div class="qo-box">
        <div class="git-title">設定</div>
        <label class="settings-row">
          <span>編輯器字體大小</span>
          <input type="number" id="settings-font-size" min="8" max="32" />
        </label>
        <label class="settings-row">
          <span>編輯器字型（留空用預設）</span>
          <input type="text" id="settings-font-family" placeholder="JetBrains Mono" spellcheck="false" />
        </label>
        <label class="settings-row">
          <span>縮排寬度</span>
          <input type="number" id="settings-tab-size" min="1" max="8" />
        </label>
        <label class="settings-row">
          <span>縮排用空白（取消則用 Tab）</span>
          <input type="checkbox" id="settings-insert-spaces" />
        </label>
        <label class="settings-row">
          <span>存檔時自動 Reformat Code</span>
          <input type="checkbox" id="settings-format-on-save" />
        </label>
        <label class="settings-row">
          <span>自動存檔（視窗失焦／切換分頁時）</span>
          <input type="checkbox" id="settings-auto-save" />
        </label>
        <label class="settings-row">
          <span>存檔時清除行尾空白</span>
          <input type="checkbox" id="settings-trim-trailing" />
        </label>
        <label class="settings-row">
          <span>主題</span>
          <select id="settings-theme">
            <option value="dark">深色</option>
            <option value="light">淺色</option>
          </select>
        </label>
        <label class="settings-row">
          <span>自動換行（word wrap）</span>
          <input type="checkbox" id="settings-word-wrap" />
        </label>
        <label class="settings-row">
          <span>顯示空白字元</span>
          <input type="checkbox" id="settings-show-whitespace" />
        </label>
        <label class="settings-row">
          <span>參數名提示（Inlay Hints）</span>
          <input type="checkbox" id="settings-inlay-hints" />
        </label>
        <label class="settings-row">
          <span>Minimap（程式碼縮覽圖）</span>
          <input type="checkbox" id="settings-minimap" />
        </label>
        <label class="settings-row">
          <span>AI inline 補全（ghost text，⌥\\ 手動觸發）</span>
          <input type="checkbox" id="settings-ai-complete" />
        </label>
        <label class="settings-row">
          <span>AI 補全模型</span>
          <select id="settings-ai-model">
            <option value="claude-opus-4-8">Claude Opus 4.8（預設）</option>
            <option value="claude-sonnet-5">Claude Sonnet 5</option>
            <option value="claude-haiku-4-5">Claude Haiku 4.5（快）</option>
            <option value="gpt-5-mini">GPT-5 mini</option>
            <option value="gpt-4.1-mini">GPT-4.1 mini</option>
            <option value="gemini-2.5-flash">Gemini 2.5 Flash（快）</option>
            <option value="gemini-2.5-pro">Gemini 2.5 Pro</option>
          </select>
        </label>
        <label class="settings-row">
          <span>快捷鍵</span>
          <button type="button" id="settings-keymap">自訂快捷鍵…</button>
        </label>
        <div class="git-result">縮排寬度變更需重新開啟分頁才會套用到既有分頁；AI 補全依模型讀取 shell 環境的 ANTHROPIC_API_KEY／OPENAI_API_KEY／GEMINI_API_KEY</div>
      </div>`;
    document.body.append(this.overlay);

    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.overlay.classList.contains("show")) this.close();
    });
    this.toggleBtn.addEventListener("click", () => {
      this.overlay.classList.contains("show") ? this.close() : this.open();
    });
    this.overlay.querySelector("#settings-keymap")!.addEventListener("click", () => {
      this.close();
      openKeymapEditor();
    });

    const fontSize = this.overlay.querySelector<HTMLInputElement>("#settings-font-size")!;
    const fontFamily = this.overlay.querySelector<HTMLInputElement>("#settings-font-family")!;
    const tabSize = this.overlay.querySelector<HTMLInputElement>("#settings-tab-size")!;
    const insertSpaces = this.overlay.querySelector<HTMLInputElement>("#settings-insert-spaces")!;
    const formatOnSave = this.overlay.querySelector<HTMLInputElement>("#settings-format-on-save")!;
    const autoSave = this.overlay.querySelector<HTMLInputElement>("#settings-auto-save")!;
    const trimTrailing = this.overlay.querySelector<HTMLInputElement>("#settings-trim-trailing")!;
    const theme = this.overlay.querySelector<HTMLSelectElement>("#settings-theme")!;
    const wordWrap = this.overlay.querySelector<HTMLInputElement>("#settings-word-wrap")!;
    const showWhitespace = this.overlay.querySelector<HTMLInputElement>("#settings-show-whitespace")!;
    const inlayHints = this.overlay.querySelector<HTMLInputElement>("#settings-inlay-hints")!;
    const minimap = this.overlay.querySelector<HTMLInputElement>("#settings-minimap")!;
    const aiComplete = this.overlay.querySelector<HTMLInputElement>("#settings-ai-complete")!;
    const aiModel = this.overlay.querySelector<HTMLSelectElement>("#settings-ai-model")!;
    const persist = () => {
      saveSettings({
        fontSize: Number(fontSize.value) || DEFAULTS.fontSize,
        fontFamily: fontFamily.value,
        tabSize: Number(tabSize.value) || DEFAULTS.tabSize,
        insertSpaces: insertSpaces.checked,
        formatOnSave: formatOnSave.checked,
        autoSave: autoSave.checked,
        trimTrailingOnSave: trimTrailing.checked,
        theme: theme.value === "light" ? "light" : "dark",
        wordWrap: wordWrap.checked,
        showWhitespace: showWhitespace.checked,
        inlayHints: inlayHints.checked,
        minimap: minimap.checked,
        aiComplete: aiComplete.checked,
        aiCompleteModel: aiModel.value || DEFAULTS.aiCompleteModel,
      });
    };
    for (const el of [fontSize, fontFamily, tabSize, insertSpaces, formatOnSave, autoSave, trimTrailing, theme, wordWrap, showWhitespace, inlayHints, minimap, aiComplete, aiModel]) {
      el.addEventListener("change", persist);
    }

    this.fields = { fontSize, fontFamily, tabSize, insertSpaces, formatOnSave, autoSave, trimTrailing, theme, wordWrap, showWhitespace, inlayHints, minimap, aiComplete, aiModel };
  }

  private fields: {
    fontSize: HTMLInputElement;
    fontFamily: HTMLInputElement;
    tabSize: HTMLInputElement;
    insertSpaces: HTMLInputElement;
    formatOnSave: HTMLInputElement;
    autoSave: HTMLInputElement;
    trimTrailing: HTMLInputElement;
    theme: HTMLSelectElement;
    wordWrap: HTMLInputElement;
    showWhitespace: HTMLInputElement;
    inlayHints: HTMLInputElement;
    minimap: HTMLInputElement;
    aiComplete: HTMLInputElement;
    aiModel: HTMLSelectElement;
  };

  private open(): void {
    const s = getSettings();
    this.fields.fontSize.value = String(s.fontSize);
    this.fields.fontFamily.value = s.fontFamily;
    this.fields.tabSize.value = String(s.tabSize);
    this.fields.insertSpaces.checked = s.insertSpaces;
    this.fields.formatOnSave.checked = s.formatOnSave;
    this.fields.autoSave.checked = s.autoSave;
    this.fields.trimTrailing.checked = s.trimTrailingOnSave;
    this.fields.theme.value = s.theme;
    this.fields.wordWrap.checked = s.wordWrap;
    this.fields.showWhitespace.checked = s.showWhitespace;
    this.fields.inlayHints.checked = s.inlayHints;
    this.fields.minimap.checked = s.minimap;
    this.fields.aiComplete.checked = s.aiComplete;
    this.fields.aiModel.value = s.aiCompleteModel;
    this.overlay.classList.add("show");
    this.toggleBtn.classList.add("active");
  }

  private close(): void {
    this.overlay.classList.remove("show");
    this.toggleBtn.classList.remove("active");
  }
}
