// 三面板組裝：檔案樹 + 編輯器 + 終端機，開資料夾即啟動 LSP 與 shell。
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { open as openDialog } from "@tauri-apps/plugin-dialog";

import { ArtisanMenu } from "./artisan";
import { BookmarksPanel } from "./bookmarks";
import { Breadcrumbs } from "./breadcrumbs";
import { ChatPanel } from "./chat";
import { CommandPalette, type Command } from "./commandpalette";
import { showContextMenu } from "./contextmenu";
import { confirmDialog } from "./dialog";
import { ComposerPanel } from "./composer";
import { display, matches } from "./keybindings";
import { openKeymapEditor } from "./keymapeditor";
import { DbgpClient } from "./dbgp";
import { DebugPanel } from "./debugpanel";
import { Editor } from "./editor";
import { loadEditorConfig } from "./editorconfig";
import { FileTree } from "./filetree";
import { FileWatchers } from "./filewatchers";
import { GenerateMenu } from "./generate";
import { HierarchyPanel } from "./hierarchy";
import { QuickDoc } from "./quickdoc";
import { GitPanel } from "./git";
import { HistoryPanel } from "./history";
import { HttpPanel } from "./httpclient";
import { initPanelResizers } from "./resize";
import { HelpPanel } from "./helppanel";
import { toastError } from "./toast";
import { setLaravelRoot } from "./laravel";
import { initMdPreview, toggleMdPreview } from "./mdpreview";
import { openNewClassDialog } from "./newclass";
import { toggleZen } from "./zen";
import { LspClient } from "./lsp/client";
import { PhpUnitPanel } from "./phpunit";
import { loadEnabledPlugins, notifyFileSaved, pluginCommands } from "./pluginhost";
import { PluginManager } from "./plugins";
import { ProblemsPanel } from "./problems";
import { QuickOpen } from "./quickopen";
import { Refactor } from "./refactor";
import { RunConfigBar } from "./runconfig";
import { syncClassOnFileRename } from "./renameclass";
import { TextSearch } from "./search";
import { SettingsPanel } from "./settings";
import { Sftp } from "./sftp";
import { StructurePanel } from "./structure";
import { DbPanel } from "./db";
import { Terminal } from "./terminal";
import { TodoPanel } from "./todos";
import { UsagesPanel } from "./usages";
import { recentsMenu, takePendingProject, Welcome } from "./welcome";
import "@vscode/codicons/dist/codicon.css";
import "./style.css";

const lsp = new LspClient();
const editor = new Editor(lsp);
const tree = new FileTree(
  (path, opts) => void editor.open(path, undefined, opts),
  // 刪除或改名後，關掉該路徑（或其下）已開的分頁
  (path) => editor.closeWhere((p) => p === path || p.startsWith(`${path}/`))
);
tree.onBeforeRename = (from, to) => syncClassOnFileRename(lsp, editor, from, to);
const terminal = new Terminal();
const dbg = new DbgpClient();
new DebugPanel(dbg, editor);
const chat = new ChatPanel(editor);
const quickOpen = new QuickOpen(editor, lsp);
const textSearch = new TextSearch(editor);
const gitPanel = new GitPanel(editor);
const generateMenu = new GenerateMenu(editor);
const usagesPanel = new UsagesPanel(editor);
editor.onFindUsages = (word, locations) => void usagesPanel.show(word, locations);
new Breadcrumbs(editor, lsp);
const refactor = new Refactor(editor, lsp);
refactor.onShowUsages = (word, locations) => void usagesPanel.show(word, locations);
// 編輯器右鍵選單的重構/生成動作（LSP 導航動作由 editor 自己從 facet 取）
editor.refactorMenuActions = () => [
  { label: "Move Class…", shortcut: display("refactor.moveClass"), run: () => void refactor.moveClass() },
  { label: "Change Signature…", shortcut: display("refactor.changeSig"), run: () => void refactor.changeSignature() },
  { label: "Introduce Variable…", run: () => void refactor.introduce("variable") },
  { label: "Introduce Field…", run: () => void refactor.introduce("field") },
  { label: "Introduce Constant…", run: () => void refactor.introduce("constant") },
  { label: "型別階層", shortcut: display("nav.typeHierarchy"), run: () => void hierarchyPanel.showTypeHierarchy() },
  { label: "呼叫階層", shortcut: display("nav.callHierarchy"), run: () => void hierarchyPanel.showCallHierarchy() },
  { label: "Quick Documentation", shortcut: display("view.quickDoc"), run: () => void quickDoc.show() },
  { label: "Generate…", shortcut: display("generate"), run: () => generateMenu.open() },
];
const parentDir = (p: string) => p.slice(0, p.lastIndexOf("/"));
refactor.onFileMoved = async (from, to) => {
  await tree.refreshDir(parentDir(from));
  await tree.refreshDir(parentDir(to));
};
// 檔案樹拖曳搬移：PHP 走 PSR-4 namespace 更新，其餘純搬移
tree.onMoveFile = async (from, toDir) => {
  if (parentDir(from) === toDir) return;
  await refactor.moveToDir(from, toDir);
};

