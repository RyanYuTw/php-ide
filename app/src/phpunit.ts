// PHPUnit 測試執行面板：spawn `phpunit --teamcity`，解析事件流成樹狀結果。
// 另提供編輯器測試 gutter（▶ 單一測試，--filter）。
import { gutter, GutterMarker, type EditorView } from "@codemirror/view";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import type { FileCoverage } from "./coverage";
import type { Editor } from "./editor";
import { toastError, toastInfo } from "./toast";
import { openToolPanel, toggleToolPanel } from "./toolpanel";

type Status = "running" | "passed" | "failed" | "error" | "ignored";

interface PhpUnitNode {
  kind: "suite" | "test";
  name: string;
  status: Status;
  message?: string;
  details?: string;
  file?: string;
  children: PhpUnitNode[];
}

interface TcEvent {
  type: string;
  attrs: Record<string, string>;
}

const ICON: Record<Status, string> = {
  running: "⏳",
  passed: "✔",
  failed: "✘",
  error: "⚠",
  ignored: "◌",
};

function unescapeTc(s: string): string {
  return s
    .replace(/\|n/g, "\n")
    .replace(/\|r/g, "\r")
    .replace(/\|\[/g, "[")
    .replace(/\|\]/g, "]")
    .replace(/\|'/g, "'")
    .replace(/\|\|/g, "|");
}

function parseTeamCityLine(line: string): TcEvent | null {
  const m = /^##teamcity\[(\w+)(.*)\]$/.exec(line.trim());
  if (!m) return null;
  const attrs: Record<string, string> = {};
  const attrRe = /(\w+)='([^']*)'/g;
  let am: RegExpExecArray | null;
  while ((am = attrRe.exec(m[2]))) attrs[am[1]] = unescapeTc(am[2]);
  return { type: m[1], attrs };
}

/** locationHint 形如 php_qn://<url編碼路徑>::\Namespace\Class::method。 */
function parseLocationFile(hint: string | undefined): string | undefined {
  if (!hint) return undefined;
  const m = /^php_qn:\/\/(.+?)::/.exec(hint);
  if (!m) return undefined;
  try {
    return decodeURIComponent(m[1]);
  } catch {
    return m[1];
  }
}

export class PhpUnitPanel {
  private root = "";
  private roots: PhpUnitNode[] = [];
  private stack: PhpUnitNode[] = [];
  private currentTest: PhpUnitNode | null = null;
  private running = false;

  private toolbarRun = document.getElementById("phpunit-run")!;
  private toolbarRunFile = document.getElementById("phpunit-run-file")!;
  private toolbarRerun = document.getElementById("phpunit-rerun-failed")! as HTMLButtonElement;
  private toolbarCoverage = document.getElementById("phpunit-coverage")! as HTMLButtonElement;
  private toolbarCovClear = document.getElementById("phpunit-cov-clear")! as HTMLButtonElement;
  private toolbarStop = document.getElementById("phpunit-stop")! as HTMLButtonElement;
  private coverageMode = false;
  private summaryEl = document.getElementById("phpunit-summary")!;
  private treeEl = document.getElementById("phpunit-tree")!;
  private logEl = document.getElementById("phpunit-log")!;

  constructor(private editor: Editor) {
    panelInstance = this; // 測試 gutter（editor.ts 掛的擴充）由此呼叫 runSingle
    document.getElementById("phpunit-toggle")!.addEventListener("click", () => {
      toggleToolPanel("phpunit");
    });
    this.toolbarRun.addEventListener("click", () => void this.run());
    this.toolbarRunFile.addEventListener("click", () => void this.run(this.editor.activePath ?? undefined));
    this.toolbarRerun.addEventListener("click", () => void this.rerunFailed());
    this.toolbarCoverage.addEventListener("click", () => void this.run(undefined, undefined, true));
    this.toolbarCovClear.addEventListener("click", () => {
      this.editor.clearCoverage();
      this.toolbarCovClear.disabled = true;
    });
    this.toolbarStop.addEventListener("click", () => void this.stop());

    void listen<string>("phpunit-line", (e) => this.onLine(e.payload));
    void listen<string>("phpunit-stderr", (e) => this.onLine(e.payload));
    void listen("phpunit-exit", () => {
      this.running = false;
      this.toolbarStop.disabled = true;
      this.render();
      if (this.coverageMode) void this.loadCoverage();
    });
  }

  setRoot(root: string): void {
    this.root = root;
  }

