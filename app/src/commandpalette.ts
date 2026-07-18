// Command Palette（⌘⇧P）：所有動作集中成可搜尋的指令清單，
// 靜態指令由 main.ts 註冊，編輯器動作每次開啟時向 editor 動態要。
import { matches } from "./keybindings";
import { fuzzyScore } from "./quickopen";

export interface Command {
  label: string;
  shortcut?: string;
  run: () => void;
}

export class CommandPalette {
  private overlay: HTMLElement;
  private input: HTMLInputElement;
  private list: HTMLElement;
  private commands: Command[] = [];
  private rows: HTMLElement[] = [];
  private filtered: Command[] = [];
  private selected = 0;

  constructor(private getCommands: () => Command[]) {
    this.overlay = document.createElement("div");
    this.overlay.id = "cmdpalette";
    const box = document.createElement("div");
    box.className = "qo-box";
    this.input = document.createElement("input");
    this.input.spellcheck = false;
    this.input.placeholder = "輸入指令名稱…";
    this.list = document.createElement("div");
    this.list.className = "qo-list";
    box.append(this.input, this.list);
    this.overlay.append(box);
    document.body.append(this.overlay);

    this.overlay.addEventListener("mousedown", (e) => {
      if (e.target === this.overlay) this.close();
    });
    this.input.addEventListener("input", () => this.render());
    this.input.addEventListener("keydown", (e) => {
      if (e.key === "ArrowDown") (e.preventDefault(), this.move(1));
      else if (e.key === "ArrowUp") (e.preventDefault(), this.move(-1));
      else if (e.key === "Enter") (e.preventDefault(), this.pick());
      else if (e.key === "Escape") this.close();
    });

    window.addEventListener(
      "keydown",
      (e) => {
        if (matches("palette", e)) {
          e.preventDefault();
          this.open();
        }
      },
      true,
    );
  }

  open(): void {
    if (document.querySelector(".dialog-overlay")) return; // 對話框開啟中不搶焦點
    this.commands = this.getCommands();
    this.input.value = "";
    this.overlay.classList.add("show");
    this.input.focus();
    this.render();
  }

  private close(): void {
    this.overlay.classList.remove("show");
  }

  private render(): void {
    const q = this.input.value.trim();
    this.filtered = q
      ? this.commands
          .map((c) => ({ c, score: fuzzyScore(q, c.label) }))
          .filter((x): x is { c: Command; score: number } => x.score !== null)
          .sort((a, b) => b.score - a.score)
          .map((x) => x.c)
      : this.commands;
    this.selected = 0;
    this.list.replaceChildren();
    this.rows = [];
    this.filtered.forEach((cmd, i) => {
      const row = document.createElement("div");
      row.className = "qo-item";
      const label = document.createElement("span");
      label.textContent = cmd.label;
      row.append(label);
      if (cmd.shortcut) {
        const key = document.createElement("span");
        key.className = "qo-detail";
        key.textContent = cmd.shortcut;
        row.append(key);
      }
      row.addEventListener("mousemove", () => this.select(i));
      row.addEventListener("click", () => (this.select(i), this.pick()));
      this.list.append(row);
      this.rows.push(row);
    });
    this.highlight();
  }

  private move(delta: number): void {
    if (this.filtered.length === 0) return;
    this.select((this.selected + delta + this.filtered.length) % this.filtered.length);
    this.rows[this.selected]?.scrollIntoView({ block: "nearest" });
  }

  private select(i: number): void {
    this.selected = i;
    this.highlight();
  }

  private highlight(): void {
    this.rows.forEach((el, i) => el.classList.toggle("active", i === this.selected));
  }

  private pick(): void {
    const cmd = this.filtered[this.selected];
    if (!cmd) return;
    this.close();
    cmd.run();
  }
}
