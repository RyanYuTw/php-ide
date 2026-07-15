// 分頁編輯器：CodeMirror 6 + PHP 語法 + LSP。
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { php } from "@codemirror/lang-php";
import { bladeCompletionSource, bladeHighlight, isBladePath } from "./blade";
import { bracketMatching, codeFolding, foldGutter, foldKeymap, indentUnit } from "@codemirror/language";
import { type Diagnostic, lintGutter, setDiagnostics } from "@codemirror/lint";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { EditorState, RangeSet, StateEffect, StateField } from "@codemirror/state";
import {
  crosshairCursor,
  Decoration,
  type DecorationSet,
  drawSelection,
  EditorView,
  gutter,
  GutterMarker,
  keymap,
  lineNumbers,
  highlightActiveLine,
  rectangularSelection,
} from "@codemirror/view";
import { oneDark } from "@codemirror/theme-one-dark";
import { invoke } from "@tauri-apps/api/core";

import { bookmarks } from "./bookmarks";
import { breakpoints } from "./breakpoints";

import { LspClient, pathToUri, uriToPath } from "./lsp/client";
import {
  lspExtensions,
  cmOffset,
  type LspRange,
  type LspTextEdit,
  type OpenTarget,
  type WorkspaceChanges,
} from "./lsp/cm";
import { getSettings } from "./settings";

interface PublishDiagnosticsParams {
  uri: string;
  diagnostics: { range: LspRange; severity?: number; message: string }[];
}

interface Tab {
  path: string;
  view: EditorView;
  dirty: boolean;
  el: HTMLElement;
}

// ── 斷點 gutter ─────────────────────────────────────
const breakpointEffect = StateEffect.define<{ pos: number; on: boolean }>({
  map: (val, mapping) => ({ pos: mapping.mapPos(val.pos), on: val.on }),
});

const breakpointMarker = new (class extends GutterMarker {
  toDOM() {
    const dot = document.createElement("span");
    dot.className = "cm-breakpoint-dot";
    dot.textContent = "●";
    return dot;
  }
})();

const breakpointField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(set, tr) {
    set = set.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(breakpointEffect)) continue;
      set = e.value.on
        ? set.update({ add: [breakpointMarker.range(e.value.pos)] })
        : set.update({ filter: (from) => from !== e.value.pos });
    }
    return set;
  },
});

function breakpointGutter(path: string) {
  return [
    breakpointField,
    gutter({
      class: "cm-breakpoint-gutter",
      markers: (v) => v.state.field(breakpointField),
      domEventHandlers: {
        mousedown(view, block) {
          const line = view.state.doc.lineAt(block.from);
          const on = breakpoints.toggle(path, line.number);
          view.dispatch({ effects: breakpointEffect.of({ pos: line.from, on }) });
          return true;
        },
      },
    }),
  ];
}

// ── Git gutter 變更標記 ─────────────────────────────
export interface DiffHunk {
  kind: string; // added | modified | deleted
  start: number; // 0-based
  count: number;
}

const gitDiffEffect = StateEffect.define<DiffHunk[]>();

class GitMarker extends GutterMarker {
  constructor(private cls: string) {
    super();
  }
  toDOM() {
    const el = document.createElement("span");
    el.className = `cm-git-mark ${this.cls}`;
    return el;
  }
}
const GIT_MARKERS: Record<string, GitMarker> = {
  added: new GitMarker("git-added"),
  modified: new GitMarker("git-modified"),
  deleted: new GitMarker("git-deleted"),
};

const gitDiffField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(set, tr) {
    set = set.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(gitDiffEffect)) continue;
      const doc = tr.state.doc;
      const ranges = [];
      for (const hunk of e.value) {
        const lines = hunk.kind === "deleted" ? 1 : hunk.count;
        for (let i = 0; i < lines; i++) {
          const n = hunk.start + i + 1; // 1-based
          if (n < 1 || n > doc.lines) continue;
          ranges.push(GIT_MARKERS[hunk.kind]!.range(doc.line(n).from));
        }
      }
      ranges.sort((a, b) => a.from - b.from);
      set = RangeSet.of(ranges);
    }
    return set;
  },
});

const gitGutter = [
  gitDiffField,
  gutter({
    class: "cm-git-gutter",
    markers: (v) => v.state.field(gitDiffField),
  }),
];

// ── 書籤行標記（F3 切換，store 在 bookmarks.ts）──────
const bookmarkEffect = StateEffect.define<{ pos: number; on: boolean }>({
  map: (val, mapping) => ({ pos: mapping.mapPos(val.pos), on: val.on }),
});
const bookmarkLineDeco = Decoration.line({ class: "cm-bookmark-line" });
const bookmarkField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(bookmarkEffect)) continue;
      const pos = tr.state.doc.lineAt(e.value.pos).from;
      deco = deco.update({ filter: (from) => from !== pos });
      if (e.value.on) deco = deco.update({ add: [bookmarkLineDeco.range(pos)] });
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

