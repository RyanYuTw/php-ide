// CodeMirror 6 ↔ LSP 整合：補全、hover、跳轉定義、didChange 同步。
import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
  type CompletionSource,
} from "@codemirror/autocomplete";
import { type Extension, StateEffect, StateField, type Text } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  hoverTooltip,
  keymap,
  type Tooltip,
} from "@codemirror/view";

import { LspClient, pathToUri, uriToPath } from "./client";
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

export function lspExtensions(
  lsp: LspClient,
  path: string,
  openLocation: (target: OpenTarget) => void,
  applyWorkspaceEdit: (changes: WorkspaceChanges) => Promise<void>,
  showUsages?: (word: string, locations: any[]) => void,
  extraCompletions: CompletionSource[] = [],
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
        dom.textContent = value.replace(/```\w*\n?|```/g, "").trim();
        return { dom };
      },
    };
  });

  const gotoDefinition = async (view: EditorView, offset: number): Promise<boolean> => {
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
    keymap.of([
      { key: "F12", run: (view) => (void gotoDefinition(view, view.state.selection.main.head), true) },
      { key: "Mod-b", run: (view) => (void gotoDefinition(view, view.state.selection.main.head), true) },
      { key: "F2", run: (view) => (void rename(view), true) },
      { key: "Shift-F12", run: (view) => (void findUsages(view), true) },
      { key: "Mod-Alt-l", run: (view) => (void formatDocument(view), true) },
      { key: "Alt-Enter", run: (view) => (void quickFix(view), true) },
      { key: "Mod-Alt-v", run: (view) => (extractVariable(view), true) },
      { key: "Mod-Alt-m", run: (view) => (void extractMethod(view), true) },
    ]),
    EditorView.domEventHandlers({
      mousedown(event, view) {
        if (!(event.metaKey || event.ctrlKey)) return false;
        const offset = view.posAtCoords({ x: event.clientX, y: event.clientY });
        if (offset == null) return false;
        void gotoDefinition(view, offset);
        return true;
      },
    }),
    EditorView.updateListener.of((update) => {
      if (update.docChanged) lsp.didChange(path, update.state.doc.toString());
      if (update.docChanged || update.selectionSet) refreshHighlights(update.view);
    }),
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
