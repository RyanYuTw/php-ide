// HTTP Client：.http/.rest 檔案，`###` 分隔請求；gutter ▶ 或 Cmd+Enter 執行，
// 回應（狀態、耗時、headers、body）顯示在右側工具面板。
import { Prec, type Extension, type Text } from "@codemirror/state";
import { EditorView, gutter, GutterMarker, keymap } from "@codemirror/view";
import { invoke } from "@tauri-apps/api/core";

import { openToolPanel, toggleToolPanel } from "./toolpanel";

export interface HttpRequest {
  method: string;
  url: string;
  headers: [string, string][];
  body: string | null;
  /** METHOD 行（0-based） */
  line: number;
  /** 所屬區塊的行範圍（Cmd+Enter 找游標所在請求用） */
  blockStart: number;
  blockEnd: number;
}

interface HttpResponse {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: string;
  elapsedMs: number;
  truncated: boolean;
}

const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE", "HEAD", "OPTIONS"]);

/** 解析 .http 內容：`###` 分隔區塊，每塊「METHOD URL → headers → 空行 → body」。 */
export function parseRequests(text: string): HttpRequest[] {
  const lines = text.split("\n");
  const requests: HttpRequest[] = [];
  let start = 0;
  for (let end = 0; end <= lines.length; end++) {
    if (end < lines.length && !lines[end]!.startsWith("###")) continue;
    let i = start;
    const skippable = (s: string) => s === "" || s.startsWith("#") || s.startsWith("//");
    while (i < end && skippable(lines[i]!.trim())) i++;
    const m = i < end ? /^([A-Z]+)\s+(\S+)/.exec(lines[i]!.trim()) : null;
    if (m && METHODS.has(m[1]!)) {
      const req: HttpRequest = {
        method: m[1]!,
        url: m[2]!,
        headers: [],
        body: null,
        line: i,
        blockStart: start,
        blockEnd: end,
      };
      i++;
      while (i < end && lines[i]!.trim() !== "") {
        const h = /^([\w-]+)\s*:\s*(.*)$/.exec(lines[i]!.trim());
        if (h) req.headers.push([h[1]!, h[2]!]);
        i++;
      }
      while (i < end && lines[i]!.trim() === "") i++;
      if (i < end) {
        const body = lines.slice(i, end).join("\n").trimEnd();
        if (body) req.body = body;
      }
      requests.push(req);
    }
    start = end + 1;
  }
  return requests;
}

/** 檔內變數：`@name = value` 行（VS Code REST Client 慣例，通常放檔案開頭）。 */
export function parseFileVars(text: string): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const m = /^@([\w.-]+)\s*=\s*(.*)$/.exec(line.trim());
    if (m) vars[m[1]!] = m[2]!.trim();
  }
  return vars;
}

const VAR_RE = /\{\{\s*(\$?[\w.-]+)\s*\}\}/g;

/** 動態變數（PhpStorm 慣例）。 */
function dynamicVar(name: string): string | null {
  switch (name) {
    case "$uuid":
      return crypto.randomUUID();
    case "$timestamp":
      return Math.floor(Date.now() / 1000).toString();
    case "$randomInt":
      return Math.floor(Math.random() * 1001).toString();
    default:
      return null;
  }
}

/** 把 `{{name}}` 換成變數值；解不開的收進 missing。 */
export function substitute(
  input: string,
  vars: Record<string, string>,
  missing: Set<string>,
): string {
  return input.replace(VAR_RE, (whole, name: string) => {
    const value = name.startsWith("$") ? dynamicVar(name) : vars[name];
    if (value == null) {
      missing.add(name);
      return whole;
    }
    return value;
  });
}

// doc（immutable Text）→ 解析結果快取
const parseCache = new WeakMap<Text, HttpRequest[]>();

function requestsFor(doc: Text): HttpRequest[] {
  let reqs = parseCache.get(doc);
  if (!reqs) {
    reqs = parseRequests(doc.toString());
    parseCache.set(doc, reqs);
  }
  return reqs;
}

// ── 回應面板 ────────────────────────────────────────

let panelInstance: HttpPanel | null = null;

export class HttpPanel {
  private result = document.getElementById("http-result")!;
  private envSelect = document.getElementById("http-env") as HTMLSelectElement;
  private root = "";

  constructor() {
    panelInstance = this;
    document.getElementById("http-toggle")!.addEventListener("click", () =>
      toggleToolPanel("http")
    );
    this.envSelect.addEventListener("change", () => {
      if (this.root) localStorage.setItem(`httpEnv:${this.root}`, this.envSelect.value);
    });
  }

  setRoot(root: string): void {
    this.root = root;
    void this.loadEnvs();
  }

  /** 讀 http-client.env.json（+ private 覆蓋版）；回傳環境 → 變數表。 */
  private async readEnvFiles(): Promise<Record<string, Record<string, string>>> {
    const envs: Record<string, Record<string, string>> = {};
    for (const name of ["http-client.env.json", "http-client.private.env.json"]) {
      try {
        const text = await invoke<string>("read_file", { path: `${this.root}/${name}` });
        const parsed = JSON.parse(text) as Record<string, Record<string, unknown>>;
        for (const [env, vars] of Object.entries(parsed)) {
          envs[env] = { ...envs[env] };
          for (const [k, v] of Object.entries(vars)) envs[env]![k] = String(v);
        }
      } catch {
        /* 檔案不存在或 JSON 壞掉：跳過 */
      }
    }
    return envs;
  }

