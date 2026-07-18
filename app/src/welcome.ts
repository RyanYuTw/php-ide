// Welcome screen 與最近專案：啟動時蓋在主畫面上列出最近開啟的專案，
// 點擊即開；已開專案時切換走「記住待開路徑 + reload」，讓 Rust 側行程乾淨重啟。
import { open as openDialog } from "@tauri-apps/plugin-dialog";

const RECENTS_KEY = "recentProjects";
const PENDING_KEY = "pendingProject";
const MAX_RECENTS = 10;

export function getRecents(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENTS_KEY) ?? "[]");
    return Array.isArray(raw) ? raw.filter((p) => typeof p === "string") : [];
  } catch {
    return [];
  }
}

export function addRecent(path: string): void {
  const list = [path, ...getRecents().filter((p) => p !== path)].slice(0, MAX_RECENTS);
  localStorage.setItem(RECENTS_KEY, JSON.stringify(list));
}

/** 開機時要自動開啟的專案（切換專案 reload 前寫入）。 */
export function takePendingProject(): string | null {
  const pending = localStorage.getItem(PENDING_KEY);
  if (pending) localStorage.removeItem(PENDING_KEY);
  return pending;
}

export class Welcome {
  private overlay: HTMLElement;
  private currentRoot = "";

  /** 切換前的防護（如未存檔確認）；回 false 就取消切換。 */
  confirmSwitch?: () => boolean | Promise<boolean>;

  constructor(private openProject: (path: string) => void) {
    this.overlay = document.createElement("div");
    this.overlay.id = "welcome";
    document.body.append(this.overlay);
  }

  /** 專案開啟成功後由 main.ts 呼叫：記最近清單並收起 Welcome。 */
  opened(root: string): void {
    this.currentRoot = root;
    addRecent(root);
    this.hide();
  }

  /** 已開專案時切換 → reload 重啟；還沒開就直接開。 */
  async switchTo(path: string): Promise<void> {
    if (!this.currentRoot) {
      this.openProject(path);
    } else if (path !== this.currentRoot) {
      if (this.confirmSwitch && !(await this.confirmSwitch())) return;
      localStorage.setItem(PENDING_KEY, path);
      location.reload();
    }
  }

  show(): void {
    this.render();
    this.overlay.classList.add("show");
  }

  hide(): void {
    this.overlay.classList.remove("show");
  }

  private render(): void {
    this.overlay.replaceChildren();
    const box = document.createElement("div");
    box.className = "welcome-box";

    const title = document.createElement("div");
    title.className = "welcome-title";
    title.textContent = "open-phpstorm";
    const subtitle = document.createElement("div");
    subtitle.className = "welcome-subtitle";
    subtitle.textContent = "以 Rust 打造的 PHP IDE";
    box.append(title, subtitle);

    const openBtn = document.createElement("button");
    openBtn.className = "welcome-open";
    openBtn.textContent = "開啟資料夾…";
    openBtn.addEventListener("click", async () => {
      const dir = await openDialog({ directory: true, title: "開啟 PHP 專案" });
      if (typeof dir === "string") void this.switchTo(dir);
    });
    box.append(openBtn);

    const recents = getRecents();
    if (recents.length) {
      const label = document.createElement("div");
      label.className = "welcome-recent-label";
      label.textContent = "最近專案";
      box.append(label);
      const list = document.createElement("div");
      list.className = "welcome-recents";
      for (const path of recents) {
        const row = document.createElement("div");
        row.className = "welcome-recent";
        const name = document.createElement("span");
        name.className = "welcome-recent-name";
        name.textContent = path.split("/").pop() ?? path;
        const full = document.createElement("span");
        full.className = "welcome-recent-path";
        full.textContent = path;
        row.append(name, full);
        row.addEventListener("click", () => void this.switchTo(path));
        list.append(row);
      }
      box.append(list);
    }

    const hint = document.createElement("div");
    hint.className = "welcome-hint";
    hint.textContent = "⌘P 開檔 · 雙擊 Shift 全域搜尋 · ⌘⇧F 全文搜尋";
    box.append(hint);
    this.overlay.append(box);
  }
}

/** 側欄「最近專案」下拉選單（已開專案時的切換入口）。 */
export function recentsMenu(anchor: HTMLElement, onPick: (path: string) => void): void {
  document.getElementById("recents-menu")?.remove();
  const recents = getRecents();
  if (!recents.length) return;
  const menu = document.createElement("div");
  menu.id = "recents-menu";
  for (const path of recents) {
    const item = document.createElement("div");
    item.className = "git-menu-item";
    item.textContent = path.split("/").pop() ?? path;
    item.title = path;
    item.addEventListener("click", () => {
      menu.remove();
      onPick(path);
    });
    menu.append(item);
  }
  const rect = anchor.getBoundingClientRect();
  menu.style.left = `${rect.left}px`;
  menu.style.top = `${rect.bottom + 4}px`;
  document.body.append(menu);
  const dismiss = (e: MouseEvent) => {
    if (!menu.contains(e.target as Node)) {
      menu.remove();
      document.removeEventListener("mousedown", dismiss);
    }
  };
  setTimeout(() => document.addEventListener("mousedown", dismiss));
}
