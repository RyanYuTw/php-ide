// Breadcrumbs + Sticky Lines：編輯器頂端顯示游標所在的 類別 > 方法 麵包屑，
// 捲動時把目前 scope 的宣告行釘在最上方（點擊跳回宣告）。
// 資料都來自 LSP textDocument/documentSymbol 的巢狀結構。
import { EditorView } from "@codemirror/view";

import type { Editor } from "./editor";
import { LspClient, pathToUri } from "./lsp/client";

interface LspPos {
  line: number;
  character: number;
}

interface DocSym {
  name: string;
  kind: number;
  range: { start: LspPos; end: LspPos };
  selectionRange: { start: LspPos; end: LspPos };
  children?: DocSym[];
}

// LSP SymbolKind → 麵包屑小標
const KIND_LABEL: Record<number, string> = {
  5: "class", 6: "method", 9: "ctor", 10: "enum", 11: "iface", 12: "fn", 23: "trait",
};

interface ViewState {
  path: string;
  bar: HTMLElement;
  sticky: HTMLElement;
  syms: DocSym[];
  fetchTimer: number;
  scrollBound: boolean;
}

export class Breadcrumbs {
  private states = new WeakMap<EditorView, ViewState>();

  constructor(private editor: Editor, private lsp: LspClient) {
    editor.addActivatedListener(() => this.attach());
    editor.addCursorListener((path, view) => this.onChange(path, view));
  }

  /** 分頁切換：把 bar 與 sticky 重新掛回該組內容區（activate 會清空 contentEl）。 */
  private attach(): void {
    const view = this.editor.activeView;
    const path = this.editor.activePath;
    if (!view || !path?.endsWith(".php")) return;
    let st = this.states.get(view);
    if (!st) {
      const bar = document.createElement("div");
      bar.className = "breadcrumbs";
      const sticky = document.createElement("div");
      sticky.className = "sticky-lines";
      st = { path, bar, sticky, syms: [], fetchTimer: 0, scrollBound: false };
      this.states.set(view, st);
    }
    const content = view.dom.parentElement;
    if (!content) return;
    content.insertBefore(st.bar, view.dom);
    content.appendChild(st.sticky);
    if (!st.scrollBound) {
      st.scrollBound = true;
      view.scrollDOM.addEventListener("scroll", () => this.renderSticky(view));
    }
    void this.fetch(view, st);
  }

  /** 游標移動即重畫麵包屑；內容變更 debounce 後重抓 documentSymbol。 */
  private onChange(_path: string, view: EditorView): void {
    const st = this.states.get(view);
    if (!st) return;
    this.renderBar(view, st);
    window.clearTimeout(st.fetchTimer);
    st.fetchTimer = window.setTimeout(() => void this.fetch(view, st), 400);
  }

  private async fetch(view: EditorView, st: ViewState): Promise<void> {
    if (!this.lsp.ready) return;
    const syms = await this.lsp
      .request<DocSym[] | null>("textDocument/documentSymbol", {
        textDocument: { uri: pathToUri(st.path) },
      })
      .catch(() => null);
    st.syms = syms ?? [];
    this.renderBar(view, st);
    this.renderSticky(view);
  }

  private renderBar(view: EditorView, st: ViewState): void {
    const head = view.state.selection.main.head;
    const line = view.state.doc.lineAt(head).number - 1;
    const chain = chainAt(st.syms, line);
    st.bar.replaceChildren();
    const file = document.createElement("span");
    file.className = "breadcrumb breadcrumb-file";
    file.textContent = st.path.split("/").pop() ?? "";
    st.bar.append(file);
    for (const sym of chain) {
      const sep = document.createElement("span");
      sep.className = "breadcrumb-sep";
      sep.textContent = "›";
      const crumb = document.createElement("span");
      crumb.className = "breadcrumb";
      const kind = KIND_LABEL[sym.kind];
      crumb.textContent = kind ? `${sym.name} ·${kind}` : sym.name;
      crumb.addEventListener("click", () => this.jumpTo(view, sym.selectionRange.start.line));
      st.bar.append(sep, crumb);
    }
  }

  private renderSticky(view: EditorView): void {
    const st = this.states.get(view);
    if (!st) return;
    st.sticky.style.top = `${st.bar.offsetHeight}px`;
    const scrollTop = view.scrollDOM.scrollTop;
    if (scrollTop <= 0 || st.syms.length === 0) {
      st.sticky.replaceChildren();
      return;
    }
    // 用目前 sticky 高度往下探，避免被釘住的行自己蓋住判定點
    const probe = scrollTop + st.sticky.offsetHeight;
    const block = view.lineBlockAtHeight(probe); // 超界時回最近的 block
    const topLine = view.state.doc.lineAt(Math.min(block.from, view.state.doc.length)).number - 1;
    const chain = chainAt(st.syms, topLine).filter((s) => s.selectionRange.start.line < topLine);
    st.sticky.replaceChildren(
      ...chain.map((sym) => {
        const row = document.createElement("div");
        row.className = "sticky-line";
        const ln = sym.selectionRange.start.line;
        row.textContent = view.state.doc.line(ln + 1).text.trimEnd();
        row.addEventListener("click", () => this.jumpTo(view, ln));
        return row;
      }),
    );
  }

  private jumpTo(view: EditorView, line: number): void {
    const pos = view.state.doc.line(line + 1).from;
    view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: "start" }),
    });
    view.focus();
  }
}

/** 巢狀符號裡包含該行的鏈：class → method → …。 */
function chainAt(syms: DocSym[], line: number): DocSym[] {
  const chain: DocSym[] = [];
  let list = syms;
  for (;;) {
    const found = list.find((s) => s.range.start.line <= line && line <= s.range.end.line);
    if (!found) break;
    chain.push(found);
    list = found.children ?? [];
  }
  return chain;
}
