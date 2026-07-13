// PHPUnit 測試執行面板：spawn `phpunit --teamcity`，解析事件流成樹狀結果。
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import type { Editor } from "./editor";
import { toggleToolPanel } from "./toolpanel";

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
  private toolbarStop = document.getElementById("phpunit-stop")! as HTMLButtonElement;
  private summaryEl = document.getElementById("phpunit-summary")!;
  private treeEl = document.getElementById("phpunit-tree")!;
  private logEl = document.getElementById("phpunit-log")!;

  constructor(private editor: Editor) {
    document.getElementById("phpunit-toggle")!.addEventListener("click", () => {
      toggleToolPanel("phpunit");
    });
    this.toolbarRun.addEventListener("click", () => void this.run());
    this.toolbarRunFile.addEventListener("click", () => void this.run(this.editor.activePath ?? undefined));
    this.toolbarStop.addEventListener("click", () => void this.stop());

    void listen<string>("phpunit-line", (e) => this.onLine(e.payload));
    void listen<string>("phpunit-stderr", (e) => this.onLine(e.payload));
    void listen("phpunit-exit", () => {
      this.running = false;
      this.toolbarStop.disabled = true;
      this.render();
    });
  }

  setRoot(root: string): void {
    this.root = root;
  }

  async run(file?: string): Promise<void> {
    if (!this.root) return;
    this.roots = [];
    this.stack = [];
    this.currentTest = null;
    this.logEl.textContent = "";
    this.running = true;
    this.toolbarStop.disabled = false;
    this.render();
    try {
      await invoke("phpunit_run", { root: this.root, file: file ?? null });
    } catch (e) {
      this.running = false;
      this.toolbarStop.disabled = true;
      this.appendLog(`啟動失敗：${e}`);
    }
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
