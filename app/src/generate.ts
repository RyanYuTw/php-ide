// Generate 程式碼生成（Cmd+N）：掃目前檔案的類別屬性，
// 生成 __construct / getter / setter，插在游標處。
import type { Editor } from "./editor";
import { matches } from "./keybindings";

interface Prop {
  type: string | null; // 宣告型別；沒有就不出現在型別提示
  name: string;
}

/** 掃出類別屬性宣告（不含 promoted 建構子參數的粗略近似）。 */
export function parseProps(src: string): Prop[] {
  const props: Prop[] = [];
  const re = /(?:public|protected|private)(?:\s+(?:static|readonly))*\s+(\??[\w|\\]+)?\s*\$(\w+)\s*[;=]/g;
  for (let m = re.exec(src); m; m = re.exec(src)) {
    props.push({ type: m[1] ?? null, name: m[2]! });
  }
  return props;
}

function ucfirst(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function genConstructor(props: Prop[], indent: string): string {
  const params = props.map((p) => (p.type ? `${p.type} $${p.name}` : `$${p.name}`)).join(", ");
  const body = props.map((p) => `${indent}    $this->${p.name} = $${p.name};`).join("\n");
  return `${indent}public function __construct(${params})\n${indent}{\n${body}\n${indent}}\n`;
}

export function genGetter(p: Prop, indent: string): string {
  const ret = p.type ? `: ${p.type}` : "";
  return `${indent}public function get${ucfirst(p.name)}()${ret}\n${indent}{\n${indent}    return $this->${p.name};\n${indent}}\n`;
}

export function genSetter(p: Prop, indent: string): string {
  const hint = p.type ? `${p.type} ` : "";
  return `${indent}public function set${ucfirst(p.name)}(${hint}$${p.name}): void\n${indent}{\n${indent}    $this->${p.name} = $${p.name};\n${indent}}\n`;
}

interface Item {
  label: string;
  code: (indent: string) => string;
}

export class GenerateMenu {
  private overlay: HTMLElement;
  private list: HTMLElement;
  private items: Item[] = [];
  private selected = 0;

  constructor(private editor: Editor) {
    this.overlay = document.createElement("div");
    this.overlay.id = "generate";
    const box = document.createElement("div");
    box.className = "qo-box";
    const title = document.createElement("div");
    title.className = "gen-title";
    title.textContent = "Generate";
    this.list = document.createElement("div");
    this.list.className = "qo-list";
    box.append(title, this.list);
    this.overlay.append(box);
    document.body.append(this.overlay);

    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close();
    });
    window.addEventListener(
      "keydown",
      (e) => {
        if (matches("generate", e)) {
          e.preventDefault();
          this.open();
          return;
        }
        if (!this.overlay.classList.contains("show")) return;
        if (e.key === "ArrowDown") (e.preventDefault(), this.move(1));
        else if (e.key === "ArrowUp") (e.preventDefault(), this.move(-1));
        else if (e.key === "Enter") (e.preventDefault(), this.pick());
        else if (e.key === "Escape") this.close();
      },
      true
    );
  }

  open(): void {
    if (document.querySelector(".dialog-overlay")) return; // 對話框開啟中不搶焦點
    const view = this.editor.activeView;
    const path = this.editor.activePath;
    if (!view || !path?.endsWith(".php")) return;
    const props = parseProps(view.state.doc.toString());
    if (props.length === 0) return;

    this.items = [{ label: "__construct（全部屬性）", code: (i) => genConstructor(props, i) }];
    for (const p of props) {
      this.items.push(
        { label: `getter：get${ucfirst(p.name)}()`, code: (i) => genGetter(p, i) },
        { label: `setter：set${ucfirst(p.name)}()`, code: (i) => genSetter(p, i) }
      );
    }
    this.selected = 0;
    this.render();
    this.overlay.classList.add("show");
  }

  private close(): void {
    this.overlay.classList.remove("show");
    this.editor.activeView?.focus();
  }

  private render(): void {
    this.list.replaceChildren();
    this.items.forEach((item, i) => {
      const row = document.createElement("div");
      row.className = "qo-item" + (i === this.selected ? " active" : "");
      row.textContent = item.label;
      row.addEventListener("mousemove", () => {
        this.selected = i;
        this.render();
      });
      row.addEventListener("click", () => (this.selected = i, this.pick()));
      this.list.append(row);
    });
  }

  private move(delta: number): void {
    this.selected = (this.selected + delta + this.items.length) % this.items.length;
    this.render();
    this.list.children[this.selected]?.scrollIntoView({ block: "nearest" });
  }

  /** 插在游標所在行之後，縮排沿用游標行。 */
  private pick(): void {
    const item = this.items[this.selected];
    const view = this.editor.activeView;
    if (!item || !view) return;
    this.close();
    const line = view.state.doc.lineAt(view.state.selection.main.head);
    const indent = line.text.match(/^\s*/)![0] || "    ";
    const code = "\n" + item.code(indent);
    view.dispatch({
      changes: { from: line.to, insert: code },
      selection: { anchor: line.to + code.length },
    });
    view.focus();
  }
}
