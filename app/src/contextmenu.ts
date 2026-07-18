// 共用右鍵選單：檔案樹、編輯器、分頁列都走這裡。
// 單例元素，點外面 / Esc / 視窗失焦即收合。
export type CtxItem =
  | { separator: true }
  | { label: string; shortcut?: string; disabled?: boolean; run: () => void };

let menu: HTMLElement | null = null;

function ensureMenu(): HTMLElement {
  if (menu) return menu;
  menu = document.createElement("div");
  menu.id = "ctx-menu";
  document.body.append(menu);
  document.addEventListener("mousedown", (e) => {
    if (!menu!.contains(e.target as Node)) hideContextMenu();
  });
  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key === "Escape" && menu!.style.display === "block") {
        e.stopPropagation();
        hideContextMenu();
      }
    },
    true,
  );
  window.addEventListener("blur", hideContextMenu);
  return menu;
}

export function hideContextMenu(): void {
  if (menu) menu.style.display = "none";
}

export function showContextMenu(x: number, y: number, items: CtxItem[]): void {
  const el = ensureMenu();
  el.replaceChildren();
  for (const item of items) {
    if ("separator" in item) {
      const sep = document.createElement("div");
      sep.className = "ctx-sep";
      el.append(sep);
      continue;
    }
    const row = document.createElement("div");
    row.className = item.disabled ? "ctx-item disabled" : "ctx-item";
    const label = document.createElement("span");
    label.textContent = item.label;
    row.append(label);
    if (item.shortcut) {
      const key = document.createElement("span");
      key.className = "ctx-shortcut";
      key.textContent = item.shortcut;
      row.append(key);
    }
    if (!item.disabled) {
      row.addEventListener("click", () => {
        hideContextMenu();
        item.run();
      });
    }
    el.append(row);
  }
  // 先渲染再量尺寸，貼齊視窗邊界
  el.style.display = "block";
  el.style.visibility = "hidden";
  el.style.left = "0";
  el.style.top = "0";
  const w = el.offsetWidth;
  const h = el.offsetHeight;
  el.style.left = `${Math.min(x, window.innerWidth - w - 4)}px`;
  el.style.top = `${Math.min(y, window.innerHeight - h - 4)}px`;
  el.style.visibility = "";
}
