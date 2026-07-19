// 快捷鍵一覽：⌘/ 或 activity bar「?」開啟，可輸入過濾，Esc 關閉。
// Nielsen H6（辨識而非回憶）/ H10（說明文件）：快捷鍵不用背，隨時查得到。

import { matches } from "./keybindings";

interface ShortcutEntry {
  keys: string;
  desc: string;
}

const SECTIONS: [string, ShortcutEntry[]][] = [
  ["導航", [
    { keys: "⌘P", desc: "快速開檔（模糊比對）" },
    { keys: "⌘E", desc: "最近開啟的檔案" },
    { keys: "⌘⇧P", desc: "Command Palette（所有指令）" },
    { keys: "⌘⇧O", desc: "跳到符號（全專案類別/方法）" },
    { keys: "⇧⇧（連按兩下）", desc: "Search Everywhere：檔案＋符號＋全文" },
    { keys: "⌘⇧F", desc: "全文搜尋（Aa 大小寫、.* regex、檔名過濾）" },
    { keys: "⌘⇧R", desc: "全專案取代" },
    { keys: "⌘L", desc: "跳到行（行 或 行:欄；點狀態列行號也可）" },
    { keys: "⌘⌥← / ⌘⌥→", desc: "導航歷史：回上一個／到下一個位置" },
    { keys: "⌘⇧V", desc: "Markdown 預覽（.md 分頁，編輯即時更新）" },
    { keys: "F12 / ⌘B / ⌘點擊", desc: "跳到定義" },
    { keys: "⌥F12", desc: "Peek Definition（內嵌預覽定義，Esc 關閉）" },
    { keys: "⇧F12", desc: "Find Usages（尋找引用）" },
    { keys: "⌘F12", desc: "目前檔案結構（類別/方法一覽）" },
    { keys: "⌘⇧H", desc: "型別階層（祖先／子型別）" },
    { keys: "⌘⌥H", desc: "呼叫階層（誰呼叫此方法）" },
    { keys: "F1", desc: "Quick Documentation（游標處文件面板）" },
  ]],
  ["編輯", [
    { keys: "⌘S / ⌘⇧S", desc: "存檔／全部存檔" },
    { keys: "⌘W", desc: "關閉分頁" },
    { keys: "⌘\\", desc: "分割編輯器（左右兩組）" },
    { keys: "⌘⇧N", desc: "新增 Scratch 檔案（PHP/MD/JSON/SQL/HTTP…）" },
    { keys: "檔案樹拖曳", desc: "搬移檔案（PHP 類別自動更新 namespace 與引用）" },
    { keys: "⌘+ / ⌘− / ⌘0", desc: "編輯器字體放大／縮小／重設" },
    { keys: "分頁右鍵", desc: "釘選分頁（靠左固定，不被批次關閉）" },
    { keys: "⌘D", desc: "選取下一個相同字詞（多游標）" },
    { keys: "⌥點擊 / ⌥拖曳", desc: "新增游標／矩形選取" },
    { keys: "⌥Enter", desc: "Quick Fix（導入類別、移除未使用…）" },
    { keys: "⌘⌥L", desc: "Reformat Code" },
    { keys: "⌘N", desc: "Generate（constructor/getter/setter）" },
    { keys: "F3", desc: "在目前行加書籤" },
    { keys: "/** + Enter", desc: "產生 docblock（@param/@return）" },
    { keys: "縮寫 + 補全", desc: "Live Templates（pubf、fore、ife…）" },
    { keys: "⌥\\ / Tab / Esc", desc: "AI inline 補全：手動觸發／接受／關閉（設定內開啟）" },
  ]],
  ["重構", [
    { keys: "F2", desc: "Rename（區域變數限本檔，其餘全專案）" },
    { keys: "⌘⌥V", desc: "Extract Variable" },
    { keys: "⌘⌥M", desc: "Extract Method" },
    { keys: "⌘⌥N", desc: "Inline Variable" },
    { keys: "F6", desc: "Move Class（改 namespace、搬檔）" },
    { keys: "⌘F6", desc: "Change Signature" },
    { keys: "右鍵選單", desc: "Introduce Variable/Field/Constant（選取運算式後）" },
    { keys: "檔案樹右鍵", desc: "Safe Delete（刪除前列出引用）" },
  ]],
  ["執行與除錯", [
    { keys: "gutter 點擊", desc: "設斷點；右鍵斷點可設條件式" },
    { keys: "gutter ▶（test 方法行）", desc: "執行單一測試（phpunit --filter）" },
    { keys: "⌘Enter（.http 檔）", desc: "送出 HTTP 請求" },
    { keys: "⌘Enter（commit 框 / SQL 框）", desc: "送出 commit／執行 SQL" },
  ]],
  ["說明", [
    { keys: "⌘/", desc: "開啟／關閉本快捷鍵一覽（此表列預設鍵）" },
    { keys: "設定 → 自訂快捷鍵…", desc: "重綁快捷鍵；衝突自動擋下、可逐項還原" },
  ]],
];

export class HelpPanel {
  private overlay: HTMLElement;
  private input: HTMLInputElement;
  private listEl: HTMLElement;

  constructor() {
    this.overlay = document.createElement("div");
    this.overlay.id = "helppanel";
    const box = document.createElement("div");
    box.className = "qo-box";

    this.input = document.createElement("input");
    this.input.placeholder = "輸入關鍵字過濾快捷鍵…";
    this.input.spellcheck = false;
    this.listEl = document.createElement("div");
    this.listEl.className = "help-list";
    box.append(this.input, this.listEl);
    this.overlay.append(box);
    document.body.append(this.overlay);

    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close();
    });
    this.input.addEventListener("input", () => this.render(this.input.value));
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.close();
    });

    window.addEventListener(
      "keydown",
      (e) => {
        if (matches("help", e)) {
          e.preventDefault();
          this.toggle();
        }
      },
      true,
    );
    document.getElementById("help-toggle")?.addEventListener("click", () => this.toggle());
  }

  private toggle(): void {
    if (this.overlay.classList.contains("show")) this.close();
    else {
      this.render("");
      this.overlay.classList.add("show");
      this.input.value = "";
      this.input.focus();
    }
  }

  private close(): void {
    this.overlay.classList.remove("show");
  }

  private render(filter: string): void {
    const q = filter.trim().toLowerCase();
    this.listEl.replaceChildren();
    for (const [section, entries] of SECTIONS) {
      const matched = q
        ? entries.filter((s) => s.keys.toLowerCase().includes(q) || s.desc.toLowerCase().includes(q))
        : entries;
      if (matched.length === 0) continue;
      const head = document.createElement("div");
      head.className = "help-section";
      head.textContent = section;
      this.listEl.append(head);
      for (const s of matched) {
        const row = document.createElement("div");
        row.className = "help-row";
        const keys = document.createElement("kbd");
        keys.textContent = s.keys;
        const desc = document.createElement("span");
        desc.textContent = s.desc;
        row.append(keys, desc);
        this.listEl.append(row);
      }
    }
    if (!this.listEl.hasChildNodes()) {
      const empty = document.createElement("div");
      empty.className = "qo-empty";
      empty.textContent = "沒有符合的快捷鍵";
      this.listEl.append(empty);
    }
  }
}
