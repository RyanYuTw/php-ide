// 外掛管理：多來源 Marketplace（內建範例＋自訂 catalog URL）、搜尋、安裝/更新、
// 啟停、移除、本機資料夾安裝、來源管理。安裝後立即載入（pluginhost），
// 停用/移除即時撤下指令與模板，完全卸載需 reload。
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";

import { confirmDialog } from "./dialog";
import { activatePlugin, deactivatePlugin, isLoaded } from "./pluginhost";
import { toastError, toastInfo } from "./toast";

interface CatalogEntry {
  id: string;
  name: string;
  description: string;
  version: string;
  icon: string;
  author?: string | null;
  download?: string | null;
  builtin: boolean;
  source: string;
}

interface CatalogResult {
  entries: CatalogEntry[];
  errors: string[];
}

interface InstalledInfo {
  id: string;
  name: string;
  description: string;
  version: string;
  icon: string;
  author?: string | null;
  enabled: boolean;
}

interface PluginSource {
  name: string;
  url: string;
}

type Tab = "market" | "installed";

/** "1.2.3" 型版本比大小：a > b 回 true（非數字段落當 0）。 */
function versionGt(a: string, b: string): boolean {
  const pa = a.split(".").map((x) => parseInt(x, 10) || 0);
  const pb = b.split(".").map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? 0;
    const y = pb[i] ?? 0;
    if (x !== y) return x > y;
  }
  return false;
}

export class PluginManager {
  private toggleBtn = document.getElementById("plugin-toggle")!;
  private overlay: HTMLElement;
  private searchInput: HTMLInputElement;
  private list: HTMLElement;
  private errorsEl: HTMLElement;
  private sourcesEl: HTMLElement;
  private tabMarket: HTMLButtonElement;
  private tabInstalled: HTMLButtonElement;

  private tab: Tab = "market";
  private catalog: CatalogEntry[] = [];
  private catalogErrors: string[] = [];
  private installed: InstalledInfo[] = [];
  private sources: PluginSource[] = [];
  private showSources = false;

  constructor() {
    this.toggleBtn.addEventListener("click", () => void this.open());

    this.overlay = document.createElement("div");
    this.overlay.id = "plugins";
    const box = document.createElement("div");
    box.className = "qo-box";

    const header = document.createElement("div");
    header.className = "plugin-header";
    const title = document.createElement("div");
    title.className = "git-title";
    title.textContent = "外掛管理";
    const spacer = document.createElement("span");
    spacer.className = "git-spacer";
    const srcBtn = this.headerBtn("來源…", () => {
      this.showSources = !this.showSources;
      this.renderSources();
    });
    const localBtn = this.headerBtn("從資料夾安裝…", () => void this.installLocal());
    const reloadBtn = this.headerBtn("重新整理", () => void this.refresh(true));
    header.append(title, spacer, srcBtn, localBtn, reloadBtn);

    this.sourcesEl = document.createElement("div");
    this.sourcesEl.className = "plugin-sources";

    const tabs = document.createElement("div");
    tabs.className = "plugin-tabs";
    this.tabMarket = this.tabBtn("Marketplace", "market");
    this.tabInstalled = this.tabBtn("已安裝", "installed");
    tabs.append(this.tabMarket, this.tabInstalled);

    this.searchInput = document.createElement("input");
    this.searchInput.placeholder = "搜尋外掛…（名稱 / 說明 / 來源）";
    this.searchInput.spellcheck = false;
    this.errorsEl = document.createElement("div");
    this.errorsEl.className = "plugin-errors";
    this.list = document.createElement("div");
    this.list.className = "qo-list plugin-list";
    box.append(header, this.sourcesEl, tabs, this.searchInput, this.errorsEl, this.list);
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

  private headerBtn(label: string, run: () => void): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.className = "plugin-btn";
    btn.textContent = label;
    btn.addEventListener("click", run);
    return btn;
  }

