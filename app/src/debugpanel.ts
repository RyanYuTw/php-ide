// 除錯面板：step 工具列、call stack、變數檢視、監看式、Evaluate Expression。session 連上自動顯示。
import { listen } from "@tauri-apps/api/event";

import { DbgpClient, type StackFrame, type Variable } from "./dbgp";
import { Editor } from "./editor";
import { watches, type WatchEntry } from "./watches";

const STATUS_TEXT: Record<string, string> = {
  waiting: "等待 Xdebug 連線（port 9003）",
  running: "執行中…",
  break: "已暫停",
  stopped: "已結束",
};

export class DebugPanel {
  private stackEl = document.getElementById("debug-stack")!;
  private varsEl = document.getElementById("debug-vars")!;
  private statusEl = document.getElementById("debug-status")!;
  private watchesEl = document.getElementById("debug-watches")!;
  private watchInputEl = document.getElementById("debug-watch-input") as HTMLInputElement;
  private evalInputEl = document.getElementById("debug-eval-input") as HTMLInputElement;
  private evalResultEl = document.getElementById("debug-eval-result")!;
  private frames: StackFrame[] = [];
  private paused = false;

  constructor(private dbg: DbgpClient, private editor: Editor) {
    for (const btn of document.querySelectorAll<HTMLButtonElement>("#debug-toolbar button")) {
      btn.addEventListener("click", () => this.exec(btn.dataset.cmd!));
    }

    dbg.onStatus = (status) => {
      this.statusEl.textContent = STATUS_TEXT[status] ?? status;
      this.paused = status === "break";
      if (status !== "break") {
        this.editor.clearDebugLine();
        if (status !== "running") this.render([], []);
      }
    };
    dbg.onBreak = (frames, vars) => {
      this.render(frames, vars);
      const top = frames[0];
      if (top) void this.editor.showDebugLine(top.file, top.line);
      void this.refreshWatches();
    };

    void listen("dbg-open", () => document.body.classList.add("debugging"));
    void listen("dbg-close", () => {
      this.editor.clearDebugLine();
      this.render([], []);
      document.body.classList.remove("debugging");
    });

    // activity bar 圖示：與 session 自動開關的行為互不干擾，純粹手動顯示/隱藏面板
    document.getElementById("debug-toggle")!.addEventListener("click", () => {
      document.body.classList.toggle("debugging");
    });

    watches.onChange((list) => this.renderWatches(list));
    this.watchInputEl.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      const expr = this.watchInputEl.value.trim();
      if (!expr) return;
      watches.add(expr);
      this.watchInputEl.value = "";
      if (this.paused) void this.refreshWatches();
    });
    this.evalInputEl.addEventListener("keydown", (e) => {
      if (e.key !== "Enter") return;
      const expr = this.evalInputEl.value.trim();
      if (expr) void this.runEval(expr);
    });
  }

  private renderWatches(list: WatchEntry[]): void {
    this.watchesEl.replaceChildren(
      ...list.map((w, i) => {
        const row = document.createElement("div");
        row.className = "debug-var debug-watch";
        const name = document.createElement("span");
        name.className = "var-name";
        name.textContent = w.expr;
        row.appendChild(name);
        if (w.error) {
          const err = document.createElement("span");
          err.className = "var-value debug-watch-error";
          err.textContent = " <錯誤>";
          row.appendChild(err);
        } else if (w.value !== undefined) {
          const type = document.createElement("span");
          type.className = "var-type";
          type.textContent = w.type ?? "";
          const value = document.createElement("span");
          value.className = "var-value";
          value.textContent = ` = ${w.value}`;
          row.append(type, value);
        }
        const rm = document.createElement("button");
        rm.className = "debug-watch-remove";
        rm.textContent = "×";
        rm.title = "移除監看";
        rm.addEventListener("click", () => watches.remove(i));
        row.appendChild(rm);
        return row;
      }),
    );
  }

  private async refreshWatches(): Promise<void> {
    const list = watches.all();
    for (let i = 0; i < list.length; i++) {
      const result = await this.dbg.evaluate(list[i].expr);
      if (result) watches.setResult(i, { value: result.value, type: result.type, error: false });
      else watches.setResult(i, { value: undefined, type: undefined, error: true });
    }
  }

  private async runEval(expr: string): Promise<void> {
    const result = await this.dbg.evaluate(expr);
    this.evalResultEl.replaceChildren();
    if (!result) {
      const err = document.createElement("div");
      err.className = "debug-watch-error";
      err.textContent = "求值失敗（需在中斷點暫停中）";
      this.evalResultEl.appendChild(err);
      return;
    }
    this.evalResultEl.appendChild(renderVar(result, 0));
  }

  private exec(cmd: string): void {
    const actions: Record<string, () => void> = {
      run: this.dbg.run,
      step_over: this.dbg.stepOver,
      step_into: this.dbg.stepInto,
      step_out: this.dbg.stepOut,
      stop: this.dbg.stop,
    };
    actions[cmd]?.();
  }

  private render(frames: StackFrame[], vars: Variable[]): void {
    this.frames = frames;
    this.stackEl.replaceChildren(
      ...frames.map((f, i) => {
        const item = document.createElement("div");
        item.className = "debug-frame" + (i === 0 ? " active" : "");
        item.textContent = `${f.where || "{main}"} — ${f.file.split("/").pop()}:${f.line}`;
        item.addEventListener("click", () => void this.selectFrame(f, item));
        return item;
      }),
    );
    this.varsEl.replaceChildren(...vars.map((v) => renderVar(v, 0)));
  }

  private async selectFrame(frame: StackFrame, el: HTMLElement): Promise<void> {
    for (const n of this.stackEl.children) n.classList.remove("active");
    el.classList.add("active");
    await this.editor.showDebugLine(frame.file, frame.line);
    const vars = await this.dbg.contextAt(frame.level);
    this.varsEl.replaceChildren(...vars.map((v) => renderVar(v, 0)));
    void this.frames;
  }
}

function renderVar(v: Variable, depth: number): HTMLElement {
  const row = document.createElement("div");
  row.className = "debug-var";
  row.style.paddingLeft = `${8 + depth * 14}px`;
  const name = document.createElement("span");
  name.className = "var-name";
  name.textContent = v.name;
  const type = document.createElement("span");
  type.className = "var-type";
  type.textContent = v.type;
  row.append(name, type);
  if (!v.children.length) {
    const value = document.createElement("span");
    value.className = "var-value";
    value.textContent = ` = ${v.value}`;
    row.appendChild(value);
    return row;
  }
  const wrap = document.createElement("div");
  wrap.appendChild(row);
  for (const child of v.children) wrap.appendChild(renderVar(child, depth + 1));
  return wrap;
}
