// Claude 聊天面板：與 sidecar 走 JSON lines（Tauri claude_start/claude_send + claude-message 事件）。
// 串流去重規則（沿用 Claudian 經驗）：即時顯示 text_delta，收到最終 assistant
// 訊息時以其文字內容覆蓋串流中的區塊，避免 SDK 重複輸出。
// 面板強化：編輯器脈絡附件（＋檔案/＋選取）、對話歷史清單（每專案）、
// 程式碼區塊 複製/插入游標、權限「一律允許」、thinking 串流、輸入歷史 ↑/↓。
// 功能優化：訊息持久化（切換/接續對話會重播畫面）、串流即時 Markdown 渲染、
// 智慧捲動（上捲不強制跳底、「跳到最新」按鈕）、工具卡片點擊展開完整參數、
// 對話歷史單條刪除、輸入框隨內容自動長高。
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import DOMPurify from "dompurify";
import { marked } from "marked";

import { showContextMenu, type CtxItem } from "./contextmenu";
import { confirmDialog } from "./dialog";
import type { Editor } from "./editor";
import { toastError, toastInfo } from "./toast";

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
    delta?: { type: string; text?: string; thinking?: string };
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

interface Attachment {
  label: string;
  text: string;
}

interface SessionEntry {
  id: string;
  title: string;
  time: number;
}

/** 持久化的訊息：k = user/md/tool/result，t = 主文字，a = 附件標籤或工具參數 JSON。 */
interface TranscriptItem {
  k: "user" | "md" | "tool" | "result";
  t: string;
  a?: string;
}

const MAX_SESSIONS = 20;
const MAX_INPUT_HISTORY = 50;
const MAX_TRANSCRIPT = 300;
const MAX_TOOL_JSON = 2000;
const INPUT_MAX_HEIGHT = 160;

export class ChatPanel {
  private log = document.getElementById("chat-log")!;
  private input = document.getElementById("chat-input") as HTMLTextAreaElement;
  private stopBtn = document.getElementById("chat-stop") as HTMLButtonElement;
  private modelEl = document.getElementById("chat-model")!;
  private chipsEl = document.getElementById("chat-chips")!;
  private streamingText: HTMLElement | null = null;
  private thinkingEl: HTMLElement | null = null;
  private typingEl: HTMLElement | null = null;
  private permCards = new Map<string, HTMLElement>();
  private started = false;
  private busy = false;
  private cwd = "";
  private resumeFrom: string | null = null;
  private currentSession: string | null = null;
  private gotInit = false;
  private modelBase = "";
  private attachments: Attachment[] = [];
  private histIdx = -1; // -1 = 不在歷史導航中
  private histDraft = "";
  private streamRaw = ""; // 串流中累積的原始文字（供即時 Markdown 渲染）
  private lastStreamRender = 0;
  private stickBottom = true; // 使用者停在底部才自動捲動
  private jumpBtn = document.getElementById("chat-jump") as HTMLButtonElement;
  private pendingTranscript: TranscriptItem[] = []; // init 前的訊息先暫存

