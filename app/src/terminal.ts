// 內建終端機：xterm.js ↔ Tauri PTY 事件橋。
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { Terminal as XTerm } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";

export class Terminal {
  private term: XTerm;
  private fit = new FitAddon();

  constructor() {
    this.term = new XTerm({
      fontFamily: '"JetBrains Mono", "SF Mono", Menlo, monospace',
      fontSize: 12,
      theme: { background: "#1e1f22" },
    });
    this.term.loadAddon(this.fit);
    this.term.open(document.getElementById("terminal")!);
    this.fit.fit();
    new ResizeObserver(() => {
      this.fit.fit();
      void invoke("pty_resize", { cols: this.term.cols, rows: this.term.rows }).catch(() => {});
    }).observe(document.getElementById("terminal-panel")!);
  }

  async start(cwd: string): Promise<void> {
    await listen<string>("pty-output", (event) => {
      this.term.write(Uint8Array.from(atob(event.payload), (c) => c.charCodeAt(0)));
    });
    await listen("pty-exit", () => this.term.write("\r\n[行程已結束]\r\n"));
    this.term.onData((data) => void invoke("pty_write", { data }));
    await invoke("pty_spawn", { cwd, cols: this.term.cols, rows: this.term.rows });
  }
}
