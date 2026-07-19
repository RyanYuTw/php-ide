// 檔案樹：懶載入展開、右鍵選單（新檔/新資料夾/重新命名/刪除）。
import { invoke } from "@tauri-apps/api/core";

import { showContextMenu } from "./contextmenu";
import { alertDialog, confirmDialog } from "./dialog";
import { toastError } from "./toast";

export interface DirEntry {
  name: string;
  path: string;
  is_dir: boolean;
}

const FILE_ICONS: Record<string, string> = {
  php: "🐘", js: "📜", ts: "📜", json: "⚙️", md: "📝",
  css: "🎨", html: "🌐", lock: "🔒", yml: "⚙️", yaml: "⚙️",
  http: "📡", rest: "📡",
};

export interface MenuAction {
  label: string;
  run: () => void;
}

/** 檔案拖曳用自訂 MIME，避免和編輯器分頁拖曳（text/plain）互相干擾。 */
const TREE_DRAG_MIME = "application/x-tree-file";

function isTreeDrag(e: DragEvent): boolean {
  return e.dataTransfer?.types.includes(TREE_DRAG_MIME) ?? false;
}

export class FileTree {
  private container = document.getElementById("filetree")!;
  private activeEl: HTMLElement | null = null;
  private root = "";
  /** dir path → 該目錄 children 容器與深度，CRUD 後定點刷新 */
  private dirs = new Map<string, { el: HTMLElement; depth: number }>();
  private menuPos = { x: 0, y: 0 };

  /** 改名前呼叫（如同步類別名稱），失敗不阻擋改名本身。 */
  onBeforeRename?: (from: string, to: string) => Promise<void>;

  /** 外部功能（如 Safe Delete）掛在檔案右鍵選單的額外動作。 */
  extraFileActions?: (entry: DirEntry) => MenuAction[];

  /** 外部功能（如 New PHP Class）掛在目錄右鍵選單的額外動作。 */
  extraDirActions?: (dir: string) => MenuAction[];

  /** 拖曳檔案到目錄時呼叫（main.ts 接 PSR-4 感知的搬移）。 */
  onMoveFile?: (from: string, targetDir: string) => Promise<void>;

  constructor(
    private onOpen: (path: string, opts?: { preview?: boolean }) => void,
    private onRemoved?: (path: string) => void
  ) {
    // 空白處右鍵 → 根目錄選單
    this.container.addEventListener("contextmenu", (e) => {
      if (e.target !== this.container || !this.root) return;
      e.preventDefault();
      this.showMenu(e, this.dirActions(this.root));
    });
    // 拖到樹的空白處 = 搬到專案根目錄
    this.container.addEventListener("dragover", (e) => {
      if (e.target === this.container && isTreeDrag(e)) e.preventDefault();
    });
    this.container.addEventListener("drop", (e) => {
      if (e.target !== this.container || !this.root) return;
      const from = e.dataTransfer?.getData(TREE_DRAG_MIME);
      if (from) {
        e.preventDefault();
        void this.onMoveFile?.(from, this.root);
      }
    });
  }

  async load(root: string): Promise<void> {
    this.root = root;
    this.dirs.clear();
    this.dirs.set(root, { el: this.container, depth: 0 });
    await this.refresh(root);
  }

  /** 外部（重構搬檔、Safe Delete）刷新某目錄；沒展開過就略過。 */
  async refreshDir(dir: string): Promise<void> {
    await this.refresh(dir);
  }

  /** 重新列出單一目錄（巢狀展開狀態會收合）。 */
  private async refresh(dir: string): Promise<void> {
    const node = this.dirs.get(dir);
    if (!node) return;
    // 丟掉此目錄以下的容器註冊
    for (const key of [...this.dirs.keys()]) {
      if (key !== dir && key.startsWith(`${dir}/`)) this.dirs.delete(key);
    }
    node.el.replaceChildren();
    const entries = await invoke<DirEntry[]>("list_dir", { path: dir });
    for (const entry of entries) {
      node.el.appendChild(this.renderEntry(entry, node.depth));
    }
  }