// ── 執行中行高亮 ────────────────────────────────────
const debugLineEffect = StateEffect.define<number | null>(); // 行首 pos 或 null 清除
const debugLineDeco = Decoration.line({ class: "cm-debug-line" });
const debugLineField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(debugLineEffect)) continue;
      deco = e.value == null ? Decoration.none : Decoration.set([debugLineDeco.range(e.value)]);
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

export class Editor {
  private tabs = new Map<string, Tab>();
  private active: Tab | null = null;
  private tabsEl = document.getElementById("tabs")!;
  private editorEl = document.getElementById("editor")!;
  private statusEl = document.getElementById("status-file")!;

  constructor(private lsp: LspClient) {
    this.showPlaceholder();
    lsp.onNotification("textDocument/publishDiagnostics", (params) =>
      this.onDiagnostics(params as PublishDiagnosticsParams)
    );
    // 書籤增減（F3 或面板刪除）反映到已開分頁的行標記
    bookmarks.onChange((path, line, on) => {
      const tab = this.tabs.get(path);
      if (!tab || line > tab.view.state.doc.lines) return;
      tab.view.dispatch({ effects: bookmarkEffect.of({ pos: tab.view.state.doc.line(line).from, on }) });
    });
  }

  /** LSP 診斷 → CodeMirror setDiagnostics（僅已開分頁）。 */
  private onDiagnostics(params: PublishDiagnosticsParams): void {
    const tab = this.tabs.get(uriToPath(params.uri));
    if (!tab) return;
    const doc = tab.view.state.doc;
    const diags: Diagnostic[] = params.diagnostics.map((d) => ({
      from: cmOffset(doc, d.range.start),
      to: Math.max(cmOffset(doc, d.range.end), cmOffset(doc, d.range.start) + 1),
      severity: d.severity === 1 ? "error" : d.severity === 3 ? "info" : d.severity === 4 ? "hint" : "warning",
      message: d.message,
    }));
    tab.view.dispatch(setDiagnostics(tab.view.state, diags));
  }

  /** 目前作用中分頁的路徑（PHPUnit「執行目前檔案」等功能用）。 */
  get activePath(): string | null {
    return this.active?.path ?? null;
  }

  async open(path: string, target?: OpenTarget): Promise<void> {
    let tab = this.tabs.get(path);
    if (!tab) {
      const text = await invoke<string>("read_file", { path });
      tab = this.createTab(path, text);
      this.tabs.set(path, tab);
      if (this.lsp.ready && path.endsWith(".php")) this.lsp.didOpen(path, text);
      void this.refreshGitDiff(tab);
    }
    this.activate(tab);
    if (target) {
      const pos = cmOffset(tab.view.state.doc, target);
      tab.view.dispatch({
        selection: { anchor: pos },
        effects: EditorView.scrollIntoView(pos, { y: "center" }),
      });
      tab.view.focus();
    }
  }

  async save(): Promise<void> {
    if (this.active) await this.saveTab(this.active);
  }

  private async saveTab(tab: Tab): Promise<void> {
    if (!tab.dirty) return;
    if (getSettings().formatOnSave && tab.path.endsWith(".php") && this.lsp.ready) {
      await this.formatBeforeSave(tab);
    }
    const content = tab.view.state.doc.toString();
    await invoke("write_file", { path: tab.path, content });
    // Local History 快照失敗不影響存檔
    void invoke("history_snapshot", { path: tab.path, content }).catch(() => {});
    tab.dirty = false;
    this.renderTabLabel(tab);
    this.syncDirty();
    void this.refreshGitDiff(tab);
    for (const fn of this.savedListeners) fn(tab.path);
  }

  /** 設定面板「存檔時自動 Reformat Code」開啟時，存檔前先套用格式化。 */
  private async formatBeforeSave(tab: Tab): Promise<void> {
    const s = getSettings();
    const edits = await this.lsp.request<LspTextEdit[] | null>("textDocument/formatting", {
      textDocument: { uri: pathToUri(tab.path) },
      options: { tabSize: s.tabSize, insertSpaces: s.insertSpaces },
    });
    if (!edits || edits.length === 0) return;
    tab.view.dispatch({
      changes: edits.map((e) => ({
        from: cmOffset(tab.view.state.doc, e.range.start),
        to: cmOffset(tab.view.state.doc, e.range.end),
        insert: e.newText,
      })),
    });
  }

