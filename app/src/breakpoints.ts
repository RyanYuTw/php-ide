// 全域斷點存放：path → 1-based 行號集合，除錯連線時同步給 Xdebug。
type Listener = (path: string, line: number, on: boolean) => void;

class BreakpointStore {
  private map = new Map<string, Set<number>>();
  private listeners: Listener[] = [];

  toggle(path: string, line: number): boolean {
    let set = this.map.get(path);
    if (!set) {
      set = new Set();
      this.map.set(path, set);
    }
    const on = !set.has(line);
    if (on) set.add(line);
    else set.delete(line);
    for (const fn of this.listeners) fn(path, line, on);
    return on;
  }

  all(): Array<[string, number]> {
    const out: Array<[string, number]> = [];
    for (const [path, lines] of this.map) {
      for (const line of lines) out.push([path, line]);
    }
    return out;
  }

  onChange(fn: Listener): void {
    this.listeners.push(fn);
  }
}

export const breakpoints = new BreakpointStore();
