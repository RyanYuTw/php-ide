// CodeMirror 6 ↔ LSP 整合：補全、hover、跳轉定義、didChange 同步。
import {
  autocompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import { type Extension, type Text } from "@codemirror/state";
import { EditorView, hoverTooltip, keymap, type Tooltip } from "@codemirror/view";

import { LspClient, pathToUri, uriToPath } from "./client";

export interface OpenTarget {
  path: string;
  line: number; // 0-based
  character: number;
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

export function lspExtensions(
  lsp: LspClient,
  path: string,
  openLocation: (target: OpenTarget) => void,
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
    const options: Completion[] = list.map((item) => ({
      label: item.label,
      type: KIND_MAP[item.kind] ?? "text",
      detail: item.detail,
      apply: item.insertText ?? item.label,
    }));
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

  return [
    autocompletion({ override: [completionSource], activateOnTyping: true }),
    hover,
    keymap.of([
      { key: "F12", run: (view) => (void gotoDefinition(view, view.state.selection.main.head), true) },
      { key: "Mod-b", run: (view) => (void gotoDefinition(view, view.state.selection.main.head), true) },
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
    }),
  ];
}

export { cmOffset };
