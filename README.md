# php-ide

**中文** | [English](README.en.md)

以 Rust 打造的 PHP IDE，目標覆蓋 PHP 開發者日常 80% 場景，並深度整合 Claude Code。

## 路線圖

- **階段一：VFS 與索引**（✅ 完成）— 檔案監控、tree-sitter-php 解析、全專案 symbol table。實測 14k 檔案專案冷啟動 0.78s、增量更新 < 1ms
- **階段二：LSP 核心**（✅ 完成）— 補全（`$this->`/`$var->` 成員含繼承鏈、`Class::` 靜態、`new` 類別、全域字首）、跳轉定義、hover、尋找引用（全專案 word-boundary 掃描）、workspace symbol、didOpen/didChange overlay。型別推導子集：typed 參數、屬性/回傳型別宣告、`new X()` 賦值、docblock `@var`/`@param`、`->` 鏈式解析（`$this->user->getName()`）。泛型子集：docblock `@return User[]` / `Collection<int, User>`、foreach 元素推導、`first()`/`find()` 等取元素方法換軌到元素型別、if/else 分支 `new` 賦值合流成 union 型別。已知限制：references 為文字比對非語意過濾
- **階段三：編輯器殼**（✅ 完成）— Tauri 2 + CodeMirror 6 三面板：檔案樹（懶載入）、編輯器（PHP 語法高亮、分頁、Cmd+S 存檔）、終端機（xterm.js + portable-pty）。LSP 走 Tauri command/event 橋接 phpls-lsp stdio：補全、hover、跳轉定義（Cmd+Click / F12 / Cmd+B）、didChange overlay 同步
- **階段四：日常剛需**（✅ 完成）— 自動 `use` 導入（類別補全附 additionalTextEdits，接在最後一條 use 之後）、rename（F2；區域變數限本檔，其餘全專案 word-boundary，開啟分頁走 CM dispatch、未開啟直接改磁碟）、LSP 內建檔案 watcher（磁碟變動 50ms 增量重建索引）、Xdebug 除錯（直接對接 DBGp 而非繞 DAP：app 啟動即監聽 9003，斷點 gutter、step 工具列、call stack、變數檢視、執行行高亮；無 Xdebug 環境可用 `scripts/dbgp_mock.py` 模擬）
- **階段五：Claude Code 整合**（✅ 完成）— 索引以 `phpls mcp` 曝露為 MCP stdio server（search_symbols / find_definition / find_references / class_info，含 watcher 即時更新）；Node sidecar 跑 `@anthropic-ai/claude-agent-sdk`（Tauri 無 Node runtime，故以子行程承載，stdin/stdout JSON lines）；聊天面板：串流回覆、工具呼叫顯示、權限審批（canUseTool 轉發 UI）、中斷。架構模式取自 [Claudian](https://github.com/YishenTu/claudian)（MIT，persistent query、串流去重、審批流），但因 UI 與宿主環境完全不同，實作為精簡自寫版而非整層 fork
- **後續強化**（✅ 完成）— 聊天面板 Markdown 渲染（marked + DOMPurify）、session resume（重開 app 接續上次對話）、模型與權限模式切換、production 打包（.app + .dmg，見下方「開發」）、快速導航（Cmd+P 模糊開檔、Cmd+Shift+O 全域符號）、全域文字搜尋（Cmd+Shift+F）、Git 整合（gutter 變更標記、狀態列分支、點擊 commit）
- **HTTP Client**（✅ 完成）— `.http`/`.rest` 檔案：`###` 分隔請求（METHOD URL、headers、body），gutter ▶ 或 ⌘Enter 送出，回應面板顯示狀態/耗時/headers/body（JSON 自動排版，2MB 截斷）。支援 `{{變數}}`：檔內 `@名稱 = 值`、專案根目錄 `http-client.env.json`（+ `http-client.private.env.json` 覆蓋）搭配面板環境下拉、動態變數 `{{$uuid}}`/`{{$timestamp}}`/`{{$randomInt}}`
- **Welcome 與網頁語言**（✅ 完成）— Welcome screen（最近專案清單，點擊即開）、多專案切換（側欄 📚 選單或再開資料夾，透過 reload 讓 LSP/PTY/sidecar 乾淨重啟）、HTML/CSS/JS/TS/JSON 語法高亮與語言包內建補全（標籤、屬性、CSS 屬性）
- **導航強化**（✅ 完成）— Search Everywhere（雙擊 Shift：檔案模糊、符號、全文三路並查分組列出）、Breadcrumbs（編輯器頂端顯示游標所在 類別 › 方法，可點擊跳轉）、Sticky Lines（捲動時把目前 scope 的宣告行釘在頂端）
- **重構集**（✅ 完成）— Extract Variable（⌘⌥V）/ Extract Method（⌘⌥M）/ Inline Variable（⌘⌥N）、Move Class（F6 改 namespace、修全專案 use/FQN 引用、依 composer PSR-4 搬檔）、Change Signature（⌘F6 對話框，宣告與全專案呼叫端一起重排）、Safe Delete（檔案樹右鍵，刪除前列出引用）。限制：呼叫端/引用定位與 rename 同為 word-boundary 文字比對，同名符號會一起改。UI 圖示採 Microsoft [Codicons](https://github.com/microsoft/vscode-codicons)（CC-BY-4.0）
- **日常工作流**（✅ 完成）— 進階搜尋取代（多命中、大小寫、`.*` regex、檔名過濾，⌘⇧R 全專案取代；未開啟檔案直寫磁碟前自動留快照）、php-cs-fixer 格式化（存檔可自動，缺 binary 退回內建）、分割編輯器（⌘\、拖曳分頁換組、組間寬度拖拉）、Docblock 產生器（`/**` + Enter）、Generate（⌘N 建構子/getter/setter）、Live Templates（pubf/fore/ife 等 23 個縮寫）、多終端機分頁、Laravel 支援（view()/route()/config()/env() 補全與跳轉）
- **面板集**（✅ 完成）— Git（stage/diff/commit、分支切換、pull/push/fetch、ahead/behind、stash、repo 與單檔歷史、blame、merge conflict 取用按鈕、gutter 變更區塊還原、任兩檔比較）、Problems（PHPStan，未安裝一鍵 composer require）、Composer（require/lock 版本對照與指令）、Database Tools（MySQL/Postgres/SQLite、SSH tunnel、可搜尋的資料庫下拉）、除錯強化（條件式斷點、監看式、Evaluate Expression）、所有側面板可拖拉縮放
- **UI/UX**（✅ 完成）— 自訂對話框全面取代原生 alert/confirm/prompt、編輯器/分頁列/檔案樹右鍵選單（導航、重構、關閉系列、複製路徑）、⌘E 最近檔案、⌘⇧P Command Palette、深/淺主題切換、word wrap 與顯示空白字元、Inlay Hints 參數名提示（同名變數不標）、Minimap、快捷鍵一覽（⌘/）、toast 錯誤通知、啟動失敗訊息附後果說明、狀態列游標位置（點擊或 ⌘L 跳到行:欄）、⌘+/⌘−/⌘0 字級縮放、分頁釘選（靠左固定、不被批次關閉）、通知中心（狀態列鈴鐺回看 toast、未讀數標記）
- **AI inline 補全**（✅ 完成）— ghost text 建議：打字停頓 600ms 自動、⌥\ 手動觸發，Tab 接受、Esc 關閉；經 Claude sidecar 的 complete 通道直呼 Messages API（單發請求，非 agent turn），多供應商：模型依字首路由 Claude（Opus 4.8 預設／Sonnet 5／Haiku 4.5，走 Messages API）、OpenAI（GPT-5 mini／GPT-4.1 mini，gpt-5 系列自動帶 `reasoning_effort: minimal`）、Gemini（2.5 Flash／Pro，flash 自動關 thinking），設定內開關（預設關）。API key 解析鏈：環境變數 → 登入 shell → macOS Keychain（`security find-generic-password -s <變數名>`，亦相容 `ai-reporter.<變數名>` 既有命名；Claude 另可用 `ant auth login` profile）
- **測試與存檔工作流**（✅ 完成）— PHPUnit gutter ▶（test 方法行一鍵跑單一測試，`--filter '::method( with data set .*)?$'`，支援 `testXxx` 命名與 `#[Test]` 屬性）、自動存檔（視窗失焦／切換分頁，設定內開關）、存檔清行尾空白（設定內開關）、EditorConfig 子集（專案根 `.editorconfig`：indent_style/indent_size/tab_width 開分頁時套用，trim_trailing_whitespace/insert_final_newline 存檔時套用；IDE 設定為底、命中 section 覆蓋）
- **導航與檔案工作流 II**（✅ 完成）— Peek Definition（⌥F12 游標行下內嵌預覽定義 12 行，點標題開檔、Esc 關閉）、Scratch Files（⌘⇧N 選類型 PHP/MD/JSON/SQL/HTTP/txt，建在 app data 的 scratches/，跨專案暫存）、檔案樹拖曳搬移（檔案拖到目錄或空白處；PHP 類別檔由 composer.json PSR-4 推導目標 namespace 走 `phpls/moveClass` 連引用一起改，推不出則純搬移；同名檔案擋下）
- **編輯深度與面板強化**（✅ 完成）— Optimize Imports（⌘⌥O：移除未使用 use、排序）、Surround With（⌘⌥T：if/foreach/try-catch 包選取）、檔案樹「新增 PHP 類別…」（PSR-4 預填 namespace；class/interface/trait/enum）、Postfix 補全（`$x->if`/`->foreach`/`->notnull`/`->return`…）、PHPUnit 重跑失敗測試（收集失敗方法組 `--filter`）、Git commit 歷史即時過濾（訊息/作者/hash）、DB table 點擊分頁瀏覽（每頁 100 列上下頁）與查詢結果匯出 CSV、Laravel Artisan 快捷選單（偵測專案根 artisan 檔，run-bar 🚀 常用指令 + make:* 送終端機）、狀態列縮排與行尾顯示切換（CRLF 檔存檔保留行尾）、Zen mode（⌘⌥Z 只留編輯器）、編輯器字型設定、CSS 色碼色塊（#hex/rgb()/hsl()；6 位 hex 點擊開選色器）
- **AI 聊天面板強化**（✅ 完成）— 編輯器脈絡附件（＋檔案＝@相對路徑、＋選取＝含行號 code fence，chip 可移除）、對話歷史清單（每專案保存 20 筆、標題取第一句、下拉切換 resume、清空）、回覆工具列（hover 整則複製、程式碼區塊「複製／插入游標處」）、權限審批第三鍵「一律允許此工具」（本次對話行程內不再詢問）、thinking 串流顯示（完成後收合、hover 展開）、送出後等待動畫、header 顯示 session 累計費用、輸入歷史 ↑/↓（每專案保存 50 筆）、Esc 中斷、訊息持久化（切換/接續對話重播畫面）、串流即時 Markdown 渲染、智慧捲動（上捲不打擾、「⬇ 最新」浮鈕）、工具卡片點擊展開完整參數、對話歷史單條刪除、輸入框自動長高
- **診斷與測試可視化**（✅ 完成）— Error Stripe（編輯器右緣細條把 LSP/PHPStan 診斷依行號比例畫成標記，紅/黃/藍/灰對應嚴重度，點擊捲到該行）、PHPUnit 覆蓋率（工具列「覆蓋率」以 `--coverage-clover` 執行，需 Xdebug 或 pcov；gutter 綠＝已覆蓋、紅＝未覆蓋，toast 顯示整體覆蓋率%，可一鍵清除標記）
- **核心工作流補齊**（✅ 完成）— 導航歷史（⌘⌥←/→ 回上一個／下一個位置：開檔、跳到定義、跳到行、切分頁都入歷史）、分頁 Session 還原（重開專案恢復上次分頁、分割群組、釘選與游標位置；已刪檔案自動略過）、拖檔進視窗（檔案直接開分頁、資料夾切換專案）、圖片預覽（png/jpg/svg/webp… 開 overlay 檢視，含尺寸與透明棋盤格）、Markdown 預覽（⌘⇧V 右半 overlay，編輯即時更新）、Git 逐 hunk 暫存（diff 檢視每個 @@ 區塊「暫存／取消暫存此區塊」，`git apply --cached`）、Commit Amend（勾選自動帶入上次訊息）
- **編輯與品質工具補強**（✅ 完成）— 預覽分頁（單擊檔案樹以斜體預覽分頁開啟、再單擊別的檔會取代它，編輯或雙擊分頁／檔案轉為固定分頁）、Emmet（HTML/CSS/SCSS/LESS 縮寫如 `div.box>ul>li*3` 按 Tab 展開）、PHP_CodeSniffer（Problems 面板「phpcs」鈕，依 phpcs.xml 或退回 PSR12；嚴重度色點、可修正項一鍵 phpcbf 修正）、Rector（Problems 面板「Rector」dry-run 預覽 diff、「在終端機套用」執行 `rector process`）、Git 標籤（工具列 🏷 選單建立 annotated/lightweight 標籤、檢視、刪除）與 Cherry-pick（Commit 歷史點開 commit 一鍵 cherry-pick 到目前分支）
- **Git 版控補強**（✅ 完成）— 合併分支（分支選單每列「merge」合併到目前分支，可選 --no-ff／快進；衝突時面板顯示「合併進行中」橫幅與「中止合併」git merge --abort，未合併檔列在最上方解衝突後 commit）、Reset（commit 檢視「Reset 到此」子選單 soft/mixed/hard，hard 二次確認）、Revert commit（產生反向 commit）、分支刪除／改名（分支選單 ✕／✎，未合併分支 -d 失敗後可選強制 -D）、捨棄檔案變更（未暫存檔列 ↺：tracked 還原回 HEAD、untracked 刪檔）、加到 .gitignore（檔案樹右鍵，以專案相對路徑寫入、去重、目錄補尾斜線）
- **階層、文件與抽出重構**（✅ 完成）— Call/Type Hierarchy（⌘⇧H 型別階層列出祖先與子型別、⌘⌥H 呼叫階層列出誰呼叫此方法／函式，點列跳轉）、Quick Documentation（F1 在游標處以可停留、可捲動的浮動面板顯示 hover 文件）、Introduce 重構（右鍵選單／Command Palette：Introduce Variable 抽區域變數、Introduce Field 抽 `private $` 屬性、Introduce Constant 抽 `private const`，僅限字面值）、File Watchers（每專案設定 glob→指令，存檔自動送終端機執行，支援 `$FilePath$`/`$FileName$`/`$FileDir$` 等巨集，例如存 `.scss` 自動 compile）
- **資料庫與版本控制進階**（✅ 完成）— DB 列編輯（瀏覽表時雙擊儲存格改值、每列 ✕ 刪除、「＋ 新增列」；以主鍵組 WHERE，無主鍵則格點唯讀；空欄視為 NULL）、Git 分支圖形歷史（工具列 分支圖 鈕，`--graph --all` ASCII 軌道 + 分支/標籤裝飾上色，commit 列可點看 diff）、三方合併衝突檢視（有衝突標記的檔案右鍵「合併衝突檢視（三方）」，目前/base/傳入並排、逐區塊取用直接寫回編輯器）、SFTP 遠端瀏覽（Command Palette「SFTP 遠端瀏覽…」overlay：進出遠端目錄、下載檔案覆蓋本地、上傳本地檔案、新建目錄）
- **SFTP 部署**（✅ 完成）— Command Palette「SFTP 部署設定…」每專案設定（主機/埠/使用者/私鑰/遠端根目錄；認證走系統 ssh 的 ~/.ssh/config、ssh-agent、金鑰，**不支援密碼欄位**，設定不含敏感資訊）、測試連線、存檔後自動上傳（設定內開關；ControlMaster/ControlPersist 重用連線，連續存檔不重新握手）、檔案樹右鍵「SFTP 上傳」「SFTP 下載（覆蓋本地）」與目錄「SFTP 上傳整個目錄」（自動展開、跳過 .git、單次上限 2000 檔）、遠端上層目錄自動建立
- **外掛系統**（✅ 完成）— 多來源 Marketplace（內建範例外掛＋自訂 catalog URL＋本機資料夾安裝）、搜尋（名稱/說明/來源）、安裝/更新（版本比對）、啟用/停用、移除、來源管理。外掛實體為 `app data/plugins/<id>/`（plugin.json + main.js），啟動時載入已啟用外掛執行 `activate(api)`；API：`addCommand`（Command Palette）、`addTemplate`（PHP Live Template）、`toast`/`toastError`、`runInTerminal`、`onFileSaved`。安裝/啟用即時生效；停用/移除即時撤下指令與模板，完全卸載需 reload。遠端 catalog 為 JSON 陣列：`[{ "id", "name", "description", "version", "icon", "author", "download" }]`，`download` 指向單一 main.js（ES module）；下載限 1MB、id 限小寫英數與 `-`。安裝遠端外掛前會確認（外掛與 app 同權限執行，僅安裝信任來源）

  > **⚠️ 外掛安裝安全須知**
  >
  > - **外掛程式碼以完整 IDE 權限執行**：`main.js` 的 `activate(api)` 與 app 同權限運作，可讀寫任意檔案、送指令進終端機、發起網路請求。安裝外掛等同執行你自行選擇的程式碼——**只安裝你信任的來源**，安裝前請自行審閱 `main.js`。
  > - **可執行程式碼下載強制 https**：從 catalog 安裝時，`download`（main.js）URL 一律要求 `https://`，避免明文連線被網路中間人竄改注入程式碼（等同 RCE）。catalog 索引本身為 metadata，容忍 http。
  > - **https 只保護傳輸層**：它確保「程式碼未在傳輸途中被竄改」，**不驗證來源本身是否可信**。惡意但正確地以 https 提供的外掛仍會以完整權限執行。
  > - **來源與內容限制**：外掛 `id` 限小寫英數與 `-`（防目錄跳脫）、`main.js` 下載上限 1MB、catalog 上限 512KB。本機資料夾安裝（`plugin_install_local`）不經網路，但同樣以完整權限執行，仍需自行確認內容。
  > - **停用/移除即時撤下**指令與模板，但已執行的副作用（已寫入的檔案、已跑的終端機指令）不會自動還原；完全卸載殘留的 runtime 掛勾需 reload。
- **快捷鍵自訂**（✅ 完成）— 集中 registry（26 個動作：導航/檔案/編輯/LSP/重構），設定 → 自訂快捷鍵… 面板按鍵擷取重綁（衝突擋下、逐項或全部還原，localStorage 保存）；全域快捷鍵即時生效，編輯器內（CodeMirror keymap）重開分頁生效；右鍵選單快捷鍵標籤跟隨目前綁定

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
