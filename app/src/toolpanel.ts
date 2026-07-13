// 右側工具面板共用同一個 grid 槽位（body[class*="tool-"]），
// 一次只開一個：開新的會自動關掉舊的（JetBrains tool window 行為）。

/** 切換指定工具面板，回傳切換後是否為開啟狀態。 */
export function toggleToolPanel(name: string): boolean {
  const cls = `tool-${name}`;
  const wasOpen = document.body.classList.contains(cls);
  for (const c of [...document.body.classList]) {
    if (c.startsWith("tool-")) document.body.classList.remove(c);
  }
  if (!wasOpen) document.body.classList.add(cls);
  return !wasOpen;
}

/** 開啟（不切換）指定工具面板。 */
export function openToolPanel(name: string): void {
  if (!document.body.classList.contains(`tool-${name}`)) toggleToolPanel(name);
}
