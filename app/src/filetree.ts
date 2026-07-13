// 檔案樹：懶載入展開、右鍵選單（新檔/新資料夾/重新命名/刪除）。
import { invoke } from "@tauri-apps/api/core";

interface DirEntry {
  name: string;
  path: string;
  is_dir: boolean;
}

const FILE_ICONS: Record<string, string> = {
  php: "🐘", js: "📜", ts: "📜", json: "⚙️", md: "📝",
  css: "🎨", html: "🌐", lock: "🔒", yml: "⚙️", yaml: "⚙️",
};

interface MenuAction {
  label: string;
  run: () => void;
}

export class FileTree {
  private container = document.getElementById("filetree")!;
  private activeEl: HTMLElement | null = null;
  private root = "";
  /** dir path → 該目錄 children 容器與深度，CRUD 後定點刷新 */
  private dirs = new Map<string, { el: HTMLElement; depth: number }>();
  private menu: HTMLElement;
  private menuPos = { x: 0, y: 0 };

  /** 改名前呼叫（如同步類別名稱），失敗不阻擋改名本身。 */
  onBeforeRename?: (from: string, to: string) => Promise<void>;

  constructor(
    private onOpen: (path: string) => void,
    private onRemoved?: (path: string) => void
  ) {
    this.menu = document.createElement("div");
    this.menu.id = "tree-menu";
    document.body.append(this.menu);
    document.addEventListener("mousedown", (e) => {
      if (!this.menu.contains(e.target as Node)) this.hideMenu();
    });
    // 空白處右鍵 → 根目錄選單
    this.container.addEventListener("contextmenu", (e) => {
      if (e.target !== this.container || !this.root) return;
      e.preventDefault();
      this.showMenu(e, this.dirActions(this.root));
    });
  }

  async load(root: string): Promise<void> {
    this.root = root;
    this.dirs.clear();
    this.dirs.set(root, { el: this.container, depth: 0 });
    await this.refresh(root);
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
      item.addEventListener("click", () => {
        this.activeEl?.classList.remove("active");
        item.classList.add("active");
        this.activeEl = item;
        this.onOpen(entry.path);
      });
      item.addEventListener("contextmenu", (e) => {
        e.preventDefault();
        this.showMenu(e, this.entryActions(entry));
      });
    }
    return wrap;
  }

  // ── 右鍵選單 ─────────────────────────────────────
  private showMenu(e: MouseEvent, actions: MenuAction[]): void {
    this.menu.replaceChildren();
    for (const a of actions) {
      const row = document.createElement("div");
      row.className = "tree-menu-item";
      row.textContent = a.label;
      row.addEventListener("click", () => {
        this.hideMenu();
        a.run();
      });
      this.menu.append(row);
    }
    this.menu.style.display = "block";
    const w = 160;
    this.menuPos = { x: Math.min(e.clientX, window.innerWidth - w), y: e.clientY };
    this.menu.style.left = `${this.menuPos.x}px`;
    this.menu.style.top = `${this.menuPos.y}px`;
  }

  private hideMenu(): void {
    this.menu.style.display = "none";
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
    ];
  }

  private entryActions(entry: DirEntry): MenuAction[] {
    const parent = entry.path.slice(0, entry.path.lastIndexOf("/"));
    return [
      {
        label: "重新命名",
        run: () => this.promptName("新名稱", entry.name, async (name) => {
          if (name === entry.name) return;
          const to = `${parent}/${name}`;
          if (!entry.is_dir) {
            await this.onBeforeRename?.(entry.path, to).catch((err) =>
              console.error("同步類別名稱失敗", err),
            );
          }
          await invoke("rename_path", { from: entry.path, to });
          this.onRemoved?.(entry.path);
          await this.refresh(parent);
        }),
      },
      {
        label: "刪除",
        run: async () => {
          if (!confirm(`確定刪除 ${entry.name}？${entry.is_dir ? "（含其下所有內容）" : ""}`)) return;
          try {
            await invoke("delete_path", { path: entry.path });
          } catch (err) {
            alert(`刪除失敗：${err}`);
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
          void ok(name).catch((err) => alert(`操作失敗：${err}`));
        }
      } else if (e.key === "Escape") finish();
    });
    input.addEventListener("blur", () => {
      if (!done) finish();
    });
  }
}
