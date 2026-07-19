// Emmet：HTML/CSS 縮寫展開（div.box>ul>li*3 → Tab 展開）。
// CodeMirror 沒有標準 API 讓外掛得知目前語法，故依副檔名明確指定 syntax。
import type { Extension } from "@codemirror/state";
import { abbreviationTracker, EmmetKnownSyntax } from "@emmetio/codemirror6-plugin";

/** 依副檔名回傳 Emmet 追蹤器擴充；非 HTML/CSS 類回空陣列。 */
export function emmetExtension(ext: string): Extension {
  const syntax = emmetSyntaxFor(ext);
  if (!syntax) return [];
  // autocompleteTab：讓 Tab 展開目前追蹤到的縮寫（不然只有補全選單能展開）
  return abbreviationTracker({ syntax, mark: true, autocompleteTab: true });
}

function emmetSyntaxFor(ext: string): EmmetKnownSyntax | null {
  switch (ext) {
    case "html":
    case "htm":
    case "vue":
      return EmmetKnownSyntax.html;
    case "css":
      return EmmetKnownSyntax.css;
    case "scss":
      return EmmetKnownSyntax.scss;
    case "less":
      return EmmetKnownSyntax.less;
    default:
      return null;
  }
}
