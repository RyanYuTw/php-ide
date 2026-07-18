// Database Tools 面板：MySQL / PostgreSQL / SQLite 連線、資料庫/table 瀏覽、SQL 查詢。
// 密碼只留在記憶體，不寫入設定檔。
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";

import { toastError, toastInfo } from "./toast";
import { toggleToolPanel } from "./toolpanel";

type Engine = "mysql" | "postgres" | "sqlite";

interface QueryResult {
  columns: string[];
  rows: string[][];
  affected: number;
  truncated: boolean;
}

export class DbPanel {
  private engineSelect = document.getElementById("db-engine") as HTMLSelectElement;
  private rowHost = document.getElementById("db-row-host")!;
  private rowAuth = document.getElementById("db-row-auth")!;
  private rowDatabase = document.getElementById("db-row-database")!;
  private rowPath = document.getElementById("db-row-path")!;
  private rowSshToggle = document.getElementById("db-row-ssh-toggle")!;
  private form = document.getElementById("db-form")!;
  private host = document.getElementById("db-host") as HTMLInputElement;
  private port = document.getElementById("db-port") as HTMLInputElement;
  private user = document.getElementById("db-user") as HTMLInputElement;
  private password = document.getElementById("db-password") as HTMLInputElement;
  private database = document.getElementById("db-database") as HTMLInputElement;
  private path = document.getElementById("db-path") as HTMLInputElement;
  private pathBrowse = document.getElementById("db-path-browse") as HTMLButtonElement;
  private sshEnabled = document.getElementById("db-ssh-enabled") as HTMLInputElement;
  private rowSshHost = document.getElementById("db-row-ssh-host")!;
  private rowSshUser = document.getElementById("db-row-ssh-user")!;
  private rowSshIdentity = document.getElementById("db-row-ssh-identity")!;
  private sshHost = document.getElementById("db-ssh-host") as HTMLInputElement;
  private sshPort = document.getElementById("db-ssh-port") as HTMLInputElement;
  private sshUser = document.getElementById("db-ssh-user") as HTMLInputElement;
  private sshIdentity = document.getElementById("db-ssh-identity") as HTMLInputElement;
  private sshIdentityBrowse = document.getElementById("db-ssh-identity-browse") as HTMLButtonElement;
  private connectBtn = document.getElementById("db-connect") as HTMLButtonElement;
  private statusEl = document.getElementById("db-status")!;
  private browser = document.getElementById("db-browser")!;
  private dbSelectWrap = document.getElementById("db-select-wrap")!;
  private dbSelectInput = document.getElementById("db-select-input") as HTMLInputElement;
  private dbSelectList = document.getElementById("db-select-list")!;
  private tablesEl = document.getElementById("db-tables")!;
  private sqlInput = document.getElementById("db-sql") as HTMLTextAreaElement;
  private runBtn = document.getElementById("db-run") as HTMLButtonElement;
  private resultEl = document.getElementById("db-result")!;
  private connected = false;
  private currentEngine: Engine = "mysql";
  private allDatabases: string[] = [];
  private selectedDatabase = "";
  /** table 瀏覽模式（分頁）：手動執行 SQL 即退出 */
  private browseTable: string | null = null;
  private browseOffset = 0;
  private lastResult: QueryResult | null = null;
  private static readonly PAGE = 100;

