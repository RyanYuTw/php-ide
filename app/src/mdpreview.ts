// Markdown 預覽：⌘⇧V 切換，overlay 蓋在編輯器區右半，跟著編輯即時重渲染。
// 渲染走 marked + DOMPurify（與 chat 相同管線，不經 innerHTML）。
import DOMPurify from "dompurify";
import { marked } from "marked";

import type { Editor } from "./editor";
import { toastError } from "./toast";

let ed: Editor | null = null;
let panel: HTMLElement | null = null;
let body: HTMLElement | null = null;
let current = "";
let lastText = ""; // 游標移動也會觸發 listener，內容沒變就不重渲染

/** main.ts 開機接線：跟著編輯即時更新、切到別的分頁自動關。 */
export function initMdPreview(editor: Editor): void {
  ed = editor;
  editor.addCursorListener((path, view) => {
    if (panel && path === current) render(view.state.doc.toString());
  });
  editor.addActivatedListener((path) => {
    if (panel && path !== current) closeMdPreview();
  });
}

export function toggleMdPreview(): void {
  if (panel) {
    closeMdPreview();
    return;
  }
  const path = ed?.activePath;
  const view = ed?.activeView;
  if (!path || !view || !/\.(md|markdown)$/i.test(path)) {
    toastError("目前分頁不是 Markdown 檔");
    return;
  }
  current = path;
  panel = document.createElement("div");
  panel.id = "md-preview";
  const header = document.createElement("div");
  header.id = "md-preview-header";
  const title = document.createElement("span");
  title.textContent = `預覽：${path.split("/").pop()}`;
  const close = document.createElement("button");
  close.textContent = "✕";
  close.addEventListener("click", closeMdPreview);
  header.append(title, close);
  body = document.createElement("div");
  body.id = "md-preview-body";
  panel.append(header, body);
  document.getElementById("editor-area")!.append(panel);
  render(view.state.doc.toString());
}

export function closeMdPreview(): void {
  panel?.remove();
  panel = null;
  body = null;
  current = "";
  lastText = ""; // 重開同檔要重渲染
}

function render(text: string): void {
  if (!body || text === lastText) return;
  lastText = text;
  const html = marked.parse(text, { async: false, gfm: true });
  body.replaceChildren(DOMPurify.sanitize(html, { RETURN_DOM_FRAGMENT: true }));
}