  constructor(private editor?: Editor) {
    document.getElementById("chat-toggle")!.addEventListener("click", () => {
      document.body.classList.toggle("chat");
      if (document.body.classList.contains("chat")) this.input.focus();
    });
    document.getElementById("chat-new")!.addEventListener("click", () => {
      if (!this.cwd) return;
      localStorage.removeItem(this.sessionKey());
      void this.launch(null);
    });
    document.getElementById("chat-history")!.addEventListener("click", (e) => this.historyMenu(e));
    document.getElementById("chat-add-file")!.addEventListener("click", () => this.attachFile());
    document.getElementById("chat-add-sel")!.addEventListener("click", () => this.attachSelection());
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
      } else if (e.key === "Escape" && this.busy) {
        void this.send({ type: "interrupt" });
      } else if (e.key === "ArrowUp" && (this.histIdx >= 0 || this.input.value === "")) {
        e.preventDefault();
        this.navigateHistory(1);
      } else if (e.key === "ArrowDown" && this.histIdx >= 0) {
        e.preventDefault();
        this.navigateHistory(-1);
      } else {
        this.histIdx = -1; // 一般打字即離開歷史導航
      }
    });
    this.input.addEventListener("input", () => this.autosize());
    this.stopBtn.addEventListener("click", () => {
      void this.send({ type: "interrupt" });
    });
    // 智慧捲動：離開底部就停用自動捲動，顯示「跳到最新」
    this.log.addEventListener("scroll", () => {
      this.stickBottom = this.log.scrollHeight - this.log.scrollTop - this.log.clientHeight < 40;
      this.jumpBtn.classList.toggle("show", !this.stickBottom);
    });
    this.jumpBtn.addEventListener("click", () => this.scrollDown(true));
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
    this.thinkingEl = null;
    this.typingEl = null;
    this.gotInit = false;
    this.resumeFrom = resume;
    this.currentSession = null;
    this.pendingTranscript = [];
    this.stickBottom = true;
    this.jumpBtn.classList.remove("show");
    this.modelEl.textContent = "啟動中…";
    if (resume) {
      const replayed = this.replayTranscript(resume);
      this.add("chat-result").textContent = replayed
        ? "── 已接續上次對話 ──"
        : "已接續上次對話（脈絡仍在）";
    }
    this.scrollDown(true);
    await invoke("claude_start", { cwd: this.cwd, resume });
  }

  private sessionKey(): string {
    return `claude-session:${this.cwd}`;
  }

  // ── 對話歷史（每專案 session 清單）────────────────────
  private sessionsKey(): string {
    return `claude-sessions:${this.cwd}`;
  }

  private loadSessions(): SessionEntry[] {
    try {
      return JSON.parse(localStorage.getItem(this.sessionsKey()) ?? "[]") as SessionEntry[];
    } catch {
      return [];
    }
  }

  private saveSessions(list: SessionEntry[]): void {
    localStorage.setItem(this.sessionsKey(), JSON.stringify(list.slice(0, MAX_SESSIONS)));
  }

  /** init 時登記 session：resume 會換新 id，沿用舊條目（同一條對話鏈），訊息記錄一併搬家。 */
  private recordSession(id: string): void {
    let list = this.loadSessions();
    const old = this.resumeFrom ? list.find((s) => s.id === this.resumeFrom) : undefined;
    if (old) {
      old.id = id;
      old.time = Date.now();
      list = [old, ...list.filter((s) => s !== old)];
    } else if (!list.some((s) => s.id === id)) {
      list = [{ id, title: "", time: Date.now() }, ...list];
    }
    if (this.resumeFrom && this.resumeFrom !== id) {
      const t = localStorage.getItem(this.transcriptKey(this.resumeFrom));
      if (t) {
        localStorage.setItem(this.transcriptKey(id), t);
        localStorage.removeItem(this.transcriptKey(this.resumeFrom));
      }
    }
    this.saveSessions(list);
    this.currentSession = id;
    this.resumeFrom = null;
    for (const item of this.pendingTranscript.splice(0)) this.appendTranscript(item);
  }

  // ── 訊息持久化（每 session 一份，切換對話時重播）─────
  private transcriptKey(id: string): string {
    return `claude-transcript:${id}`;
  }

  private appendTranscript(item: TranscriptItem): void {
    if (!this.currentSession) {
      this.pendingTranscript.push(item); // init 還沒來，先暫存
      return;
    }
    const key = this.transcriptKey(this.currentSession);
    let list: TranscriptItem[];
    try {
      list = JSON.parse(localStorage.getItem(key) ?? "[]") as TranscriptItem[];
    } catch {
      list = [];
    }
    list.push(item);
    localStorage.setItem(key, JSON.stringify(list.slice(-MAX_TRANSCRIPT)));
  }

  /** 把某 session 的持久化訊息重新渲染到畫面上；回傳是否有內容。 */
  private replayTranscript(id: string): boolean {
    let list: TranscriptItem[];
    try {
      list = JSON.parse(localStorage.getItem(this.transcriptKey(id)) ?? "[]") as TranscriptItem[];
    } catch {
      return false;
    }
    for (const item of list) {
      if (item.k === "user") this.addUserBubble(item.t, item.a);
      else if (item.k === "md") this.addAssistantMd(item.t);
      else if (item.k === "tool") this.addToolCard(item.t, item.a ?? "");
      else this.add("chat-result").textContent = item.t;
    }
    return list.length > 0;
  }

  /** 對話標題 = 該 session 第一句使用者訊息（40 字截斷）。 */
  private titleSession(text: string): void {
    if (!this.currentSession) return;
    const list = this.loadSessions();
    const entry = list.find((s) => s.id === this.currentSession);
    if (entry && !entry.title) {
      entry.title = text.length > 40 ? `${text.slice(0, 40)}…` : text;
      this.saveSessions(list);
    }
  }

  private historyMenu(e: MouseEvent): void {
    const list = this.loadSessions();
    const btn = e.currentTarget as HTMLElement;
    const rect = btn.getBoundingClientRect();
    if (list.length === 0) {
      toastInfo("尚無對話歷史");
      return;
    }
    const items: CtxItem[] = list.map((s) => ({
      label: `${s.id === this.currentSession ? "● " : ""}${s.title || "（未命名對話）"}`,
      shortcut: relativeTime(s.time),
      run: () => {
        if (s.id === this.currentSession) return;
        localStorage.setItem(this.sessionKey(), s.id);
        void this.launch(s.id);
      },
    }));
    items.push({ separator: true }, {
      label: "刪除單一對話…",
      run: () => {
        showContextMenu(rect.left, rect.bottom + 4, list.map((s) => ({
          label: `刪除：${s.title || "（未命名對話）"}`,
          run: () => {
            this.saveSessions(list.filter((x) => x.id !== s.id));
            localStorage.removeItem(this.transcriptKey(s.id));
            if (s.id === this.currentSession) localStorage.removeItem(this.sessionKey());
            toastInfo("已刪除對話");
          },
        })));
      },
    }, {
      label: "清空對話歷史",
      run: async () => {
        if (!(await confirmDialog("清空此專案的對話歷史清單？（不影響目前對話）", { ok: "清空" }))) return;
        for (const s of list) localStorage.removeItem(this.transcriptKey(s.id));
        localStorage.removeItem(this.sessionsKey());
      },
    });
    showContextMenu(rect.left, rect.bottom + 4, items);
  }

  // ── 編輯器脈絡附件 ───────────────────────────────────
  private relPath(path: string): string {
    return this.cwd && path.startsWith(`${this.cwd}/`) ? path.slice(this.cwd.length + 1) : path;
  }

  private attachFile(): void {
    const path = this.editor?.activePath;
    if (!path) {
      toastError("沒有作用中的編輯器分頁");
      return;
    }
    const rel = this.relPath(path);
    this.pushAttachment({ label: `@${rel.split("/").pop()}`, text: `@${rel}` });
  }

  private attachSelection(): void {
    const view = this.editor?.activeView;
    const path = this.editor?.activePath;
    if (!view || !path) {
      toastError("沒有作用中的編輯器分頁");
      return;
    }
    const sel = view.state.selection.main;
    if (sel.empty) {
      toastError("編輯器沒有選取內容");
      return;
    }
    const doc = view.state.doc;
    const fromLine = doc.lineAt(sel.from).number;
    const toLine = doc.lineAt(sel.to).number;
    const rel = this.relPath(path);
    const lang = path.endsWith(".php") ? "php" : path.split(".").pop() ?? "";
    this.pushAttachment({
      label: `${rel.split("/").pop()}:${fromLine}–${toLine}`,
      text: `${rel} 第 ${fromLine}–${toLine} 行：\n\`\`\`${lang}\n${doc.sliceString(sel.from, sel.to)}\n\`\`\``,
    });
  }

  private pushAttachment(att: Attachment): void {
    this.attachments.push(att);
    this.renderChips();
    this.input.focus();
  }

  private renderChips(): void {
    this.chipsEl.replaceChildren(
      ...this.attachments.map((att, i) => {
        const chip = document.createElement("span");
        chip.className = "chat-chip";
        chip.textContent = att.label;
        const x = document.createElement("span");
        x.className = "chat-chip-x";
        x.textContent = "✕";
        x.addEventListener("click", () => {
          this.attachments.splice(i, 1);
          this.renderChips();
        });
        chip.append(x);
        return chip;
      }),
    );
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

  // ── 輸入歷史（↑/↓，每專案保存）──────────────────────
  private inputHistoryKey(): string {
    return `claude-input-history:${this.cwd}`;
  }

  private loadInputHistory(): string[] {
    try {
      return JSON.parse(localStorage.getItem(this.inputHistoryKey()) ?? "[]") as string[];
    } catch {
      return [];
    }
  }

  private recordInput(text: string): void {
    const list = this.loadInputHistory().filter((t) => t !== text);
    list.unshift(text);
    localStorage.setItem(this.inputHistoryKey(), JSON.stringify(list.slice(0, MAX_INPUT_HISTORY)));
  }

  private navigateHistory(delta: number): void {
    const list = this.loadInputHistory();
    if (list.length === 0) return;
    if (this.histIdx === -1) this.histDraft = this.input.value;
    const next = this.histIdx + delta;
    if (next < -1 || next >= list.length) return;
    this.histIdx = next;
    this.input.value = next === -1 ? this.histDraft : list[next]!;
    this.autosize();
  }

  /** 輸入框隨內容長高（封頂後改捲動）。 */
  private autosize(): void {
    this.input.style.height = "auto";
    this.input.style.height = `${Math.min(this.input.scrollHeight, INPUT_MAX_HEIGHT)}px`;
  }

  private submit(): void {
    const text = this.input.value.trim();
    if ((!text && this.attachments.length === 0) || !this.started) return;
    const parts = [...this.attachments.map((a) => a.text)];
    if (text) parts.push(text);
    const full = parts.join("\n\n");

    const attachNote = this.attachments.length
      ? `📎 ${this.attachments.map((a) => a.label).join("、")}`
      : undefined;
    this.addUserBubble(text || "（附件）", attachNote);
    this.appendTranscript({ k: "user", t: text || "（附件）", a: attachNote });

    if (text) this.recordInput(text);
    this.histIdx = -1;
    this.titleSession(text || this.attachments[0]?.label || "");
    this.input.value = "";
    this.autosize();
    this.attachments = [];
    this.renderChips();
    this.setBusy(true);
    this.showTyping();
    void this.send({ type: "user", text: full });
    this.scrollDown(true);
  }

  private addUserBubble(text: string, attachNote?: string): void {
    const bubble = this.add("chat-msg user");
    bubble.textContent = text;
    if (attachNote) {
      const meta = document.createElement("div");
      meta.className = "chat-attach-note";
      meta.textContent = attachNote;
      bubble.append(meta);
    }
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
      if (this.resumeFrom && !this.gotInit) {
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
      if (m.session_id) {
        localStorage.setItem(this.sessionKey(), m.session_id);
        this.recordSession(m.session_id);
      }
      const phpls = m.mcp_servers?.find((s) => s.name === "phpls");
      this.modelBase = `${m.model ?? ""}${phpls ? " · MCP: phpls" : ""}`;
      this.modelEl.textContent = this.modelBase;
      this.applySavedOptions();
    } else if (m.type === "stream_event") {
      const ev = m.event;
      if (ev?.type === "content_block_delta" && ev.delta?.type === "text_delta" && ev.delta.text) {
        this.hideTyping();
        if (!this.streamingText) {
          this.streamingText = this.add("chat-msg assistant md");
          this.streamRaw = "";
        }
        // 串流階段就即時渲染 Markdown（節流 120ms，最終訊息會再覆蓋一次）
        this.streamRaw += ev.delta.text;
        const now = Date.now();
        if (now - this.lastStreamRender > 120) {
          this.lastStreamRender = now;
          this.streamingText.replaceChildren(renderMarkdown(this.streamRaw));
        }
        this.scrollDown();
      } else if (ev?.type === "content_block_delta" && ev.delta?.type === "thinking_delta" && ev.delta.thinking) {
        this.hideTyping();
        if (!this.thinkingEl) {
          this.thinkingEl = this.add("chat-thinking");
          this.thinkingEl.textContent = "💭 ";
        }
        this.thinkingEl.textContent += ev.delta.thinking;
        this.scrollDown();
      }
    } else if (m.type === "assistant" && m.message) {
      this.thinkingEl?.classList.add("done"); // 收合 thinking（保留可展開）
      this.thinkingEl = null;
      const text = m.message.content
        .filter((b) => b.type === "text" && b.text)
        .map((b) => b.text)
        .join("\n");
      if (text) {
        // 以最終內容覆蓋串流暫存，處理 SDK 的重複輸出
        const el = this.streamingText ?? this.add("chat-msg assistant md");
        el.replaceChildren(renderMarkdown(text));
        el.classList.add("md");
        this.decorateAssistant(el, text);
        this.appendTranscript({ k: "md", t: text });
      }
      this.streamingText = null;
      for (const b of m.message.content) {
        if (b.type === "tool_use") {
          this.hideTyping();
          const json = truncate(JSON.stringify(b.input) ?? "", MAX_TOOL_JSON);
          this.addToolCard(b.name ?? "", json);
          this.appendTranscript({ k: "tool", t: b.name ?? "", a: json });
        }
      }
      this.scrollDown();
    } else if (m.type === "result") {
      this.streamingText = null;
      this.thinkingEl = null;
      this.hideTyping();
      this.setBusy(false);
      if (m.is_error) {
        this.addError(m.result ?? "執行失敗");
      } else {
        const cost = m.total_cost_usd ? ` · $${m.total_cost_usd.toFixed(4)}` : "";
        const secs = m.duration_ms ? ` · ${(m.duration_ms / 1000).toFixed(1)}s` : "";
        this.add("chat-result").textContent = `✓ 完成${cost}${secs}`;
        this.appendTranscript({ k: "result", t: `✓ 完成${cost}${secs}` });
        // header 顯示 session 累計費用
        if (m.total_cost_usd) {
          this.modelEl.textContent = `${this.modelBase} · $${m.total_cost_usd.toFixed(4)}`;
        }
      }
      this.scrollDown();
    }
  }

  /** 渲染一則助手 Markdown 訊息（重播與最終訊息共用）。 */
  private addAssistantMd(text: string): void {
    const el = this.add("chat-msg assistant md");
    el.replaceChildren(renderMarkdown(text));
    this.decorateAssistant(el, text);
  }

  /** 工具卡片：一行摘要，點擊展開/收合完整參數 JSON。 */
  private addToolCard(name: string, json: string): void {
    const card = this.add("chat-tool");
    const head = document.createElement("div");
    head.className = "chat-tool-head";
    head.textContent = `🔧 ${name} ${truncate(json, 100)}`;
    head.title = "點擊展開/收合完整參數";
    const pre = document.createElement("pre");
    try {
      pre.textContent = JSON.stringify(JSON.parse(json), null, 2);
    } catch {
      pre.textContent = json;
    }
    head.addEventListener("click", () => card.classList.toggle("open"));
    card.append(head, pre);
  }

  /** 回覆訊息工具列：整則複製；每個程式碼區塊 複製/插入游標。 */
  private decorateAssistant(el: HTMLElement, fullText: string): void {
    const copyAll = document.createElement("button");
    copyAll.className = "chat-msg-copy";
    copyAll.title = "複製整則回覆";
    copyAll.textContent = "⧉";
    copyAll.addEventListener("click", () => {
      void navigator.clipboard.writeText(fullText);
      toastInfo("已複製回覆");
    });
    el.prepend(copyAll);

    for (const pre of el.querySelectorAll("pre")) {
      const bar = document.createElement("div");
      bar.className = "chat-code-bar";
      const copy = document.createElement("button");
      copy.textContent = "複製";
      copy.addEventListener("click", () => {
        void navigator.clipboard.writeText(pre.textContent ?? "");
        toastInfo("已複製程式碼");
      });
      const insert = document.createElement("button");
      insert.textContent = "插入游標處";
      insert.addEventListener("click", () => {
        const view = this.editor?.activeView;
        if (!view) {
          toastError("沒有作用中的編輯器分頁");
          return;
        }
        const sel = view.state.selection.main;
        const code = pre.textContent ?? "";
        view.dispatch({
          changes: { from: sel.from, to: sel.to, insert: code },
          selection: { anchor: sel.from + code.length },
        });
        view.focus();
      });
      bar.append(copy, insert);
      pre.before(bar);
    }
  }

  private onPermissionRequest(env: Envelope): void {
    const id = env.id!;
    this.hideTyping();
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
    const always = document.createElement("button");
    always.className = "allow";
    always.textContent = "一律允許此工具";
    always.title = "本次對話行程內，此工具不再詢問";
    const deny = document.createElement("button");
    deny.textContent = "拒絕";
    const answer = (ok: boolean, alwaysFlag = false) => {
      void this.send({ type: "permission", id, allow: ok, always: alwaysFlag });
      this.settlePerm(id, ok ? (alwaysFlag ? "已允許（此工具不再詢問）" : "已允許") : "已拒絕");
    };
    allow.addEventListener("click", () => answer(true));
    always.addEventListener("click", () => answer(true, true));
    deny.addEventListener("click", () => answer(false));
    buttons.append(allow, always, deny);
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

  // ── 等待指示（送出後、第一個 token 前）────────────────
  private showTyping(): void {
    if (this.typingEl) return;
    this.typingEl = this.add("chat-typing");
    this.typingEl.textContent = "思考中";
  }

  private hideTyping(): void {
    this.typingEl?.remove();
    this.typingEl = null;
  }

  private setBusy(busy: boolean): void {
    this.busy = busy;
    this.stopBtn.disabled = !busy;
    if (!busy) this.hideTyping();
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

  /** 只有停在底部（或 force）才自動捲到底；上捲閱讀時不打擾。 */
  private scrollDown(force = false): void {
    if (force) this.stickBottom = true;
    if (this.stickBottom) this.log.scrollTop = this.log.scrollHeight;
  }
}

/** Markdown → 消毒過的 DocumentFragment（不經 innerHTML）。 */
function renderMarkdown(text: string): DocumentFragment {
  const html = marked.parse(text, { async: false, gfm: true, breaks: true });
  return DOMPurify.sanitize(html, { RETURN_DOM_FRAGMENT: true });
}

function truncate(s: string, max: number): string {
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function relativeTime(ts: number): string {
  const mins = Math.round((Date.now() - ts) / 60000);
  if (mins < 1) return "剛剛";
  if (mins < 60) return `${mins} 分鐘前`;
  const hours = Math.round(mins / 60);
  if (hours < 24) return `${hours} 小時前`;
  return `${Math.round(hours / 24)} 天前`;
}
