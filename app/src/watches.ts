// Watches：使用者加入的運算式清單，除錯中斷時逐一送 eval 求值顯示。
export interface WatchEntry {
  expr: string;
  value?: string;
  type?: string;
  error?: boolean;
}

type Listener = (list: WatchEntry[]) => void;

class WatchStore {
  private list: WatchEntry[] = [];
  private listeners: Listener[] = [];

  add(expr: string): void {
    expr = expr.trim();
    if (!expr) return;
    this.list.push({ expr });
    this.emit();
  }

  remove(index: number): void {
    this.list.splice(index, 1);
    this.emit();
  }

  all(): WatchEntry[] {
    return this.list;
  }

  setResult(index: number, result: Omit<WatchEntry, "expr">): void {
    const entry = this.list[index];
    if (!entry) return;
    this.list[index] = { ...entry, ...result };
    this.emit();
  }

  onChange(fn: Listener): void {
    this.listeners.push(fn);
  }

  private emit(): void {
    for (const fn of this.listeners) fn(this.list);
  }
}

export const watches = new WatchStore();
