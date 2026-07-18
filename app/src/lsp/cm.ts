// CodeMirror 6 ↔ LSP 整合：補全、hover、跳轉定義、didChange 同步。
import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource,
} from "@codemirror/autocomplete";
import { type Extension, Facet, StateEffect, StateField, type Text } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  hoverTooltip,
  keymap,
  showTooltip,
  type Tooltip,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";

import { invoke } from "@tauri-apps/api/core";

import { LspClient, pathToUri, uriToPath } from "./client";
import { cmKey } from "../keybindings";
import { getSettings } from "../settings";

export interface OpenTarget {
  path: string;
  line: number; // 0-based
  character: number;
}

export interface LspRange {
  start: { line: number; character: number };
  end: { line: number; character: number };
}

export interface LspTextEdit {
  range: LspRange;
  newText: string;
}

/** uri → edits，LSP WorkspaceEdit.changes */
export type WorkspaceChanges = Record<string, LspTextEdit[]>;

export interface CodeAction {
  title: string;
  edit?: { changes?: WorkspaceChanges };
}

/** 編輯器右鍵選單可呼叫的 LSP 指令；lspExtensions 建好後以 Facet 曝露，
 *  外部用 view.state.facet(lspCommands)[0] 取用（非 PHP 分頁沒有）。 */
export interface LspEditorCommands {
  gotoDefinition(view: EditorView, offset: number): Promise<boolean>;
  peekDefinition(view: EditorView): Promise<void>;
  rename(view: EditorView): Promise<void>;
  findUsages(view: EditorView): Promise<void>;
  formatDocument(view: EditorView): Promise<void>;
  quickFix(view: EditorView): Promise<void>;
  extractVariable(view: EditorView): void;
  extractMethod(view: EditorView): Promise<void>;
  inlineVariable(view: EditorView): Promise<void>;
}

export const lspCommands = Facet.define<LspEditorCommands>();

// ── Inlay hints（參數名提示）─────────────────────────
/** 設定變更時由 editor.ts dispatch，讓 inlay plugin 立即重抓（開關即時生效）。 */
export const inlayRefresh = StateEffect.define<null>();

const setInlayHints = StateEffect.define<DecorationSet>();

class InlayHintWidget extends WidgetType {
  constructor(private label: string) {
    super();
  }
  override eq(other: InlayHintWidget): boolean {
    return other.label === this.label;
  }
  toDOM(): HTMLElement {
    const span = document.createElement("span");
    span.className = "cm-inlay-hint";
    span.textContent = this.label;
    return span;
  }
}

interface InlayHintItem {
  position: { line: number; character: number };
  label: string | { value: string }[];
}

// LSP CompletionItemKind → CodeMirror completion type
const KIND_MAP: Record<number, string> = {
  2: "method", 3: "function", 4: "class", 5: "property", 6: "variable",
  7: "class", 8: "interface", 10: "property", 13: "enum", 14: "keyword",
  20: "constant", 21: "constant",
};

function lspPos(doc: Text, offset: number) {
  const line = doc.lineAt(offset);
  return { line: line.number - 1, character: offset - line.from };
}

function cmOffset(doc: Text, pos: { line: number; character: number }): number {
  const line = doc.line(Math.min(pos.line + 1, doc.lines));
  return Math.min(line.from + pos.character, line.to);
}

/** 游標所在的識別字（含 $），供 Find Usages 標題顯示。 */
function wordAt(doc: Text, pos: number): string {
  const line = doc.lineAt(pos);
  const text = line.text;
  const rel = pos - line.from;
  const isWord = (c: string) => /[\w$]/.test(c);
  let start = rel;
  let end = rel;
  while (start > 0 && isWord(text[start - 1])) start--;
  while (end < text.length && isWord(text[end])) end++;
  return text.slice(start, end);
}

