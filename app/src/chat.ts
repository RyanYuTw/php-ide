// Claude 聊天面板：與 sidecar 走 JSON lines（Tauri claude_start/claude_send + claude-message 事件）。
// 串流去重規則（沿用 Claudian 經驗）：即時顯示 text_delta，收到最終 assistant
// 訊息時以其文字內容覆蓋串流中的區塊，避免 SDK 重複輸出。
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import DOMPurify from "dompurify";
import { marked } from "marked";

interface ContentBlock {
  type: string;
  text?: string;
  name?: string;
  input?: unknown;
}

interface SdkMessage {
  type: string;
  subtype?: string;
  model?: string;
  session_id?: string;
  mcp_servers?: { name: string; status: string }[];
  message?: { content: ContentBlock[] };
  event?: {
    type: string;
    delta?: { type: string; text?: string };
  };
  total_cost_usd?: number;
  duration_ms?: number;
  is_error?: boolean;
  result?: string;
}

interface Envelope {
  type: string;
  message?: SdkMessage;
  id?: string;
  toolName?: string;
  input?: unknown;
  error?: string;
}

export class ChatPanel {
  private log = document.getElementById("chat-log")!;
  private input = document.getElementById("chat-input") as HTMLTextAreaElement;
  private stopBtn = document.getElementById("chat-stop") as HTMLButtonElement;
  private modelEl = document.getElementById("chat-model")!;
  private streamingText: HTMLElement | null = null;
  private permCards = new Map<string, HTMLElement>();
  private started = false;
  private cwd = "";
  private resuming = false;
  private gotInit = false;