  private renderEntry(entry: DirEntry, depth: number): HTMLElement {
    const wrap = document.createElement("div");
    const item = document.createElement("div");
    item.className = "tree-item";
    item.style.paddingLeft = `${8 + depth * 14}px`;

    const twist = document.createElement("span");
    twist.className = "twist";
    twist.textContent = entry.is_dir ? "▶" : "";
    const icon = document.createElement("span");
    icon.className = "icon";
    icon.textContent = entry.is_dir ? "📁" : FILE_ICONS[entry.name.split(".").pop() ?? ""] ?? "📄";
    const name = document.createElement("span");
    name.textContent = entry.name;
    item.append(twist, icon, name);
    wrap.appendChild(item);

    if (entry.is_dir) {
      // 目錄是拖曳目標：檔案放上來就搬進此目錄
      item.addEventListener("dragover", (e) => {
        if (!isTreeDrag(e)) return;
        e.preventDefault();
        item.classList.add("drop-target");
      });
      item.addEventListener("dragleave", () => item.classList.remove("drop-target"));
      item.addEventListener("drop", (e) => {
        item.classList.remove("drop-target");
        const from = e.dataTransfer?.getData(TREE_DRAG_MIME);
        if (!from || from === entry.path) return;
        e.preventDefault();
        void this.onMoveFile?.(from, entry.path);
      });
      let children: HTMLElement | null = null;
      item.addEventListener("click", async () => {
        if (children) {
          const open = children.style.display !== "none";
          children.style.display = open ? "none" : "block";
          twist.textContent = open ? "▶" : "▼";
          icon.textContent = open ? "📁" : "📂";
          return;
        }
        children = document.createElement("div");
        children.className = "tree-children";
        wrap.appendChild(children);
        twist.textContent = "▼";
        icon.textContent = "📂";
        this.dirs.set(entry.path, { el: children, depth: depth + 1 });
        await this.refresh(entry.path);
      });
      item.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        this.showMenu(e, [...this.dirActions(entry.path), ...this.entryActions(entry)]);
      });
    } else {
      // 檔案可拖曳搬移（目錄不支援：遞迴 namespace 更新另議）
      item.draggable = true;
      item.addEventListener("dragstart", (e) => {
        e.dataTransfer?.setData(TREE_DRAG_MIME, entry.path);
        if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
      });
      item.addEventListener("click", () => {
        this.activeEl?.classList.remove("active");
        item.classList.add("active");
        this.activeEl = item;
        this.onOpen(entry.path, { preview: true }); // 單擊：預覽分頁
      });
      // 雙擊：固定分頁（onOpen 不帶 preview → 既有預覽分頁轉固定）
      item.addEventListener("dblclick", () => this.onOpen(entry.path));
      item.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        this.showMenu(e, this.entryActions(entry));
      });
    }
    return wrap;
  }

  // ── 右鍵選單（共用 contextmenu.ts；menuPos 給浮動輸入框定位）──
  private showMenu(e: MouseEvent, actions: MenuAction[]): void {
    this.menuPos = { x: Math.min(e.clientX, window.innerWidth - 160), y: e.clientY };
    showContextMenu(e.clientX, e.clientY, actions);
  }

  private dirActions(dir: string): MenuAction[] {
    return [
      {
        label: "新增檔案",
        run: () => this.promptName("檔案名稱", "", async (name) => {
          const path = `${dir}/${name}`;
          await invoke("create_file", { path });
          await this.refresh(dir);
          this.onOpen(path);
        }),
      },
      {
        label: "新增資料夾",
        run: () => this.promptName("資料夾名稱", "", async (name) => {
          await invoke("create_dir", { path: `${dir}/${name}` });
          await this.refresh(dir);
        }),
      },
      ...(this.extraDirActions?.(dir) ?? []),
    ];
  }

  private entryActions(entry: DirEntry): MenuAction[] {
    const parent = entry.path.slice(0, entry.path.lastIndexOf("/"));
    const extra = entry.is_dir ? [] : this.extraFileActions?.(entry) ?? [];
    return [
      ...extra,
      {
        label: "重新命名",
        run: () => this.promptName("新名稱", entry.name, async (name) => {
          if (name === entry.name) return;
          const to = `${parent}/${name}`;
          if (!entry.is_dir) {
            await this.onBeforeRename?.(entry.path, to).catch((err) => {
              console.error("同步類別名稱失敗", err);
              toastError(`同步類別名稱失敗（檔案仍會改名）：${err}`);
            });
          }
          await invoke("rename_path", { from: entry.path, to });
          this.onRemoved?.(entry.path);
          await this.refresh(parent);
        }),
      },
      {
        label: "刪除",
        run: async () => {
          const go = await confirmDialog(
            `確定刪除 ${entry.name}？${entry.is_dir ? "（含其下所有內容）" : ""}`,
            { ok: "刪除" },
          );
          if (!go) return;
          try {
            await invoke("delete_path", { path: entry.path });
          } catch (err) {
            void alertDialog(`刪除失敗：${err}`);
            return;
          }
          this.onRemoved?.(entry.path);
          await this.refresh(parent);
        },
      },
    ];
  }

  /** 浮動輸入框（沿用 .rename-input 樣式），Enter 確認、Esc/失焦取消。 */
  private promptName(placeholder: string, initial: string, ok: (name: string) => Promise<void>): void {
    const input = document.createElement("input");
    input.className = "rename-input";
    input.placeholder = placeholder;
    input.value = initial;
    input.style.left = `${this.menuPos.x}px`;
    input.style.top = `${this.menuPos.y}px`;
    document.body.append(input);
    input.focus();
    input.select();
    let done = false;
    const finish = () => {
      done = true;
      input.remove();
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        const name = input.value.trim();
        finish();
        // 只收單層名稱：擋路徑分隔與 ..，避免跳出目標目錄
        if (name && !/[/\\]/.test(name) && name !== "." && name !== "..") {
          void ok(name).catch((err) => void alertDialog(`操作失敗：${err}`));
        }
      } else if (e.key === "Escape") finish();
    });
    input.addEventListener("blur", () => {
      if (!done) finish();
    });
  }
}
