// 內建終端機：xterm.js ↔ Tauri PTY 事件橋，支援多分頁（各自獨立 shell session）。
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";

import { getSettings, onSettingsChange, type Theme } from "./settings";

// xterm 主題跟隨 IDE 設定（淺色要自帶前景/游標色，否則白底白字）
const TERM_THEMES: Record<Theme, object> = {
  dark: { background: "#1e1f22", foreground: "#dfe1e5", cursor: "#dfe1e5" },
  light: {
    background: "#ffffff",
    foreground: "#27282e",
    cursor: "#27282e",
    selectionBackground: "#b6d7ff",
  },
};

interface TermSession {
  id: number; // PTY session id（Rust 端配發）
  term: XTerm;
  fit: FitAddon;
  el: HTMLElement; // xterm 容器
  tabEl: HTMLElement;
}

let singleton: Terminal | null = null;

/** 把指令送進目前作用中的終端機分頁執行（composer / PHPStan 安裝 / Run Configurations 用）。 */
export async function runInTerminal(cmd: string): Promise<void> {
  await singleton?.write(`${cmd}\r`);
}

export class Terminal {
  private sessions: TermSession[] = [];
  private active: TermSession | null = null;
  private cwd = "";
  private tabsEl = document.getElementById("terminal-tabs")!;
  private containerEl = document.getElementById("terminal")!;
  private counter = 0;

  constructor() {
    singleton = this;
    const add = document.createElement("button");
    add.id = "terminal-add";
    add.textContent = "＋";
    add.title = "新終端機";
    add.addEventListener("click", () => void this.newSession());
    this.tabsEl.append(add);

    new ResizeObserver(() => {
      if (!this.active) return;
      this.active.fit.fit();
      void invoke("pty_resize", {
        id: this.active.id,
        cols: this.active.term.cols,
        rows: this.active.term.rows,
      }).catch(() => {});
    }).observe(document.getElementById("terminal-panel")!);

    onSettingsChange((s) => {
      for (const session of this.sessions) {
        session.term.options.theme = TERM_THEMES[s.theme];
      }
    });
  }

  async start(cwd: string): Promise<void> {
    this.cwd = cwd;
    await listen<{ id: number; data: string }>("pty-output", (event) => {
      const s = this.sessions.find((s) => s.id === event.payload.id);
      s?.term.write(Uint8Array.from(atob(event.payload.data), (c) => c.charCodeAt(0)));
    });
    await listen<number>("pty-exit", (event) => {
      const s = this.sessions.find((s) => s.id === event.payload);
      if (s) {
        s.term.write("\r\n[行程已結束]\r\n");
        s.tabEl.classList.add("dead");
      }
    });
    await this.newSession();
  }

  async write(data: string): Promise<void> {
    if (!this.active) return;
    await invoke("pty_write", { id: this.active.id, data });
  }

  private async newSession(): Promise<void> {
    const el = document.createElement("div");
    el.className = "term-view";
    this.containerEl.append(el);

    const term = new XTerm({
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, monospace',
      fontSize: 12,
      theme: TERM_THEMES[getSettings().theme],
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(el);
    fit.fit();

    const tabEl = document.createElement("div");
    tabEl.className = "term-tab";
    const label = document.createElement("span");
    label.textContent = `zsh ${++this.counter}`;
    const close = document.createElement("button");
    close.className = "term-tab-close";
    close.textContent = "×";
    close.title = "關閉終端機";
    tabEl.append(label, close);
    this.tabsEl.insertBefore(tabEl, document.getElementById("terminal-add"));

    let id: number;
    try {
      id = await invoke<number>("pty_spawn", { cwd: this.cwd, cols: term.cols, rows: term.rows });
    } catch (e) {
      term.write(`啟動失敗：${e}\r\n`);
      id = -1;
    }
    const session: TermSession = { id, term, fit, el, tabEl };
    this.sessions.push(session);
    term.onData((data) => void invoke("pty_write", { id: session.id, data }).catch(() => {}));
    tabEl.addEventListener("click", (e) => {
      if (e.target === close) return;
      this.activate(session);
    });
    close.addEventListener("click", () => void this.close(session));
    this.activate(session);
  }

  private activate(session: TermSession): void {
    this.active = session;
    for (const s of this.sessions) {
      s.el.classList.toggle("show", s === session);
      s.tabEl.classList.toggle("active", s === session);
    }
    session.fit.fit();
    session.term.focus();
  }

  private async close(session: TermSession): Promise<void> {
    await invoke("pty_kill", { id: session.id }).catch(() => {});
    session.term.dispose();
    session.el.remove();
    session.tabEl.remove();
    this.sessions = this.sessions.filter((s) => s !== session);
    if (this.active === session) {
      this.active = null;
      const next = this.sessions.at(-1);
      // 關掉最後一個分頁就自動補一個新的，面板永遠有活的 shell
      if (next) this.activate(next);
      else await this.newSession();
    }
  }
}
