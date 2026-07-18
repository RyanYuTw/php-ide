// 導航歷史：跳轉（開檔/跳到定義/跳到行/切分頁）前後各記一次位置，⌘⌥←/→ 往返。
// 位置以行號記（編輯後可能漂移，跳轉時由 cmOffset clamp 到檔尾）。

export interface NavLoc {
  path: string;
  line: number; // 1-based
  col: number; // 0-based
}

const MAX = 100;

class NavHistory {
  private stack: NavLoc[] = [];
  private idx = -1;
  private navigating = false; // back/forward 引發的 open 不再入歷史

  /** 目前位置入歷史：同檔同行只更新欄位；在歷史中段跳轉會截斷 forward 分支。 */
  record(loc: NavLoc): void {
    if (this.navigating) return;
    const cur = this.stack[this.idx];
    if (cur && cur.path === loc.path && cur.line === loc.line) {
      cur.col = loc.col;
      return;
    }
    this.stack.splice(this.idx + 1);
    this.stack.push(loc);
    if (this.stack.length > MAX) this.stack.shift();
    this.idx = this.stack.length - 1;
  }

  get canBack(): boolean {
    return this.idx > 0;
  }

  get canForward(): boolean {
    return this.idx < this.stack.length - 1;
  }

  async back(open: (loc: NavLoc) => Promise<void>): Promise<void> {
    if (!this.canBack) return;
    this.idx--;
    await this.goto(this.stack[this.idx]!, open);
  }

  async forward(open: (loc: NavLoc) => Promise<void>): Promise<void> {
    if (!this.canForward) return;
    this.idx++;
    await this.goto(this.stack[this.idx]!, open);
  }

  private async goto(loc: NavLoc, open: (loc: NavLoc) => Promise<void>): Promise<void> {
    this.navigating = true;
    try {
      await open(loc);
    } finally {
      this.navigating = false;
    }
  }
}

export const navHistory = new NavHistory();
