// 三面板組裝：檔案樹 + 編輯器 + 終端機，開資料夾即啟動 LSP 與 shell。
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { open as openDialog } from "@tauri-apps/plugin-dialog";

import { BookmarksPanel } from "./bookmarks";
import { ChatPanel } from "./chat";
import { DbgpClient } from "./dbgp";
import { DebugPanel } from "./debugpanel";
import { Editor } from "./editor";
import { FileTree } from "./filetree";
import { GitPanel } from "./git";
import { HistoryPanel } from "./history";
import { LspClient } from "./lsp/client";
import { PhpUnitPanel } from "./phpunit";
import { PluginManager } from "./plugins";
import { QuickOpen } from "./quickopen";
import { RunConfigBar } from "./runconfig";
import { syncClassOnFileRename } from "./renameclass";
import { TextSearch } from "./search";
import { SettingsPanel } from "./settings";
import { StructurePanel } from "./structure";
import { DbPanel } from "./db";
import { Terminal } from "./terminal";
import { TodoPanel } from "./todos";
import { UsagesPanel } from "./usages";
import "./style.css";

const lsp = new LspClient();
const editor = new Editor(lsp);
const tree = new FileTree(
  (path) => void editor.open(path),
  // 刪除或改名後，關掉該路徑（或其下）已開的分頁
  (path) => editor.closeWhere((p) => p === path || p.startsWith(`${path}/`))
);
tree.onBeforeRename = (from, to) => syncClassOnFileRename(lsp, editor, from, to);
const terminal = new Terminal();
const dbg = new DbgpClient();
new DebugPanel(dbg, editor);
const chat = new ChatPanel();
const quickOpen = new QuickOpen(editor, lsp);
const textSearch = new TextSearch(editor);
const gitPanel = new GitPanel(editor);
const usagesPanel = new UsagesPanel(editor);
editor.onFindUsages = (word, locations) => void usagesPanel.show(word, locations);
new PluginManager();
const phpunitPanel = new PhpUnitPanel(editor);
new StructurePanel(editor, lsp);
new DbPanel();
const todoPanel = new TodoPanel(editor);
new HistoryPanel(editor);
const bookmarksPanel = new BookmarksPanel(editor);
const runConfigBar = new RunConfigBar();
new SettingsPanel();
const statusLsp = document.getElementById("status-lsp")!;

// Xdebug 連入不需先開資料夾，app 啟動即監聽
void dbg.listen(9003).catch((e) => console.error("Xdebug 監聽失敗", e));

async function openFolder(root: string): Promise<void> {
  await tree.load(root);
  quickOpen.setRoot(root);
  textSearch.setRoot(root);
  usagesPanel.setRoot(root);
  phpunitPanel.setRoot(root);
  todoPanel.setRoot(root);
  bookmarksPanel.setRoot(root);
  runConfigBar.setRoot(root);
  void gitPanel.start(root).catch(() => {});
  void terminal.start(root).catch((e) => console.error("PTY 啟動失敗", e));
  void chat.start(root).catch((e) => console.error("Claude sidecar 啟動失敗", e));
  statusLsp.textContent = "LSP：索引中…";
  try {
    await lsp.start(root);
    statusLsp.textContent = "LSP：就緒";
  } catch (e) {
    statusLsp.textContent = "LSP：啟動失敗";
    console.error("LSP 啟動失敗", e);
  }
}

// 自訂選單事件（Cmd+W / Cmd+Shift+S）與 dirty 關窗確認
void listen("menu-close-tab", () => editor.closeActive());
void listen("menu-save-all", () => void editor.saveAll());
void listen("confirm-close", () => {
  if (confirm("有未儲存的變更，確定關閉視窗？")) void invoke("force_close");
});

document.getElementById("open-folder")!.addEventListener("click", async () => {
  const dir = await openDialog({ directory: true, title: "開啟 PHP 專案" });
  if (typeof dir === "string") void openFolder(dir);
});
