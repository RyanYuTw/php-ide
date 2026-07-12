// IDE 偏好設定：字體大小、縮排、存檔時自動格式化。純前端 localStorage 儲存
// （比照 chat.ts 既有慣例），不經 Rust／Tauri IPC。
export interface Settings {
  fontSize: number;
  tabSize: number;
  insertSpaces: boolean;
  formatOnSave: boolean;
}

const DEFAULTS: Settings = { fontSize: 13, tabSize: 4, insertSpaces: true, formatOnSave: false };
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
  for (const fn of listeners) fn(s);
}

function saveSettings(s: Settings): void {
  localStorage.setItem(KEY, JSON.stringify(s));
  applySettings(s);
}

// 開機立即套用一次（字體大小是 CSS 變數，開分頁前套用也沒差）。
applySettings(getSettings());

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
        <div class="git-result">縮排寬度變更需重新開啟分頁才會套用到既有分頁</div>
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

    const fontSize = this.overlay.querySelector<HTMLInputElement>("#settings-font-size")!;
    const tabSize = this.overlay.querySelector<HTMLInputElement>("#settings-tab-size")!;
    const insertSpaces = this.overlay.querySelector<HTMLInputElement>("#settings-insert-spaces")!;
    const formatOnSave = this.overlay.querySelector<HTMLInputElement>("#settings-format-on-save")!;
    const persist = () => {
      saveSettings({
        fontSize: Number(fontSize.value) || DEFAULTS.fontSize,
        tabSize: Number(tabSize.value) || DEFAULTS.tabSize,
        insertSpaces: insertSpaces.checked,
        formatOnSave: formatOnSave.checked,
      });
    };
    fontSize.addEventListener("change", persist);
    tabSize.addEventListener("change", persist);
    insertSpaces.addEventListener("change", persist);
    formatOnSave.addEventListener("change", persist);

    this.fields = { fontSize, tabSize, insertSpaces, formatOnSave };
  }

  private fields: {
    fontSize: HTMLInputElement;
    tabSize: HTMLInputElement;
    insertSpaces: HTMLInputElement;
    formatOnSave: HTMLInputElement;
  };

  private open(): void {
    const s = getSettings();
    this.fields.fontSize.value = String(s.fontSize);
    this.fields.tabSize.value = String(s.tabSize);
    this.fields.insertSpaces.checked = s.insertSpaces;
    this.fields.formatOnSave.checked = s.formatOnSave;
    this.overlay.classList.add("show");
    this.toggleBtn.classList.add("active");
  }

  private close(): void {
    this.overlay.classList.remove("show");
    this.toggleBtn.classList.remove("active");
  }
}
