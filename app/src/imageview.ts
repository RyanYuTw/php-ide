// 圖片預覽 overlay：editor.open 攔截圖片副檔名走這裡（不進 CodeMirror 分頁，
// 也避免 read_file 讀二進位檔直接報錯）。read_file_base64 → data URI。
import { invoke } from "@tauri-apps/api/core";

import { toastError } from "./toast";

const IMAGE_EXTS = new Set(["png", "jpg", "jpeg", "gif", "webp", "bmp", "ico", "svg", "avif"]);

const MIME: Record<string, string> = {
  jpg: "image/jpeg", svg: "image/svg+xml", ico: "image/x-icon",
};

export function isImagePath(path: string): boolean {
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  return IMAGE_EXTS.has(ext);
}

export async function showImageViewer(path: string): Promise<void> {
  let b64: string;
  try {
    b64 = await invoke<string>("read_file_base64", { path });
  } catch (e) {
    toastError(`讀取圖片失敗：${e}`);
    return;
  }
  const ext = path.split(".").pop()?.toLowerCase() ?? "";
  const mime = MIME[ext] ?? `image/${ext}`;

  const overlay = document.createElement("div");
  overlay.className = "image-viewer";
  const header = document.createElement("div");
  header.className = "image-viewer-header";
  const title = document.createElement("span");
  title.textContent = path.split("/").pop() ?? path;
  const meta = document.createElement("span");
  meta.className = "image-viewer-meta";
  const close = document.createElement("button");
  close.textContent = "✕";
  header.append(title, meta, close);

  const img = document.createElement("img");
  img.src = `data:${mime};base64,${b64}`;
  img.addEventListener("load", () => {
    meta.textContent = `${img.naturalWidth} × ${img.naturalHeight}`;
  });
  const body = document.createElement("div");
  body.className = "image-viewer-body";
  body.append(img);
  overlay.append(header, body);

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.stopPropagation();
      finish();
    }
  };
  const finish = () => {
    document.removeEventListener("keydown", onKey, true);
    overlay.remove();
  };
  close.addEventListener("click", finish);
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay || e.target === body) finish();
  });
  document.addEventListener("keydown", onKey, true);
  document.body.append(overlay);
}
