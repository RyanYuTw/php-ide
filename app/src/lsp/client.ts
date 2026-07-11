// phpls-lsp 客戶端：JSON-RPC 走 Tauri command（送）＋事件（收）。
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

type Handler = (params: unknown) => void;

export class LspClient {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private notificationHandlers = new Map<string, Handler>();
  private versions = new Map<string, number>();
  ready = false;

  async start(rootPath: string): Promise<void> {
    await listen<string>("lsp-message", (event) => this.onMessage(event.payload));
    await invoke("lsp_start");
    await this.request("initialize", {
      processId: null,
      rootUri: pathToUri(rootPath),
      capabilities: {
        textDocument: {
          hover: { contentFormat: ["markdown", "plaintext"] },
        },
      },
    });
    this.notify("initialized", {});
    this.ready = true;
  }

  onNotification(method: string, handler: Handler): void {
    this.notificationHandlers.set(method, handler);
  }

  request<T = any>(method: string, params: unknown): Promise<T> {
    const id = this.nextId++;
    const promise = new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
    });
    void invoke("lsp_send", { payload: JSON.stringify({ jsonrpc: "2.0", id, method, params }) });
    return promise;
  }

  notify(method: string, params: unknown): void {
    void invoke("lsp_send", { payload: JSON.stringify({ jsonrpc: "2.0", method, params }) });
  }

  // ── 文件同步（FULL） ──────────────────────────────
  didOpen(path: string, text: string): void {
    this.versions.set(path, 1);
    this.notify("textDocument/didOpen", {
      textDocument: { uri: pathToUri(path), languageId: "php", version: 1, text },
    });
  }

  didChange(path: string, text: string): void {
    const version = (this.versions.get(path) ?? 1) + 1;
    this.versions.set(path, version);
    this.notify("textDocument/didChange", {
      textDocument: { uri: pathToUri(path), version },
      contentChanges: [{ text }],
    });
  }

  didClose(path: string): void {
    this.versions.delete(path);
    this.notify("textDocument/didClose", { textDocument: { uri: pathToUri(path) } });
  }

  private onMessage(raw: string): void {
    let msg: any;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof msg.id === "number" && !msg.method) {
      const waiter = this.pending.get(msg.id);
      if (!waiter) return;
      this.pending.delete(msg.id);
      if (msg.error) waiter.reject(new Error(msg.error.message));
      else waiter.resolve(msg.result);
    } else if (msg.method) {
      this.notificationHandlers.get(msg.method)?.(msg.params);
    }
  }
}

export function pathToUri(path: string): string {
  return "file://" + encodeURI(path).replace(/[?#]/g, encodeURIComponent);
}

export function uriToPath(uri: string): string {
  return decodeURIComponent(uri.replace(/^file:\/\//, ""));
}