// Scratch Files：⌘⇧N 選類型，建在 app data 的 scratches/（跨專案暫存草稿）
const SCRATCH_TYPES: [string, string][] = [
  ["PHP", "php"],
  ["Markdown", "md"],
  ["JSON", "json"],
  ["SQL", "sql"],
  ["HTTP Request（.http）", "http"],
  ["純文字", "txt"],
];
function newScratch(): void {
  showContextMenu(
    Math.round(window.innerWidth / 2 - 80),
    Math.round(window.innerHeight / 3),
    SCRATCH_TYPES.map(([label, ext]) => ({
      label,
      run: async () => {
        try {
          const path = await invoke<string>("scratch_create", { ext });
          await editor.open(path);
        } catch (e) {
          toastError(`建立 Scratch 檔案失敗：${e}`);
        }
      },
    })),
  );
}
window.addEventListener("keydown", (e) => {
  if (matches("scratch", e)) {
    e.preventDefault();
    newScratch();
  } else if (matches("view.zen", e)) {
    e.preventDefault();
    toggleZen();
  } else if (matches("nav.back", e)) {
    e.preventDefault();
    editor.navBack();
  } else if (matches("nav.forward", e)) {
    e.preventDefault();
    editor.navForward();
  } else if (matches("view.mdPreview", e)) {
    e.preventDefault();
    toggleMdPreview();
  }
});
const sftp = new Sftp();
// 遠端瀏覽下載覆蓋本地後，重載未編輯的分頁
sftp.onLocalChanged = () => void editor.reloadCleanTabs();
const hierarchyPanel = new HierarchyPanel(editor, lsp);
const quickDoc = new QuickDoc(editor, lsp);
const fileWatchers = new FileWatchers();
editor.addSavedListener((path) => fileWatchers.onSaved(path));
// Call/Type Hierarchy 與 Quick Documentation 的全域快捷鍵
window.addEventListener("keydown", (e) => {
  if (matches("nav.typeHierarchy", e)) {
    e.preventDefault();
    void hierarchyPanel.showTypeHierarchy();
  } else if (matches("nav.callHierarchy", e)) {
    e.preventDefault();
    void hierarchyPanel.showCallHierarchy();
  } else if (matches("view.quickDoc", e)) {
    e.preventDefault();
    void quickDoc.show();
  }
});
// 檔案樹目錄右鍵「新增 PHP 類別…」：PSR-4 預填 namespace
tree.extraDirActions = (dir) => [
  {
    label: "新增 PHP 類別…",
    run: async () => {
      const ns = await refactor.namespaceForDir(dir).catch(() => null);
      openNewClassDialog(dir, ns, (path) => {
        void tree.refreshDir(dir).then(() => editor.open(path));
      });
    },
  },
  { label: "加到 .gitignore", run: () => void gitPanel.addToGitignore(dir, true) },
  ...(sftp.configured
    ? [{ label: "SFTP 上傳整個目錄", run: () => void sftp.upload([dir]) }]
    : []),
];
// 任兩檔比較：先「選取用於比較」記住基準檔，再到另一檔「與 … 比較」
let compareBase: string | null = null;
tree.extraFileActions = (entry) => [
  ...(entry.path.endsWith(".php")
    ? [{
        label: "安全刪除",
        run: async () => {
          if (!(await refactor.safeDelete(entry.path))) return;
          editor.closeWhere((p) => p === entry.path);
          await tree.refreshDir(parentDir(entry.path));
        },
      }]
    : []),
  { label: "選取用於比較", run: () => (compareBase = entry.path) },
  ...(compareBase && compareBase !== entry.path
    ? [{
        label: `與 ${compareBase.split("/").pop()} 比較`,
        run: async () => {
          const base = compareBase!;
          try {
            const text = await invoke<string>("git_diff_files", { a: base, b: entry.path });
            gitPanel.showComparison(
              `${base.split("/").pop()} ↔ ${entry.path.split("/").pop()}`,
              text,
            );
          } catch (e) {
            toastError(`比較失敗：${e}`);
          }
        },
      }]
    : []),
  { label: "加到 .gitignore", run: () => void gitPanel.addToGitignore(entry.path, false) },
  ...(sftp.configured && sftp.remotePath(entry.path)
    ? [
        { label: "SFTP 上傳", run: () => void sftp.upload([entry.path]) },
        {
          label: "SFTP 下載（覆蓋本地）",
          run: async () => {
            if (!(await confirmDialog(`以遠端內容覆蓋 ${entry.name}？`, { ok: "下載" }))) return;
            if (await sftp.download(entry.path)) await editor.reloadCleanTabs();
          },
        },
      ]
    : []),
];
new PluginManager();
initMdPreview(editor);
// 拖檔進視窗：資料夾＝切換專案（dirty 確認在 switchTo 內），檔案＝直接開分頁
void getCurrentWebview().onDragDropEvent(async (event) => {
  if (event.payload.type !== "drop") return;
  for (const p of event.payload.paths) {
    const isDir = await invoke("list_dir", { path: p }).then(() => true, () => false);
    if (isDir) {
      void welcome.switchTo(p);
      return;
    }
    void editor.open(p);
  }
});
// 已啟用外掛開機即載入；存檔事件轉發給外掛 API
void loadEnabledPlugins();
editor.addSavedListener((path) => {
  notifyFileSaved(path);
  sftp.onSaved(path); // 存檔自動上傳（設定開啟時）
});
const phpunitPanel = new PhpUnitPanel(editor);
new StructurePanel(editor, lsp);
new DbPanel();
const todoPanel = new TodoPanel(editor);
const problemsPanel = new ProblemsPanel(editor);
const composerPanel = new ComposerPanel(editor);
new HistoryPanel(editor);
const httpPanel = new HttpPanel();
initPanelResizers();
new HelpPanel();
const bookmarksPanel = new BookmarksPanel(editor);
const runConfigBar = new RunConfigBar();
const artisanMenu = new ArtisanMenu();
new SettingsPanel();
const statusLsp = document.getElementById("status-lsp")!;