// ── 同檔反白（游標停在識別字上，自動亮所有出現處） ──────
const setUsageHighlights = StateEffect.define<{ from: number; to: number }[]>();
const usageHighlightMark = Decoration.mark({ class: "cm-usage-highlight" });
const usageHighlightField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setUsageHighlights)) {
        deco = Decoration.set(
          e.value.map((r) => usageHighlightMark.range(r.from, r.to)),
          true,
        );
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// ── Cmd+hover 連結提示（按住 Cmd/Ctrl 移到識別字上 → 底線 + pointer） ──
const setGotoLink = StateEffect.define<{ from: number; to: number } | null>();
const gotoLinkMark = Decoration.mark({ class: "cm-goto-link" });
const gotoLinkField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setGotoLink)) {
        deco = e.value
          ? Decoration.set([gotoLinkMark.range(e.value.from, e.value.to)])
          : Decoration.none;
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

/** 位置所在識別字的範圍（含 $），不在字上回 null。 */
function wordRangeAt(doc: Text, pos: number): { from: number; to: number } | null {
  const line = doc.lineAt(pos);
  const text = line.text;
  let rel = pos - line.from;
  const isWord = (c: string | undefined) => !!c && /[\w$]/.test(c);
  if (!isWord(text[rel])) {
    if (!isWord(text[rel - 1])) return null;
    rel--;
  }
  let start = rel;
  let end = rel + 1;
  while (start > 0 && isWord(text[start - 1])) start--;
  while (end < text.length && isWord(text[end])) end++;
  return { from: line.from + start, to: line.from + end };
}

export function lspExtensions(
  lsp: LspClient,
  path: string,
  openLocation: (target: OpenTarget) => void,
  applyWorkspaceEdit: (changes: WorkspaceChanges) => Promise<void>,
  showUsages?: (word: string, locations: any[]) => void,
  extraCompletions: CompletionSource[] = [],
  resolveString?: (view: EditorView, offset: number) => Promise<OpenTarget | null>,
): Extension {
  const uri = pathToUri(path);

  const completionSource = async (ctx: CompletionContext): Promise<CompletionResult | null> => {
    // 明確觸發、或正在打識別字/成員存取時才問 LSP
    const before = ctx.matchBefore(/[\w$\\>:-]+/);
    if (!ctx.explicit && !before) return null;
    const items = await lsp.request<any[] | { items: any[] } | null>(
      "textDocument/completion",
      { textDocument: { uri }, position: lspPos(ctx.state.doc, ctx.pos) },
    );
    const list = Array.isArray(items) ? items : items?.items ?? [];
    if (!list.length) return null;

    // from：LSP 回的是整個 prefix 的補全，取目前 word 起點
    const word = ctx.matchBefore(/[\w$]*/);
    const options: Completion[] = list.map((item) => {
      const text: string = item.insertText ?? item.label;
      const extra: LspTextEdit[] = item.additionalTextEdits ?? [];
      return {
        label: item.label,
        type: KIND_MAP[item.kind] ?? "text",
        detail: item.detail,
        // 附加編輯（如自動 use 導入）與主編輯同一筆 transaction 套用
        apply: (view: EditorView, _c: Completion, from: number, to: number) => {
          const changes = [
            { from, to, insert: text },
            ...extra.map((e) => ({
              from: cmOffset(view.state.doc, e.range.start),
              to: cmOffset(view.state.doc, e.range.end),
              insert: e.newText,
            })),
          ];
          view.dispatch({ changes });
        },
      };
    });
    return { from: word ? word.from : ctx.pos, options, validFor: /^[\w$]*$/ };
  };

  const hover = hoverTooltip(async (view, pos): Promise<Tooltip | null> => {
    const result = await lsp.request<any>("textDocument/hover", {
      textDocument: { uri },
      position: lspPos(view.state.doc, pos),
    });
    const value: string = result?.contents?.value ?? "";
    if (!value) return null;
    return {
      pos,
      create: () => {
        const dom = document.createElement("div");
        dom.className = "lsp-hover";
        // 開頭的 ```php 簽名獨立成程式碼區塊，其餘（FQN、docblock、路徑）當純文字
        const m = value.match(/^```php\n([\s\S]*?)\n?```\n?/);
        if (m) {
          const sig = document.createElement("pre");
          sig.className = "lsp-hover-sig";
          sig.textContent = m[1];
          dom.appendChild(sig);
        }
        const rest = (m ? value.slice(m[0].length) : value)
          .replace(/```\w*\n?|```/g, "")
          .replace(/\*\*|`/g, "")
          .replace(/^---$/m, "")
          .trim();
        const body = document.createElement("div");
        body.className = "lsp-hover-body";
        body.textContent = rest;
        dom.appendChild(body);
        return { dom };
      },
    };
  });

  const gotoDefinition = async (view: EditorView, offset: number): Promise<boolean> => {
    // Laravel view()/route() 等字串跳轉優先於 LSP 符號定義
    const custom = resolveString ? await resolveString(view, offset) : null;
    if (custom) {
      openLocation(custom);
      return true;
    }
    const locs = await lsp.request<any[] | null>("textDocument/definition", {
      textDocument: { uri },
      position: lspPos(view.state.doc, offset),
    });
    const loc = locs?.[0];
    if (!loc) return false;
    openLocation({
      path: uriToPath(loc.uri),
      line: loc.range.start.line,
      character: loc.range.start.character,
    });
    return true;
  };

  // ── Peek Definition（⌥F12）：游標行下方內嵌預覽定義，不切分頁 ──
  interface PeekData {
    pos: number; // 目前行行尾（block widget 錨點）
    target: OpenTarget;
    lines: string[];
    startLine: number; // 0-based
  }
  const setPeek = StateEffect.define<PeekData | null>();

  class PeekWidget extends WidgetType {
    constructor(readonly data: PeekData) {
      super();
    }
    override eq(other: PeekWidget): boolean {
      return other.data === this.data;
    }
    toDOM(view: EditorView): HTMLElement {
      const { target, lines, startLine } = this.data;
      const wrap = document.createElement("div");
      wrap.className = "lsp-peek";
      const header = document.createElement("div");
      header.className = "lsp-peek-header";
      const title = document.createElement("span");
      title.className = "lsp-peek-title";
      title.textContent = `${target.path.split("/").pop()}:${target.line + 1}`;
      title.title = "點擊開啟檔案";
      title.addEventListener("mousedown", (e) => {
        e.preventDefault();
        openLocation(target);
        view.dispatch({ effects: setPeek.of(null) });
      });
      const close = document.createElement("span");
      close.className = "lsp-peek-close";
      close.textContent = "✕";
      close.title = "關閉（Esc）";
      close.addEventListener("mousedown", (e) => {
        e.preventDefault();
        view.dispatch({ effects: setPeek.of(null) });
      });
      header.append(title, close);
      const code = document.createElement("pre");
      code.className = "lsp-peek-code";
      code.textContent = lines
        .map((l, i) => `${String(startLine + i + 1).padStart(4)}  ${l}`)
        .join("\n");
      wrap.append(header, code);
      return wrap;
    }
  }

  const peekField = StateField.define<PeekData | null>({
    create: () => null,
    update(value, tr) {
      for (const e of tr.effects) if (e.is(setPeek)) return e.value;
      if (tr.docChanged) return null; // 開始編輯就收掉
      return value;
    },
    provide: (f) =>
      EditorView.decorations.from(f, (v): DecorationSet =>
        v
          ? Decoration.set([
              Decoration.widget({ widget: new PeekWidget(v), block: true, side: 1 }).range(v.pos),
            ])
          : Decoration.none,
      ),
  });

  const peekDefinition = async (view: EditorView): Promise<void> => {
    const offset = view.state.selection.main.head;
    const locs = await lsp.request<any[] | null>("textDocument/definition", {
      textDocument: { uri },
      position: lspPos(view.state.doc, offset),
    });
    const loc = locs?.[0];
    if (!loc) return;
    const targetPath = uriToPath(loc.uri);
    const startLine: number = loc.range.start.line;
    let text: string;
    if (targetPath === path) {
      text = view.state.doc.toString();
    } else {
      try {
        text = await invoke<string>("read_file", { path: targetPath });
      } catch {
        return;
      }
    }
    const lines = text.split("\n").slice(startLine, startLine + 12);
    view.dispatch({
      effects: setPeek.of({
        pos: view.state.doc.lineAt(offset).to,
        target: { path: targetPath, line: startLine, character: loc.range.start.character },
        lines,
        startLine,
      }),
    });
  };

  const closePeek = (view: EditorView): boolean => {
    if (!view.state.field(peekField)) return false;
    view.dispatch({ effects: setPeek.of(null) });
    return true;
  };

  /** Cmd+hover 目前有底線的識別字範圍（避免重複 dispatch）。 */
  let lastLink: { from: number; to: number } | null = null;

  const rename = async (view: EditorView): Promise<void> => {
    const head = view.state.selection.main.head;
    const position = lspPos(view.state.doc, head);
    const prep = await lsp.request<LspRange | null>("textDocument/prepareRename", {
      textDocument: { uri },
      position,
    });
    if (!prep?.start) return;
    const from = cmOffset(view.state.doc, prep.start);
    const to = cmOffset(view.state.doc, prep.end);
    const current = view.state.doc.sliceString(from, to);
    const newName = await promptAt(view, head, current);
    if (!newName || newName === current) return;
    const edit = await lsp.request<{ changes?: WorkspaceChanges } | null>(
      "textDocument/rename",
      { textDocument: { uri }, position, newName },
    );
    if (edit?.changes) await applyWorkspaceEdit(edit.changes);
  };

  let highlightTimer = 0;
  const refreshHighlights = (view: EditorView): void => {
    window.clearTimeout(highlightTimer);
    highlightTimer = window.setTimeout(async () => {
      const head = view.state.selection.main.head;
      const result = await lsp.request<any[] | null>("textDocument/documentHighlight", {
        textDocument: { uri },
        position: lspPos(view.state.doc, head),
      });
      const ranges = (result ?? []).map((h) => ({
        from: cmOffset(view.state.doc, h.range.start),
        to: cmOffset(view.state.doc, h.range.end),
      }));
      view.dispatch({ effects: setUsageHighlights.of(ranges) });
    }, 200);
  };

  const findUsages = async (view: EditorView): Promise<void> => {
    if (!showUsages) return;
    const head = view.state.selection.main.head;
    const locs = await lsp.request<any[] | null>("textDocument/references", {
      textDocument: { uri },
      position: lspPos(view.state.doc, head),
      context: { includeDeclaration: true },
    });
    if (!locs || locs.length === 0) return;
    showUsages(wordAt(view.state.doc, head), locs);
  };

  const formatDocument = async (view: EditorView): Promise<void> => {
    // 先試 PHP-CS-Fixer（PSR-12 或專案 .php-cs-fixer.php）；沒裝才退回內建縮排格式化
    try {
      const doc = view.state.doc.toString();
      const out = await invoke<string>("csfixer_format", { path, content: doc });
      if (out !== doc) {
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: out } });
      }
      return;
    } catch {
      /* 找不到 php-cs-fixer */
    }
    const s = getSettings();
    const edits = await lsp.request<LspTextEdit[] | null>("textDocument/formatting", {
      textDocument: { uri },
      options: { tabSize: s.tabSize, insertSpaces: s.insertSpaces },
    });
    if (!edits || edits.length === 0) return;
    view.dispatch({
      changes: edits.map((e) => ({
        from: cmOffset(view.state.doc, e.range.start),
        to: cmOffset(view.state.doc, e.range.end),
        insert: e.newText,
      })),
    });
  };

  const quickFix = async (view: EditorView): Promise<void> => {
    const sel = view.state.selection.main;
    const actions = await lsp.request<CodeAction[] | null>("textDocument/codeAction", {
      textDocument: { uri },
      range: { start: lspPos(view.state.doc, sel.from), end: lspPos(view.state.doc, sel.to) },
      context: { diagnostics: [] },
    });
    if (!actions || actions.length === 0) return;
    const pick = await pickAction(view, sel.head, actions);
    if (pick?.edit?.changes) await applyWorkspaceEdit(pick.edit.changes);
  };

  /** Extract Variable：純前端純文字操作，換行插入宣告、選取處換成新變數名待覆寫。 */
  const extractVariable = (view: EditorView): void => {
    const sel = view.state.selection.main;
    if (sel.empty) return;
    const expr = view.state.doc.sliceString(sel.from, sel.to);
    if (!expr.trim()) return;
    const line = view.state.doc.lineAt(sel.from);
    const indent = /^[ \t]*/.exec(line.text)?.[0] ?? "";
    const name = "$extracted";
    const declaration = `${indent}${name} = ${expr};\n`;
    const nameStart = line.from + indent.length + 1; // 跳過縮排與 $，選取名稱本體待使用者輸入新名
    view.dispatch({
      changes: [
        { from: line.from, to: line.from, insert: declaration },
        { from: sel.from, to: sel.to, insert: name },
      ],
      selection: { anchor: nameStart, head: nameStart + name.length - 1 },
    });
    view.focus();
  };

  // Signature help：打 `(` 或 `,` 時顯示參數提示，`)`／換行／Esc 關閉
  const sigHelpEffect = StateEffect.define<Tooltip | null>();
  const sigHelpField = StateField.define<Tooltip | null>({
    create: () => null,
    update(value, tr) {
      if (value && tr.docChanged) value = { ...value, pos: tr.changes.mapPos(value.pos) };
      for (const e of tr.effects) if (e.is(sigHelpEffect)) value = e.value;
      return value;
    },
    provide: (f) => showTooltip.from(f),
  });

  const makeSigTooltip = (pos: number, sig: any, active: number): Tooltip => ({
    pos,
    above: true,
    create: () => {
      const dom = document.createElement("div");
      dom.className = "lsp-signature";
      const label: string = sig.label ?? "";
      const params: string[] = (sig.parameters ?? []).map((p: any) =>
        typeof p.label === "string" ? p.label : "",
      );
      const activeLabel = params[active];
      const idx = activeLabel ? label.indexOf(activeLabel) : -1;
      if (idx >= 0 && activeLabel) {
        dom.append(label.slice(0, idx));
        const b = document.createElement("b");
        b.textContent = activeLabel;
        dom.appendChild(b);
        dom.append(label.slice(idx + activeLabel.length));
      } else {
        dom.textContent = label;
      }
      return { dom };
    },
  });

  const sigHelpTrigger = EditorView.updateListener.of((update) => {
    if (!update.docChanged) return;
    let typed = "";
    update.changes.iterChanges((_f, _t, _f2, _t2, inserted) => {
      typed = inserted.sliceString(0);
    });
    const last = typed.slice(-1);
    if (last === "(" || last === ",") {
      const view = update.view;
      void lsp
        .request<any>("textDocument/signatureHelp", {
          textDocument: { uri },
          position: lspPos(view.state.doc, view.state.selection.main.head),
        })
        .then((help) => {
          const sig = help?.signatures?.[help.activeSignature ?? 0];
          const active = help?.activeParameter ?? sig?.active_parameter ?? 0;
          const tooltip = sig
            ? makeSigTooltip(view.state.selection.main.head, sig, active)
            : null;
          if (tooltip || view.state.field(sigHelpField)) {
            view.dispatch({ effects: sigHelpEffect.of(tooltip) });
          }
        });
    } else if ((last === ")" || last === ";" || typed.includes("\n"))
        && update.view.state.field(sigHelpField)) {
      update.view.dispatch({ effects: sigHelpEffect.of(null) });
    }
  });

  const closeSigHelp = (view: EditorView): boolean => {
    if (!view.state.field(sigHelpField)) return false;
    view.dispatch({ effects: sigHelpEffect.of(null) });
    return true;
  };

  /** Inline Variable：走 codeAction 通道，游標放在變數上直接套用。 */
  const inlineVariable = async (view: EditorView): Promise<void> => {
    const head = view.state.selection.main.head;
    const actions = await lsp.request<CodeAction[] | null>("textDocument/codeAction", {
      textDocument: { uri },
      range: { start: lspPos(view.state.doc, head), end: lspPos(view.state.doc, head) },
      context: { diagnostics: [] },
    });
    const action = actions?.find((a) => a.title.startsWith("Inline Variable"));
    if (action?.edit?.changes) await applyWorkspaceEdit(action.edit.changes);
  };

  // Inlay hints：開檔與編輯後（didChange 是同步送出）debounce 重抓整份文件的參數名提示
  const inlayField = StateField.define<DecorationSet>({
    create: () => Decoration.none,
    update(deco, tr) {
      deco = deco.map(tr.changes);
      for (const e of tr.effects) if (e.is(setInlayHints)) deco = e.value;
      return deco;
    },
    provide: (f) => EditorView.decorations.from(f),
  });

  let inlaySeq = 0;
  const fetchInlayHints = async (view: EditorView): Promise<void> => {
    const seq = ++inlaySeq;
    if (!getSettings().inlayHints) {
      view.dispatch({ effects: setInlayHints.of(Decoration.none) });
      return;
    }
    const doc = view.state.doc;
    const hints = await lsp
      .request<InlayHintItem[] | null>("textDocument/inlayHint", {
        textDocument: { uri },
        range: {
          start: { line: 0, character: 0 },
          end: { line: doc.lines - 1, character: doc.line(doc.lines).length },
        },
      })
      .catch(() => null);
    // 過期回應（打字期間又觸發新請求，或文件已再變動）直接丟棄
    if (seq !== inlaySeq || view.state.doc !== doc) return;
    const decos = (hints ?? []).map((h) => {
      const label = typeof h.label === "string" ? h.label : h.label.map((p) => p.value).join("");
      return Decoration.widget({ widget: new InlayHintWidget(label), side: 0 })
        .range(cmOffset(doc, h.position));
    });
    view.dispatch({ effects: setInlayHints.of(Decoration.set(decos, true)) });
  };

  const inlayPlugin = ViewPlugin.define((view) => {
    let timer = window.setTimeout(() => void fetchInlayHints(view), 600); // 等 LSP didOpen 完成
    const schedule = (v: EditorView, delay: number) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => void fetchInlayHints(v), delay);
    };
    return {
      update(u: ViewUpdate) {
        if (u.docChanged) schedule(u.view, 400);
        else if (u.transactions.some((tr) => tr.effects.some((e) => e.is(inlayRefresh)))) {
          schedule(u.view, 0);
        }
      },
      destroy() {
        window.clearTimeout(timer);
      },
    };
  });

  /** Extract Method：走既有 codeAction 通道，挑出 Extract Method 那筆直接套用。 */
  const extractMethod = async (view: EditorView): Promise<void> => {
    const sel = view.state.selection.main;
    if (sel.empty) return;
    const actions = await lsp.request<CodeAction[] | null>("textDocument/codeAction", {
      textDocument: { uri },
      range: { start: lspPos(view.state.doc, sel.from), end: lspPos(view.state.doc, sel.to) },
      context: { diagnostics: [] },
    });
    const action = actions?.find((a) => a.title === "Extract Method");
    if (action?.edit?.changes) await applyWorkspaceEdit(action.edit.changes);
  };

  return [
    autocompletion({ override: [...extraCompletions, completionSource], activateOnTyping: true }),
    hover,
    usageHighlightField,
    sigHelpField,
    inlayField,
    inlayPlugin,
    peekField,
    lspCommands.of({
      gotoDefinition,
      peekDefinition,
      rename,
      findUsages,
      formatDocument,
      quickFix,
      extractVariable,
      extractMethod,
      inlineVariable,
    }),
    keymap.of([
      { key: "Escape", run: closeSigHelp },
      { key: "Escape", run: closePeek },
      { key: cmKey("lsp.goto"), run: (view) => (void gotoDefinition(view, view.state.selection.main.head), true) },
      { key: cmKey("lsp.peek"), run: (view) => (void peekDefinition(view), true) },
      // Mod-b 是跳到定義的固定第二鍵（JetBrains 慣例），不參與自訂
      { key: "Mod-b", run: (view) => (void gotoDefinition(view, view.state.selection.main.head), true) },
      { key: cmKey("lsp.rename"), run: (view) => (void rename(view), true) },
      { key: cmKey("lsp.usages"), run: (view) => (void findUsages(view), true) },
      { key: cmKey("lsp.format"), run: (view) => (void formatDocument(view), true) },
      { key: cmKey("lsp.quickfix"), run: (view) => (void quickFix(view), true) },
      { key: cmKey("lsp.extractVar"), run: (view) => (extractVariable(view), true) },
      { key: cmKey("lsp.extractMethod"), run: (view) => (void extractMethod(view), true) },
      { key: cmKey("lsp.inlineVar"), run: (view) => (void inlineVariable(view), true) },
    ]),
    gotoLinkField,
    EditorView.domEventHandlers({
      mousedown(event, view) {
        if (!(event.metaKey || event.ctrlKey)) return false;
        const offset = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (offset == null) return false;
        void gotoDefinition(view, offset);
        return true;
      },
      // 按住 Cmd/Ctrl 掃過識別字 → 底線提示可跳轉；放開或移開就清掉
      mousemove(event, view) {
        const held = event.metaKey || event.ctrlKey;
        const offset = held
          ? view.posAtCoords({ x: event.clientX, y: event.clientY })
          : null;
        const range = offset == null ? null : wordRangeAt(view.state.doc, offset);
        if (range?.from !== lastLink?.from || range?.to !== lastLink?.to) {
          lastLink = range;
          view.dispatch({ effects: setGotoLink.of(range) });
        }
        return false;
      },
      mouseleave(_event, view) {
        if (lastLink) {
          lastLink = null;
          view.dispatch({ effects: setGotoLink.of(null) });
        }
        return false;
      },
      keyup(event, view) {
        if ((event.key === "Meta" || event.key === "Control") && lastLink) {
          lastLink = null;
          view.dispatch({ effects: setGotoLink.of(null) });
        }
        return false;
      },
    }),
    EditorView.updateListener.of((update) => {
      if (update.docChanged) lsp.didChange(path, update.state.doc.toString());
      if (update.docChanged || update.selectionSet) refreshHighlights(update.view);
    }),
    // 必須排在 didChange 同步之後：signatureHelp 請求才會看到最新文件內容
    sigHelpTrigger,
  ];
}

/** 游標處浮動輸入框（webview 內 window.prompt 不可用）。 */
function promptAt(view: EditorView, pos: number, initial: string): Promise<string | null> {
  return new Promise((resolve) => {
    const coords = view.coordsAtPos(pos);
    const input = document.createElement("input");
    input.className = "rename-input";
    input.value = initial;
    if (coords) {
      input.style.left = `${coords.left}px`;
      input.style.top = `${coords.bottom + 4}px`;
    }
    let done = false;
    const finish = (value: string | null) => {
      if (done) return;
      done = true;
      input.remove();
      view.focus();
      resolve(value);
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") finish(input.value.trim() || null);
      else if (e.key === "Escape") finish(null);
      e.stopPropagation();
    });
    input.addEventListener("blur", () => finish(null));
    document.body.appendChild(input);
    input.focus();
    input.select();
  });
}

/** 游標處浮動選單，供 Alt-Enter Quick Fix 選擇要套用的 code action。 */
function pickAction(view: EditorView, pos: number, actions: CodeAction[]): Promise<CodeAction | null> {
  return new Promise((resolve) => {
    const coords = view.coordsAtPos(pos);
    const menu = document.createElement("div");
    menu.className = "codeaction-menu";
    if (coords) {
      menu.style.left = `${coords.left}px`;
      menu.style.top = `${coords.bottom + 4}px`;
    }
    let active = 0;
    const items = actions.map((action, i) => {
      const item = document.createElement("div");
      item.className = "codeaction-item";
      item.textContent = action.title;
      item.addEventListener("mousedown", (e) => {
        e.preventDefault();
        finish(action);
      });
      item.addEventListener("mouseenter", () => setActive(i));
      menu.appendChild(item);
      return item;
    });
    const setActive = (i: number) => {
      active = i;
      items.forEach((el, idx) => el.classList.toggle("active", idx === active));
    };
    setActive(0);

    let done = false;
    const finish = (value: CodeAction | null) => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKeyDown, true);
      menu.remove();
      view.focus();
      resolve(value);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "ArrowDown") {
        setActive((active + 1) % items.length);
        e.preventDefault();
        e.stopPropagation();
      } else if (e.key === "ArrowUp") {
        setActive((active - 1 + items.length) % items.length);
        e.preventDefault();
        e.stopPropagation();
      } else if (e.key === "Enter") {
        finish(actions[active]);
        e.preventDefault();
        e.stopPropagation();
      } else if (e.key === "Escape") {
        finish(null);
        e.preventDefault();
        e.stopPropagation();
      }
    };
    document.addEventListener("keydown", onKeyDown, true);
    document.body.appendChild(menu);
  });
}

export { cmOffset };