  /** Cmd+Shift+S：所有 dirty 分頁一次存檔。 */
  /** 整檔覆寫（Local History 還原用）：開啟中的分頁走 dispatch 並存檔，否則直接寫磁碟。 */
  async replaceContent(path: string, text: string): Promise<void> {
    const tab = this.tabs.get(path);
    if (tab) {
      tab.view.dispatch({ changes: { from: 0, to: tab.view.state.doc.length, insert: text } });
      await this.saveTab(tab);
    } else {
      await invoke("write_file", { path, content: text });
    }
  }

  async saveAll(): Promise<void> {
    for (const tab of this.tabs.values()) await this.saveTab(tab);
  }

  /** Cmd+W：關閉目前分頁，dirty 先確認。 */
  closeActive(): void {
    const tab = this.active;
    if (!tab) return;
    if (tab.dirty && !confirm(`${tab.path.split("/").pop()} 有未儲存的變更，確定關閉？`)) return;
    this.close(tab);
  }

  /** 存檔後回呼（Git 面板、結構面板刷新用）。 */
  private savedListeners: ((path: string) => void)[] = [];

  addSavedListener(fn: (path: string) => void): void {
    this.savedListeners.push(fn);
  }

  /** 分頁切換回呼（結構面板跟隨目前檔案）。 */
  private activatedListeners: ((path: string) => void)[] = [];

  addActivatedListener(fn: (path: string) => void): void {
    this.activatedListeners.push(fn);
  }

  /** 單檔 git 行級變更 → gutter 標記；非 git repo 等錯誤靜默略過。 */
  private async refreshGitDiff(tab: Tab): Promise<void> {
    try {
      const hunks = await invoke<DiffHunk[]>("git_diff_file", { path: tab.path });
      tab.view.dispatch({ effects: gitDiffEffect.of(hunks) });
    } catch {
      /* 不在 git repo 或 git 不存在 */
    }
  }

  /** 關掉符合條件的分頁（檔案樹刪除/改名後同步）。 */
  closeWhere(pred: (path: string) => boolean): void {
    for (const tab of [...this.tabs.values()]) {
      if (pred(tab.path)) this.close(tab);
    }
  }

  /** commit 後全部分頁重抓變更標記。 */
  refreshAllGitDiffs(): void {
    for (const tab of this.tabs.values()) void this.refreshGitDiff(tab);
  }

  /** Find Usages（Shift+F12）結果回呼，main.ts 接上 UsagesPanel。 */
  onFindUsages: ((word: string, locations: any[]) => void) | null = null;

  private debugLineTab: Tab | null = null;

  /** 除錯中斷點：開檔、捲動並高亮該行（1-based）。 */
  async showDebugLine(path: string, line: number): Promise<void> {
    this.clearDebugLine();
    await this.open(path, { path, line: line - 1, character: 0 });
    const tab = this.tabs.get(path);
    if (!tab) return;
    const doc = tab.view.state.doc;
    if (line > doc.lines) return;
    tab.view.dispatch({ effects: debugLineEffect.of(doc.line(line).from) });
    this.debugLineTab = tab;
  }

  clearDebugLine(): void {
    this.debugLineTab?.view.dispatch({ effects: debugLineEffect.of(null) });
    this.debugLineTab = null;
  }

  /** 套用跨檔編輯（rename）：開啟中的分頁走 dispatch，其餘直接改磁碟。 */
  async applyWorkspaceEdit(changes: WorkspaceChanges): Promise<void> {
    for (const [uri, edits] of Object.entries(changes)) {
      const path = uriToPath(uri);
      const tab = this.tabs.get(path);
      if (tab) {
        tab.view.dispatch({
          changes: edits.map((e) => ({
            from: cmOffset(tab.view.state.doc, e.range.start),
            to: cmOffset(tab.view.state.doc, e.range.end),
            insert: e.newText,
          })),
        });
      } else {
        let text = await invoke<string>("read_file", { path });
        // 由後往前套，位移不互相影響
        const sorted = [...edits].sort(
          (a, b) => b.range.start.line - a.range.start.line
            || b.range.start.character - a.range.start.character,
        );
        for (const e of sorted) {
          const from = offsetInText(text, e.range.start);
          const to = offsetInText(text, e.range.end);
          text = text.slice(0, from) + e.newText + text.slice(to);
        }
        await invoke("write_file", { path, content: text });
      }
    }
  }

