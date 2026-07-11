// 檔案樹：懶載入展開，點檔案開啟編輯器分頁。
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

export class FileTree {
  private container = document.getElementById("filetree")!;
  private activeEl: HTMLElement | null = null;

  constructor(private onOpen: (path: string) => void) {}

  async load(root: string): Promise<void> {
    this.container.replaceChildren();
    await this.renderChildren(root, this.container, 0);
  }

  private async renderChildren(dir: string, parent: HTMLElement, depth: number): Promise<void> {
    const entries = await invoke<DirEntry[]>("list_dir", { path: dir });
    for (const entry of entries) {
      parent.appendChild(this.renderEntry(entry, depth));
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
        await this.renderChildren(entry.path, children, depth + 1);
      });
    } else {
      item.addEventListener("click", () => {
        this.activeEl?.classList.remove("active");
        item.classList.add("active");
        this.activeEl = item;
        this.onOpen(entry.path);
      });
    }
    return wrap;
  }
}