  constructor() {
    document.getElementById("db-toggle")!.addEventListener("click", () => {
      toggleToolPanel("db");
    });
    this.engineSelect.addEventListener("change", () => this.updateFieldsForEngine());
    this.updateFieldsForEngine();
    this.pathBrowse.addEventListener("click", () => void this.browsePath());
    this.sshIdentityBrowse.addEventListener("click", () => void this.browseIdentity());
    this.sshEnabled.addEventListener("change", () => this.updateSshFields());
    this.connectBtn.addEventListener("click", () => void this.connect());
    this.dbSelectInput.addEventListener("input", () => this.renderDbList(this.dbSelectInput.value));
    this.dbSelectInput.addEventListener("focus", () => this.renderDbList(this.dbSelectInput.value));
    this.dbSelectInput.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.dbSelectInput.blur();
    });
    this.dbSelectInput.addEventListener("blur", () => this.hideDbList());
    this.runBtn.addEventListener("click", () => void this.run());
    this.sqlInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        void this.run();
      }
    });
  }

  /** SQLite 是本機檔案，沒有主機/帳密/database，也用不到 SSH 隧道。 */
  private updateFieldsForEngine(): void {
    const engine = this.engineSelect.value as Engine;
    const isSqlite = engine === "sqlite";
    this.rowHost.style.display = isSqlite ? "none" : "";
    this.rowAuth.style.display = isSqlite ? "none" : "";
    this.rowDatabase.style.display = isSqlite ? "none" : "";
    this.rowPath.style.display = isSqlite ? "" : "none";
    this.rowSshToggle.style.display = isSqlite ? "none" : "";
    if (isSqlite) this.sshEnabled.checked = false;
    this.database.placeholder = engine === "postgres" ? "database（選填，預設 postgres）" : "database（選填）";
    this.updateSshFields();
    this.port.placeholder = engine === "postgres" ? "5432" : "3306";
  }

  private updateSshFields(): void {
    const show = this.sshEnabled.checked && this.engineSelect.value !== "sqlite";
    this.rowSshHost.style.display = show ? "" : "none";
    this.rowSshUser.style.display = show ? "" : "none";
    this.rowSshIdentity.style.display = show ? "" : "none";
  }

  private async browsePath(): Promise<void> {
    const file = await openDialog({
      directory: false,
      title: "選擇 SQLite 檔案",
      filters: [{ name: "SQLite", extensions: ["sqlite", "sqlite3", "db"] }],
    });
    if (typeof file === "string") this.path.value = file;
  }

  private async browseIdentity(): Promise<void> {
    const file = await openDialog({ directory: false, title: "選擇 SSH identity file" });
    if (typeof file === "string") this.sshIdentity.value = file;
  }

  /** 識別字加引號：Postgres 用雙引號，MySQL/SQLite 用反引號（SQLite 相容 MySQL 語法）。 */
  private quoteIdent(name: string): string {
    return this.currentEngine === "postgres" ? `"${name}"` : `\`${name}\``;
  }

  /** 資料庫下拉改成可搜尋：輸入框 focus/輸入時展開篩選後的清單。 */
  private renderDbList(filter: string): void {
    const q = filter.trim().toLowerCase();
    const matches = q ? this.allDatabases.filter((d) => d.toLowerCase().includes(q)) : this.allDatabases;
    this.dbSelectList.replaceChildren(
      ...matches.map((d) => {
        const item = document.createElement("div");
        item.className = "db-select-item" + (d === this.selectedDatabase ? " current" : "");
        item.textContent = d;
        // mousedown 先於 input 的 blur 觸發，才能在清單收起前吃到點擊
        item.addEventListener("mousedown", (e) => {
          e.preventDefault();
          this.selectDatabase(d);
        });
        return item;
      }),
    );
    if (matches.length === 0) {
      const empty = document.createElement("div");
      empty.className = "db-select-empty";
      empty.textContent = "沒有符合的資料庫";
      this.dbSelectList.append(empty);
    }
    this.dbSelectList.style.display = "";
  }

  private hideDbList(): void {
    this.dbSelectList.style.display = "none";
  }

  private selectDatabase(name: string): void {
    this.selectedDatabase = name;
    this.dbSelectInput.value = name;
    this.hideDbList();
    void this.onDatabaseChange();
  }

  private async connect(): Promise<void> {
    this.connectBtn.disabled = true;
    this.statusEl.textContent = "連線中…";
    const engine = this.engineSelect.value as Engine;
    try {
      const useSsh = this.sshEnabled.checked && engine !== "sqlite";
      const dbs = await invoke<string[]>("db_connect", {
        engine,
        host: this.host.value || "127.0.0.1",
        port: Number(this.port.value) || (engine === "postgres" ? 5432 : 3306),
        user: this.user.value || "root",
        password: this.password.value,
        database: this.database.value || null,
        path: engine === "sqlite" ? this.path.value : null,
        sshHost: useSsh ? this.sshHost.value : null,
        sshPort: useSsh ? Number(this.sshPort.value) || 22 : null,
        sshUser: useSsh ? this.sshUser.value || null : null,
        sshIdentity: useSsh ? this.sshIdentity.value || null : null,
      });
      this.connected = true;
      this.currentEngine = engine;
      this.statusEl.textContent = "已連線";
      this.form.classList.add("db-connected");
      this.browser.style.display = "";
      this.dbSelectWrap.style.display = engine === "sqlite" ? "none" : "";
      this.allDatabases = dbs;
      let selected = dbs[0] ?? "";
      if (engine === "postgres") {
        const current = this.database.value.trim() || "postgres";
        if (dbs.includes(current)) selected = current;
      }
      this.selectedDatabase = selected;
      this.dbSelectInput.value = selected;
      this.hideDbList();
      await this.loadTables();
    } catch (e) {
      this.statusEl.textContent = `連線失敗：${e}`;
    } finally {
      this.connectBtn.disabled = false;
    }
  }

  /** MySQL 換 database 只需重查 tables；Postgres 不支援跨庫查詢，換庫要整個重連。 */
  private async onDatabaseChange(): Promise<void> {
    if (this.currentEngine === "postgres") {
      this.database.value = this.selectedDatabase;
      await this.connect();
      return;
    }
    await this.loadTables();
  }

  private async loadTables(): Promise<void> {
    const db = this.selectedDatabase;
    this.tablesEl.replaceChildren();
    if (this.currentEngine !== "sqlite" && !db) return;
    let tables: string[] = [];
    try {
      tables = await invoke<string[]>("db_tables", { database: db });
    } catch (e) {
      this.statusEl.textContent = `讀取 tables 失敗：${e}`;
      return;
    }
    for (const t of tables) {
      const row = document.createElement("div");
      row.className = "db-table-row";
      row.textContent = t;
      row.title = `瀏覽 ${t}（每頁 ${DbPanel.PAGE} 列）`;
      row.addEventListener("click", () => {
        this.browseTable = t;
        this.browseOffset = 0;
        void this.browse();
      });
      this.tablesEl.append(row);
    }
  }

  private async run(): Promise<void> {
    this.browseTable = null; // 手動執行 SQL 退出瀏覽模式
    await this.exec(this.sqlInput.value.trim());
  }

  /** table 瀏覽模式：LIMIT/OFFSET 分頁，SQL 欄同步顯示目前查詢。 */
  private async browse(): Promise<void> {
    if (!this.browseTable) return;
    const sql = `SELECT * FROM ${this.quoteIdent(this.browseTable)} LIMIT ${DbPanel.PAGE} OFFSET ${this.browseOffset}`;
    this.sqlInput.value = sql;
    await this.exec(sql);
  }

  private async exec(sql: string): Promise<void> {
    if (!sql || !this.connected) return;
    this.runBtn.disabled = true;
    this.resultEl.replaceChildren();
    try {
      const res = await invoke<QueryResult>("db_query", {
        sql,
        database: this.currentEngine === "mysql" ? this.selectedDatabase || null : null,
      });
      this.lastResult = res;
      this.renderResult(res);
    } catch (e) {
      const err = document.createElement("div");
      err.className = "db-error";
      err.textContent = `${e}`;
      this.resultEl.append(err);
    } finally {
      this.runBtn.disabled = false;
    }
  }

  /** 查詢結果（最後一次）另存 CSV。 */
  private async exportCsv(): Promise<void> {
    const res = this.lastResult;
    if (!res || res.columns.length === 0) return;
    const esc = (v: string) => (/[",\n\r]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);
    const csv = `${[res.columns, ...res.rows].map((r) => r.map(esc).join(",")).join("\n")}\n`;
    const file = await saveDialog({
      defaultPath: `${this.browseTable ?? "query"}.csv`,
      filters: [{ name: "CSV", extensions: ["csv"] }],
    });
    if (!file) return;
    try {
      await invoke("write_file", { path: file, content: csv });
      toastInfo(`已匯出 ${res.rows.length} 列：${file.split("/").pop()}`);
    } catch (e) {
      toastError(`匯出失敗：${e}`);
    }
  }

  private renderResult(res: QueryResult): void {
    if (res.columns.length === 0) {
      const note = document.createElement("div");
      note.className = "db-note";
      note.textContent = `完成，影響 ${res.affected} 列`;
      this.resultEl.append(note);
      return;
    }
    const table = document.createElement("table");
    table.className = "db-grid";
    const thead = document.createElement("thead");
    const hr = document.createElement("tr");
    for (const c of res.columns) {
      const th = document.createElement("th");
      th.textContent = c;
      hr.append(th);
    }
    thead.append(hr);
    const tbody = document.createElement("tbody");
    for (const row of res.rows) {
      const tr = document.createElement("tr");
      for (const cell of row) {
        const td = document.createElement("td");
        td.textContent = cell;
        td.title = cell;
        tr.append(td);
      }
      tbody.append(tr);
    }
    table.append(thead, tbody);
    this.resultEl.append(table);

    const bar = document.createElement("div");
    bar.className = "db-result-bar";
    if (this.browseTable) {
      const prev = document.createElement("button");
      prev.textContent = "‹ 上一頁";
      prev.disabled = this.browseOffset === 0;
      prev.addEventListener("click", () => {
        this.browseOffset = Math.max(0, this.browseOffset - DbPanel.PAGE);
        void this.browse();
      });
      const next = document.createElement("button");
      next.textContent = "下一頁 ›";
      next.disabled = res.rows.length < DbPanel.PAGE;
      next.addEventListener("click", () => {
        this.browseOffset += DbPanel.PAGE;
        void this.browse();
      });
      const pos = document.createElement("span");
      pos.className = "db-note";
      pos.textContent = `${this.browseTable}：第 ${this.browseOffset + 1}–${this.browseOffset + res.rows.length} 列`;
      bar.append(prev, next, pos);
    } else {
      const note = document.createElement("span");
      note.className = "db-note";
      note.textContent = `${res.rows.length} 列${res.truncated ? "（已截斷至 500）" : ""}`;
      bar.append(note);
    }
    const exportBtn = document.createElement("button");
    exportBtn.textContent = "匯出 CSV";
    exportBtn.addEventListener("click", () => void this.exportCsv());
    bar.append(exportBtn);
    this.resultEl.append(bar);
  }
}
