// 最近開啟的檔案（⌘E）：依專案 root 分開存 localStorage，最新在前。
const MAX = 30;

const key = (root: string) => `recentFiles:${root}`;

export function recentFiles(root: string): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(key(root)) ?? "[]");
    return Array.isArray(raw) ? raw.filter((p) => typeof p === "string") : [];
  } catch {
    return [];
  }
}

export function recordRecentFile(root: string, path: string): void {
  if (!root) return;
  const list = [path, ...recentFiles(root).filter((p) => p !== path)].slice(0, MAX);
  localStorage.setItem(key(root), JSON.stringify(list));
}