// Command Palette（⌘⇧P）：面板/檔案/導航走靜態表，編輯器動作向 editor 動態要
const clickById = (id: string) => document.getElementById(id)?.click();
const PANEL_TOGGLES: [string, string][] = [
  ["git-toggle", "切換 Git 面板"],
  ["debug-toggle", "切換除錯面板"],
  ["phpunit-toggle", "切換 PHPUnit 面板"],
  ["structure-toggle", "切換檔案結構面板"],
  ["db-toggle", "切換資料庫面板"],
  ["todo-toggle", "切換 TODO 面板"],
  ["problems-toggle", "切換 Problems（PHPStan）面板"],
  ["composer-toggle", "切換 Composer 面板"],
  ["http-toggle", "切換 HTTP Client 面板"],
  ["history-toggle", "切換本地歷史面板"],
  ["bookmarks-toggle", "切換書籤面板"],
  ["plugin-toggle", "切換外掛面板"],
  ["chat-toggle", "切換 Claude 助手"],
  ["settings-toggle", "開啟設定"],
  ["help-toggle", "快捷鍵一覽"],
];
new CommandPalette((): Command[] => [
  ...editor.paletteActions(),
  { label: "存檔", shortcut: "⌘S", run: () => void editor.save() },
  { label: "全部存檔", shortcut: "⌘⇧S", run: () => void editor.saveAll() },
  { label: "關閉分頁", shortcut: "⌘W", run: () => editor.closeActive() },
  { label: "分割編輯器", shortcut: "⌘\\", run: () => editor.splitActive() },
  { label: "跳到行", shortcut: "⌘L", run: () => void editor.gotoLine() },
  { label: "回上一個位置", shortcut: display("nav.back"), run: () => editor.navBack() },
  { label: "到下一個位置", shortcut: display("nav.forward"), run: () => editor.navForward() },
  { label: "Markdown 預覽", shortcut: display("view.mdPreview"), run: () => toggleMdPreview() },
  { label: "新增 Scratch 檔案", shortcut: display("scratch"), run: () => newScratch() },
  { label: "Zen Mode（只留編輯器）", shortcut: display("view.zen"), run: () => toggleZen() },
  { label: "自訂快捷鍵…", run: () => openKeymapEditor() },
  { label: "型別階層", shortcut: display("nav.typeHierarchy"), run: () => void hierarchyPanel.showTypeHierarchy() },
  { label: "呼叫階層", shortcut: display("nav.callHierarchy"), run: () => void hierarchyPanel.showCallHierarchy() },
  { label: "Quick Documentation", shortcut: display("view.quickDoc"), run: () => void quickDoc.show() },
  { label: "Introduce Variable…", run: () => void refactor.introduce("variable") },
  { label: "Introduce Field…", run: () => void refactor.introduce("field") },
  { label: "Introduce Constant…", run: () => void refactor.introduce("constant") },
  { label: "File Watchers 設定…", run: () => fileWatchers.openSettings() },
  { label: "SFTP 部署設定…", run: () => sftp.openSettings() },
  ...(sftp.configured
    ? [
        { label: "SFTP 遠端瀏覽…", run: () => sftp.openBrowser() },
        {
          label: "SFTP 上傳目前檔案",
          run: () => {
            const p = editor.activePath;
            if (p) void sftp.upload([p]);
            else toastError("沒有作用中的分頁");
          },
        },
        {
          label: "SFTP 下載目前檔案（覆蓋本地）",
          run: async () => {
            const p = editor.activePath;
            if (!p) return toastError("沒有作用中的分頁");
            if (!(await confirmDialog(`以遠端內容覆蓋 ${p.split("/").pop()}？`, { ok: "下載" }))) return;
            if (await sftp.download(p)) await editor.reloadCleanTabs();
          },
        },
      ]
    : []),
  { label: "快速開檔", shortcut: "⌘P", run: () => quickOpen.open("files") },
  { label: "最近開啟的檔案", shortcut: "⌘E", run: () => quickOpen.open("recent") },
  { label: "跳到符號", shortcut: "⌘⇧O", run: () => quickOpen.open("symbols") },
  { label: "Search Everywhere", shortcut: "⇧⇧", run: () => quickOpen.open("all") },
  { label: "全文搜尋", shortcut: "⌘⇧F", run: () => textSearch.open(false) },
  { label: "全專案取代", shortcut: "⌘⇧R", run: () => textSearch.open(true) },
  { label: "開啟資料夾…", run: () => clickById("open-folder") },
  ...PANEL_TOGGLES.map(([id, label]) => ({ label, run: () => clickById(id) })),
  ...pluginCommands(),
]);