  private createTab(path: string, text: string): Tab {
    const tab: Tab = { path, view: null as unknown as EditorView, dirty: false, el: document.createElement("div") };

    const extensions = [
      lineNumbers(),
      ...gitGutter,
      // 程式碼折疊：箭頭 gutter + Cmd+Alt+[ / ] 折疊展開（foldKeymap）
      codeFolding({ placeholderText: "…" }),
      foldGutter({
        markerDOM: (open) => {
          const s = document.createElement("span");
          s.className = "cm-fold-marker";
          s.textContent = open ? "▾" : "▸";
          return s;
        },
      }),
      highlightActiveLine(),
      // 多游標：Alt+點擊新增游標、Alt+拖曳矩形選取、Cmd+D 選取下一個相同字詞（searchKeymap）
      EditorState.allowMultipleSelections.of(true),
      drawSelection(),
      EditorView.clickAddsSelectionRange.of((e) => e.altKey),
      rectangularSelection(),
      crosshairCursor(),
      history(),
      bracketMatching(),
      highlightSelectionMatches(),
      indentUnit.of(" ".repeat(getSettings().tabSize)),
      bookmarkField,
      keymap.of([
        { key: "Mod-s", run: () => (void this.save(), true) },
        {
          key: "F3",
          run: (view) => {
            const ln = view.state.doc.lineAt(view.state.selection.main.head);
            bookmarks.toggle(path, ln.number, ln.text); // onChange 訂閱負責 dispatch 行標記
            return true;
          },
        },
        indentWithTab,
        ...defaultKeymap,
        ...historyKeymap,
        ...searchKeymap,
        ...foldKeymap,
      ]),
      oneDark,
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !tab.dirty) {
          tab.dirty = true;
          this.renderTabLabel(tab);
          this.syncDirty();
        }
      }),
    ];
    if (path.endsWith(".php")) {
      const blade = isBladePath(path);
      extensions.push(breakpointGutter(path), debugLineField, lintGutter());
      extensions.push(php());
      if (blade) extensions.push(bladeHighlight());
      extensions.push(
        lspExtensions(
          this.lsp,
          path,
          (target) => void this.open(target.path, target),
          (changes) => this.applyWorkspaceEdit(changes),
          (word, locations) => this.onFindUsages?.(word, locations),
          blade ? [bladeCompletionSource] : [],
        ),
      );
    }

    tab.view = new EditorView({ state: EditorState.create({ doc: text, extensions }) });

    // 還原此檔既有書籤的行標記
    const marked = bookmarks.linesFor(path).filter((l) => l <= tab.view.state.doc.lines);
    if (marked.length) {
      tab.view.dispatch({
        effects: marked.map((l) => bookmarkEffect.of({ pos: tab.view.state.doc.line(l).from, on: true })),
      });
    }

    tab.el.className = "tab";
    tab.el.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).classList.contains("close")) this.close(tab);
      else this.activate(tab);
    });
    this.tabsEl.appendChild(tab.el);
    this.renderTabLabel(tab);
    return tab;
  }

  private renderTabLabel(tab: Tab): void {
    const name = tab.path.split("/").pop();
    tab.el.replaceChildren();
    const label = document.createElement("span");
    label.textContent = (tab.dirty ? "● " : "") + name;
    if (tab.dirty) label.className = "dirty";
    const close = document.createElement("span");
    close.className = "close";
    close.textContent = "✕";
    tab.el.append(label, close);
  }

  private activate(tab: Tab): void {
    this.active = tab;
    for (const t of this.tabs.values()) t.el.classList.toggle("active", t === tab);
    this.editorEl.replaceChildren(tab.view.dom);
    tab.view.focus();
    this.statusEl.textContent = tab.path;
    for (const fn of this.activatedListeners) fn(tab.path);
  }

  private close(tab: Tab): void {
    this.tabs.delete(tab.path);
    tab.el.remove();
    tab.view.destroy();
    this.syncDirty();
    if (this.lsp.ready && tab.path.endsWith(".php")) this.lsp.didClose(tab.path);
    if (this.active === tab) {
      const next = [...this.tabs.values()].pop();
      if (next) this.activate(next);
      else {
        this.active = null;
        this.showPlaceholder();
        this.statusEl.textContent = "";
      }
    }
  }

  /** 未存檔狀態回報給 Rust，關窗防護用；狀態沒變就不打 IPC。 */
  private lastDirty = false;

  private syncDirty(): void {
    const dirty = [...this.tabs.values()].some((t) => t.dirty);
    if (dirty === this.lastDirty) return;
    this.lastDirty = dirty;
    void invoke("set_dirty", { dirty }).catch(() => {});
  }

  private showPlaceholder(): void {
    const div = document.createElement("div");
    div.className = "placeholder";
    div.textContent = "開啟資料夾後，點檔案開始編輯";
    this.editorEl.replaceChildren(div);
  }
}

/** LSP Position → 純字串 offset（UTF-16 與 JS string 一致）。 */
function offsetInText(text: string, pos: { line: number; character: number }): number {
  let offset = 0;
  let line = 0;
  while (line < pos.line) {
    const next = text.indexOf("\n", offset);
    if (next === -1) return text.length;
    offset = next + 1;
    line++;
  }
  const lineEnd = text.indexOf("\n", offset);
  return Math.min(offset + pos.character, lineEnd === -1 ? text.length : lineEnd);
}
