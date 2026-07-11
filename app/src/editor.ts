// 分頁編輯器：CodeMirror 6 + PHP 語法 + LSP。
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { php } from "@codemirror/lang-php";
import { bracketMatching, indentUnit } from "@codemirror/language";
import { highlightSelectionMatches, searchKeymap } from "@codemirror/search";
import { EditorState } from "@codemirror/state";
import { EditorView, keymap, lineNumbers, highlightActiveLine } from "@codemirror/view";
import { oneDark } from "@codemirror/theme-one-dark";
import { invoke } from "@tauri-apps/api/core";

import { LspClient, uriToPath } from "./lsp/client";
import {
  lspExtensions,
  cmOffset,
  type OpenTarget,
  type WorkspaceChanges,
} from "./lsp/cm";

interface Tab {
  path: string;
  view: EditorView;
  dirty: boolean;
  el: HTMLElement;
}

export class Editor {
  private tabs = new Map<string, Tab>();
  private active: Tab | null = null;
  private tabsEl = document.getElementById("tabs")!;
  private editorEl = document.getElementById("editor")!;
  private statusEl = document.getElementById("status-file")!;

  constructor(private lsp: LspClient) {
    this.showPlaceholder();
  }

  async open(path: string, target?: OpenTarget): Promise<void> {
    let tab = this.tabs.get(path);
    if (!tab) {
      const text = await invoke<string>("read_file", { path });
      tab = this.createTab(path, text);
      this.tabs.set(path, tab);
      if (this.lsp.ready && path.endsWith(".php")) this.lsp.didOpen(path, text);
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
    const tab = this.active;
    if (!tab || !tab.dirty) return;
    await invoke("write_file", { path: tab.path, content: tab.view.state.doc.toString() });
    tab.dirty = false;
    this.renderTabLabel(tab);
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
      highlightActiveLine(),
      history(),
      bracketMatching(),
      highlightSelectionMatches(),
      indentUnit.of("    "),
      keymap.of([
        { key: "Mod-s", run: () => (void this.save(), true) },
        indentWithTab,
        ...defaultKeymap,
        ...historyKeymap,
        ...searchKeymap,
      ]),
      oneDark,
      EditorView.updateListener.of((update) => {
        if (update.docChanged && !tab.dirty) {
          tab.dirty = true;
          this.renderTabLabel(tab);
        }
      }),
    ];
    if (path.endsWith(".php")) {
      extensions.push(php());
      extensions.push(
        lspExtensions(
          this.lsp,
          path,
          (target) => void this.open(target.path, target),
          (changes) => this.applyWorkspaceEdit(changes),
        ),
      );
    }

    tab.view = new EditorView({ state: EditorState.create({ doc: text, extensions }) });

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
  }

  private close(tab: Tab): void {
    this.tabs.delete(tab.path);
    tab.el.remove();
    tab.view.destroy();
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
