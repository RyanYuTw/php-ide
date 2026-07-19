// Quick Documentation 面板：⌘Q 在游標處取 textDocument/hover 的內容，
// 以可捲動、可停留的浮動面板顯示（不像 hover tooltip 移開就消失）。
import type { Editor } from "./editor";
import { LspClient, pathToUri } from "./lsp/client";

export class QuickDoc {
  private overlay: HTMLElement;
  private body: HTMLElement;

  constructor(private editor: Editor, private lsp: LspClient) {
    this.overlay = document.createElement("div");
    this.overlay.id = "quickdoc";
    const box = document.createElement("div");
    box.className = "quickdoc-box";
    const bar = document.createElement("div");
    bar.className = "quickdoc-bar";
    const title = document.createElement("span");
    title.textContent = "Quick Documentation";
    const close = document.createElement("button");
    close.className = "quickdoc-close";
    close.textContent = "✕";
    close.addEventListener("click", () => this.close());
    bar.append(title, close);
    this.body = document.createElement("div");
    this.body.className = "quickdoc-body";
    box.append(bar, this.body);
    this.overlay.append(box);
    document.body.append(this.overlay);

    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close();
    });
    window.addEventListener("keydown", (e) => {
      if (this.overlay.classList.contains("show") && e.key === "Escape") this.close();
    });
  }

  /** ⌘Q：游標處的文件。已開著且游標未動時再按一次可關閉（PhpStorm 慣例）。 */
  async show(): Promise<void> {
    const path = this.editor.activePath;
    const view = this.editor.activeView;
    if (!path?.endsWith(".php") || !view || !this.lsp.ready) return;
    const head = view.state.selection.main.head;
    const line = view.state.doc.lineAt(head);
    const position = { line: line.number - 1, character: head - line.from };

    let value = "";
    try {
      const result = await this.lsp.request<any>("textDocument/hover", {
        textDocument: { uri: pathToUri(path) },
        position,
      });
      value = result?.contents?.value ?? "";
    } catch {
      value = "";
    }
    this.render(value);
    this.overlay.classList.add("show");
  }

  private close(): void {
    this.overlay.classList.remove("show");
  }

  /** hover 的 Markdown：開頭 ```php 簽名成程式碼區塊，其餘當內文。 */
  private render(value: string): void {
    this.body.replaceChildren();
    if (!value) {
      const empty = document.createElement("div");
      empty.className = "quickdoc-empty";
      empty.textContent = "游標處沒有可顯示的文件";
      this.body.append(empty);
      return;
    }
    const m = value.match(/^```php\n([\s\S]*?)\n?```\n?/);
    if (m) {
      const sig = document.createElement("pre");
      sig.className = "quickdoc-sig";
      sig.textContent = m[1];
      this.body.append(sig);
    }
    const rest = (m ? value.slice(m[0].length) : value)
      .replace(/```\w*\n?|```/g, "")
      .replace(/\*\*|`/g, "")
      .replace(/^---$/m, "")
      .trim();
    if (rest) {
      const text = document.createElement("div");
      text.className = "quickdoc-text";
      text.textContent = rest;
      this.body.append(text);
    }
  }
}
