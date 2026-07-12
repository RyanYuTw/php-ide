// 外掛管理：本機 catalog 搜尋 + 安裝/啟停/移除（僅改狀態，不執行外部程式碼）。
import { invoke } from "@tauri-apps/api/core";

interface PluginMeta {
  id: string;
  name: string;
  description: string;
  version: string;
  icon: string;
}

interface InstalledPlugin {
  id: string;
  enabled: boolean;
}

export class PluginManager {
  private toggleBtn = document.getElementById("plugin-toggle")!;
  private overlay: HTMLElement;
  private searchInput: HTMLInputElement;
  private list: HTMLElement;
  private catalog: PluginMeta[] = [];
  private installed = new Map<string, boolean>(); // id → enabled

  constructor() {
    this.toggleBtn.addEventListener("click", () => void this.open());

    this.overlay = document.createElement("div");
    this.overlay.id = "plugins";
    const box = document.createElement("div");
    box.className = "qo-box";
    const title = document.createElement("div");
    title.className = "git-title";
    title.textContent = "外掛管理";
    this.searchInput = document.createElement("input");
    this.searchInput.placeholder = "搜尋外掛…";
    this.list = document.createElement("div");
    this.list.className = "qo-list plugin-list";
    box.append(title, this.searchInput, this.list);
    this.overlay.append(box);
    document.body.append(this.overlay);

    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close();
    });
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.overlay.classList.contains("show")) this.close();
    });
    this.searchInput.addEventListener("input", () => this.render());
  }

  private async open(): Promise<void> {
    this.overlay.classList.add("show");
    this.toggleBtn.classList.add("active");
    this.searchInput.value = "";
    await this.refresh();
    this.searchInput.focus();
  }

  private close(): void {
    this.overlay.classList.remove("show");
    this.toggleBtn.classList.remove("active");
  }

  private async refresh(): Promise<void> {
    const [catalog, installed] = await Promise.all([
      invoke<PluginMeta[]>("plugin_catalog"),
      invoke<InstalledPlugin[]>("plugin_installed"),
    ]);
    this.catalog = catalog;
    this.installed = new Map(installed.map((p) => [p.id, p.enabled]));
    this.render();
  }

  private render(): void {
    const q = this.searchInput.value.trim().toLowerCase();
    const items = this.catalog.filter(
      (p) => !q || p.name.toLowerCase().includes(q) || p.description.toLowerCase().includes(q),
    );
    this.list.replaceChildren();
    if (items.length === 0) {
      const empty = document.createElement("div");
      empty.className = "qo-empty";
      empty.textContent = "沒有符合的外掛";
      this.list.append(empty);
      return;
    }
    for (const p of items) this.list.append(this.renderItem(p));
  }

  private renderItem(p: PluginMeta): HTMLElement {
    const row = document.createElement("div");
    row.className = "plugin-item";

    const info = document.createElement("div");
    info.className = "plugin-info";
    const nameEl = document.createElement("div");
    nameEl.className = "plugin-name";
    nameEl.textContent = `${p.icon} ${p.name} `;
    const verEl = document.createElement("span");
    verEl.className = "plugin-version";
    verEl.textContent = `v${p.version}`;
    nameEl.append(verEl);
    const descEl = document.createElement("div");
    descEl.className = "plugin-desc";
    descEl.textContent = p.description;
    info.append(nameEl, descEl);

    const actions = document.createElement("div");
    actions.className = "plugin-actions";
    const enabled = this.installed.get(p.id);
    const state = enabled === undefined ? "available" : enabled ? "enabled" : "disabled";

    if (state === "available") {
      actions.append(this.actionBtn("安裝", () => this.install(p.id)));
    } else {
      const badge = document.createElement("span");
      badge.className = `plugin-badge ${state}`;
      badge.textContent = state === "enabled" ? "已啟用" : "已停用";
      actions.append(
        badge,
        this.actionBtn(state === "enabled" ? "停用" : "啟用", () => this.setEnabled(p.id, state !== "enabled")),
        this.actionBtn("移除", () => this.remove(p.id), true),
      );
    }
    row.append(info, actions);
    return row;
  }

  private actionBtn(label: string, run: () => Promise<void>, danger = false): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.textContent = label;
    btn.className = danger ? "plugin-btn danger" : "plugin-btn";
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      void run();
    });
    return btn;
  }

  private async install(id: string): Promise<void> {
    await invoke("plugin_install", { id });
    await this.refresh();
  }

  private async setEnabled(id: string, enabled: boolean): Promise<void> {
    await invoke("plugin_set_enabled", { id, enabled });
    await this.refresh();
  }

  private async remove(id: string): Promise<void> {
    await invoke("plugin_remove", { id });
    await this.refresh();
  }
}
