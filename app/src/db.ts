// Database Tools 面板：MySQL 連線、資料庫/table 瀏覽、SQL 查詢。
// 密碼只留在記憶體，不寫入設定檔。
import { invoke } from "@tauri-apps/api/core";

import { toggleToolPanel } from "./toolpanel";

interface QueryResult {
  columns: string[];
  rows: string[][];
  affected: number;
  truncated: boolean;
}

export class DbPanel {
  private form = document.getElementById("db-form")!;
  private host = document.getElementById("db-host") as HTMLInputElement;
  private port = document.getElementById("db-port") as HTMLInputElement;
  private user = document.getElementById("db-user") as HTMLInputElement;
  private password = document.getElementById("db-password") as HTMLInputElement;
  private connectBtn = document.getElementById("db-connect") as HTMLButtonElement;
  private statusEl = document.getElementById("db-status")!;
  private browser = document.getElementById("db-browser")!;
  private dbSelect = document.getElementById("db-select") as HTMLSelectElement;
  private tablesEl = document.getElementById("db-tables")!;
  private sqlInput = document.getElementById("db-sql") as HTMLTextAreaElement;
  private runBtn = document.getElementById("db-run") as HTMLButtonElement;
  private resultEl = document.getElementById("db-result")!;
  private connected = false;

  constructor() {
    document.getElementById("db-toggle")!.addEventListener("click", () => {
      toggleToolPanel("db");
    });
    this.connectBtn.addEventListener("click", () => void this.connect());
    this.dbSelect.addEventListener("change", () => void this.loadTables());
    this.runBtn.addEventListener("click", () => void this.run());
    this.sqlInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
        e.preventDefault();
        void this.run();
      }
    });
  }

  private async connect(): Promise<void> {
    this.connectBtn.disabled = true;
    this.statusEl.textContent = "連線中…";
    try {
      const dbs = await invoke<string[]>("db_connect", {
        host: this.host.value || "127.0.0.1",
        port: Number(this.port.value) || 3306,
        user: this.user.value || "root",
        password: this.password.value,
        database: null,
      });
      this.connected = true;
      this.statusEl.textContent = "已連線";
      this.form.classList.add("db-connected");
      this.browser.style.display = "";
      this.dbSelect.replaceChildren(
        ...dbs.map((d) => {
          const opt = document.createElement("option");
          opt.value = d;
          opt.textContent = d;
          return opt;
        }),
      );
      await this.loadTables();
    } catch (e) {
      this.statusEl.textContent = `連線失敗：${e}`;
    } finally {
      this.connectBtn.disabled = false;
    }
  }

  private async loadTables(): Promise<void> {
    const db = this.dbSelect.value;
    this.tablesEl.replaceChildren();
    if (!db) return;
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
      row.title = `SELECT * FROM \`${t}\` LIMIT 100`;
      row.addEventListener("click", () => {
        this.sqlInput.value = `SELECT * FROM \`${t}\` LIMIT 100`;
        void this.run();
      });
      this.tablesEl.append(row);
    }
  }

  private async run(): Promise<void> {
    const sql = this.sqlInput.value.trim();
    if (!sql || !this.connected) return;
    this.runBtn.disabled = true;
    this.resultEl.replaceChildren();
    try {
      const res = await invoke<QueryResult>("db_query", {
        sql,
        database: this.dbSelect.value || null,
      });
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
    const note = document.createElement("div");
    note.className = "db-note";
    note.textContent = `${res.rows.length} 列${res.truncated ? "（已截斷至 500）" : ""}`;
    this.resultEl.append(note);
  }
}
