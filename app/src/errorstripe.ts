// Error Stripe：編輯器右緣細條，把 LSP/PHPStan 診斷依行號比例畫成小標記，
// 一眼看到整檔問題分佈；點標記捲到該行。診斷來源為 @codemirror/lint 狀態
// （forEachDiagnostic 讀取），setDiagnostics 更新後自動重畫。
import { forEachDiagnostic } from "@codemirror/lint";
import { EditorView, ViewPlugin, type ViewUpdate } from "@codemirror/view";

const SEVERITY_RANK: Record<string, number> = { error: 3, warning: 2, info: 1, hint: 0 };

interface StripeMark {
  line: number;
  severity: string;
  message: string;
}

/** 收集目前診斷（每行取最高嚴重度），並算出簽章供變更偵測。 */
function collect(view: EditorView): { marks: StripeMark[]; sig: string } {
  const byLine = new Map<number, StripeMark>();
  forEachDiagnostic(view.state, (d, from) => {
    const line = view.state.doc.lineAt(from).number;
    const severity = d.severity ?? "error";
    const prev = byLine.get(line);
    if (!prev || SEVERITY_RANK[severity]! > SEVERITY_RANK[prev.severity]!) {
      byLine.set(line, { line, severity, message: d.message });
    }
  });
  const marks = [...byLine.values()].sort((a, b) => a.line - b.line);
  const sig = marks.map((m) => `${m.line}:${m.severity}`).join(",");
  return { marks, sig };
}

class ErrorStripe {
  private container: HTMLElement;
  private sig = "";

  constructor(private view: EditorView) {
    this.container = document.createElement("div");
    this.container.className = "cm-error-stripe";
    view.dom.appendChild(this.container);
    this.render();
  }

  update(u: ViewUpdate): void {
    // 診斷可能在 docChanged 或 setDiagnostics（純 effect）時變動，兩者都要檢查簽章
    if (u.docChanged || u.transactions.length) this.render();
  }

  private render(): void {
    const { marks, sig } = collect(this.view);
    if (sig === this.sig) return;
    this.sig = sig;
    const total = this.view.state.doc.lines;
    this.container.replaceChildren();
    this.container.style.display = marks.length ? "block" : "none";
    for (const m of marks) {
      const dot = document.createElement("div");
      dot.className = `cm-error-stripe-mark stripe-${m.severity}`;
      dot.style.top = `${total <= 1 ? 0 : ((m.line - 1) / (total - 1)) * 100}%`;
      dot.title = `第 ${m.line} 行：${m.message}`;
      dot.addEventListener("click", () => {
        const pos = this.view.state.doc.line(m.line).from;
        this.view.dispatch({
          selection: { anchor: pos },
          effects: EditorView.scrollIntoView(pos, { y: "center" }),
        });
        this.view.focus();
      });
      this.container.appendChild(dot);
    }
  }

  destroy(): void {
    this.container.remove();
  }
}

export function errorStripe() {
  return ViewPlugin.fromClass(ErrorStripe);
}
