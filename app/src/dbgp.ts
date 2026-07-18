// DBGp（Xdebug）協定客戶端：XML 收發、斷點同步、stack/context 查詢。
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import { breakpoints } from "./breakpoints";
import { pathToUri, uriToPath } from "./lsp/client";

export interface StackFrame {
  level: number;
  file: string;
  line: number; // 1-based
  where: string;
}

export interface Variable {
  name: string;
  type: string;
  value: string;
  children: Variable[];
}

export type DbgStatus = "waiting" | "running" | "break" | "stopped";

export class DbgpClient {
  private txid = 1;
  private pending = new Map<number, (doc: Element) => void>();
  private bpIds = new Map<string, string>();
  connected = false;

  onStatus?: (status: DbgStatus, detail?: string) => void;
  onBreak?: (frames: StackFrame[], vars: Variable[]) => void;

  async listen(port = 9003): Promise<void> {
    await listen("dbg-open", () => {
      this.connected = true;
    });
    await listen<string>("dbg-packet", (e) => void this.onPacket(e.payload));
    await listen("dbg-close", () => {
      this.connected = false;
      this.pending.clear();
      this.bpIds.clear();
      this.onStatus?.("waiting");
    });
    breakpoints.onChange((path, line, on) => {
      if (!this.connected) return;
      if (on) void this.setBreakpoint(path, line);
      else void this.removeBreakpoint(path, line);
    });
    breakpoints.onCondition((path, line) => {
      if (!this.connected) return;
      // 條件變更：DBGp 沒有「改條件」指令，先移除再用新條件重設
      void this.removeBreakpoint(path, line).then(() => this.setBreakpoint(path, line));
    });
    await invoke("dbg_listen", { port });
  }

  /** data 若給定，以 base64 附在 `--` 之後（DBGp eval / 條件式斷點的運算式）。 */
  command(cmd: string, args: Record<string, string | number> = {}, data?: string): Promise<Element> {
    const id = this.txid++;
    let line = `${cmd} -i ${id}`;
    for (const [k, v] of Object.entries(args)) line += ` -${k} ${v}`;
    if (data !== undefined) line += ` -- ${utf8ToBase64(data)}`;
    const promise = new Promise<Element>((resolve) => this.pending.set(id, resolve));
    void invoke("dbg_send", { command: line });
    return promise;
  }

  /** 在目前中斷點求值一個 PHP 運算式；失敗回傳 null。 */
  async evaluate(expr: string): Promise<Variable | null> {
    const doc = await this.command("eval", {}, expr);
    if (doc.getAttribute("success") === "0") return null;
    const prop = doc.querySelector("property");
    return prop ? parseProperty(prop) : null;
  }

  run = (): void => void this.command("run");
  stepOver = (): void => void this.command("step_over");
  stepInto = (): void => void this.command("step_into");
  stepOut = (): void => void this.command("step_out");
  stop = (): void => void this.command("stop");

  /** 指定 stack 深度的區域變數。 */
  async contextAt(depth: number): Promise<Variable[]> {
    const doc = await this.command("context_get", { d: depth, c: 0 });
    return [...doc.children].filter((n) => n.tagName === "property").map(parseProperty);
  }

  private async onPacket(xml: string): Promise<void> {
    const doc = new DOMParser().parseFromString(xml, "text/xml").documentElement;
    if (doc.tagName === "init") {
      // 新 session：變數展開深度 1 → 同步斷點 → 起跑
      void this.command("feature_set", { n: "max_depth", v: 1 });
      for (const [path, line] of breakpoints.all()) {
        await this.setBreakpoint(path, line);
      }
      this.onStatus?.("running");
      this.run();
      return;
    }
    if (doc.tagName !== "response") return;

    const id = Number(doc.getAttribute("transaction_id"));
    const waiter = this.pending.get(id);
    this.pending.delete(id);
    waiter?.(doc);

    // run/step 類指令的回應帶執行狀態
    switch (doc.getAttribute("status")) {
      case "break":
        void this.handleBreak();
        break;
      case "stopping":
        this.stop();
        this.onStatus?.("stopped");
        break;
      case "stopped":
        this.onStatus?.("stopped");
        break;
    }
  }

  private async handleBreak(): Promise<void> {
    this.onStatus?.("break");
    const stackDoc = await this.command("stack_get");
    const frames: StackFrame[] = [...stackDoc.querySelectorAll("stack")].map((n) => ({
      level: Number(n.getAttribute("level")),
      file: uriToPath(n.getAttribute("filename") ?? ""),
      line: Number(n.getAttribute("lineno")),
      where: n.getAttribute("where") ?? "",
    }));
    const vars = await this.contextAt(0);
    this.onBreak?.(frames, vars);
  }

  private async setBreakpoint(path: string, line: number): Promise<void> {
    const condition = breakpoints.condition(path, line);
    const doc = await this.command(
      "breakpoint_set",
      { t: condition ? "conditional" : "line", f: pathToUri(path), n: line },
      condition,
    );
    const id = doc.getAttribute("id");
    if (id) this.bpIds.set(`${path}:${line}`, id);
  }

  private async removeBreakpoint(path: string, line: number): Promise<void> {
    const id = this.bpIds.get(`${path}:${line}`);
    if (!id) return;
    this.bpIds.delete(`${path}:${line}`);
    await this.command("breakpoint_remove", { d: id });
  }
}

/** DBGp property 元素 → Variable（值為 base64 時解成 UTF-8）。 */
function parseProperty(node: Element): Variable {
  const children = [...node.children]
    .filter((n) => n.tagName === "property")
    .map(parseProperty);
  let value = "";
  if (!children.length) {
    const raw = node.textContent ?? "";
    value = node.getAttribute("encoding") === "base64" ? decodeBase64(raw) : raw;
  }
  return {
    name: node.getAttribute("name") ?? "",
    type: node.getAttribute("type") ?? "",
    value,
    children,
  };
}

function utf8ToBase64(s: string): string {
  let binary = "";
  for (const byte of new TextEncoder().encode(s)) binary += String.fromCharCode(byte);
  return btoa(binary);
}

function decodeBase64(raw: string): string {
  try {
    const bytes = Uint8Array.from(atob(raw.trim()), (c) => c.charCodeAt(0));
    return new TextDecoder().decode(bytes);
  } catch {
    return raw;
  }
}