// Xdebug 連入不需先開資料夾，app 啟動即監聽
void dbg.listen(9003).catch((e) => {
  console.error("Xdebug 監聽失敗", e);
  toastError(`Xdebug 監聽失敗（除錯功能無法使用）：${e}`);
});

async function openFolder(root: string): Promise<void> {
  welcome.opened(root);
  await loadEditorConfig(root); // 在開任何分頁前載好，縮排才套得到
  await tree.load(root);
  editor.setRoot(root);
  await editor.restoreSession(); // 還原上次分頁（LSP 尚未就緒，稍後補 didOpen）
  quickOpen.setRoot(root);
  textSearch.setRoot(root);
  usagesPanel.setRoot(root);
  phpunitPanel.setRoot(root);
  todoPanel.setRoot(root);
  problemsPanel.setRoot(root);
  composerPanel.setRoot(root);
  bookmarksPanel.setRoot(root);
  runConfigBar.setRoot(root);
  sftp.setRoot(root);
  hierarchyPanel.setRoot(root);
  fileWatchers.setRoot(root);
  void artisanMenu.setRoot(root);
  httpPanel.setRoot(root);
  setLaravelRoot(root);
  void gitPanel.start(root).catch(() => {});
  void terminal.start(root).catch((e) => {
    console.error("PTY 啟動失敗", e);
    toastError(`終端機啟動失敗：${e}`);
  });
  void chat.start(root).catch((e) => {
    console.error("Claude sidecar 啟動失敗", e);
    toastError(`Claude 聊天啟動失敗（需要 Node.js）：${e}`);
  });
  statusLsp.textContent = "LSP：索引中…";
  try {
    await lsp.start(root);
    statusLsp.textContent = "LSP：就緒";
    editor.syncLspOpenTabs(); // session 還原的 PHP 分頁補 didOpen
  } catch (e) {
    statusLsp.textContent = "LSP：啟動失敗";
    console.error("LSP 啟動失敗", e);
    toastError(`LSP 啟動失敗（補全/跳轉無法使用）：${e}`);
  }
}

// 自訂選單事件（Cmd+W / Cmd+Shift+S）與 dirty 關窗確認
void listen("menu-close-tab", () => editor.closeActive());
void listen("menu-save-all", () => void editor.saveAll());
void listen("confirm-close", async () => {
  if (await confirmDialog("有未儲存的變更，確定關閉視窗？", { ok: "關閉" })) void invoke("force_close");
});

const welcome = new Welcome((path) => void openFolder(path));
// 切換專案會 reload，未存檔的變更要先確認
welcome.confirmSwitch = async () =>
  !editor.hasDirty || (await confirmDialog("有未儲存的變更，切換專案將捨棄，確定繼續？", { ok: "捨棄並切換" }));

document.getElementById("open-folder")!.addEventListener("click", async () => {
  const dir = await openDialog({ directory: true, title: "開啟 PHP 專案" });
  if (typeof dir === "string") void welcome.switchTo(dir); // 已開專案時 reload 重啟
});
const recentsBtn = document.getElementById("recent-projects")!;
recentsBtn.addEventListener("click", () => recentsMenu(recentsBtn, (path) => void welcome.switchTo(path)));

// 切換專案 reload 後自動開啟；否則顯示 Welcome
const pending = takePendingProject();
if (pending) void openFolder(pending);
else welcome.show();
