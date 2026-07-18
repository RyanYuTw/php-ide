// 全域斷點存放：path → 行號 → 條件式（undefined 表無條件），除錯連線時同步給 Xdebug。
type ToggleListener = (path: string, line: number, on: boolean) => void;
type ConditionListener = (path: string, line: number, condition: string | undefined) => void;

class BreakpointStore {
  private map = new Map<string, Map<number, string | undefined>>();
  private toggleListeners: ToggleListener[] = [];
  private conditionListeners: ConditionListener[] = [];

  toggle(path: string, line: number): boolean {
    let lines = this.map.get(path);
    if (!lines) {
      lines = new Map();
      this.map.set(path, lines);
    }
    const on = !lines.has(line);
    if (on) lines.set(line, undefined);
    else lines.delete(line);
    for (const fn of this.toggleListeners) fn(path, line, on);
    return on;
  }

  has(path: string, line: number): boolean {
    return this.map.get(path)?.has(line) ?? false;
  }

  condition(path: string, line: number): string | undefined {
    return this.map.get(path)?.get(line);
  }

  setCondition(path: string, line: number, condition: string | undefined): void {
    const lines = this.map.get(path);
    if (!lines?.has(line)) return;
    lines.set(line, condition);
    for (const fn of this.conditionListeners) fn(path, line, condition);
  }

  all(): Array<[string, number]> {
    const out: Array<[string, number]> = [];
    for (const [path, lines] of this.map) {
      for (const line of lines.keys()) out.push([path, line]);
    }
    return out;
  }

  onChange(fn: ToggleListener): void {
    this.toggleListeners.push(fn);
  }

  onCondition(fn: ConditionListener): void {
    this.conditionListeners.push(fn);
  }
}

export const breakpoints = new BreakpointStore();
