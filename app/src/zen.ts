// Zen mode（⌘⌥Z）：隱藏側欄／終端機／工具面板／狀態列，只留編輯器；再按一次還原。
// 面板開關狀態不動（body 的 tool-* / chat / debugging class 保留），退出即回原樣。
import { toastInfo } from "./toast";

export function toggleZen(): void {
  const on = document.body.classList.toggle("zen");
  if (on) toastInfo("Zen mode：⌘⌥Z 或 Command Palette 可還原");
  // xterm / minimap 依容器尺寸繪製，版面變更後讓它們重新量測
  window.dispatchEvent(new Event("resize"));
}