  constructor() {
    document.getElementById("chat-toggle")!.addEventListener("click", () => {
      document.body.classList.toggle("chat");
      if (document.body.classList.contains("chat")) this.input.focus();
    });
    document.getElementById("chat-new")!.addEventListener("click", () => {
      if (!this.cwd) return;
      localStorage.removeItem(this.sessionKey());
      void this.launch(null);
    });
    this.bindOption("chat-model-select", "claude-model", (v) =>
      this.send({ type: "set-model", model: v })
    );
    this.bindOption("chat-perm-select", "claude-perm", (v) =>
      this.send({ type: "set-permission-mode", mode: v })
    );
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        this.submit();
      }
    });
    this.stopBtn.addEventListener("click", () => {
      void this.send({ type: "interrupt" });
    });
  }

  /** 開資料夾後啟動 sidecar；事件監聽只掛一次。有上次 session 就接續。 */
  async start(cwd: string): Promise<void> {
    this.cwd = cwd;
    if (!this.started) {
      this.started = true;
      await listen<string>("claude-message", (e) => this.onLine(e.payload));
      await listen("claude-exit", () => {
        this.addError("Claude sidecar 已結束");
        this.setBusy(false);
      });
    }
    await this.launch(localStorage.getItem(this.sessionKey()));
  }

  private async launch(resume: string | null): Promise<void> {
    this.log.replaceChildren();
    this.streamingText = null;
    this.gotInit = false;
    this.resuming = !!resume;
    this.modelEl.textContent = "啟動中…";
    if (resume) this.add("chat-result").textContent = "已接續上次對話（歷史不重播，脈絡仍在）";
    await invoke("claude_start", { cwd: this.cwd, resume });
  }

  private sessionKey(): string {
    return `claude-session:${this.cwd}`;
  }

  /** 下拉選項：還原上次選擇、變更時送 sidecar 並記住。 */
  private bindOption(elId: string, storeKey: string, apply: (v: string) => Promise<void>): void {
    const el = document.getElementById(elId) as HTMLSelectElement;
    const saved = localStorage.getItem(storeKey);
    if (saved !== null) el.value = saved;
    el.addEventListener("change", () => {
      localStorage.setItem(storeKey, el.value);
      void apply(el.value);
    });
  }

  /** sidecar 每次啟動都是新行程，把記住的選項重新套上。 */
  private applySavedOptions(): void {
    const model = localStorage.getItem("claude-model");
    if (model) void this.send({ type: "set-model", model });
    const perm = localStorage.getItem("claude-perm");
    if (perm && perm !== "default") void this.send({ type: "set-permission-mode", mode: perm });
  }

  private submit(): void {
    const text = this.input.value.trim();
    if (!text || !this.started) return;
    this.input.value = "";
    this.add("chat-msg user").textContent = text;
    this.setBusy(true);
    void this.send({ type: "user", text });
  }

  private async send(payload: object): Promise<void> {
    try {
      await invoke("claude_send", { payload: JSON.stringify(payload) });
    } catch (e) {
      this.addError(`傳送失敗：${e}`);
    }
  }

  private onLine(line: string): void {
    let env: Envelope;
    try {
      env = JSON.parse(line);
    } catch {
      return;
    }
    if (env.type === "sdk" && env.message) this.onSdk(env.message);
    else if (env.type === "permission-request") this.onPermissionRequest(env);
    else if (env.type === "permission-cancel" && env.id) this.settlePerm(env.id, "已取消");
    else if (env.type === "error") this.addError(env.error ?? "sidecar 錯誤");
    else if (env.type === "fatal") {
      // 接續失敗（session 過期等）就退回新對話，不留壞掉的 resume id
      if (this.resuming && !this.gotInit) {
        localStorage.removeItem(this.sessionKey());
        this.addError("接續上次對話失敗，改開新對話");
        void this.launch(null);
        return;
      }
      this.addError(env.error ?? "sidecar 錯誤");
      this.setBusy(false);
    }
  }

  private onSdk(m: SdkMessage): void {
    if (m.type === "system" && m.subtype === "init") {
      this.gotInit = true;
      if (m.session_id) localStorage.setItem(this.sessionKey(), m.session_id);
      const phpls = m.mcp_servers?.find((s) => s.name === "phpls");
      this.modelEl.textContent = `${m.model ?? ""}${phpls ? " · MCP: phpls" : ""}`;
      this.applySavedOptions();
    } else if (m.type === "stream_event") {
      const ev = m.event;
      if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta" && ev.delta.text) {
        if (!this.streamingText) this.streamingText = this.add("chat-msg assistant");
        this.streamingText.textContent += ev.delta.text;
        this.scrollDown();
      }
    } else if (m.type === "assistant" && m.message) {
      const text = m.message.content
        .filter((b) => b.type === "text" && b.text)
        .map((b) => b.text)
        .join("\n");
      if (text) {
        // 以最終內容覆蓋串流暫存，處理 SDK 的重複輸出；此時才換成 Markdown 渲染
        const el = this.streamingText ?? this.add("chat-msg assistant");
        el.replaceChildren(renderMarkdown(text));
        el.classList.add("md");
      }
      this.streamingText = null;
      for (const b of m.message.content) {
        if (b.type === "tool_use") {
          this.add("chat-tool").textContent = `🔧 ${b.name} ${summarize(b.input)}`;
        }
      }
      this.scrollDown();
    } else if (m.type === "result") {
      this.streamingText = null;
      this.setBusy(false);
      if (m.is_error) {
        this.addError(m.result ?? "執行失敗");
      } else {
        const cost = m.total_cost_usd ? ` · $${m.total_cost_usd.toFixed(4)}` : "";
        const secs = m.duration_ms ? ` · ${(m.duration_ms / 1000).toFixed(1)}s` : "";
        this.add("chat-result").textContent = `✓ 完成${cost}${secs}`;
      }
      this.scrollDown();
    }
  }

  private onPermissionRequest(env: Envelope): void {
    const id = env.id!;
    const card = this.add("chat-perm");
    const title = document.createElement("div");
    title.textContent = `Claude 想使用 ${env.toolName}`;
    const pre = document.createElement("pre");
    pre.textContent = JSON.stringify(env.input, null, 2) ?? "";
    const buttons = document.createElement("div");
    buttons.className = "chat-perm-buttons";
    const allow = document.createElement("button");
    allow.className = "allow";
    allow.textContent = "允許";
    const deny = document.createElement("button");
    deny.textContent = "拒絕";
    const answer = (ok: boolean) => {
      void this.send({ type: "permission", id, allow: ok });
      this.settlePerm(id, ok ? "已允許" : "已拒絕");
    };
    allow.addEventListener("click", () => answer(true));
    deny.addEventListener("click", () => answer(false));
    buttons.append(allow, deny);
    card.append(title, pre, buttons);
    this.permCards.set(id, card);
    this.scrollDown();
  }

  private settlePerm(id: string, verdict: string): void {
    const card = this.permCards.get(id);
    if (!card) return;
    this.permCards.delete(id);
    card.querySelector(".chat-perm-buttons")?.remove();
    const note = document.createElement("div");
    note.className = "verdict";
    note.textContent = verdict;
    card.append(note);
  }

  private setBusy(busy: boolean): void {
    this.stopBtn.disabled = !busy;
  }

  private add(className: string): HTMLElement {
    const el = document.createElement("div");
    el.className = className;
    this.log.append(el);
    return el;
  }

  private addError(text: string): void {
    this.add("chat-error").textContent = text;
    this.scrollDown();
  }

  private scrollDown(): void {
    this.log.scrollTop = this.log.scrollHeight;
  }
}

/** Markdown → 消毒過的 DocumentFragment（不經 innerHTML）。 */
function renderMarkdown(text: string): DocumentFragment {
  const html = marked.parse(text, { async: false, gfm: true, breaks: true });
  return DOMPurify.sanitize(html, { RETURN_DOM_FRAGMENT: true });
}

function summarize(input: unknown): string {
  if (input == null) return "";
  const s = JSON.stringify(input);
  return s.length > 100 ? `${s.slice(0, 100)}…` : s;
}
