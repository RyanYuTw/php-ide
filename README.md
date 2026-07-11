# open-phpstorm

以 Rust 打造的 PHP IDE，目標覆蓋 PHP 開發者日常 80% 場景，並深度整合 Claude Code。

## 路線圖

- **階段一：VFS 與索引**（✅ 完成）— 檔案監控、tree-sitter-php 解析、全專案 symbol table。實測 14k 檔案專案冷啟動 0.78s、增量更新 < 1ms
- **階段二：LSP 核心**（✅ 完成）— 補全（`$this->`/`$var->` 成員含繼承鏈、`Class::` 靜態、`new` 類別、全域字首）、跳轉定義、hover、尋找引用（全專案 word-boundary 掃描）、workspace symbol、didOpen/didChange overlay。型別推導子集：typed 參數、屬性/回傳型別宣告、`new X()` 賦值、docblock `@var`/`@param`、`->` 鏈式解析（`$this->user->getName()`）。已知限制：無條件分支型別合流、無泛型（`Collection<User>`）、references 為文字比對非語意過濾
- **階段三：編輯器殼**（✅ 完成）— Tauri 2 + CodeMirror 6 三面板：檔案樹（懶載入）、編輯器（PHP 語法高亮、分頁、Cmd+S 存檔）、終端機（xterm.js + portable-pty）。LSP 走 Tauri command/event 橋接 phpls-lsp stdio：補全、hover、跳轉定義（Cmd+Click / F12 / Cmd+B）、didChange overlay 同步
- **階段四：日常剛需**（✅ 完成）— 自動 `use` 導入（類別補全附 additionalTextEdits，接在最後一條 use 之後）、rename（F2；區域變數限本檔，其餘全專案 word-boundary，開啟分頁走 CM dispatch、未開啟直接改磁碟）、LSP 內建檔案 watcher（磁碟變動 50ms 增量重建索引）、Xdebug 除錯（直接對接 DBGp 而非繞 DAP：app 啟動即監聽 9003，斷點 gutter、step 工具列、call stack、變數檢視、執行行高亮；無 Xdebug 環境可用 `scripts/dbgp_mock.py` 模擬）
- **階段五：Claude Code 整合**（✅ 完成）— 索引以 `phpls mcp` 曝露為 MCP stdio server（search_symbols / find_definition / find_references / class_info，含 watcher 即時更新）；Node sidecar 跑 `@anthropic-ai/claude-agent-sdk`（Tauri 無 Node runtime，故以子行程承載，stdin/stdout JSON lines）；聊天面板：串流回覆、工具呼叫顯示、權限審批（canUseTool 轉發 UI）、中斷。架構模式取自 [Claudian](https://github.com/YishenTu/claudian)（MIT，persistent query、串流去重、審批流），但因 UI 與宿主環境完全不同，實作為精簡自寫版而非整層 fork
- **後續強化**（✅ 完成）— 聊天面板 Markdown 渲染（marked + DOMPurify）、session resume（重開 app 接續上次對話）、模型與權限模式切換、production 打包（.app + .dmg，見下方「開發」）、快速導航（Cmd+P 模糊開檔、Cmd+Shift+O 全域符號）、全域文字搜尋（Cmd+Shift+F）、Git 整合（gutter 變更標記、狀態列分支、點擊 commit）

## 架構

```
crates/
  indexer/   # PHP 解析、symbol table、檔案監控與增量索引
  cli/       # phpls 工具：index / symbols / watch / mcp（MCP stdio server）
  lsp/       # phpls-lsp：tower-lsp server（補全/定義/hover/symbol）
app/         # 桌面 IDE：Vite + TS 前端（CodeMirror 6、xterm.js、聊天面板）
  sidecar/   # Claude sidecar：Node 跑 Agent SDK，JSON lines 協定
  src-tauri/ # Tauri 2 後端：LSP stdio 橋、PTY、DBGp、sidecar 橋、檔案指令
fixtures/    # PHP 測試素材
scripts/     # lsp_smoke.py：LSP 端對端驗證
reference/   # 參考程式碼（不入版控）
```

## 開發

```bash
cargo build --release
cargo run -p phpls -- index /path/to/php/project
cargo run -p phpls -- symbols /path/to/php/project "UserController"

# 桌面 IDE（開發模式）
cargo build -p phpls-lsp        # app 會找同 target 目錄下的 phpls-lsp
cd app && npm install && npm run tauri dev

# Production 打包（.app + .dmg，含 phpls / phpls-lsp / Claude sidecar）
scripts/prepare_bundle.sh       # release build 並放進 app/src-tauri/binaries/
cd app && npm run tauri build   # 產出 target/release/bundle/{macos,dmg}/
```

打包內容：phpls 與 phpls-lsp 以 externalBin 進 `Contents/MacOS/`（與主執行檔同層，
路徑解析不變）；sidecar 腳本與 Agent SDK 套件以 resources 進
`Contents/Resources/sidecar/`。執行時仍需系統有 Node.js（向登入 shell 解析）。

簽名預設 ad-hoc（`signingIdentity: "-"`，僅本機可直接執行）；要散布給其他機器，
以 `APPLE_SIGNING_IDENTITY` 環境變數指定 Developer ID Application 憑證再
notarize（`xcrun notarytool submit`）。
