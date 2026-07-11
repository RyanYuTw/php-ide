// 三面板組裝：檔案樹 + 編輯器 + 終端機，開資料夾即啟動 LSP 與 shell。
import { open as openDialog } from "@tauri-apps/plugin-dialog";

import { Editor } from "./editor";
import { FileTree } from "./filetree";
import { LspClient } from "./lsp/client";
import { Terminal } from "./terminal";
import "./style.css";

const lsp = new LspClient();
const editor = new Editor(lsp);
const tree = new FileTree((path) => void editor.open(path));
const terminal = new Terminal();
const statusLsp = document.getElementById("status-lsp")!;

async function openFolder(root: string): Promise<void> {
  await tree.load(root);
  void terminal.start(root).catch((e) => console.error("PTY 啟動失敗", e));
  statusLsp.textContent = "LSP：索引中…";
  try {
    await lsp.start(root);
    statusLsp.textContent = "LSP：就緒";
  } catch (e) {
    statusLsp.textContent = "LSP：啟動失敗";
    console.error("LSP 啟動失敗", e);
  }
}

document.getElementById("open-folder")!.addEventListener("click", async () => {
  const dir = await openDialog({ directory: true, title: "開啟 PHP 專案" });
  if (typeof dir === "string") void openFolder(dir);
});
