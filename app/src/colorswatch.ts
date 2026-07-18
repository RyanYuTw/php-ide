// CSS 色碼色塊：#hex / rgb() / hsl() 前顯示色點；6 位 hex 點擊開系統色彩
// 選擇器直接改值。只掃可見範圍，css/scss/less 分頁由 editor.ts 掛上。
import type { Range } from "@codemirror/state";
import {
  Decoration,
  type DecorationSet,
  EditorView,
  ViewPlugin,
  type ViewUpdate,
  WidgetType,
} from "@codemirror/view";

const COLOR_RE = /#[0-9a-fA-F]{3,8}\b|\b(?:rgb|rgba|hsl|hsla)\(\s*[\d.,%\s/]+?\)/g;

class SwatchWidget extends WidgetType {
  constructor(
    private color: string,
    private from: number,
  ) {
    super();
  }

  override eq(other: SwatchWidget): boolean {
    return other.color === this.color && other.from === this.from;
  }

  toDOM(view: EditorView): HTMLElement {
    const s = document.createElement("span");
    s.className = "cm-color-swatch";
    s.style.backgroundColor = this.color;
    // 只有 #rrggbb 能餵給 <input type="color">；其餘格式僅顯示
    if (/^#[0-9a-fA-F]{6}$/.test(this.color)) {
      s.title = "點擊選色";
      s.style.cursor = "pointer";
      const from = this.from;
      const current = this.color;
      s.addEventListener("mousedown", (e) => {
        e.preventDefault();
        const input = document.createElement("input");
        input.type = "color";
        input.value = current.toLowerCase();
        // 挪出視野但保留在 DOM（拿掉會關閉原生選色視窗）
        input.style.position = "fixed";
        input.style.left = "-100px";
        input.style.top = "-100px";
        document.body.append(input);
        // 每次 input 都是等長取代（#rrggbb → #rrggbb），from 不會位移
        input.addEventListener("input", () => {
          view.dispatch({ changes: { from, to: from + 7, insert: input.value } });
        });
        input.addEventListener("change", () => input.remove());
        input.click();
      });
    }
    return s;
  }

  override ignoreEvent(): boolean {
    return false;
  }
}

function buildDecos(view: EditorView): DecorationSet {
  const ranges: Range<Decoration>[] = [];
  for (const { from, to } of view.visibleRanges) {
    const text = view.state.doc.sliceString(from, to);
    for (const m of text.matchAll(COLOR_RE)) {
      const pos = from + m.index;
      ranges.push(Decoration.widget({ widget: new SwatchWidget(m[0], pos), side: -1 }).range(pos));
    }
  }
  return Decoration.set(ranges, true);
}

export function colorSwatch() {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet;
      constructor(view: EditorView) {
        this.decorations = buildDecos(view);
      }
      update(u: ViewUpdate) {
        if (u.docChanged || u.viewportChanged) this.decorations = buildDecos(u.view);
      }
    },
    { decorations: (v) => v.decorations },
  );
}
