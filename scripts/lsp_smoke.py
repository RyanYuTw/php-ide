#!/usr/bin/env python3
"""phpls-lsp 端對端驗證：stdio JSON-RPC 走 initialize → didOpen → 四大功能。"""
import json
import os
import pathlib
import subprocess
import sys
import time

ROOT = pathlib.Path(__file__).resolve().parent.parent
FIXTURES = ROOT / "fixtures"
BIN = ROOT / "target" / "debug" / "phpls-lsp"

PLAYGROUND = """<?php

namespace App\\Http;

use App\\Models\\User;
use App\\Enums\\Status;

class UserController
{
    private User $user;

    public function show(int $id, User $request): void
    {
        $u = new User();
        $u->getName();
        $u->save();
        $request->setEmail('a@b.c');
        $this->user->getName();
        $this->render();
        User::findById($id);
        Status::Active;
        str_slugify('Hello');
        $repo = new Reposit
    }

    private function render(): void {}
}
"""


class Lsp:
    def __init__(self):
        self.proc = subprocess.Popen(
            [str(BIN)], stdin=subprocess.PIPE, stdout=subprocess.PIPE
        )
        self.next_id = 0
        self.diagnostics = {}  # uri -> 最新一批 publishDiagnostics

    def send(self, method, params, notification=False):
        msg = {"jsonrpc": "2.0", "method": method, "params": params}
        if not notification:
            self.next_id += 1
            msg["id"] = self.next_id
        raw = json.dumps(msg).encode()
        self.proc.stdin.write(f"Content-Length: {len(raw)}\r\n\r\n".encode() + raw)
        self.proc.stdin.flush()
        return None if notification else self.wait(self.next_id)

    def read_msg(self):
        headers = {}
        while True:
            line = self.proc.stdout.readline().decode().strip()
            if not line:
                break
            key, _, value = line.partition(":")
            headers[key.lower()] = value.strip()
        length = int(headers["content-length"])
        return json.loads(self.proc.stdout.read(length))

    def wait(self, msg_id):
        while True:
            msg = self.read_msg()
            if msg.get("method") == "textDocument/publishDiagnostics":
                params = msg["params"]
                self.diagnostics[params["uri"]] = params["diagnostics"]
                continue
            if msg.get("id") == msg_id and "method" not in msg:
                return msg.get("result")

    def wait_diagnostics(self, uri, attempts=40):
        """診斷是伺服器主動推播、可能晚於一般回應；用 no-op round-trip 輪詢到收到為止。"""
        for _ in range(attempts):
            if uri in self.diagnostics:
                return self.diagnostics[uri]
            time.sleep(0.05)
            self.send("workspace/symbol", {"query": "__flush_diagnostics__"})
        return self.diagnostics.get(uri, [])


def pos(text, needle, delta=0):
    """把子字串位置轉成 LSP Position（needle 起點 + delta）。"""
    offset = text.index(needle) + delta
    line = text.count("\n", 0, offset)
    character = offset - (text.rfind("\n", 0, offset) + 1)
    return {"line": line, "character": character}


failures = []


def check(name, cond, detail=""):
    status = "PASS" if cond else "FAIL"
    print(f"  [{status}] {name}" + ("" if cond else f" — {detail}"))
    if not cond:
        failures.append(name)