  async run(file?: string, filter?: string, coverage = false): Promise<void> {
    if (!this.root) return;
    this.roots = [];
    this.stack = [];
    this.currentTest = null;
    this.coverageMode = coverage;
    this.logEl.textContent = "";
    this.running = true;
    this.toolbarStop.disabled = false;
    this.render();
    try {
      await invoke("phpunit_run", {
        root: this.root, file: file ?? null, filter: filter ?? null, coverage,
      });
    } catch (e) {
      this.running = false;
      this.toolbarStop.disabled = true;
      this.appendLog(`啟動失敗：${e}`);
    }
  }

  /** 測試跑完（含覆蓋率）後：解析 clover，套進編輯器 gutter，顯示整體覆蓋率。 */
  private async loadCoverage(): Promise<void> {
    this.coverageMode = false;
    let files: FileCoverage[];
    try {
      files = await invoke<FileCoverage[]>("phpunit_read_coverage");
    } catch (e) {
      toastError(`${e}`);
      return;
    }
    this.editor.applyCoverage(files);
    this.toolbarCovClear.disabled = files.length === 0;
    let covered = 0;
    let total = 0;
    for (const f of files) {
      covered += f.covered.length;
      total += f.covered.length + f.uncovered.length;
    }
    const pct = total ? ((covered / total) * 100).toFixed(1) : "0";
    toastInfo(`覆蓋率 ${pct}%（${covered}/${total} 行，${files.length} 檔）`);
  }

  /** 測試 gutter ▶：跑單一測試方法（開面板看結果）。 */
  runSingle(file: string, method: string): void {
    openToolPanel("phpunit");
    // PhpStorm 慣例的 filter regex：方法名結尾或帶 data set 後綴
    void this.run(file, `::${method}( with data set .*)?$`);
  }

