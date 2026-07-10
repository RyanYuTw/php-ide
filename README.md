# open-phpstorm

以 Rust 打造的 PHP IDE，目標覆蓋 PHP 開發者日常 80% 場景，並深度整合 Claude Code。

## 路線圖

- **階段一：VFS 與索引**（進行中）— 檔案監控、tree-sitter-php 解析、全專案 symbol table。驗收：Laravel 級專案冷啟動 < 30s、增量更新 < 100ms
- **階段二：LSP 核心** — 補全、跳轉定義、尋找引用、hover。型別推導務實子集（docblock + 型別宣告 + `new X()` 追蹤）。以 VS Code 為測試載體
- **階段三：編輯器殼** — Tauri + CodeMirror 6，三面板：編輯區、檔案樹、終端機
- **階段四：日常剛需** — 自動 `use` 導入、rename、Xdebug（DAP）
- **階段五：Claude Code 整合** — fork [Claudian](https://github.com/YishenTu/claudian)（MIT）核心層，Node sidecar 跑 Agent SDK，索引包成 MCP server 餵給 Claude

## 架構

```
crates/
  indexer/   # PHP 解析、symbol table、檔案監控與增量索引
  cli/       # phpls 驗證工具：index / symbols / watch
fixtures/    # PHP 測試素材
reference/   # 參考程式碼（不入版控）
```

## 開發

```bash
cargo build --release
cargo run -p phpls -- index /path/to/php/project
cargo run -p phpls -- symbols /path/to/php/project "UserController"
```
