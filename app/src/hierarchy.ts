// Call/Type Hierarchy 面板：走 phpls-lsp 的自訂方法 phpls/typeHierarchy 與 phpls/callHierarchy。
// Type：游標所在型別的祖先（supertypes）與子型別（subtypes）；
// Call：誰呼叫游標所在的方法/函式（incoming）。
import type { Editor } from "./editor";
import { LspClient, pathToUri, uriToPath } from "./lsp/client";
import { toastError } from "./toast";

interface HierarchyNode {
  name: string;
  detail: string;
  uri: string | null;
  line: number;
}
interface TypeHierarchyResult {
  root: HierarchyNode;
  supertypes: HierarchyNode[];
  subtypes: HierarchyNode[];
}
interface CallItem {
  name: string;
  detail: string;
  uri: string;
  line: number;
  character: number;
}
interface CallHierarchyResult {
  root: HierarchyNode;
  callers: CallItem[];
}

interface Row {
  label: string;
  detail: string;
  target?: { path: string; line: number; character: number };
  group?: boolean; // 分組標題列（不可點）
}

export class HierarchyPanel {
  private overlay: HTMLElement;
  private titleEl: HTMLElement;
  private list: HTMLElement;
  private rows: Row[] = [];
  private selected = 0;
  private root = "";

  constructor(private editor: Editor, private lsp: LspClient) {
    this.overlay = document.createElement("div");
    this.overlay.id = "hierarchy";
    const box = document.createElement("div");
    box.className = "qo-box";
    this.titleEl = document.createElement("div");
    this.titleEl.className = "git-title";
    this.list = document.createElement("div");
    this.list.className = "qo-list";
    box.append(this.titleEl, this.list);
    this.overlay.append(box);
    document.body.append(this.overlay);

    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close();
    });
    window.addEventListener("keydown", (e) => {
      if (!this.overlay.classList.contains("show")) return;
      if (e.key === "Escape") this.close();
      else if (e.key === "ArrowDown") (e.preventDefault(), this.move(1));
      else if (e.key === "ArrowUp") (e.preventDefault(), this.move(-1));
      else if (e.key === "Enter") (e.preventDefault(), this.pick());
    });
  }

  setRoot(root: string): void {
    this.root = root;
  }

  /** 目前分頁游標的 LSP 位置與 uri（非 PHP/未就緒回 null）。 */
  private cursor(): { uri: string; position: { line: number; character: number } } | null {
    const path = this.editor.activePath;
    const view = this.editor.activeView;
    if (!path?.endsWith(".php") || !view || !this.lsp.ready) return null;
    const head = view.state.selection.main.head;
    const line = view.state.doc.lineAt(head);
    return { uri: pathToUri(path), position: { line: line.number - 1, character: head - line.from } };
  }

  async showTypeHierarchy(): Promise<void> {
    const at = this.cursor();
    if (!at) return;
    let res: TypeHierarchyResult | null;
    try {
      res = await this.lsp.request<TypeHierarchyResult | null>("phpls/typeHierarchy", at);
    } catch (e) {
      toastError(`Type Hierarchy 失敗：${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (!res) {
      toastError("游標不在型別名稱上");
      return;
    }
    const rows: Row[] = [];
    if (res.supertypes.length) {
      rows.push({ label: "▲ 祖先型別", detail: "", group: true });
      for (const n of res.supertypes) rows.push(this.nodeRow(n));
    }
    rows.push({ label: `● ${res.root.name}`, detail: res.root.detail, group: true });
    if (res.subtypes.length) {
      rows.push({ label: "▼ 子型別", detail: "", group: true });
      for (const n of res.subtypes) rows.push(this.nodeRow(n));
    }
    this.open(`型別階層：${res.root.name}`, rows);
  }

  async showCallHierarchy(): Promise<void> {
    const at = this.cursor();
    if (!at) return;
    let res: CallHierarchyResult | null;
    try {
      res = await this.lsp.request<CallHierarchyResult | null>("phpls/callHierarchy", {
        ...at,
        direction: "incoming",
      });
    } catch (e) {
      toastError(`Call Hierarchy 失敗：${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (!res) {
      toastError("游標不在方法/函式名稱上");
      return;
    }
    const rows: Row[] = [{ label: `● ${res.root.name}()`, detail: res.root.detail, group: true }];
    if (res.callers.length) {
      rows.push({ label: `▲ 呼叫者（${res.callers.length}）`, detail: "", group: true });
      for (const c of res.callers) {
        rows.push({
          label: c.name.includes("(") ? c.name : `${c.name}()`,
          detail: c.detail || uriToPath(c.uri).split("/").pop() || "",
          target: { path: uriToPath(c.uri), line: c.line, character: c.character },
        });
      }
    } else {
      rows.push({ label: "沒有找到呼叫者", detail: "", group: true });
    }
    this.open(`呼叫階層：${res.root.name}()`, rows);
  }

  private nodeRow(n: HierarchyNode): Row {
    return {
      label: n.name,
      detail: n.detail,
      target: n.uri ? { path: uriToPath(n.uri), line: n.line, character: 0 } : undefined,
    };
  }

  private open(title: string, rows: Row[]): void {
    this.titleEl.textContent = title;
    this.rows = rows;
    // 預設選在第一個可點列
    this.selected = rows.findIndex((r) => !r.group && r.target);
    if (this.selected < 0) this.selected = 0;
    this.render();
    this.overlay.classList.add("show");
  }

  private close(): void {
    this.overlay.classList.remove("show");
  }

  private render(): void {
    this.list.replaceChildren();
    this.rows.forEach((row, i) => {
      const el = document.createElement("div");
      el.className = row.group ? "qo-item hierarchy-group" : "qo-item";
      const label = document.createElement("span");
      label.className = "qo-text";
      label.textContent = row.label;
      el.append(label);
      if (row.detail) {
        const detail = document.createElement("span");
        detail.className = "qo-detail";
        const d = this.root && row.detail.startsWith(`${this.root}/`)
          ? row.detail.slice(this.root.length + 1)
          : row.detail;
        detail.textContent = d;
        el.append(detail);
      }
      if (!row.group && row.target) {
        el.addEventListener("mousemove", () => this.select(i));
        el.addEventListener("click", () => (this.select(i), this.pick()));
      }
      this.list.append(el);
    });
    this.highlight();
  }

  private move(delta: number): void {
    const pickable = this.rows
      .map((r, i) => (!r.group && r.target ? i : -1))
      .filter((i) => i >= 0);
    if (!pickable.length) return;
    const cur = pickable.indexOf(this.selected);
    const next = pickable[(cur + delta + pickable.length) % pickable.length];
    this.select(next);
    this.list.children[next]?.scrollIntoView({ block: "nearest" });
  }

  private select(i: number): void {
    this.selected = i;
    this.highlight();
  }

  private highlight(): void {
    [...this.list.children].forEach((el, i) => el.classList.toggle("active", i === this.selected));
  }

  private pick(): void {
    const row = this.rows[this.selected];
    if (!row?.target) return;
    this.close();
    void this.editor.open(row.target.path, row.target);
  }
}
