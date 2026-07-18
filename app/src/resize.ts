// 面板拖拉縮放：在各面板邊緣注入把手，拖動改 :root 的 CSS 變數（grid template 引用），
// 尺寸記在 localStorage 下次開啟還原。
type Edge = "left" | "right" | "top";

interface ResizeSpec {
  selector: string; // 可多個元素（tool 區共用同一寬度變數）
  edge: Edge;
  cssVar: string;
  min: number;
  max: () => number;
}

const SPECS: ResizeSpec[] = [
  { selector: "#sidebar", edge: "right", cssVar: "--sidebar-w", min: 160, max: () => window.innerWidth * 0.5 },
  { selector: "#terminal-panel", edge: "top", cssVar: "--terminal-h", min: 80, max: () => window.innerHeight * 0.7 },
  { selector: "#debug-panel", edge: "left", cssVar: "--debug-w", min: 200, max: () => window.innerWidth * 0.5 },
  {
    selector:
      "#git-panel, #structure-panel, #db-panel, #composer-panel, #problems-panel, " +
      "#todo-panel, #history-panel, #bookmarks-panel, #http-panel, #phpunit-panel",
    edge: "left",
    cssVar: "--tool-w",
    min: 220,
    max: () => window.innerWidth * 0.6,
  },
  { selector: "#chat-panel", edge: "left", cssVar: "--chat-w", min: 240, max: () => window.innerWidth * 0.6 },
];

function currentPx(cssVar: string): number {
  return parseFloat(getComputedStyle(document.documentElement).getPropertyValue(cssVar)) || 0;
}

function setVar(cssVar: string, px: number): void {
  document.documentElement.style.setProperty(cssVar, `${Math.round(px)}px`);
}

function attach(el: HTMLElement, spec: ResizeSpec): void {
  if (getComputedStyle(el).position === "static") el.style.position = "relative";
  const handle = document.createElement("div");
  handle.className = `panel-resize panel-resize-${spec.edge}`;
  el.append(handle);

  handle.addEventListener("mousedown", (e) => {
    e.preventDefault();
    const startX = e.clientX;
    const startY = e.clientY;
    const startSize = currentPx(spec.cssVar);
    handle.classList.add("dragging");
    document.body.classList.add("panel-resizing");
    document.body.style.cursor = spec.edge === "top" ? "row-resize" : "col-resize";

    const onMove = (ev: MouseEvent) => {
      const delta =
        spec.edge === "right" ? ev.clientX - startX
        : spec.edge === "left" ? startX - ev.clientX
        : startY - ev.clientY; // top：往上拖變高
      const size = Math.min(spec.max(), Math.max(spec.min, startSize + delta));
      setVar(spec.cssVar, size);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      handle.classList.remove("dragging");
      document.body.classList.remove("panel-resizing");
      document.body.style.cursor = "";
      localStorage.setItem(`panelSize:${spec.cssVar}`, String(currentPx(spec.cssVar)));
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  });

  // 雙擊還原預設（清掉覆寫值，回到 stylesheet 的 :root 預設）
  handle.addEventListener("dblclick", () => {
    document.documentElement.style.removeProperty(spec.cssVar);
    localStorage.removeItem(`panelSize:${spec.cssVar}`);
  });
}

/** 掛上所有面板把手並還原上次的尺寸。 */
export function initPanelResizers(): void {
  for (const spec of SPECS) {
    const saved = Number(localStorage.getItem(`panelSize:${spec.cssVar}`));
    if (saved > 0) setVar(spec.cssVar, Math.min(spec.max(), Math.max(spec.min, saved)));
    for (const el of document.querySelectorAll<HTMLElement>(spec.selector)) attach(el, spec);
  }
}
