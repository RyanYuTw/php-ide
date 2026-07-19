// 分頁編輯器：CodeMirror 6 + PHP 語法 + LSP；HTML/CSS/JS/JSON 走內建語言包。
import { autocompletion } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { css } from "@codemirror/lang-css";
import { html } from "@codemirror/lang-html";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { php } from "@codemirror/lang-php";
import { bladeCompletionSource, bladeHighlight, isBladePath } from "./blade";
import {
  bracketMatching,
  codeFolding,
  defaultHighlightStyle,
  foldGutter,
  foldKeymap,
  indentUnit,
  syntaxHighlighting,
} from "@codemirror/language";
import { type Diagnostic, lintGutter, setDiagnostics } from "@codemirror/lint";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { Compartment, EditorState, RangeSet, StateEffect, StateField } from "@codemirror/state";
import {
  crosshairCursor,
  Decoration,
  type DecorationSet,
  drawSelection,
  EditorView,
  gutter,
  GutterMarker,
  highlightWhitespace,
  keymap,
  lineNumbers,
  highlightActiveLine,
  rectangularSelection,
} from "@codemirror/view";
import { oneDark } from "@codemirror/theme-one-dark";
import { showMinimap } from "@replit/codemirror-minimap";
import { invoke } from "@tauri-apps/api/core";

import { bookmarks } from "./bookmarks";
import { breakpoints } from "./breakpoints";
import { isImagePath, showImageViewer } from "./imageview";
import { navHistory, type NavLoc } from "./navhistory";
import { colorSwatch } from "./colorswatch";
import { coverageEffect, coverageGutter, type FileCoverage } from "./coverage";
import { type CtxItem, showContextMenu } from "./contextmenu";
import { errorStripe } from "./errorstripe";
import { confirmDialog, promptDialog } from "./dialog";
import { docblockKeymap } from "./docblock";
import { editorConfigFor } from "./editorconfig";
import { emmetExtension } from "./emmet";
import { inlineCompletion } from "./inline";
import { cmKey, display } from "./keybindings";
import { optimizeImports } from "./optimizeimports";
import { phpunitGutter } from "./phpunit";
import { postfixSource } from "./postfix";
import { recordRecentFile } from "./recentfiles";
import { surroundWith } from "./surround";
import { toastError } from "./toast";
import { httpExtensions } from "./httpclient";
import { laravelCompletionSource, laravelResolve } from "./laravel";
import { liveTemplateSource } from "./livetemplates";
import { mergeConflictExtension } from "./merge";
import { hasConflicts, showMergeView } from "./mergeview";

import { LspClient, pathToUri, uriToPath } from "./lsp/client";
import {
  lspExtensions,
  lspCommands,
  inlayRefresh,
  cmOffset,
  type LspRange,
  type LspTextEdit,
  type OpenTarget,
  type WorkspaceChanges,
} from "./lsp/cm";
import { getSettings, onSettingsChange, type Settings } from "./settings";

interface PublishDiagnosticsParams {
  uri: string;
  diagnostics: { range: LspRange; severity?: number; message: string }[];
}

interface Tab {
  path: string;
  view: EditorView;
  dirty: boolean;
  el: HTMLElement;
  group: Group;
  /** 釘選分頁：排在最左、不被「關閉其他／右側／全部」批次關閉（⌘W 直接關仍可） */
  pinned: boolean;
  /** 預覽分頁：單擊檔案樹開啟，標籤斜體；再單擊別的檔會取代它，編輯或雙擊則轉為固定 */
  preview: boolean;
  /** 對 HEAD 的行級變更（gutter 標記與「還原變更區塊」共用） */
  hunks: DiffHunk[];
  /** 開檔時偵測到 CRLF 行尾；存檔時還原（CodeMirror 內部一律 LF） */
  crlf: boolean;
  /** 每分頁的縮排 compartment：狀態列切換縮排即時 reconfigure */
  indentComp: Compartment;
  /** 狀態列顯示用：「空格：4」或「Tab」 */
  indentLabel: string;
}

/** 分割編輯器的一組：自己的分頁列與內容區，最多左右兩組。 */
interface Group {
  el: HTMLElement;
  header: HTMLElement;
  tabsEl: HTMLElement;
  contentEl: HTMLElement;
  tabs: Tab[];
  active: Tab | null;
}

// ── 斷點 gutter ─────────────────────────────────────
const breakpointEffect = StateEffect.define<{ pos: number; on: boolean; conditional: boolean }>({
  map: (val, mapping) => ({ pos: mapping.mapPos(val.pos), on: val.on, conditional: val.conditional }),
});

function makeBreakpointMarker(conditional: boolean) {
  return new (class extends GutterMarker {
    toDOM() {
      const dot = document.createElement("span");
      dot.className = conditional ? "cm-breakpoint-dot cm-breakpoint-conditional" : "cm-breakpoint-dot";
      dot.textContent = "●";
      if (conditional) dot.title = "條件式斷點";
      return dot;
    }
  })();
}
const breakpointMarker = makeBreakpointMarker(false);
const conditionalBreakpointMarker = makeBreakpointMarker(true);