def main():
    lsp = Lsp()
    lsp.send("initialize", {
        "processId": None,
        "rootUri": FIXTURES.as_uri(),
        "capabilities": {},
    })
    lsp.send("initialized", {}, notification=True)
    time.sleep(1.0)  # 等背景索引完成

    uri = (FIXTURES / "Playground.php").as_uri()  # 虛擬文件，不落盤
    lsp.send("textDocument/didOpen", {
        "textDocument": {"uri": uri, "languageId": "php", "version": 1,
                         "text": PLAYGROUND},
    }, notification=True)

    doc = {"textDocument": {"uri": uri}}

    # 1. $this-> 成員補全
    items = lsp.send("textDocument/completion",
                     {**doc, "position": pos(PLAYGROUND, "$this->render", 7)})
    labels = {i["label"] for i in (items or [])}
    check("completion $this-> 含自身方法", {"show", "render"} <= labels, str(labels))
    check("completion $this-> 含屬性(去 $)", "user" in labels, str(labels))

    # 2. Class:: 靜態補全（經 use map 解析 User）
    items = lsp.send("textDocument/completion",
                     {**doc, "position": pos(PLAYGROUND, "User::findById", 6)})
    labels = {i["label"] for i in (items or [])}
    check("completion User:: 含靜態方法與常數",
          {"findById", "STATUS_ACTIVE"} <= labels, str(labels))

    # 3. 定義跳轉：new User() → User.php
    locs = lsp.send("textDocument/definition",
                    {**doc, "position": pos(PLAYGROUND, "new User", 4)})
    files = [l["uri"].split("/")[-1] for l in (locs or [])]
    check("definition new User → User.php", files == ["User.php"], str(files))

    # 4. 定義跳轉：$u->getName()（owner 型別不明 → 名稱退回）
    locs = lsp.send("textDocument/definition",
                    {**doc, "position": pos(PLAYGROUND, "getName")})
    files = [l["uri"].split("/")[-1] for l in (locs or [])]
    check("definition ->getName → User.php", "User.php" in files, str(files))

    # 4b. $u-> 型別推導（new 賦值）＋繼承成員（save 來自 BaseModel）
    items = lsp.send("textDocument/completion",
                     {**doc, "position": pos(PLAYGROUND, "$u->save", 4)})
    labels = {i["label"] for i in (items or [])}
    check("completion $u-> 推導 new User() 型別", "getName" in labels, str(labels))
    check("completion $u-> 含繼承成員 save/generateUuid",
          {"save", "generateUuid"} <= labels, str(labels))

    # 4c. typed 參數推導：$request->
    items = lsp.send("textDocument/completion",
                     {**doc, "position": pos(PLAYGROUND, "$request->setEmail", 10)})
    labels = {i["label"] for i in (items or [])}
    check("completion $request->（typed 參數）", "setEmail" in labels, str(labels))

    # 4d. 屬性型別鏈：$this->user->
    items = lsp.send("textDocument/completion",
                     {**doc, "position": pos(PLAYGROUND, "$this->user->getName", 13)})
    labels = {i["label"] for i in (items or [])}
    check("completion $this->user->（屬性型別鏈）", "getName" in labels, str(labels))

    # 4e. 定義跳轉：$u->save()（繼承鏈）→ BaseModel.php
    locs = lsp.send("textDocument/definition",
                    {**doc, "position": pos(PLAYGROUND, "save")})
    files = [l["uri"].split("/")[-1] for l in (locs or [])]
    check("definition $u->save → BaseModel.php", files == ["BaseModel.php"], str(files))

    # 4f. 尋找引用：getName（含未存檔 overlay）
    refs = lsp.send("textDocument/references",
                    {**doc, "position": pos(PLAYGROUND, "getName"),
                     "context": {"includeDeclaration": True}})
    ref_files = {l["uri"].split("/")[-1] for l in (refs or [])}
    check("references getName 涵蓋定義與 overlay 使用處",
          {"User.php", "Playground.php"} <= ref_files, str(ref_files))

    # 4f2. 同檔反白：只掃 Playground 本身，getName 在此檔出現兩次
    highlights = lsp.send("textDocument/documentHighlight",
                          {**doc, "position": pos(PLAYGROUND, "getName")})
    check("documentHighlight getName 僅限本檔兩處",
          len(highlights or []) == 2, str(highlights))

    # 4f3. 重新排版：獨立虛擬檔，避免動到 Playground 影響後續位置測試
    messy = "<?php\nclass Foo {\npublic function bar() {\nreturn 1;\n}\n}\n"
    expected = "<?php\nclass Foo {\n    public function bar() {\n        return 1;\n    }\n}\n"
    fmt_uri = (FIXTURES / "Format.php").as_uri()
    lsp.send("textDocument/didOpen", {
        "textDocument": {"uri": fmt_uri, "languageId": "php", "version": 1, "text": messy},
    }, notification=True)
    edits = lsp.send("textDocument/formatting",
                     {"textDocument": {"uri": fmt_uri},
                      "options": {"tabSize": 4, "insertSpaces": True}})
    check("formatting 重新縮排巢狀區塊",
          bool(edits) and edits[0]["newText"] == expected, str(edits))

    # 4f3b. 重新排版：Settings 面板可調縮排寬度，確認 options.tabSize 真的有傳到底層
    expected_tab2 = "<?php\nclass Foo {\n  public function bar() {\n    return 1;\n  }\n}\n"
    edits = lsp.send("textDocument/formatting",
                     {"textDocument": {"uri": fmt_uri},
                      "options": {"tabSize": 2, "insertSpaces": True}})
    check("formatting 尊重 options.tabSize=2",
          bool(edits) and edits[0]["newText"] == expected_tab2, str(edits))

    # 4f4. Code Action：引用未 import 的 Repository，建議補 use
    ca_src = ("<?php\n\nnamespace App\\Http;\n\nclass NeedsRepo\n{\n"
              "    public function f(): Repository {}\n}\n")
    ca_uri = (FIXTURES / "CodeAction.php").as_uri()
    lsp.send("textDocument/didOpen", {
        "textDocument": {"uri": ca_uri, "languageId": "php", "version": 1, "text": ca_src},
    }, notification=True)
    ca_pos = pos(ca_src, "Repository")
    actions = lsp.send("textDocument/codeAction", {
        "textDocument": {"uri": ca_uri},
        "range": {"start": ca_pos, "end": ca_pos},
        "context": {"diagnostics": []},
    })
    titles = [a["title"] for a in (actions or [])]
    check("codeAction 建議 Import App\\Contracts\\Repository",
          any("App\\Contracts\\Repository" in t for t in titles), str(titles))

    # 4f5. Extract Method：選取兩行敘述抽成新方法，區塊內賦值的 $b 不當參數
    em_src = ("<?php\n\nclass Calc\n{\n"
              "    public function run(): void\n"
              "    {\n"
              "        $a = 1;\n"
              "        $b = $a + 2;\n"
              "        echo $b;\n"
              "    }\n}\n")
    em_uri = (FIXTURES / "ExtractMethod.php").as_uri()
    lsp.send("textDocument/didOpen", {
        "textDocument": {"uri": em_uri, "languageId": "php", "version": 1, "text": em_src},
    }, notification=True)
    em_start = pos(em_src, "$b = $a + 2;")
    em_end = pos(em_src, "echo $b;", delta=len("echo $b;"))
    actions = lsp.send("textDocument/codeAction", {
        "textDocument": {"uri": em_uri},
        "range": {"start": em_start, "end": em_end},
        "context": {"diagnostics": []},
    })
    titles = [a["title"] for a in (actions or [])]
    check("codeAction Extract Method 標題", titles == ["Extract Method"], str(titles))
    edits = ((actions or [{}])[0].get("edit") or {}).get("changes", {}).get(em_uri, [])
    check("Extract Method 產生兩筆編輯（呼叫處+新方法）", len(edits) == 2, str(edits))
    call_edit = next((e for e in edits if "$this->extracted(" in e["newText"]), None)
    check("Extract Method 呼叫處只帶外部變數 $a（$b 是區塊內賦值不當參數）",
          bool(call_edit) and call_edit["newText"].strip() == "$this->extracted($a);", str(call_edit))
    def_edit = next((e for e in edits if "private function extracted" in e["newText"]), None)
    check("Extract Method 新方法內含選取的兩行敘述",
          bool(def_edit) and "$b = $a + 2;" in def_edit["newText"] and "echo $b;" in def_edit["newText"],
          str(def_edit))

    # 4f6. Inspections：未使用變數 + 呼叫類別上不存在的方法（publishDiagnostics 推播）
    insp_src = ("<?php\n\nnamespace App\\Http;\n\nuse App\\Models\\User;\n\n"
                "class InspectMe\n{\n"
                "    public function run(): void\n    {\n"
                "        $unused = 1;\n"
                "        $u = new User();\n"
                "        $u->noSuchMethod();\n"
                "        $u->getName();\n"
                "    }\n}\n")
    insp_uri = (FIXTURES / "Inspections.php").as_uri()
    lsp.send("textDocument/didOpen", {
        "textDocument": {"uri": insp_uri, "languageId": "php", "version": 1, "text": insp_src},
    }, notification=True)
    messages = [d["message"] for d in lsp.wait_diagnostics(insp_uri)]
    check("inspections 偵測未使用變數 $unused", any("$unused" in m for m in messages), str(messages))
    check("inspections 偵測 User 沒有 noSuchMethod",
          any("noSuchMethod" in m for m in messages), str(messages))
    check("inspections 不誤報真實存在的 getName",
          not any("getName" in m for m in messages), str(messages))

    # 4f7. vendor/ 索引：專案類別繼承 Composer 套件（fixtures/vendor/）的基底類別，
    # 跳轉／補全／Inspections 都要跨 vendor 邊界正確運作
    vend_src = ("<?php\n\nnamespace App\\Http;\n\nuse App\\Models\\Post;\n\n"
                "class PostController\n{\n"
                "    public function show(): void\n    {\n"
                "        $p = new Post();\n"
                "        $p->persist();\n"
                "        $p->notThere();\n"
                "    }\n}\n")
    vend_uri = (FIXTURES / "VendorUse.php").as_uri()
    lsp.send("textDocument/didOpen", {
        "textDocument": {"uri": vend_uri, "languageId": "php", "version": 1, "text": vend_src},
    }, notification=True)
    vdoc = {"textDocument": {"uri": vend_uri}}
    locs = lsp.send("textDocument/definition",
                    {**vdoc, "position": pos(vend_src, "persist")})
    vend_files = [l["uri"] for l in (locs or [])]
    check("definition $p->persist → vendor/.../Model.php",
          any("/vendor/" in u and u.endswith("Model.php") for u in vend_files),
          str(vend_files))
    items = lsp.send("textDocument/completion",
                     {**vdoc, "position": pos(vend_src, "$p->persist", 4)})
    labels = {i["label"] for i in (items or [])}
    check("completion $p-> 含 vendor 繼承成員與自身方法",
          {"getAttribute", "persist", "title"} <= labels, str(labels))
    messages = [d["message"] for d in lsp.wait_diagnostics(vend_uri)]
    check("inspections 偵測 Post（含 vendor 祖先）沒有 notThere",
          any("notThere" in m for m in messages), str(messages))
    check("inspections 不誤報 vendor 繼承的 persist",
          not any("persist" in m for m in messages), str(messages))

    # 4f8. Facade / Helper：@method 註解補全與跳轉、@mixin 底層方法、
    # vendor 全域 helper 函式的回傳型別鏈
    fac_src = ("<?php\n\nnamespace App\\Http;\n\nuse Acme\\Support\\Facades\\Route;\n\n"
               "class Routes\n{\n"
               "    public function map(): void\n    {\n"
               "        Route::get('/u', fn () => 1);\n"
               "        config('app.name');\n"
               "        router()->name('home');\n"
               "    }\n}\n")
    fac_uri = (FIXTURES / "FacadeUse.php").as_uri()
    lsp.send("textDocument/didOpen", {
        "textDocument": {"uri": fac_uri, "languageId": "php", "version": 1, "text": fac_src},
    }, notification=True)
    fdoc = {"textDocument": {"uri": fac_uri}}
    items = lsp.send("textDocument/completion",
                     {**fdoc, "position": pos(fac_src, "Route::get", 7)})
    labels = {i["label"] for i in (items or [])}
    check("completion Route:: 含 @method 註解方法", {"get", "post"} <= labels, str(labels))
    check("completion Route:: 含 @mixin 底層方法 name", "name" in labels, str(labels))
    locs = lsp.send("textDocument/definition",
                    {**fdoc, "position": pos(fac_src, "Route::get", 7)})
    fac_locs = [(l["uri"].split("/")[-1], l["range"]["start"]["line"]) for l in (locs or [])]
    check("definition Route::get → Facade 檔的 @method 註解行",
          ("Route.php", 10) in fac_locs, str(fac_locs))
    locs = lsp.send("textDocument/definition",
                    {**fdoc, "position": pos(fac_src, "config")})
    fac_files = [l["uri"] for l in (locs or [])]
    check("definition config() → vendor helpers.php",
          any("/vendor/" in u and u.endswith("helpers.php") for u in fac_files), str(fac_files))
    items = lsp.send("textDocument/completion",
                     {**fdoc, "position": pos(fac_src, "router()->name", 10)})
    labels = {i["label"] for i in (items or [])}
    check("completion router()-> 由 helper 回傳型別推導", {"name", "get"} <= labels, str(labels))

    # 4g. 類別名補全 → 自動 use 導入（Repository 不在 use 清單）
    items = lsp.send("textDocument/completion",
                     {**doc, "position": pos(PLAYGROUND, "new Reposit", 11)})
    repo = next((i for i in (items or []) if i["label"] == "Repository"), None)
    edits = (repo or {}).get("additionalTextEdits") or []
    expected_line = PLAYGROUND[:PLAYGROUND.index("use App\\Enums\\Status;")].count("\n") + 1
    check("completion Reposit 附 use 導入編輯",
          any(e["newText"] == "use App\\Contracts\\Repository;\n"
              and e["range"]["start"]["line"] == expected_line for e in edits),
          str(repo))

    # 4h. rename：getName 全專案（定義檔 + overlay 使用處）
    prep = lsp.send("textDocument/prepareRename",
                    {**doc, "position": pos(PLAYGROUND, "getName", 3)})
    check("prepareRename getName 回傳範圍", bool(prep and prep.get("start")), str(prep))
    edit = lsp.send("textDocument/rename",
                    {**doc, "position": pos(PLAYGROUND, "getName", 3),
                     "newName": "getFullName"})
    changed = {u.split("/")[-1] for u in (edit or {}).get("changes", {})}
    check("rename getName 涵蓋 User.php 與 Playground.php",
          {"User.php", "Playground.php"} <= changed, str(changed))

    # 4i. rename 區域變數 $u：只動本檔
    edit = lsp.send("textDocument/rename",
                    {**doc, "position": pos(PLAYGROUND, "$u = new", 1),
                     "newName": "model"})
    changed = {u.split("/")[-1] for u in (edit or {}).get("changes", {})}
    check("rename $u 僅限本檔", changed == {"Playground.php"}, str(changed))

    # 5. hover：Status::Active（enum case）
    hover = lsp.send("textDocument/hover",
                     {**doc, "position": pos(PLAYGROUND, "Status::Active", 8)})
    value = (hover or {}).get("contents", {}).get("value", "")
    check("hover Status::Active 顯示 FQN", "App\\Enums\\Status::Active" in value, value)

    # 5b. hover：完整簽名 + docblock（getName 在 User.php 有註解）
    hover = lsp.send("textDocument/hover",
                     {**doc, "position": pos(PLAYGROUND, "getName")})
    value = (hover or {}).get("contents", {}).get("value", "")
    check("hover getName 顯示完整簽名",
          "public function getName(): string" in value, value)
    check("hover getName 顯示 docblock", "取得使用者顯示名稱" in value, value)

    # 5c. signature help：打 `(` 與 `,` 之後的參數提示
    sig_src = ("<?php\n\nnamespace App\\Http;\n\nuse App\\Models\\User;\n\n"
               "class SigDemo\n{\n"
               "    public function run(): void\n    {\n"
               "        $u = new User();\n"
               "        $u->setEmail(\n"
               "        config('app.name', \n"
               "    }\n}\n")
    sig_uri = (FIXTURES / "SigHelp.php").as_uri()
    lsp.send("textDocument/didOpen", {
        "textDocument": {"uri": sig_uri, "languageId": "php", "version": 1, "text": sig_src},
    }, notification=True)
    sdoc = {"textDocument": {"uri": sig_uri}}
    help1 = lsp.send("textDocument/signatureHelp",
                     {**sdoc, "position": pos(sig_src, "$u->setEmail(", len("$u->setEmail("))})
    sig1 = ((help1 or {}).get("signatures") or [{}])[0]
    check("signatureHelp setEmail 簽名與參數",
          "setEmail(?string $email)" in sig1.get("label", "")
          and (help1 or {}).get("activeParameter") == 0, str(help1))
    help2 = lsp.send("textDocument/signatureHelp",
                     {**sdoc, "position": pos(sig_src, "config('app.name', ", len("config('app.name', "))})
    sig2 = ((help2 or {}).get("signatures") or [{}])[0]
    params2 = [p.get("label") for p in sig2.get("parameters", [])]
    check("signatureHelp config 第二參數 active",
          (help2 or {}).get("activeParameter") == 1
          and params2 == ["string $key", "mixed $default = null"], str(help2))

    # 5d. 更多 Inspections：未使用 use 導入、回傳型別不符、未定義類別
    insp2_src = ("<?php\n\nnamespace App\\Http;\n\n"
                 "use App\\Models\\User;\n"
                 "use App\\Models\\Post;\n"
                 "use DateTime;\n\n"
                 "class MoreInspections\n{\n"
                 "    public function count(): int\n    {\n"
                 "        return \"not a number\";\n"
                 "    }\n"
                 "    public function nothing(): void\n    {\n"
                 "        return 42;\n"
                 "    }\n"
                 "    public function ok(): float\n    {\n"
                 "        return 3;\n"
                 "    }\n"
                 "    public function make(): void\n    {\n"
                 "        $u = new User();\n"
                 "        $u->getName();\n"
                 "        $d = new DateTime();\n"
                 "        $d->format('Y');\n"
                 "        $x = new NoSuchClass();\n"
                 "        $x->boom();\n"
                 "    }\n}\n")
    insp2_uri = (FIXTURES / "MoreInspections.php").as_uri()
    lsp.send("textDocument/didOpen", {
        "textDocument": {"uri": insp2_uri, "languageId": "php", "version": 1, "text": insp2_src},
    }, notification=True)
    messages = [d["message"] for d in lsp.wait_diagnostics(insp2_uri)]
    check("inspections 偵測未使用的導入 Post", any("未使用的導入 Post" == m for m in messages), str(messages))
    check("inspections 不誤報有使用的導入 User/DateTime",
          not any("User" in m or "DateTime" in m for m in messages), str(messages))
    check("inspections 偵測回傳型別不符（int 卻回傳 string）",
          any("宣告 int 卻回傳 string" in m for m in messages), str(messages))
    check("inspections 偵測 void 函式回傳值",
          any("void" in m and "不應回傳值" in m for m in messages), str(messages))
    check("inspections 不誤報 float 回傳 int 字面值（拓寬合法）",
          not any("float" in m for m in messages), str(messages))
    check("inspections 偵測找不到的類別 NoSuchClass",
          any("找不到類別 App\\Http\\NoSuchClass" == m for m in messages), str(messages))

    # 5e. documentSymbol：File Structure 面板的階層結構
    struct_src = ("<?php\n\nnamespace App;\n\n"
                  "class Widget\n{\n"
                  "    public const SIZE = 10;\n"
                  "    private string $label = '';\n"
                  "    public function __construct() {}\n"
                  "    public function render(int $depth): string\n    {\n"
                  "        return str_repeat(' ', $depth) . $this->label;\n"
                  "    }\n}\n\n"
                  "function widget_helper(): void {}\n")
    struct_uri = (FIXTURES / "Structure.php").as_uri()
    lsp.send("textDocument/didOpen", {
        "textDocument": {"uri": struct_uri, "languageId": "php", "version": 1, "text": struct_src},
    }, notification=True)
    syms = lsp.send("textDocument/documentSymbol", {"textDocument": {"uri": struct_uri}}) or []
    top = [(s["name"], s["kind"]) for s in syms]
    check("documentSymbol 頂層是 Widget(class=5) 與 widget_helper(function=12)",
          top == [("Widget", 5), ("widget_helper", 12)], str(top))
    members = [(c["name"], c["kind"]) for c in (syms[0].get("children") or [])] if syms else []
    check("documentSymbol Widget 成員：const/property/constructor/method",
          members == [("SIZE", 14), ("$label", 7), ("__construct", 9), ("render", 6)], str(members))
    render = next((c for c in (syms[0].get("children") or []) if c["name"] == "render"), {}) if syms else {}
    check("documentSymbol render 帶簽名 detail 與名稱 selectionRange",
          render.get("detail") == "(int $depth): string"
          and render.get("selectionRange", {}).get("start", {}).get("line") == 9, str(render))

    # 5f. Quick Fix：移除未使用導入/變數、Import 建議
    qf_src = ("<?php\n\nnamespace App\\Http;\n\n"
              "use App\\Models\\User;\n"
              "use App\\Models\\Post;\n\n"
              "class QuickFixMe\n{\n"
              "    public function run(): void\n    {\n"
              "        $dead = 1 + 2;\n"
              "        $keep = new User();\n"
              "        $keep->getName();\n"
              "    }\n}\n")
    qf_uri = (FIXTURES / "QuickFix.php").as_uri()
    lsp.send("textDocument/didOpen", {
        "textDocument": {"uri": qf_uri, "languageId": "php", "version": 1, "text": qf_src},
    }, notification=True)
    qdoc = {"textDocument": {"uri": qf_uri}, "context": {"diagnostics": []}}
    # 游標放在未使用的 use Post 行上
    p = pos(qf_src, "use App\\Models\\Post", 8)
    acts = lsp.send("textDocument/codeAction", {**qdoc, "range": {"start": p, "end": p}}) or []
    fix = next((a for a in acts if "移除未使用的導入 Post" in a.get("title", "")), None)
    check("codeAction 提供移除未使用的導入 Post", bool(fix), str([a.get("title") for a in acts]))
    edits = list((fix or {}).get("edit", {}).get("changes", {}).values())
    check("移除導入的編輯刪掉整行 use",
          bool(edits) and edits[0][0]["newText"] == ""
          and edits[0][0]["range"]["start"] == {"line": 5, "character": 0}
          and edits[0][0]["range"]["end"] == {"line": 6, "character": 0}, str(edits))
    # 游標放在未使用變數 $dead 上
    p = pos(qf_src, "$dead", 2)
    acts = lsp.send("textDocument/codeAction", {**qdoc, "range": {"start": p, "end": p}}) or []
    fix = next((a for a in acts if "移除未使用的變數 $dead" in a.get("title", "")), None)
    check("codeAction 提供移除未使用的變數 $dead（整行刪除）", bool(fix),
          str([a.get("title") for a in acts]))
    # Import 建議仍在：游標放在解析不到的類別名上
    qf2_src = qf_src.replace("$dead = 1 + 2;", "$m = Model::query();")
    lsp.send("textDocument/didChange", {
        "textDocument": {"uri": qf_uri, "version": 2},
        "contentChanges": [{"text": qf2_src}],
    }, notification=True)
    p = pos(qf2_src, "Model::", 2)
    acts = lsp.send("textDocument/codeAction",
                    {**qdoc, "range": {"start": p, "end": p}}) or []
    check("codeAction 提供 Import Acme\\Orm\\Model 建議",
          any(a.get("title") == "Import Acme\\Orm\\Model" for a in acts),
          str([a.get("title") for a in acts]))

    # 5g. 拼字檢查：註解/字串/識別字的英文錯字（需要系統字典）
    if os.path.exists("/usr/share/dict/words"):
        typo_src = ("<?php\n\nnamespace App;\n\n"
                    "// recieve the payload from the queue\n"
                    "function proccessData(): string\n{\n"
                    "    return \"definately correct\";\n"
                    "}\n")
        typo_uri = (FIXTURES / "TypoCheck.php").as_uri()
        lsp.send("textDocument/didOpen", {
            "textDocument": {"uri": typo_uri, "languageId": "php", "version": 1, "text": typo_src},
        }, notification=True)
        typo_diags = lsp.wait_diagnostics(typo_uri)
        typo_msgs = [d["message"] for d in typo_diags]
        check("typo 偵測註解錯字 recieve", "可能的錯字：recieve" in typo_msgs, str(typo_msgs))
        check("typo 偵測識別字錯字 proccess（camelCase 拆字）",
              "可能的錯字：proccess" in typo_msgs, str(typo_msgs))
        check("typo 偵測字串錯字 definately", "可能的錯字：definately" in typo_msgs, str(typo_msgs))
        check("typo 不誤報正確單字 payload/queue/correct/Data",
              not any(m == f"可能的錯字：{w}" for m in typo_msgs
                      for w in ("payload", "queue", "correct", "Data", "string")),
              str(typo_msgs))
        check("typo 診斷為 HINT 等級",
              all(d.get("severity") == 4 for d in typo_diags if d["message"].startswith("可能的錯字")),
              str(typo_diags))

    # 5h. 泛型推導：@return User[] 的 foreach 元素、Collection<int, User> 的
    # first() 取元素、docblock @var 泛型
    gen_src = ("<?php\n\nnamespace App\\Http;\n\n"
               "use App\\Models\\User;\n"
               "use App\\Repositories\\UserRepository;\n"
               "use App\\Support\\Collection;\n\n"
               "class GenericDemo\n{\n"
               "    public function run(): void\n    {\n"
               "        $repo = new UserRepository();\n"
               "        foreach ($repo->all() as $u) {\n"
               "            $u->getName();\n"
               "        }\n"
               "        $repo->collect()->first()->setEmail('a@b.c');\n"
               "        /** @var Collection<int, User> $c */\n"
               "        $c->first()->getName();\n"
               "    }\n}\n")
    gen_uri = (FIXTURES / "GenericDemo.php").as_uri()
    lsp.send("textDocument/didOpen", {
        "textDocument": {"uri": gen_uri, "languageId": "php", "version": 1, "text": gen_src},
    }, notification=True)
    gdoc = {"textDocument": {"uri": gen_uri}}
    items = lsp.send("textDocument/completion",
                     {**gdoc, "position": pos(gen_src, "$u->getName", 4)})
    labels = {i["label"] for i in (items or [])}
    check("completion foreach over @return User[] → $u-> 是 User",
          {"getName", "setEmail"} <= labels, str(labels))
    items = lsp.send("textDocument/completion",
                     {**gdoc, "position": pos(gen_src, "->setEmail('a@b.c')", 2)})
    labels = {i["label"] for i in (items or [])}
    check("completion Collection<int, User>->first()-> 是 User",
          "setEmail" in labels, str(labels))
    locs = lsp.send("textDocument/definition",
                    {**gdoc, "position": pos(gen_src, "setEmail")})
    files = [l["uri"].split("/")[-1] for l in (locs or [])]
    check("definition first()->setEmail → User.php", "User.php" in files, str(files))
    items = lsp.send("textDocument/completion",
                     {**gdoc, "position": pos(gen_src, "$c->first()->getName", len("$c->first()->getNa"))})
    labels = {i["label"] for i in (items or [])}
    check("completion @var Collection<int, User> $c → first()-> 是 User",
          "getName" in labels, str(labels))

    # 5i. Union types：if/else 兩分支各 new 不同類別，合流後 $x-> 補全要同時列出兩邊成員
    union_src = ("<?php\n\nnamespace App\\Http;\n\n"
                "use App\\Models\\User;\n"
                "use App\\Models\\Post;\n\n"
                "class UnionDemo\n{\n"
                "    public function run(bool $cond): void\n    {\n"
                "        if ($cond) {\n"
                "            $x = new User();\n"
                "        } else {\n"
                "            $x = new Post();\n"
                "        }\n"
                "        $x->getName();\n"
                "    }\n}\n")
    union_uri = (FIXTURES / "UnionDemo.php").as_uri()
    lsp.send("textDocument/didOpen", {
        "textDocument": {"uri": union_uri, "languageId": "php", "version": 1, "text": union_src},
    }, notification=True)
    udoc = {"textDocument": {"uri": union_uri}}
    items = lsp.send("textDocument/completion",
                     {**udoc, "position": pos(union_src, "$x->getName", 4)})
    labels = {i["label"] for i in (items or [])}
    check("completion if/else 分支合流 → $x-> 同時有 User 與 Post 的成員",
          {"getName", "setEmail", "title", "touch"} <= labels, str(labels))

    # 5j. 重構：Inline Variable（codeAction）、Change Signature、Move Class、
    # Safe Delete 檢查（自訂方法）
    ref_src = ("<?php\n\nnamespace App\\Http;\n\n"
               "class RefactorDemo\n{\n"
               "    public function calc(int $a, int $b): int\n    {\n"
               "        $total = $a + $b;\n"
               "        return $total * 2;\n"
               "    }\n\n"
               "    public function run(): void\n    {\n"
               "        $this->calc(1, 2);\n"
               "    }\n}\n")
    ref_uri = (FIXTURES / "RefactorDemo.php").as_uri()
    lsp.send("textDocument/didOpen", {
        "textDocument": {"uri": ref_uri, "languageId": "php", "version": 1, "text": ref_src},
    }, notification=True)
    rdoc = {"textDocument": {"uri": ref_uri}}

    p = pos(ref_src, "$total * 2", 2)
    actions = lsp.send("textDocument/codeAction",
                       {**rdoc, "range": {"start": p, "end": p},
                        "context": {"diagnostics": []}}) or []
    inline = next((a for a in actions if a["title"].startswith("Inline Variable")), None)
    check("codeAction 提供 Inline Variable", inline is not None,
          str([a["title"] for a in actions]))
    if inline:
        texts = [e["newText"] for e in inline["edit"]["changes"][ref_uri]]
        check("Inline Variable 以 $a + $b 取代並刪宣告",
              "" in texts and any("$a + $b" in t for t in texts), str(texts))

    prep = lsp.send("phpls/prepareChangeSignature",
                    {"uri": ref_uri, "position": pos(ref_src, "calc(int $a")})
    check("prepareChangeSignature 回參數清單",
          prep and prep["params"] == ["int $a", "int $b"], str(prep))
    sig = lsp.send("phpls/changeSignature", {
        "uri": ref_uri, "position": pos(ref_src, "calc(int $a"),
        "params": [{"text": "int $b", "source": 1}, {"text": "int $a", "source": 0}],
    })
    sig_texts = [e["newText"] for e in (sig or {}).get("changes", {}).get(ref_uri, [])]
    check("changeSignature 重排宣告與呼叫端",
          "int $b, int $a" in sig_texts and "(2, 1)" in sig_texts, str(sig_texts))

    mv = lsp.send("phpls/moveClass",
                  {"uri": (FIXTURES / "app" / "Support" / "Collection.php").as_uri(),
                   "newNamespace": "App\\Utils"})
    mv_changes = (mv or {}).get("changes", {})
    repo_uri = (FIXTURES / "app" / "Repositories" / "UserRepository.php").as_uri()
    repo_texts = [e["newText"] for e in mv_changes.get(repo_uri, [])]
    check("moveClass 更新引用檔的 use 與 docblock FQN",
          any("App\\Utils\\Collection" in t for t in repo_texts),
          str(mv_changes.keys()) + str(repo_texts))

    sd = lsp.send("phpls/safeDeleteCheck",
                  {"uri": (FIXTURES / "app" / "Models" / "User.php").as_uri()})
    check("safeDeleteCheck 找到 User 的外部引用",
          sd and len(sd["refs"]) > 0 and "User" in sd["names"], str(sd)[:200])

    # 5k. Inlay hints：呼叫端引數前標參數名，同名變數不標
    inlay_src = ("<?php\n\nnamespace App\\Http;\n\n"
                 "class InlayDemo\n{\n"
                 "    public function calc(int $count, string $label): int\n    {\n"
                 "        return $count;\n"
                 "    }\n\n"
                 "    public function run(string $label): void\n    {\n"
                 "        $this->calc(42, $label);\n"
                 "    }\n}\n")
    inlay_uri = (FIXTURES / "InlayDemo.php").as_uri()
    lsp.send("textDocument/didOpen", {
        "textDocument": {"uri": inlay_uri, "languageId": "php", "version": 1, "text": inlay_src},
    }, notification=True)
    last_line = inlay_src.count("\n")
    hints = lsp.send("textDocument/inlayHint", {
        "textDocument": {"uri": inlay_uri},
        "range": {"start": {"line": 0, "character": 0},
                  "end": {"line": last_line, "character": 0}},
    }) or []
    labels = [h["label"] for h in hints]
    check("inlayHint 對字面值引數標參數名", "count:" in labels, str(hints)[:200])
    check("inlayHint 同名變數引數不標", "label:" not in labels, str(labels))
    if "count:" in labels:
        h = next(h for h in hints if h["label"] == "count:")
        check("inlayHint 位置在引數起點", h["position"] == pos(inlay_src, "42"),
              f'{h["position"]} vs {pos(inlay_src, "42")}')

    # 6. workspace/symbol
    syms = lsp.send("workspace/symbol", {"query": "slugify"})
    names = [s["name"] for s in (syms or [])]
    check("workspace/symbol slugify", "str_slugify" in names, str(names))

    lsp.send("shutdown", {})
    lsp.send("exit", {}, notification=True)
    lsp.proc.stdin.close()
    try:
        lsp.proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        lsp.proc.kill()

    if failures:
        print(f"\n{len(failures)} 項失敗")
        sys.exit(1)
    print("\n全部通過")


if __name__ == "__main__":
    main()
