// PHPUnit 覆蓋率 gutter：綠＝已覆蓋、紅＝未覆蓋（clover 回報的可執行行）。
// editor.ts 把每分頁的覆蓋率透過 coverageEffect 灌進對應 view。
import { RangeSet, StateEffect, StateField } from "@codemirror/state";
import { gutter, GutterMarker } from "@codemirror/view";

/** Rust phpunit_read_coverage 回傳：某檔的已/未覆蓋行號（1-based）。 */
export interface FileCoverage {
  file: string;
  covered: number[];
  uncovered: number[];
}

/** null 清除覆蓋率標記。 */
export const coverageEffect = StateEffect.define<{ covered: number[]; uncovered: number[] } | null>();

class CoverageMarker extends GutterMarker {
  constructor(private cls: string) {
    super();
  }
  toDOM() {
    const el = document.createElement("div");
    el.className = `cm-coverage-mark ${this.cls}`;
    return el;
  }
}
const COVERED = new CoverageMarker("cov-hit");
const UNCOVERED = new CoverageMarker("cov-miss");

const coverageField = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(set, tr) {
    set = set.map(tr.changes);
    for (const e of tr.effects) {
      if (!e.is(coverageEffect)) continue;
      if (e.value === null) {
        set = RangeSet.empty;
        continue;
      }
      const doc = tr.state.doc;
      const ranges = [];
      for (const n of e.value.covered) {
        if (n >= 1 && n <= doc.lines) ranges.push(COVERED.range(doc.line(n).from));
      }
      for (const n of e.value.uncovered) {
        if (n >= 1 && n <= doc.lines) ranges.push(UNCOVERED.range(doc.line(n).from));
      }
      ranges.sort((a, b) => a.from - b.from);
      set = RangeSet.of(ranges);
    }
    return set;
  },
});

/** editor.ts 對 PHP 分頁掛的覆蓋率 gutter（無資料時完全不佔位）。 */
export function coverageGutter() {
  return [
    coverageField,
    gutter({
      class: "cm-coverage-gutter",
      markers: (v) => v.state.field(coverageField),
    }),
  ];
}
