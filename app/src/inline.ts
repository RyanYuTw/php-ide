// AI inline 補全（ghost text）：透過 Claude sidecar 的 complete 通道直呼 Messages API。
// 觸發：打字停頓 600ms 自動、⌥\ 手動；Tab 接受、Esc 關閉；任何編輯或游標移動即消失。
import { Prec, StateEffect, StateField } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  keymap,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

import { cmKey } from "./keybindings";
import { getSettings } from "./settings";
import { toastError } from "./toast";

// ── sidecar 請求管線（模組層共用，per-request id 對回應）─────
let seq = 0;
const pending = new Map<number, (text: string | null) => void>();
let listenerStarted = false;
let errorToasted = false; // 認證未設定等錯誤只提示一次，不隨打字轟炸

function ensureListener(): void {
  if (listenerStarted) return;
  listenerStarted = true;
  void listen<string>("claude-message", (e) => {
    let msg: { type?: string; id?: number; text?: string; error?: string };
    try {
      msg = JSON.parse(e.payload);
    } catch {
      return;
    }
    if (msg.type === "complete-result" && msg.id != null) {
      pending.get(msg.id)?.(typeof msg.text === "string" ? msg.text : null);
      pending.delete(msg.id);
    } else if (msg.type === "complete-error" && msg.id != null) {
      pending.get(msg.id)?.(null);
      pending.delete(msg.id);
      if (!errorToasted) {
        errorToasted = true;
        toastError(`AI 補全失敗：${msg.error}`);
      }
    }
  });
}

function requestCompletion(
  path: string,
  prefix: string,
  suffix: string,
): { id: number; promise: Promise<string | null> } {
  ensureListener();
  const id = ++seq;
  const payload = JSON.stringify({
    type: "complete",
    id,
    path,
    prefix,
    suffix,
    model: getSettings().aiCompleteModel,
  });
  const promise = new Promise<string | null>((resolve) => {
    pending.set(id, resolve);
    invoke("claude_send", { payload }).catch(() => {
      // sidecar 尚未啟動（無 Node / 未開專案）：靜默失敗
      pending.delete(id);
      resolve(null);
    });
  });
  return { id, promise };
}

function cancelCompletion(id: number): void {
  if (!pending.delete(id)) return;
  void invoke("claude_send", {
    payload: JSON.stringify({ type: "complete-cancel", id }),
  }).catch(() => {});
}

/** 模型偶爾仍會包 fence 或補尾端空白，保守清一輪。 */
function cleanCompletion(raw: string): string {
  return raw
    .replace(/^```[a-z]*\n?/i, "")
    .replace(/\n?```\s*$/, "")
    .replace(/\s+$/, "");
}

// ── ghost text 狀態與 widget ─────────────────────────
const setGhost = StateEffect.define<{ pos: number; text: string } | null>();

class GhostWidget extends WidgetType {
  constructor(readonly text: string) {
    super();
  }
  override eq(other: GhostWidget): boolean {
    return other.text === this.text;
  }
  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-ghost-text";
    span.textContent = this.text;
    return span;
  }
}

const ghostField = StateField.define<{ pos: number; text: string } | null>({
  create: () => null,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(setGhost)) return e.value;
    // 任何編輯或游標移動都讓建議消失（接受動作本身也是 docChanged，順帶清掉）
    if (tr.docChanged || tr.selection) return null;
    return value;
  },
  provide: (f) =>
    EditorView.decorations.from(f, (v): DecorationSet =>
      v
        ? Decoration.set([
            Decoration.widget({ widget: new GhostWidget(v.text), side: 1 }).range(v.pos),
          ])
        : Decoration.none,
    ),
});

// ── 觸發邏輯（每分頁一個 plugin 實例）────────────────
const PREFIX_LIMIT = 4000;
const SUFFIX_LIMIT = 1000;
const DEBOUNCE_MS = 600;

function makeTriggerPlugin(path: string) {
  return ViewPlugin.fromClass(
    class {
      private timer: number | null = null;
      private activeId = 0;

      constructor(readonly view: EditorView) {}

      update(update: ViewUpdate): void {
        if (!getSettings().aiComplete) return;
        // 只在使用者輸入/刪除時排程，程式化變更（rename、格式化）不觸發
        if (
          update.docChanged &&
          update.transactions.some(
            (tr) => tr.isUserEvent("input.type") || tr.isUserEvent("delete"),
          )
        ) {
          this.schedule();
        }
      }

      private schedule(): void {
        if (this.timer !== null) window.clearTimeout(this.timer);
        this.timer = window.setTimeout(() => {
          this.timer = null;
          void this.fire();
        }, DEBOUNCE_MS);
      }

      /** ⌥\ 手動觸發也走這裡（跳過 debounce）。 */
      async fire(): Promise<void> {
        if (!getSettings().aiComplete) return;
        const state = this.view.state;
        const sel = state.selection.main;
        if (!sel.empty) return;
        const pos = sel.head;
        const doc = state.doc;
        const prefix = doc.sliceString(Math.max(0, pos - PREFIX_LIMIT), pos);
        const suffix = doc.sliceString(pos, Math.min(doc.length, pos + SUFFIX_LIMIT));
        if (this.activeId) cancelCompletion(this.activeId);
        const { id, promise } = requestCompletion(path, prefix, suffix);
        this.activeId = id;
        const text = await promise;
        if (id !== this.activeId || !text) return;
        const cleaned = cleanCompletion(text);
        if (!cleaned) return;
        // 等待期間文件或游標動過就丟棄（Text 不可變，參考比對即可）
        if (this.view.state.doc !== doc || this.view.state.selection.main.head !== pos) return;
        this.view.dispatch({ effects: setGhost.of({ pos, text: cleaned }) });
      }

      destroy(): void {
        if (this.timer !== null) window.clearTimeout(this.timer);
        if (this.activeId) cancelCompletion(this.activeId);
      }
    },
  );
}

/** 掛進 editor.ts 的分頁擴充；設定關閉時整組惰性不動作。 */
export function inlineCompletion(path: string) {
  const plugin = makeTriggerPlugin(path);
  return [
    ghostField,
    plugin,
    Prec.highest(
      keymap.of([
        {
          key: "Tab",
          run: (view) => {
            const ghost = view.state.field(ghostField);
            if (!ghost) return false; // 沒建議就讓 Tab 走原本的縮排
            view.dispatch({
              changes: { from: ghost.pos, insert: ghost.text },
              selection: { anchor: ghost.pos + ghost.text.length },
            });
            return true;
          },
        },
        {
          key: "Escape",
          run: (view) => {
            if (!view.state.field(ghostField)) return false;
            view.dispatch({ effects: setGhost.of(null) });
            return true;
          },
        },
        {
          key: cmKey("ai.trigger"),
          run: (view) => {
            void view.plugin(plugin)?.fire();
            return true;
          },
        },
      ]),
    ),
  ];
}