const breakpointField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(set, tr) {
    set = set.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(breakpointEffect)) continue;
      set = set.update({ filter: (from) => from !== e.value.pos });
      if (e.value.on) {
        const marker = e.value.conditional ? conditionalBreakpointMarker : breakpointMarker;
        set = set.update({ add: [marker.range(e.value.pos)] });
      }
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
          view.dispatch({ effects: breakpointEffect.of({ pos: line.from, on, conditional: false }) });
          return true;
        },
        contextmenu(view, block) {
          const line = view.state.doc.lineAt(block.from);
          if (!breakpoints.has(path, line.number)) return true;
          const current = breakpoints.condition(path, line.number) ?? "";
          void promptDialog("條件式斷點：留空則為一般斷點", current).then((input) => {
            if (input === null) return;
            breakpoints.setCondition(path, line.number, input || undefined);
            view.dispatch({
              effects: breakpointEffect.of({ pos: line.from, on: true, conditional: !!input }),
            });
          });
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

/** Rust git_hunk_details 回傳的還原資訊（標記位置語意同 DiffHunk）。 */
interface HunkDetail {
  kind: string;
  start: number;
  count: number;
  old_text: string;
}

// ── 設定驅動的可切換擴充（主題 / 自動換行 / 空白字元）────
// Compartment 實例可在多個 EditorState 間共用（只是識別 key），
// onSettingsChange 時對每個開啟分頁 reconfigure 即時生效。
const themeComp = new Compartment();
const wrapComp = new Compartment();
const whitespaceComp = new Compartment();
const minimapComp = new Compartment();

// 淺色沒有 oneDark 的 highlightStyle，要自己掛 default，否則語法全無上色
const lightHighlight = syntaxHighlighting(defaultHighlightStyle);

function themeExt(s: Settings) {
  return s.theme === "light" ? lightHighlight : oneDark;
}
function wrapExt(s: Settings) {
  return s.wordWrap ? EditorView.lineWrapping : [];
}
function whitespaceExt(s: Settings) {
  return s.showWhitespace ? highlightWhitespace() : [];
}
function minimapExt(s: Settings) {
  if (!s.minimap) return [];
  return showMinimap.of({
    create: () => ({ dom: document.createElement("div") }),
    displayText: "blocks",
    showOverlay: "always",
  });
}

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
  private groups: Group[] = [];
  private focused!: Group;
  private root = "";
  private areaEl = document.getElementById("editor-area")!;
  private runBarEl = document.getElementById("run-bar")!;
  private statusEl = document.getElementById("status-file")!;
  private statusCursorEl = document.getElementById("status-cursor")!;
  private statusIndentEl = document.getElementById("status-indent")!;
  private statusEolEl = document.getElementById("status-eol")!;

  /** 右鍵選單的重構動作（Move Class / Change Signature / Generate…），main.ts 接線。 */
  refactorMenuActions?: () => CtxItem[];

  /** session 還原進行中：不記導航歷史、不覆寫已存的 session。 */
  private restoring = false;
  private persistTimer: number | undefined;

  constructor(private lsp: LspClient) {
    this.focused = this.createGroup();
    this.showPlaceholder(this.focused);
    this.statusCursorEl.addEventListener("click", () => void this.gotoLine());
    this.statusIndentEl.addEventListener("click", (e) => this.indentMenu(e));
    this.statusEolEl.addEventListener("click", (e) => this.eolMenu(e));
    lsp.onNotification("textDocument/publishDiagnostics", (params) =>
      this.onDiagnostics(params as PublishDiagnosticsParams)
    );
    // 書籤增減（F3 或面板刪除）反映到已開分頁的行標記
    bookmarks.onChange((path, line, on) => {
      const tab = this.tabs.get(path);
      if (!tab || line > tab.view.state.doc.lines) return;
      tab.view.dispatch({ effects: bookmarkEffect.of({ pos: tab.view.state.doc.line(line).from, on }) });
    });
    // 自動存檔：視窗失焦時全部存（切換分頁的存檔在 activate 裡）
    window.addEventListener("blur", () => {
      if (getSettings().autoSave) void this.saveAll();
    });
    // 關窗/切換專案（reload）前把分頁佈局與游標存起來
    window.addEventListener("beforeunload", () => this.persistSession());
    // 主題 / 自動換行 / 空白字元設定變更即時套用到所有開啟分頁
    onSettingsChange((s) => {
      for (const tab of this.tabs.values()) {
        tab.view.dispatch({
          effects: [
            themeComp.reconfigure(themeExt(s)),
            wrapComp.reconfigure(wrapExt(s)),
            whitespaceComp.reconfigure(whitespaceExt(s)),
            minimapComp.reconfigure(minimapExt(s)),
            inlayRefresh.of(null), // PHP 分頁的 inlay plugin 立即重抓（開關即時生效）
          ],
        });
      }
    });
  }

  /** 建一組（分頁列 + 內容區）掛進 editor-area；run-bar 永遠待在第一組的分頁列。 */
  private createGroup(): Group {
    const el = document.createElement("div");
    el.className = "editor-group";
    const header = document.createElement("div");
    header.className = "group-header";
    const tabsEl = document.createElement("div");
    tabsEl.className = "group-tabs";
    header.append(tabsEl);
    const contentEl = document.createElement("div");
    contentEl.className = "group-content";
    el.append(header, contentEl);
    this.areaEl.append(el);

    const group: Group = { el, header, tabsEl, contentEl, tabs: [], active: null };
    el.addEventListener("mousedown", () => this.focusGroup(group), true);
    // 拖曳分頁到另一組
    for (const target of [tabsEl, contentEl]) {
      target.addEventListener("dragover", (e) => e.preventDefault());
      target.addEventListener("drop", (e) => {
        e.preventDefault();
        const path = e.dataTransfer?.getData("text/plain");
        const tab = path ? this.tabs.get(path) : undefined;
        if (tab && tab.group !== group) this.moveTabToGroup(tab, group);
      });
    }
    this.groups.push(group);
    this.groups[0]!.header.append(this.runBarEl);
    this.updateDivider();
    return group;
  }

  /** 兩組之間的寬度拖拉分隔線：分割時插入、收合時移除並還原 flex。 */
  private divider: HTMLElement | null = null;

  private updateDivider(): void {
    if (this.groups.length === 2 && !this.divider) {
      const div = document.createElement("div");
      div.className = "group-divider";
      this.areaEl.insertBefore(div, this.groups[1]!.el);
      this.divider = div;
      div.addEventListener("mousedown", (e) => {
        e.preventDefault();
        const first = this.groups[0]!.el;
        const startX = e.clientX;
        const startW = first.getBoundingClientRect().width;
        div.classList.add("dragging");
        document.body.classList.add("panel-resizing"); // 停用 cm 的 pointer-events 防掉拍
        document.body.style.cursor = "col-resize";
        const onMove = (ev: MouseEvent) => {
          const total = this.areaEl.getBoundingClientRect().width;
          const w = Math.min(total - 160, Math.max(160, startW + ev.clientX - startX));
          first.style.flex = `0 0 ${Math.round(w)}px`;
        };
        const onUp = () => {
          window.removeEventListener("mousemove", onMove);
          window.removeEventListener("mouseup", onUp);
          div.classList.remove("dragging");
          document.body.classList.remove("panel-resizing");
          document.body.style.cursor = "";
        };
        window.addEventListener("mousemove", onMove);
        window.addEventListener("mouseup", onUp);
      });
      // 雙擊還原 50/50
      div.addEventListener("dblclick", () => {
        this.groups[0]!.el.style.flex = "";
      });
    } else if (this.groups.length < 2 && this.divider) {
      this.divider.remove();
      this.divider = null;
      for (const g of this.groups) g.el.style.flex = "";
    }
  }

  private focusGroup(group: Group): void {
    this.focused = group;
    this.statusEl.textContent = group.active?.path ?? "";
    this.updateCursorStatus(group.active?.view ?? null);
    this.updateFileStatus(group.active);
  }

  /** 狀態列 縮排 / 行尾（跟隨作用中分頁）；null 清空。 */
  private updateFileStatus(tab: Tab | null): void {
    this.statusIndentEl.textContent = tab ? tab.indentLabel : "";
    this.statusEolEl.textContent = tab ? (tab.crlf ? "CRLF" : "LF") : "";
  }

  /** 點狀態列縮排：切換此分頁的縮排單位（既有內容不重排，新輸入生效）。 */
  private indentMenu(e: MouseEvent): void {
    const tab = this.focused.active;
    if (!tab) return;
    const pick = (unit: string, label: string) => {
      tab.view.dispatch({ effects: tab.indentComp.reconfigure(indentUnit.of(unit)) });
      tab.indentLabel = label;
      this.updateFileStatus(tab);
    };
    showContextMenu(e.clientX, e.clientY - 130, [
      { label: "空格：2", run: () => pick("  ", "空格：2") },
      { label: "空格：4", run: () => pick("    ", "空格：4") },
      { label: "空格：8", run: () => pick("        ", "空格：8") },
      { label: "Tab", run: () => pick("\t", "Tab") },
    ]);
  }

  /** 點狀態列行尾：LF ↔ CRLF（存檔時套用整檔）。 */
  private eolMenu(e: MouseEvent): void {
    const tab = this.focused.active;
    if (!tab) return;
    const pick = (crlf: boolean) => {
      if (tab.crlf === crlf) return;
      tab.crlf = crlf;
      tab.dirty = true; // 行尾變更要存檔才落盤
      this.renderTabLabel(tab);
      this.syncDirty();
      this.updateFileStatus(tab);
    };
    showContextMenu(e.clientX, e.clientY - 80, [
      { label: "LF（Unix / macOS）", run: () => pick(false) },
      { label: "CRLF（Windows）", run: () => pick(true) },
    ]);
  }

  /** 狀態列 行:欄（1-based）；null 清空（沒有任何分頁時）。 */
  private updateCursorStatus(view: EditorView | null): void {
    if (!view) {
      this.statusCursorEl.textContent = "";
      return;
    }
    const head = view.state.selection.main.head;
    const line = view.state.doc.lineAt(head);
    this.statusCursorEl.textContent = `${line.number}:${head - line.from + 1}`;
  }

  /** ⌘L / 點狀態列 行:欄：跳到「行」或「行:欄」。 */
  async gotoLine(): Promise<void> {
    const view = this.activeView;
    if (!view) return;
    const input = await promptDialog("跳到行（行 或 行:欄）");
    if (!input) return;
    const m = input.trim().match(/^(\d+)(?:[:,，](\d+))?$/);
    if (!m) {
      toastError(`看不懂「${input}」，請輸入如 42 或 42:7`);
      return;
    }
    const line = Math.min(Math.max(1, Number(m[1])), view.state.doc.lines);
    const info = view.state.doc.line(line);
    const col = m[2] ? Math.min(Math.max(1, Number(m[2])) - 1, info.length) : 0;
    const pos = info.from + col;
    this.recordNav(); // 跳轉前位置
    view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: "center" }),
    });
    view.focus();
    this.recordNav();
  }

  /** Cmd+\：把目前檔案分割到另一組（只有一個分頁時無事可分）。 */
  splitActive(): void {
    const tab = this.focused.active;
    if (!tab) return;
    if (this.groups.length === 1) {
      if (this.focused.tabs.length < 2) return; // 移走唯一分頁只會讓左邊空掉
      this.createGroup();
    }
    const other = this.groups.find((g) => g !== tab.group);
    if (other) this.moveTabToGroup(tab, other);
  }

  /** 分頁換組（split / 拖曳）：來源組空了就收合。 */
  private moveTabToGroup(tab: Tab, group: Group): void {
    const from = tab.group;
    from.tabs.splice(from.tabs.indexOf(tab), 1);
    if (from.active === tab) from.active = from.tabs[from.tabs.length - 1] ?? null;
    tab.group = group;
    this.insertTab(group, tab);
    this.activate(tab);
    if (from.tabs.length === 0) this.removeGroup(from);
    else if (from.active) {
      from.contentEl.replaceChildren(from.active.view.dom);
      this.refreshTabClasses();
    }
  }

  private removeGroup(group: Group): void {
    if (this.groups.length === 1) {
      this.showPlaceholder(group);
      return;
    }
    this.groups.splice(this.groups.indexOf(group), 1);
    group.el.remove();
    this.updateDivider();
    this.groups[0]!.header.append(this.runBarEl);
    if (this.focused === group) this.focusGroup(this.groups[0]!);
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

  /** 專案根目錄（⌘E 最近檔案、複製相對路徑用），openFolder 時設定。 */
  setRoot(root: string): void {
    this.root = root;
  }

  get projectRoot(): string {
    return this.root;
  }

  /** 目前作用中分頁的路徑（PHPUnit「執行目前檔案」等功能用）。 */
  get activePath(): string | null {
    return this.focused.active?.path ?? null;
  }

  /** 目前作用中分頁的 EditorView（Generate 等要直接動 doc 的功能用）。 */
  get activeView(): EditorView | null {
    return this.focused.active?.view ?? null;
  }

  /** 有沒有未存檔分頁（切換專案前的確認用）。 */
  get hasDirty(): boolean {
    return [...this.tabs.values()].some((t) => t.dirty);
  }

  async open(path: string, target?: OpenTarget, opts?: { preview?: boolean }): Promise<void> {
    // 圖片不進 CodeMirror 分頁，開預覽 overlay
    if (isImagePath(path)) {
      void showImageViewer(path);
      return;
    }
    this.recordNav(); // 跳轉前位置
    let tab = this.tabs.get(path);
    if (!tab) {
      // 單擊檔案樹（preview）：先關掉目前的預覽分頁，讓新檔沿用同一個槽位
      if (opts?.preview) this.replaceExistingPreview();
      const text = await invoke<string>("read_file", { path });
      tab = this.createTab(path, text);
      tab.preview = !!opts?.preview;
      this.tabs.set(path, tab);
      if (this.lsp.ready && path.endsWith(".php")) this.lsp.didOpen(path, text);
      void this.refreshGitDiff(tab);
    } else if (!opts?.preview && tab.preview) {
      // 已開的預覽分頁被以固定方式再開（雙擊/導航）：轉為固定分頁
      this.makePermanent(tab);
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
    this.recordNav(); // 目的地
  }

  // ── 導航歷史（⌘⌥←/→ 往返）──────────────────────────
  /** 目前游標位置入導航歷史。 */
  private recordNav(): void {
    if (this.restoring) return;
    const tab = this.focused.active;
    if (!tab) return;
    const head = tab.view.state.selection.main.head;
    const line = tab.view.state.doc.lineAt(head);
    navHistory.record({ path: tab.path, line: line.number, col: head - line.from });
  }

  private async gotoLoc(loc: NavLoc): Promise<void> {
    await this.open(loc.path, { path: loc.path, line: loc.line - 1, character: loc.col });
  }

  navBack(): void {
    void navHistory.back((l) => this.gotoLoc(l));
  }

  navForward(): void {
    void navHistory.forward((l) => this.gotoLoc(l));
  }

  // ── 預覽分頁（單擊檔案樹）────────────────────────────
  /** 開新預覽分頁前，把作用組中既有的、非目前將開檔的預覽分頁關掉（一次只留一個）。 */
  private replaceExistingPreview(): void {
    const existing = this.focused.tabs.find((t) => t.preview);
    if (existing) this.close(existing);
  }

  /** 預覽分頁轉固定：清旗標、重繪標籤（斜體移除）、存 session。 */
  private makePermanent(tab: Tab): void {
    if (!tab.preview) return;
    tab.preview = false;
    this.renderTabLabel(tab);
    this.persistSession();
  }

  // ── Session 還原（每專案分頁佈局 + 游標）────────────
  private sessionKey(): string {
    return `session:${this.root}`;
  }

  /** 分頁佈局與游標存 localStorage（activate/close/pin/搬組與關窗前呼叫）。 */
  persistSession(): void {
    if (!this.root || this.restoring) return;
    const groups = this.groups
      .map((g) => ({
        tabs: g.tabs.map((t) => {
          const head = t.view.state.selection.main.head;
          const line = t.view.state.doc.lineAt(head);
          return { path: t.path, pinned: t.pinned, line: line.number, col: head - line.from };
        }),
        active: g.active?.path ?? null,
      }))
      .filter((g) => g.tabs.length > 0);
    localStorage.setItem(
      this.sessionKey(),
      JSON.stringify({ groups, focused: Math.max(0, this.groups.indexOf(this.focused)) }),
    );
  }

  /** 游標移動後延遲存（避免每次按鍵都寫 localStorage）。 */
  private schedulePersist(): void {
    if (this.restoring || !this.root) return;
    clearTimeout(this.persistTimer);
    this.persistTimer = window.setTimeout(() => this.persistSession(), 1000);
  }

  /** 開專案後還原上次 session；已刪除的檔案略過。 */
  async restoreSession(): Promise<void> {
    interface SavedTab { path: string; pinned: boolean; line: number; col: number }
    let data: { groups: { tabs: SavedTab[]; active: string | null }[]; focused: number } | null;
    try {
      data = JSON.parse(localStorage.getItem(this.sessionKey()) ?? "null");
    } catch {
      return;
    }
    if (!data?.groups?.length) return;
    this.restoring = true;
    try {
      for (const [i, g] of data.groups.slice(0, 2).entries()) {
        if (i === 1 && this.groups.length === 1 && this.groups[0]!.tabs.length > 0) this.createGroup();
        this.focused = this.groups[Math.min(i, this.groups.length - 1)]!;
        for (const t of g.tabs) {
          try {
            await this.open(t.path, { path: t.path, line: Math.max(0, t.line - 1), character: t.col });
          } catch {
            continue; // 檔案已刪或讀不到
          }
          const tab = this.tabs.get(t.path);
          if (tab && t.pinned) {
            tab.pinned = true;
            this.renderTabLabel(tab);
          }
        }
        const active = g.active ? this.tabs.get(g.active) : undefined;
        if (active) this.activate(active);
      }
      const fg = this.groups[data.focused];
      if (fg?.active) this.activate(fg.active);
    } finally {
      this.restoring = false;
    }
    this.persistSession(); // 反映實際還原成功的清單（已刪檔案就此除名）
  }

  /** LSP 啟動完成後，把 session 還原時已開啟的 PHP 分頁補 didOpen。 */
  syncLspOpenTabs(): void {
    if (!this.lsp.ready) return;
    for (const tab of this.tabs.values()) {
      if (tab.path.endsWith(".php")) this.lsp.didOpen(tab.path, tab.view.state.doc.toString());
    }
  }

  async save(): Promise<void> {
    if (this.focused.active) await this.saveTab(this.focused.active);
  }

  private async saveTab(tab: Tab): Promise<void> {
    if (!tab.dirty) return;
    this.applySaveCleanups(tab);
    if (getSettings().formatOnSave && tab.path.endsWith(".php") && this.lsp.ready) {
      await this.formatBeforeSave(tab);
    }
    // CodeMirror 內部一律 LF，CRLF 檔存檔時還原
    let content = tab.view.state.doc.toString();
    if (tab.crlf) content = content.replaceAll("\n", "\r\n");
    await invoke("write_file", { path: tab.path, content });
    // Local History 快照失敗不影響存檔
    void invoke("history_snapshot", { path: tab.path, content }).catch(() => {});
    tab.dirty = false;
    this.renderTabLabel(tab);
    this.syncDirty();
    void this.refreshGitDiff(tab);
    for (const fn of this.savedListeners) fn(tab.path);
  }

  /** 存檔前清理：清行尾空白（IDE 設定，.editorconfig 可覆蓋）＋補檔尾換行（.editorconfig）。 */
  private applySaveCleanups(tab: Tab): void {
    const ec = editorConfigFor(tab.path);
    const trim = ec.trimTrailingWhitespace ?? getSettings().trimTrailingOnSave;
    const doc = tab.view.state.doc;
    const changes: { from: number; to: number; insert?: string }[] = [];
    if (trim) {
      for (let i = 1; i <= doc.lines; i++) {
        const line = doc.line(i);
        const m = /[ \t]+$/.exec(line.text);
        if (m) changes.push({ from: line.from + m.index, to: line.to });
      }
    }
    if (ec.insertFinalNewline && doc.length > 0 && doc.sliceString(doc.length - 1) !== "\n") {
      changes.push({ from: doc.length, to: doc.length, insert: "\n" });
    }
    if (changes.length) tab.view.dispatch({ changes });
  }

  /** 設定面板「存檔時自動 Reformat Code」開啟時，存檔前先套用格式化。 */
  private async formatBeforeSave(tab: Tab): Promise<void> {
    // 先試 PHP-CS-Fixer，沒裝才退回內建 LSP 格式化
    try {
      const doc = tab.view.state.doc.toString();
      const out = await invoke<string>("csfixer_format", { path: tab.path, content: doc });
      if (out !== doc) {
        tab.view.dispatch({ changes: { from: 0, to: tab.view.state.doc.length, insert: out } });
      }
      return;
    } catch {
      /* 找不到 php-cs-fixer */
    }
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
    const tab = this.focused.active;
    if (tab) void this.closeMany([tab]);
  }

  /** 批次關閉（右鍵選單）：dirty 分頁合併成一次確認。 */
  private async closeMany(targets: Tab[]): Promise<void> {
    const dirty = targets.filter((t) => t.dirty);
    if (dirty.length) {
      const names = dirty.map((t) => t.path.split("/").pop()).join("、");
      if (!(await confirmDialog(`${names} 有未儲存的變更，確定關閉？`, { ok: "不儲存關閉" }))) return;
    }
    for (const tab of targets) this.close(tab);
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

  /** 游標移動/內容變更回呼（Breadcrumbs、Sticky lines 用）。 */
  private cursorListeners: ((path: string, view: EditorView) => void)[] = [];

  addCursorListener(fn: (path: string, view: EditorView) => void): void {
    this.cursorListeners.push(fn);
  }

  /** 單檔 git 行級變更 → gutter 標記；非 git repo 等錯誤靜默略過。 */
  private async refreshGitDiff(tab: Tab): Promise<void> {
    try {
      const hunks = await invoke<DiffHunk[]>("git_diff_file", { path: tab.path });
      tab.hunks = hunks;
      tab.view.dispatch({ effects: gitDiffEffect.of(hunks) });
    } catch {
      /* 不在 git repo 或 git 不存在 */
    }
  }

  /** 每分頁自己的 git gutter：點標記 → 還原變更區塊選單。 */
  private gitGutterFor(tab: Tab) {
    return [
      gitDiffField,
      gutter({
        class: "cm-git-gutter",
        markers: (v) => v.state.field(gitDiffField),
        domEventHandlers: {
          mousedown: (view, block, event) => {
            const line0 = view.state.doc.lineAt(block.from).number - 1;
            const hunk = tab.hunks.find(
              (h) => line0 >= h.start && line0 < h.start + Math.max(h.count, 1),
            );
            if (!hunk) return false;
            const e = event as MouseEvent;
            showContextMenu(e.clientX, e.clientY, [
              { label: "還原此變更區塊", run: () => void this.revertHunk(tab, hunk) },
            ]);
            return true;
          },
        },
      }),
    ];
  }

  /** 把單一 hunk 還原成 HEAD 內容（走 dispatch 可 undo，隨即存檔讓標記同步）。 */
  private async revertHunk(tab: Tab, hunk: DiffHunk): Promise<void> {
    if (tab.dirty) {
      toastError("分頁有未儲存的變更，請先存檔再還原變更區塊");
      return;
    }
    let details: HunkDetail[];
    try {
      details = await invoke<HunkDetail[]>("git_hunk_details", { path: tab.path });
    } catch (e) {
      toastError(`讀取變更區塊失敗：${e}`);
      return;
    }
    const d = details.find((x) => x.start === hunk.start && x.kind === hunk.kind);
    if (!d) {
      toastError("找不到對應的變更區塊（磁碟內容可能已變動）");
      return;
    }
    const doc = tab.view.state.doc;
    let from: number;
    let to: number;
    let insert: string;
    if (d.kind === "added") {
      from = doc.line(d.start + 1).from;
      to = doc.line(Math.min(d.start + d.count, doc.lines)).to;
      if (to < doc.length) to += 1; // 連同換行整行刪掉
      insert = "";
    } else if (d.kind === "modified") {
      from = doc.line(d.start + 1).from;
      to = doc.line(Math.min(d.start + d.count, doc.lines)).to;
      insert = d.old_text;
    } else {
      // deleted：標記行是刪除點的下一行，把 HEAD 的行插回其前
      if (d.start + 1 <= doc.lines) {
        from = doc.line(d.start + 1).from;
        to = from;
        insert = `${d.old_text}\n`;
      } else {
        from = doc.length; // 刪在檔尾且檔案不以換行結尾
        to = from;
        insert = `\n${d.old_text}`;
      }
    }
    tab.view.dispatch({ changes: { from, to, insert } });
    await this.saveTab(tab);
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

  // ── PHPUnit 覆蓋率標記 ──────────────────────────────
  private coverage = new Map<string, { covered: number[]; uncovered: number[] }>();

  /** 套用一輪覆蓋率：記住每檔資料（新分頁沿用），並更新已開分頁 gutter。 */
  applyCoverage(files: FileCoverage[]): void {
    this.coverage.clear();
    for (const f of files) this.coverage.set(f.file, { covered: f.covered, uncovered: f.uncovered });
    for (const tab of this.tabs.values()) {
      const cov = this.coverage.get(tab.path);
      tab.view.dispatch({ effects: coverageEffect.of(cov ?? null) });
    }
  }

  /** 清掉所有覆蓋率標記。 */
  clearCoverage(): void {
    this.coverage.clear();
    for (const tab of this.tabs.values()) tab.view.dispatch({ effects: coverageEffect.of(null) });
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
        // rename 等跨檔編輯直寫磁碟沒有 undo，先留 Local History 快照兜底
        void invoke("history_snapshot", { path, content: text }).catch(() => {});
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

  /** pull / checkout 後磁碟內容變了：非 dirty 分頁重載，dirty 分頁保留使用者編輯。 */
  async reloadCleanTabs(): Promise<void> {
    for (const tab of this.tabs.values()) {
      if (tab.dirty) continue;
      let text: string;
      try {
        text = await invoke<string>("read_file", { path: tab.path });
      } catch {
        continue; // 檔案可能已被刪除或改名
      }
      if (text === tab.view.state.doc.toString()) continue;
      tab.view.dispatch({ changes: { from: 0, to: tab.view.state.doc.length, insert: text } });
      tab.dirty = false; // updateListener 會標 dirty，重載不算使用者編輯
      this.renderTabLabel(tab);
      this.syncDirty();
      void this.refreshGitDiff(tab);
    }
  }

  /** 全專案取代：開啟中的分頁走 dispatch（可 undo、保留 dirty 流程），其餘交給 Rust 改磁碟。
   *  regex 模式的 replacement 支援 `$1` 群組引用。 */
  async replaceInFiles(
    paths: string[],
    query: string,
    replacement: string,
    caseSensitive: boolean,
    regexMode = false,
  ): Promise<number> {
    let count = 0;
    for (const path of paths) {
      const tab = this.tabs.get(path);
      if (!tab) {
        // 直寫磁碟沒有編輯器 undo，先留 Local History 快照兜底
        await this.snapshotDisk(path);
        count += await invoke<number>("replace_in_file", {
          path, query, replacement, caseSensitive, regexMode,
        });
        continue;
      }
      const text = tab.view.state.doc.toString();
      const changes: { from: number; to: number; insert: string }[] = [];
      if (regexMode) {
        const flags = caseSensitive ? "g" : "gi";
        let re: RegExp;
        try {
          re = new RegExp(query, flags);
        } catch {
          continue; // 語法錯誤：搜尋階段已擋，防禦性略過
        }
        for (const m of text.matchAll(re)) {
          if (m[0] === "") continue; // 空匹配會造成無限逐字插入，直接跳過
          // 只對命中片段套 replace 展開 $1 群組（錨點類 pattern 在片段上重跑可能不中，
          // 但 IDE 取代場景以字面群組為主，可接受）
          const insert = m[0].replace(new RegExp(query, flags.replace("g", "")), replacement);
          changes.push({ from: m.index, to: m.index + m[0].length, insert });
        }
      } else {
        const hay = caseSensitive ? text : text.toLowerCase();
        const needle = caseSensitive ? query : query.toLowerCase();
        for (let i = hay.indexOf(needle); i !== -1; i = hay.indexOf(needle, i + needle.length)) {
          changes.push({ from: i, to: i + needle.length, insert: replacement });
        }
      }
      if (changes.length) {
        tab.view.dispatch({ changes });
        count += changes.length;
      }
    }
    return count;
  }

  /** 未開啟檔案被直寫磁碟前留 Local History 快照（讀不到就略過，不擋主流程）。 */
  private async snapshotDisk(path: string): Promise<void> {
    try {
      const content = await invoke<string>("read_file", { path });
      await invoke("history_snapshot", { path, content });
    } catch {
      /* 快照失敗不影響取代本身 */
    }
  }

  private createTab(path: string, text: string): Tab {
    const unit = indentUnitFor(path);
    const tab: Tab = {
      path,
      view: null as unknown as EditorView,
      dirty: false,
      el: document.createElement("div"),
      group: this.focused,
      pinned: false,
      preview: false,
      hunks: [],
      crlf: text.includes("\r\n"),
      indentComp: new Compartment(),
      indentLabel: unit === "\t" ? "Tab" : `空格：${unit.length}`,
    };

    const extensions = [
      lineNumbers(),
      ...this.gitGutterFor(tab),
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
      tab.indentComp.of(indentUnit.of(unit)),
      // AI inline 補全（ghost text）：設定關閉時惰性不動作，不需 compartment
      ...inlineCompletion(path),
      bookmarkField,
      mergeConflictExtension(),
      EditorView.domEventHandlers({
        contextmenu: (event, view) => this.showEditorMenu(event, view),
      }),
      keymap.of([
        { key: cmKey("editor.save"), run: () => (void this.save(), true) },
        { key: cmKey("editor.split"), run: () => (this.splitActive(), true) },
        { key: cmKey("editor.gotoLine"), run: () => (void this.gotoLine(), true) },
        {
          key: cmKey("editor.bookmark"),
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
      themeComp.of(themeExt(getSettings())),
      wrapComp.of(wrapExt(getSettings())),
      whitespaceComp.of(whitespaceExt(getSettings())),
      minimapComp.of(minimapExt(getSettings())),
      EditorView.updateListener.of((update) => {
        if (update.docChanged) {
          if (tab.preview) this.makePermanent(tab); // 開始編輯 → 預覽轉固定
          if (!tab.dirty) {
            tab.dirty = true;
            this.renderTabLabel(tab);
            this.syncDirty();
          }
        }
        if (update.selectionSet || update.docChanged) {
          for (const fn of this.cursorListeners) fn(tab.path, tab.view);
          if (tab === this.focused.active) this.updateCursorStatus(tab.view);
          this.schedulePersist(); // 游標/內容變動延遲存 session
        }
      }),
    ];
    if (path.endsWith(".php")) {
      const blade = isBladePath(path);
      extensions.push(docblockKeymap);
      extensions.push(breakpointGutter(path), debugLineField, lintGutter());
      extensions.push(coverageGutter(), errorStripe());
      extensions.push(phpunitGutter(path)); // 只在 test 方法行顯示 ▶，非測試檔無感
      extensions.push(php());
      if (blade) extensions.push(bladeHighlight());
      extensions.push(
        keymap.of([
          { key: cmKey("php.optimizeImports"), run: (v) => (optimizeImports(v), true) },
          { key: cmKey("php.surround"), run: (v) => (surroundWith(v), true) },
        ]),
      );
      extensions.push(
        lspExtensions(
          this.lsp,
          path,
          (target) => void this.open(target.path, target),
          (changes) => this.applyWorkspaceEdit(changes),
          (word, locations) => this.onFindUsages?.(word, locations),
          [
            ...(blade ? [bladeCompletionSource] : []),
            laravelCompletionSource,
            liveTemplateSource,
            postfixSource,
          ],
          laravelResolve,
        ),
      );
    } else {
      // HTML/CSS/JS/JSON：語法高亮 + 語言包內建補全（標籤/屬性/CSS 屬性/JS 關鍵字）
      const ext = path.split(".").pop()?.toLowerCase() ?? "";
      const lang =
        ext === "html" || ext === "htm" || ext === "vue" ? html()
        : ext === "css" || ext === "scss" || ext === "less" ? css()
        : ext === "js" || ext === "mjs" || ext === "cjs" ? javascript()
        : ext === "jsx" ? javascript({ jsx: true })
        : ext === "ts" ? javascript({ typescript: true })
        : ext === "tsx" ? javascript({ typescript: true, jsx: true })
        : ext === "json" ? json()
        : null;
      if (lang) extensions.push(lang, autocompletion());
      // Emmet：HTML/CSS 縮寫 Tab 展開（追蹤器自帶高優先 Tab keymap，蓋過 indentWithTab）
      extensions.push(emmetExtension(ext));
      if (ext === "css" || ext === "scss" || ext === "less") extensions.push(colorSwatch());
      if (ext === "http" || ext === "rest") extensions.push(...httpExtensions());
    }

    tab.view = new EditorView({ state: EditorState.create({ doc: text, extensions }) });

    // 這次覆蓋率跑過的檔案，新開分頁時補上 gutter 標記
    const cov = this.coverage.get(path);
    if (cov) tab.view.dispatch({ effects: coverageEffect.of(cov) });

    // 還原此檔既有書籤的行標記
    const marked = bookmarks.linesFor(path).filter((l) => l <= tab.view.state.doc.lines);
    if (marked.length) {
      tab.view.dispatch({
        effects: marked.map((l) => bookmarkEffect.of({ pos: tab.view.state.doc.line(l).from, on: true })),
      });
    }

    tab.el.className = "tab";
    tab.el.draggable = true;
    tab.el.addEventListener("dragstart", (e) => e.dataTransfer?.setData("text/plain", path));
    tab.el.addEventListener("click", (e) => {
      if ((e.target as HTMLElement).classList.contains("close")) this.close(tab);
      else {
        this.recordNav(); // 切分頁也算跳轉，往返可回原分頁
        this.activate(tab);
        this.recordNav();
      }
    });
    // 雙擊預覽分頁 → 轉為固定分頁（PhpStorm 慣例）
    tab.el.addEventListener("dblclick", () => this.makePermanent(tab));
    tab.el.addEventListener("contextmenu", (e) => this.showTabMenu(tab, e));
    tab.group.tabs.push(tab);
    tab.group.tabsEl.appendChild(tab.el);
    this.renderTabLabel(tab);
    return tab;
  }

  private renderTabLabel(tab: Tab): void {
    const name = tab.path.split("/").pop();
    tab.el.replaceChildren();
    if (tab.pinned) {
      const pin = document.createElement("i");
      pin.className = "codicon codicon-pinned pin";
      pin.title = "已釘選";
      tab.el.append(pin);
    }
    const label = document.createElement("span");
    label.textContent = (tab.dirty ? "● " : "") + name;
    label.className = `${tab.dirty ? "dirty " : ""}${tab.preview ? "preview" : ""}`.trim();
    const close = document.createElement("span");
    close.className = "close";
    close.textContent = "✕";
    tab.el.append(label, close);
  }

  private activate(tab: Tab): void {
    // 自動存檔：切換分頁時先把前一個作用中分頁存掉
    if (getSettings().autoSave) {
      const prev = this.focused.active;
      if (prev && prev !== tab && prev.dirty) void this.saveTab(prev);
    }
    tab.group.active = tab;
    this.focused = tab.group;
    this.refreshTabClasses();
    tab.group.contentEl.replaceChildren(tab.view.dom);
    tab.view.focus();
    this.statusEl.textContent = tab.path;
    this.updateCursorStatus(tab.view);
    this.updateFileStatus(tab);
    recordRecentFile(this.root, tab.path);
    for (const fn of this.activatedListeners) fn(tab.path);
    this.persistSession();
  }

  // ── 右鍵選單 ─────────────────────────────────────
  /** 依釘選規則把分頁放進組：釘選靠左（接在既有釘選之後），未釘選排最右。 */
  private insertTab(group: Group, tab: Tab): void {
    const idx = tab.pinned ? group.tabs.filter((t) => t.pinned).length : group.tabs.length;
    group.tabs.splice(idx, 0, tab);
    const next = group.tabs[idx + 1];
    group.tabsEl.insertBefore(tab.el, next ? next.el : null);
  }

  /** 釘選／取消釘選：從組中抽出再依規則插回（DOM 順序一併調整）。 */
  private togglePin(tab: Tab): void {
    tab.pinned = !tab.pinned;
    const group = tab.group;
    group.tabs.splice(group.tabs.indexOf(tab), 1);
    this.insertTab(group, tab);
    this.renderTabLabel(tab);
    this.persistSession();
  }

  /** 分頁列右鍵：釘選、關閉系列與複製路徑；批次關閉一律跳過釘選分頁。 */
  private showTabMenu(tab: Tab, e: MouseEvent): void {
    e.preventDefault();
    const group = tab.group;
    const idx = group.tabs.indexOf(tab);
    const rel = this.root && tab.path.startsWith(`${this.root}/`)
      ? tab.path.slice(this.root.length + 1)
      : tab.path;
    showContextMenu(e.clientX, e.clientY, [
      { label: tab.pinned ? "取消釘選" : "釘選分頁", run: () => this.togglePin(tab) },
      { separator: true },
      { label: "關閉", shortcut: "⌘W", run: () => void this.closeMany([tab]) },
      {
        label: "關閉其他",
        disabled: group.tabs.length < 2,
        run: () => void this.closeMany(group.tabs.filter((t) => t !== tab && !t.pinned)),
      },
      {
        label: "關閉右側",
        disabled: idx === group.tabs.length - 1,
        run: () => void this.closeMany(group.tabs.slice(idx + 1).filter((t) => !t.pinned)),
      },
      { label: "全部關閉", run: () => void this.closeMany([...this.tabs.values()].filter((t) => !t.pinned)) },
      { separator: true },
      { label: "複製路徑", run: () => void navigator.clipboard.writeText(tab.path) },
      { label: "複製相對路徑", run: () => void navigator.clipboard.writeText(rel) },
    ]);
  }

  /** 編輯器內右鍵：導航/重構/剪貼簿；PHP 分頁才有 LSP 動作（lspCommands facet）。 */
  private showEditorMenu(event: MouseEvent, view: EditorView): boolean {
    event.preventDefault();
    // 點在選取範圍外就先把游標移過去（IDE 慣例：動作以點擊處為準）
    const pos = view.posAtCoords({ x: event.clientX, y: event.clientY });
    if (pos != null) {
      const sel = view.state.selection.main;
      if (pos < sel.from || pos > sel.to) view.dispatch({ selection: { anchor: pos } });
    }
    const noSel = view.state.selection.main.empty;
    const items: CtxItem[] = this.lspMenuItems(view);
    // 檔案有合併衝突標記時，提供三方並排檢視
    if (hasConflicts(view)) {
      if (items.length) items.push({ separator: true });
      items.push({ label: "合併衝突檢視（三方）", run: () => showMergeView(view) });
    }
    if (items.length) items.push({ separator: true });
    items.push(
      { label: "剪下", shortcut: "⌘X", disabled: noSel, run: () => this.clipboardCut(view) },
      { label: "複製", shortcut: "⌘C", disabled: noSel, run: () => this.clipboardCopy(view) },
      { label: "貼上", shortcut: "⌘V", run: () => void this.clipboardPaste(view) },
    );
    showContextMenu(event.clientX, event.clientY, items);
    return true;
  }

  /** LSP 導航/重構動作清單（編輯器右鍵選單與 Command Palette 共用）。 */
  private lspMenuItems(view: EditorView): CtxItem[] {
    const cmds = view.state.facet(lspCommands)[0];
    if (!cmds) return [];
    const noSel = view.state.selection.main.empty;
    return [
      {
        label: "跳到定義",
        shortcut: display("lsp.goto"),
        run: () => void cmds.gotoDefinition(view, view.state.selection.main.head),
      },
      { label: "Peek Definition", shortcut: display("lsp.peek"), run: () => void cmds.peekDefinition(view) },
      { label: "找出引用", shortcut: display("lsp.usages"), run: () => void cmds.findUsages(view) },
      { label: "重新命名…", shortcut: display("lsp.rename"), run: () => void cmds.rename(view) },
      { separator: true },
      { label: "Extract Variable", shortcut: display("lsp.extractVar"), disabled: noSel, run: () => cmds.extractVariable(view) },
      { label: "Extract Method", shortcut: display("lsp.extractMethod"), disabled: noSel, run: () => void cmds.extractMethod(view) },
      { label: "Inline Variable", shortcut: display("lsp.inlineVar"), run: () => void cmds.inlineVariable(view) },
      ...(this.refactorMenuActions?.() ?? []),
      { separator: true },
      { label: "Quick Fix…", shortcut: display("lsp.quickfix"), run: () => void cmds.quickFix(view) },
      { label: "Reformat Code", shortcut: display("lsp.format"), run: () => void cmds.formatDocument(view) },
      { label: "Optimize Imports", shortcut: display("php.optimizeImports"), run: () => void optimizeImports(view) },
      { label: "Surround With…", shortcut: display("php.surround"), run: () => surroundWith(view) },
    ];
  }

  /** Command Palette 用：目前分頁可用的 LSP/重構動作（非 PHP 分頁回空）。 */
  paletteActions(): { label: string; shortcut?: string; run: () => void }[] {
    const view = this.focused.active?.view;
    if (!view) return [];
    return this.lspMenuItems(view).filter(
      (item): item is { label: string; shortcut?: string; disabled?: boolean; run: () => void } =>
        !("separator" in item) && !item.disabled,
    );
  }

  private clipboardCopy(view: EditorView): void {
    const sel = view.state.selection.main;
    if (!sel.empty) void navigator.clipboard.writeText(view.state.doc.sliceString(sel.from, sel.to));
  }

  private clipboardCut(view: EditorView): void {
    const sel = view.state.selection.main;
    if (sel.empty) return;
    void navigator.clipboard.writeText(view.state.doc.sliceString(sel.from, sel.to));
    view.dispatch({ changes: { from: sel.from, to: sel.to } });
    view.focus();
  }

  private async clipboardPaste(view: EditorView): Promise<void> {
    let text: string;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      toastError("無法讀取剪貼簿（權限被拒），請改用 ⌘V");
      return;
    }
    if (!text) return;
    const sel = view.state.selection.main;
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert: text },
      selection: { anchor: sel.from + text.length },
    });
    view.focus();
  }

  /** 各組作用中分頁的高亮（分頁可能換組，統一重算）。 */
  private refreshTabClasses(): void {
    for (const t of this.tabs.values()) t.el.classList.toggle("active", t === t.group.active);
  }

  private close(tab: Tab): void {
    const group = tab.group;
    this.tabs.delete(tab.path);
    group.tabs.splice(group.tabs.indexOf(tab), 1);
    tab.el.remove();
    tab.view.destroy();
    this.syncDirty();
    this.persistSession();
    if (this.lsp.ready && tab.path.endsWith(".php")) this.lsp.didClose(tab.path);
    if (group.active !== tab) return;
    group.active = null;
    const next = group.tabs[group.tabs.length - 1];
    if (next) this.activate(next);
    else {
      this.removeGroup(group); // 只剩一組時會改放 placeholder
      if (this.focused.active) this.statusEl.textContent = this.focused.active.path;
      else this.statusEl.textContent = "";
      this.updateCursorStatus(this.focused.active?.view ?? null);
      this.updateFileStatus(this.focused.active);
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

  private showPlaceholder(group: Group): void {
    const div = document.createElement("div");
    div.className = "placeholder";
    div.textContent = "開啟資料夾後，點檔案開始編輯";
    group.contentEl.replaceChildren(div);
  }
}

/** 縮排字串：IDE 設定（insertSpaces/tabSize）為底，.editorconfig 命中時覆蓋。 */
function indentUnitFor(path: string): string {
  const s = getSettings();
  const ec = editorConfigFor(path);
  const useTab = ec.indentStyle ? ec.indentStyle === "tab" : !s.insertSpaces;
  return useTab ? "\t" : " ".repeat(ec.indentSize ?? s.tabSize);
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
