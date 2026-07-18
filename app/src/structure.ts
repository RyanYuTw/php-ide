// File Structure 面板（Cmd+F12）：目前檔案的類別/方法/屬性階層，
// 走 LSP textDocument/documentSymbol，點擊跳到宣告名稱處。
import type { Editor } from "./editor";
import { LspClient, pathToUri } from "./lsp/client";
import { matches } from "./keybindings";
import { toggleToolPanel } from "./toolpanel";

interface DocSymbol {
  name: string;
  detail?: string;
  kind: number;
  selectionRange: { start: { line: number; character: number } };
  children?: DocSymbol[];
}

/** LSP SymbolKind → [圖示字母, 顏色 class]。 */
const KIND_ICON: Record<number, [string, string]> = {
  5: ["c", "st-class"], // Class（含 trait）
  11: ["i", "st-interface"],
  10: ["e", "st-enum"],
  22: ["e", "st-enum"], // EnumMember
  6: ["m", "st-method"],
  9: ["m", "st-method"], // Constructor
  12: ["f", "st-method"], // Function
  7: ["p", "st-prop"], // Property
  14: ["k", "st-const"], // Constant
};

export class StructurePanel {
  private fileEl = document.getElementById("structure-file")!;
  private treeEl = document.getElementById("structure-tree")!;

  constructor(private editor: Editor, private lsp: LspClient) {
    document.getElementById("structure-toggle")!.addEventListener("click", () => {
      if (toggleToolPanel("structure")) void this.refresh();
    });
    window.addEventListener("keydown", (e) => {
      if (matches("structure", e)) {
        e.preventDefault();
        if (toggleToolPanel("structure")) void this.refresh();
      }
    });
    editor.addActivatedListener(() => {
      if (this.isOpen()) void this.refresh();
    });
    editor.addSavedListener(() => {
      if (this.isOpen()) void this.refresh();
    });
  }

  private isOpen(): boolean {
    return document.body.classList.contains("tool-structure");
  }

  private async refresh(): Promise<void> {
    const path = this.editor.activePath;
    this.fileEl.textContent = path ? path.split("/").pop()! : "";
    this.treeEl.replaceChildren();
    if (!path || !path.endsWith(".php")) {
      this.showEmpty("開啟 PHP 檔案後顯示結構");
      return;
    }
    if (!this.lsp.ready) {
      this.showEmpty("LSP 未就緒");
      return;
    }
    let symbols: DocSymbol[] = [];
    try {
      symbols = (await this.lsp.request<DocSymbol[] | null>("textDocument/documentSymbol", {
        textDocument: { uri: pathToUri(path) },
      })) ?? [];
    } catch {
      this.showEmpty("讀取結構失敗");
      return;
    }
    if (symbols.length === 0) {
      this.showEmpty("（沒有符號）");
      return;
    }
    for (const sym of symbols) this.treeEl.append(...this.renderNode(sym, path, 0));
  }

  private showEmpty(text: string): void {
    const el = document.createElement("div");
    el.className = "structure-empty";
    el.textContent = text;
    this.treeEl.append(el);
  }

  private renderNode(sym: DocSymbol, path: string, depth: number): HTMLElement[] {
    const row = document.createElement("div");
    row.className = "structure-row";
    row.style.paddingLeft = `${depth * 14 + 8}px`;
    const [letter, cls] = KIND_ICON[sym.kind] ?? ["?", "st-const"];
    const icon = document.createElement("span");
    icon.className = `structure-icon ${cls}`;
    icon.textContent = letter;
    const name = document.createElement("span");
    name.className = "structure-name";
    name.textContent = sym.name;
    row.append(icon, name);
    if (sym.detail) {
      const detail = document.createElement("span");
      detail.className = "structure-detail";
      detail.textContent = sym.detail;
      row.append(detail);
    }
    row.addEventListener("click", () => {
      const { line, character } = sym.selectionRange.start;
      void this.editor.open(path, { path, line, character });
    });
    const rows: HTMLElement[] = [row];
    for (const child of sym.children ?? []) {
      rows.push(...this.renderNode(child, path, depth + 1));
    }
    return rows;
  }
}