  /** 環境下拉重建（保留原選擇；記憶存 localStorage）。 */
  private async loadEnvs(): Promise<void> {
    const envs = await this.readEnvFiles();
    const names = Object.keys(envs);
    const remembered = localStorage.getItem(`httpEnv:${this.root}`) ?? "";
    this.envSelect.replaceChildren(
      new Option("（無環境）", ""),
      ...names.map((n) => new Option(n, n)),
    );
    this.envSelect.value = names.includes(remembered) ? remembered : "";
    this.envSelect.style.display = names.length ? "" : "none";
  }

  async run(req: HttpRequest, fileVars: Record<string, string> = {}): Promise<void> {
    openToolPanel("http");

    // 每次送出重讀環境檔（編輯即生效）並重建下拉
    const envs = await this.readEnvFiles();
    await this.loadEnvs();
    const envVars = envs[this.envSelect.value] ?? {};
    // 檔內變數的值可引用環境變數（{{host}} 之類），先展開一層
    const missing = new Set<string>();
    const vars: Record<string, string> = { ...envVars };
    for (const [k, v] of Object.entries(fileVars)) vars[k] = substitute(v, envVars, missing);

    const reqUrl = substitute(req.url, vars, missing);
    const reqHeaders: [string, string][] = req.headers.map(([k, v]) => [
      k,
      substitute(v, vars, missing),
    ]);
    const reqBody = req.body === null ? null : substitute(req.body, vars, missing);

    this.result.replaceChildren();
    const title = document.createElement("div");
    title.className = "http-req-line";
    title.textContent = `${req.method} ${reqUrl}`;

    if (missing.size > 0) {
      const err = document.createElement("div");
      err.className = "http-error";
      err.textContent =
        `未定義的變數：${[...missing].join("、")}\n` +
        "→ 檔內以「@名稱 = 值」定義，或在專案根目錄 http-client.env.json 設環境變數後於上方選擇環境";
      this.result.append(title, err);
      return;
    }

    const pending = document.createElement("div");
    pending.className = "http-pending";
    pending.textContent = "送出中…";
    this.result.append(title, pending);

    let res: HttpResponse;
    try {
      res = await invoke<HttpResponse>("http_request", {
        method: req.method,
        url: reqUrl,
        headers: reqHeaders,
        body: reqBody,
      });
    } catch (e) {
      pending.remove();
      const err = document.createElement("div");
      err.className = "http-error";
      err.textContent = `請求失敗：${e instanceof Error ? e.message : String(e)}`;
      this.result.append(err);
      return;
    }
    pending.remove();

    const status = document.createElement("div");
    status.className = "http-status";
    status.classList.add(res.status < 300 ? "ok" : res.status < 400 ? "redirect" : "err");
    status.textContent = `${res.status} ${res.statusText} · ${res.elapsedMs}ms`;

    const headers = document.createElement("details");
    headers.className = "http-headers";
    const summary = document.createElement("summary");
    summary.textContent = `Headers（${res.headers.length}）`;
    headers.append(summary);
    for (const [k, v] of res.headers) {
      const row = document.createElement("div");
      row.className = "http-header-row";
      row.textContent = `${k}: ${v}`;
      headers.append(row);
    }

    const body = document.createElement("pre");
    body.className = "http-body";
    body.textContent = prettify(res.body) + (res.truncated ? "\n…（回應過大，已截斷）" : "");

    this.result.append(status, headers, body);
  }
}

/** JSON 回應排版；不是 JSON 就原樣。 */
function prettify(body: string): string {
  const t = body.trimStart();
  if (t.startsWith("{") || t.startsWith("[")) {
    try {
      return JSON.stringify(JSON.parse(body), null, 2);
    } catch {
      /* 不是合法 JSON */
    }
  }
  return body;
}

// ── 編輯器擴充：gutter ▶ 與 Cmd+Enter ────────────────

const runMarker = new (class extends GutterMarker {
  toDOM() {
    const el = document.createElement("span");
    el.className = "http-run-marker";
    el.textContent = "▶";
    el.title = "送出請求（⌘Enter）";
    return el;
  }
})();

export function httpExtensions(): Extension[] {
  const runAtLine = (view: EditorView, line: number): boolean => {
    const req = requestsFor(view.state.doc).find(
      (r) => r.blockStart <= line && line < r.blockEnd
    );
    if (!req) return false;
    void panelInstance?.run(req, parseFileVars(view.state.doc.toString()));
    return true;
  };
  return [
    gutter({
      class: "cm-http-gutter",
      lineMarker: (view, block) => {
        const line = view.state.doc.lineAt(block.from).number - 1;
        return requestsFor(view.state.doc).some((r) => r.line === line) ? runMarker : null;
      },
      lineMarkerChange: (update) => update.docChanged,
      domEventHandlers: {
        mousedown(view, block) {
          return runAtLine(view, view.state.doc.lineAt(block.from).number - 1);
        },
      },
    }),
    // 要蓋過 defaultKeymap 的 Mod-Enter（insertBlankLine）
    Prec.high(
      keymap.of([
        {
          key: "Mod-Enter",
          run: (view) =>
            runAtLine(view, view.state.doc.lineAt(view.state.selection.main.head).number - 1),
        },
      ])
    ),
  ];
}