  /** 收集上一輪失敗/錯誤的測試方法名，組 --filter 一次重跑（data set 後綴一併涵蓋）。 */
  private failedMethods(): string[] {
    const methods = new Set<string>();
    const walk = (nodes: PhpUnitNode[]) => {
      for (const n of nodes) {
        if (n.kind === "test" && (n.status === "failed" || n.status === "error")) {
          const base = n.name.split(/[\s(]/, 1)[0];
          if (base) methods.add(base);
        }
        walk(n.children);
      }
    };
    walk(this.roots);
    return [...methods];
  }

  private async rerunFailed(): Promise<void> {
    const methods = this.failedMethods();
    if (methods.length === 0) return;
    const escaped = methods.map((m) => m.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    await this.run(undefined, `::(${escaped.join("|")})( with data set .*)?$`);
  }

  async stop(): Promise<void> {
    await invoke("phpunit_stop").catch(() => {});
    this.running = false;
    this.toolbarStop.disabled = true;
  }

  private appendLog(line: string): void {
    this.logEl.textContent += `${line}\n`;
    this.logEl.scrollTop = this.logEl.scrollHeight;
  }

  private onLine(line: string): void {
    this.appendLog(line);
    const ev = parseTeamCityLine(line);
    if (!ev) return;
    const parent = this.stack.at(-1);
    switch (ev.type) {
      case "testSuiteStarted": {
        const node: PhpUnitNode = { kind: "suite", name: ev.attrs.name, status: "running", children: [] };
        (parent ? parent.children : this.roots).push(node);
        this.stack.push(node);
        break;
      }
      case "testSuiteFinished": {
        const node = this.stack.pop();
        if (node) {
          const bad = node.children.some((c) => c.status === "failed" || c.status === "error");
          node.status = bad ? "failed" : "passed";
        }
        break;
      }
      case "testStarted": {
        const node: PhpUnitNode = {
          kind: "test",
          name: ev.attrs.name,
          status: "running",
          file: parseLocationFile(ev.attrs.locationHint),
          children: [],
        };
        (parent ? parent.children : this.roots).push(node);
        this.currentTest = node;
        break;
      }
      case "testFailed":
        if (this.currentTest) {
          this.currentTest.status = "failed";
          this.currentTest.message = ev.attrs.message;
          this.currentTest.details = ev.attrs.details;
        }
        break;
      case "testIgnored":
        if (this.currentTest) {
          this.currentTest.status = "ignored";
          this.currentTest.message = ev.attrs.message;
        }
        break;
      case "testFinished":
        if (this.currentTest && this.currentTest.status === "running") this.currentTest.status = "passed";
        this.currentTest = null;
        break;
      default:
        return;
    }
    this.render();
  }

  private countAll(): Record<Status, number> {
    const counts: Record<Status, number> = { running: 0, passed: 0, failed: 0, error: 0, ignored: 0 };
    const walk = (nodes: PhpUnitNode[]) => {
      for (const n of nodes) {
        if (n.kind === "test") counts[n.status]++;
        walk(n.children);
      }
    };
    walk(this.roots);
    return counts;
  }

  private render(): void {
    const c = this.countAll();
    const total = c.running + c.passed + c.failed + c.error + c.ignored;
    this.toolbarRerun.disabled = this.running || c.failed + c.error === 0;
    this.summaryEl.textContent = this.running
      ? `執行中… 共 ${total} 測試．通過 ${c.passed}．失敗 ${c.failed + c.error}`
      : total === 0
        ? "尚未執行測試"
        : `共 ${total} 測試．通過 ${c.passed}．失敗 ${c.failed + c.error}．忽略 ${c.ignored}`;

    this.treeEl.innerHTML = "";
    for (const node of this.roots) this.treeEl.appendChild(this.renderNode(node, 0));
  }

  private renderNode(node: PhpUnitNode, depth: number): HTMLElement {
    const wrap = document.createElement("div");
    const row = document.createElement("div");
    row.className = "phpunit-node";
    row.style.paddingLeft = `${depth * 14 + 6}px`;
    const icon = document.createElement("span");
    icon.className = `phpunit-icon phpunit-${node.status}`;
    icon.textContent = ICON[node.status];
    const label = document.createElement("span");
    label.className = "phpunit-name";
    label.textContent = node.name;
    row.append(icon, label);
    if (node.kind === "test") {
      row.addEventListener("click", () => void this.jumpTo(node));
    }
    wrap.appendChild(row);
    if (node.message && (node.status === "failed" || node.status === "error")) {
      const msg = document.createElement("div");
      msg.className = "phpunit-message";
      msg.style.paddingLeft = `${depth * 14 + 24}px`;
      msg.textContent = node.message;
      wrap.appendChild(msg);
    }
    for (const child of node.children) wrap.appendChild(this.renderNode(child, depth + 1));
    return wrap;
  }

  private async jumpTo(node: PhpUnitNode): Promise<void> {
    if (!node.file) return;
    let line = 0;
    try {
      const text = await invoke<string>("read_file", { path: node.file });
      const methodName = node.name.split(/[\s(]/, 1)[0];
      const idx = text.split("\n").findIndex((l) => l.includes(`function ${methodName}`));
      if (idx >= 0) line = idx;
    } catch {
      // 找不到檔案內容就退回開檔首行
    }
    void this.editor.open(node.file, { path: node.file, line, character: 0 });
  }
}

// ── 測試 gutter：test 方法行顯示 ▶，點擊跑單一測試 ─────
let panelInstance: PhpUnitPanel | null = null;

/** 命中回傳測試方法名：`function testXxx(` 或前一非空行有 `#[Test]` 屬性。 */
function testMethodAt(view: EditorView, lineFrom: number): string | null {
  const doc = view.state.doc;
  const line = doc.lineAt(lineFrom);
  const m = /^\s*(?:public\s+)?(?:static\s+)?function\s+(\w+)\s*\(/.exec(line.text);
  if (!m) return null;
  if (m[1].startsWith("test")) return m[1];
  // 屬性寫法：往上找最近的非空行是否為 #[Test]（中間允許其他屬性行）
  for (let n = line.number - 1; n >= Math.max(1, line.number - 5); n--) {
    const prev = doc.line(n).text.trim();
    if (prev === "") break;
    if (/^#\[\s*(PHPUnit\\Framework\\Attributes\\)?Test\b/.test(prev)) return m[1];
    if (!prev.startsWith("#[")) break;
  }
  return null;
}

const runTestMarker = new (class extends GutterMarker {
  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-test-run";
    span.textContent = "▶";
    span.title = "執行此測試";
    return span;
  }
})();

/** editor.ts 對測試檔掛的 gutter 擴充。 */
export function phpunitGutter(path: string) {
  return gutter({
    class: "cm-test-gutter",
    lineMarker: (view, block) => (testMethodAt(view, block.from) ? runTestMarker : null),
    lineMarkerChange: (update) => update.docChanged,
    domEventHandlers: {
      mousedown(view, block) {
        const method = testMethodAt(view, block.from);
        if (!method || !panelInstance) return false;
        panelInstance.runSingle(path, method);
        return true;
      },
    },
  });
}