  private tabBtn(label: string, tab: Tab): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.className = "plugin-tab";
    btn.textContent = label;
    btn.addEventListener("click", () => {
      this.tab = tab;
      this.render();
    });
    return btn;
  }

  private async open(): Promise<void> {
    this.overlay.classList.add("show");
    this.toggleBtn.classList.add("active");
    this.searchInput.value = "";
    await this.refresh(true);
    this.searchInput.focus();
  }

  private close(): void {
    this.overlay.classList.remove("show");
    this.toggleBtn.classList.remove("active");
  }

  /** withCatalog=false 只刷新已安裝狀態（啟停/移除後不必重抓遠端來源）。 */
  private async refresh(withCatalog: boolean): Promise<void> {
    try {
      if (withCatalog) {
        const [cat, installed, sources] = await Promise.all([
          invoke<CatalogResult>("plugin_catalog"),
          invoke<InstalledInfo[]>("plugin_installed"),
          invoke<PluginSource[]>("plugin_sources"),
        ]);
        this.catalog = cat.entries;
        this.catalogErrors = cat.errors;
        this.installed = installed;
        this.sources = sources;
      } else {
        this.installed = await invoke<InstalledInfo[]>("plugin_installed");
      }
    } catch (e) {
      toastError(`讀取外掛清單失敗：${e}`);
      return;
    }
    this.renderSources();
    this.render();
  }

  // ── 來源管理（header「來源…」展開） ─────────────────
  private renderSources(): void {
    this.sourcesEl.replaceChildren();
    this.sourcesEl.style.display = this.showSources ? "" : "none";
    if (!this.showSources) return;

    for (const s of this.sources) {
      const row = document.createElement("div");
      row.className = "plugin-source-row";
      const name = document.createElement("span");
      name.className = "plugin-source-name";
      name.textContent = s.name;
      const url = document.createElement("span");
      url.className = "plugin-source-url";
      url.textContent = s.url;
      url.title = s.url;
      const del = document.createElement("button");
      del.className = "plugin-btn danger";
      del.textContent = "移除";
      del.addEventListener("click", async () => {
        try {
          await invoke("plugin_source_remove", { url: s.url });
        } catch (e) {
          toastError(`${e}`);
          return;
        }
        await this.refresh(true);
      });
      row.append(name, url, del);
      this.sourcesEl.append(row);
    }
    if (this.sources.length === 0) {
      const empty = document.createElement("div");
      empty.className = "plugin-source-empty";
      empty.textContent = "尚無自訂來源。來源是一個回傳外掛清單 JSON 的 URL（格式見 README）。";
      this.sourcesEl.append(empty);
    }

    const add = document.createElement("div");
    add.className = "plugin-source-row";
    const nameInput = document.createElement("input");
    nameInput.placeholder = "名稱";
    nameInput.spellcheck = false;
    const urlInput = document.createElement("input");
    urlInput.placeholder = "https://…/catalog.json";
    urlInput.spellcheck = false;
    urlInput.className = "plugin-source-url-input";
    const addBtn = document.createElement("button");
    addBtn.className = "plugin-btn";
    addBtn.textContent = "新增";
    addBtn.addEventListener("click", async () => {
      const url = urlInput.value.trim();
      if (!url) return;
      try {
        await invoke("plugin_source_add", { name: nameInput.value.trim(), url });
      } catch (e) {
        toastError(`${e}`);
        return;
      }
      toastInfo("來源已新增");
      await this.refresh(true);
    });
    add.append(nameInput, urlInput, addBtn);
    this.sourcesEl.append(add);
  }

  // ── 清單 ─────────────────────────────────────────
  private render(): void {
    this.tabMarket.classList.toggle("active", this.tab === "market");
    this.tabInstalled.classList.toggle("active", this.tab === "installed");
    this.tabInstalled.textContent = `已安裝（${this.installed.length}）`;

    this.errorsEl.replaceChildren();
    if (this.tab === "market" && this.catalogErrors.length) {
      this.errorsEl.textContent = `部分來源讀取失敗：${this.catalogErrors.join("；")}`;
    }

    const q = this.searchInput.value.trim().toLowerCase();
    const match = (s: string) => s.toLowerCase().includes(q);
    this.list.replaceChildren();

    if (this.tab === "market") {
      const items = this.catalog.filter(
        (p) => !q || match(p.name) || match(p.description) || match(p.source) || match(p.id),
      );
      if (items.length === 0) this.renderEmpty("沒有符合的外掛");
      for (const p of items) this.list.append(this.marketItem(p));
    } else {
      const items = this.installed.filter(
        (p) => !q || match(p.name) || match(p.description) || match(p.id),
      );
      if (items.length === 0) this.renderEmpty(q ? "沒有符合的外掛" : "尚未安裝任何外掛");
      for (const p of items) this.list.append(this.installedItem(p));
    }
  }

  private renderEmpty(text: string): void {
    const empty = document.createElement("div");
    empty.className = "qo-empty";
    empty.textContent = text;
    this.list.append(empty);
  }

  private itemInfo(p: { icon: string; name: string; version: string; description: string; author?: string | null }, source?: string): HTMLElement {
    const info = document.createElement("div");
    info.className = "plugin-info";
    const nameEl = document.createElement("div");
    nameEl.className = "plugin-name";
    nameEl.textContent = `${p.icon} ${p.name} `;
    const verEl = document.createElement("span");
    verEl.className = "plugin-version";
    verEl.textContent = `v${p.version}${p.author ? `．${p.author}` : ""}`;
    nameEl.append(verEl);
    if (source) {
      const src = document.createElement("span");
      src.className = "plugin-src-badge";
      src.textContent = source;
      nameEl.append(src);
    }
    const descEl = document.createElement("div");
    descEl.className = "plugin-desc";
    descEl.textContent = p.description;
    info.append(nameEl, descEl);
    return info;
  }

  private marketItem(p: CatalogEntry): HTMLElement {
    const row = document.createElement("div");
    row.className = "plugin-item";
    const actions = document.createElement("div");
    actions.className = "plugin-actions";

    const inst = this.installed.find((x) => x.id === p.id);
    if (!inst) {
      actions.append(this.actionBtn("安裝", () => this.install(p)));
    } else if (versionGt(p.version, inst.version)) {
      const badge = document.createElement("span");
      badge.className = "plugin-badge";
      badge.textContent = `已安裝 v${inst.version}`;
      actions.append(badge, this.actionBtn(`更新到 v${p.version}`, () => this.install(p)));
    } else {
      const badge = document.createElement("span");
      badge.className = "plugin-badge enabled";
      badge.textContent = "已安裝";
      actions.append(badge);
    }
    row.append(this.itemInfo(p, p.source), actions);
    return row;
  }

  private installedItem(p: InstalledInfo): HTMLElement {
    const row = document.createElement("div");
    row.className = "plugin-item";
    const actions = document.createElement("div");
    actions.className = "plugin-actions";
    const badge = document.createElement("span");
    badge.className = `plugin-badge ${p.enabled ? "enabled" : "disabled"}`;
    badge.textContent = p.enabled ? "已啟用" : "已停用";
    actions.append(
      badge,
      this.actionBtn(p.enabled ? "停用" : "啟用", () => this.setEnabled(p.id, !p.enabled)),
      this.actionBtn("移除", () => this.remove(p), true),
    );
    row.append(this.itemInfo(p), actions);
    return row;
  }

  private actionBtn(label: string, run: () => Promise<void>, danger = false): HTMLButtonElement {
    const btn = document.createElement("button");
    btn.textContent = label;
    btn.className = danger ? "plugin-btn danger" : "plugin-btn";
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      btn.disabled = true;
      void run().finally(() => (btn.disabled = false));
    });
    return btn;
  }

  // ── 動作 ─────────────────────────────────────────
  private async install(p: CatalogEntry): Promise<void> {
    // 遠端外掛的程式碼與 app 同權限執行，安裝前明確確認
    if (!p.builtin) {
      const go = await confirmDialog(
        `安裝來自「${p.source}」的外掛「${p.name}」？外掛程式碼將以應用程式完整權限執行，請確認來源可信任。`,
        { ok: "安裝" },
      );
      if (!go) return;
    }
    try {
      await invoke("plugin_install", { entry: p });
    } catch (e) {
      toastError(`安裝失敗：${e}`);
      return;
    }
    await this.reactivate(p.id, p.name);
    await this.refresh(false);
  }

  private async installLocal(): Promise<void> {
    const dir = await openDialog({ directory: true, title: "選擇外掛資料夾（含 plugin.json 與 main.js）" });
    if (typeof dir !== "string") return;
    let manifest: { id: string; name: string };
    try {
      manifest = await invoke<{ id: string; name: string }>("plugin_install_local", { path: dir });
    } catch (e) {
      toastError(`安裝失敗：${e}`);
      return;
    }
    await this.reactivate(manifest.id, manifest.name);
    await this.refresh(false);
  }

  /** 安裝/更新後立即（重新）載入：已載入的先撤舊註冊再跑新版程式碼。 */
  private async reactivate(id: string, name: string): Promise<void> {
    try {
      if (isLoaded(id)) deactivatePlugin(id);
      await activatePlugin(id);
      toastInfo(`外掛「${name}」已安裝並載入`);
    } catch (e) {
      toastError(`外掛已安裝，但載入失敗：${e instanceof Error ? e.message : e}`);
    }
  }

  private async setEnabled(id: string, enabled: boolean): Promise<void> {
    try {
      await invoke("plugin_set_enabled", { id, enabled });
    } catch (e) {
      toastError(`${e}`);
      return;
    }
    if (enabled) {
      try {
        await activatePlugin(id);
        toastInfo("外掛已啟用並載入");
      } catch (e) {
        toastError(`外掛已啟用，但載入失敗：${e instanceof Error ? e.message : e}`);
      }
    } else {
      deactivatePlugin(id);
      toastInfo("外掛已停用（指令與模板已撤下，完全卸載需重新載入專案）");
    }
    await this.refresh(false);
  }

  private async remove(p: InstalledInfo): Promise<void> {
    if (!(await confirmDialog(`移除外掛「${p.name}」？`, { ok: "移除" }))) return;
    try {
      await invoke("plugin_remove", { id: p.id });
    } catch (e) {
      toastError(`移除失敗：${e}`);
      return;
    }
    deactivatePlugin(p.id);
    toastInfo(`外掛「${p.name}」已移除`);
    await this.refresh(false);
  }
}
