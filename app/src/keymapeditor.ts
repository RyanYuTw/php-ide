// 快捷鍵自訂面板：列出 registry 全部動作，點「變更」擷取新組合鍵，
// 衝突直接擋下；editor scope 的改動提示重開分頁生效。
import {
  ACTIONS,
  comboFromEvent,
  display,
  findConflict,
  isOverridden,
  resetAllBindings,
  setBinding,
} from "./keybindings";
import { toastError, toastInfo } from "./toast";

let overlay: HTMLElement | null = null;
let listEl: HTMLElement | null = null;
let capturing: string | null = null; // 正在擷取的 action id

function ensureOverlay(): HTMLElement {
  if (overlay) return overlay;
  overlay = document.createElement("div");
  overlay.id = "keymapeditor";
  const box = document.createElement("div");
  box.className = "qo-box";
  const title = document.createElement("div");
  title.className = "git-title";
  title.textContent = "自訂快捷鍵";
  const hint = document.createElement("div");
  hint.className = "keymap-hint";
  hint.textContent = "點「變更」後按新組合鍵（Esc 取消）；編輯器內快捷鍵改動後，重開分頁才生效";
  listEl = document.createElement("div");
  listEl.className = "keymap-list";
  const footer = document.createElement("div");
  footer.className = "keymap-footer";
  const resetAll = document.createElement("button");
  resetAll.textContent = "全部還原預設";
  resetAll.addEventListener("click", () => {
    resetAllBindings();
    render();
    toastInfo("快捷鍵已全部還原預設");
  });
  footer.append(resetAll);
  box.append(title, hint, listEl, footer);
  overlay.append(box);
  document.body.append(overlay);

  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) close();
  });
  // 擷取模式吃掉所有按鍵；非擷取時 Esc 關面板
  document.addEventListener(
    "keydown",
    (e) => {
      if (!overlay?.classList.contains("show")) return;
      if (capturing) {
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Escape") {
          capturing = null;
          render();
          return;
        }
        const combo = comboFromEvent(e);
        if (!combo) return; // 純修飾鍵或不合法組合，繼續等
        const conflict = findConflict(combo, capturing);
        if (conflict) {
          toastError(`此組合已被「${conflict.label}」使用`);
          capturing = null;
          render();
          return;
        }
        setBinding(capturing, combo);
        capturing = null;
        render();
      } else if (e.key === "Escape") {
        e.stopPropagation();
        close();
      }
    },
    true,
  );
  return overlay;
}

function render(): void {
  if (!listEl) return;
  listEl.replaceChildren();
  let lastSection = "";
  for (const a of ACTIONS) {
    if (a.section !== lastSection) {
      lastSection = a.section;
      const head = document.createElement("div");
      head.className = "help-section";
      head.textContent = a.section;
      listEl.append(head);
    }
    const row = document.createElement("div");
    row.className = "keymap-row";
    const label = document.createElement("span");
    label.className = "keymap-label";
    label.textContent = a.label;
    const kbd = document.createElement("kbd");
    kbd.textContent = capturing === a.id ? "按新組合鍵…" : display(a.id);
    if (capturing === a.id) kbd.classList.add("capturing");
    else if (isOverridden(a.id)) kbd.classList.add("overridden");
    const change = document.createElement("button");
    change.textContent = "變更";
    change.addEventListener("click", () => {
      capturing = a.id;
      render();
    });
    row.append(label, kbd, change);
    if (isOverridden(a.id)) {
      const reset = document.createElement("button");
      reset.textContent = "還原";
      reset.addEventListener("click", () => {
        setBinding(a.id, null);
        render();
      });
      row.append(reset);
    }
    listEl.append(row);
  }
}

export function openKeymapEditor(): void {
  capturing = null;
  ensureOverlay().classList.add("show");
  render();
}

function close(): void {
  capturing = null;
  overlay?.classList.remove("show");
}
