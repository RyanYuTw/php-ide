// 重構指令：Move Class（F6 改 namespace 並搬檔）、Change Signature（⌘F6）、
// Safe Delete（檔案樹右鍵，刪除前檢查引用）。都走 phpls-lsp 的自訂方法。
import { invoke } from "@tauri-apps/api/core";

import { alertDialog, confirmDialog } from "./dialog";
import type { Editor } from "./editor";
import { LspClient, pathToUri } from "./lsp/client";
import type { WorkspaceChanges } from "./lsp/cm";
import { matches } from "./keybindings";
import { toastError } from "./toast";

interface MoveClassResult {
  changes: WorkspaceChanges;
  newPath: string | null;
}

interface PrepareChangeSig {
  name: string;
  params: string[];
}

interface RefLocation {
  uri: string;
  range: { start: { line: number; character: number } };
}

interface SafeDeleteResult {
  names: string[];
  refs: RefLocation[];
}

interface ParamRow {
  text: string;
  source: number; // 舊參數 index；新增為 -1
}

export class Refactor {
  /** Safe Delete 取消時把引用清單丟給 Usages 面板。 */
  onShowUsages?: (word: string, locations: RefLocation[]) => void;
  /** 檔案搬移後讓檔案樹刷新新舊目錄。 */
  onFileMoved?: (from: string, to: string) => Promise<void>;

  constructor(private editor: Editor, private lsp: LspClient) {
    window.addEventListener("keydown", (e) => {
      if (matches("refactor.changeSig", e)) {
        e.preventDefault();
        void this.changeSignature();
      } else if (matches("refactor.moveClass", e)) {
        e.preventDefault();
        void this.moveClass();
      }
    });
  }

  // ── Move Class ────────────────────────────────────
  async moveClass(): Promise<void> {
    const path = this.editor.activePath;
    const view = this.editor.activeView;
    if (!path?.endsWith(".php") || !view || !this.lsp.ready) return;
    const current = /namespace\s+([\w\\]+)/.exec(view.state.doc.toString())?.[1] ?? "";
    const newNs = await promptCenter("移動類別：輸入新 namespace", current);
    if (!newNs || newNs === current) return;

    await this.editor.saveAll();
    let result: MoveClassResult;
    try {
      result = await this.lsp.request<MoveClassResult>("phpls/moveClass", {
        uri: pathToUri(path),
        newNamespace: newNs,
      });
    } catch (e) {
      void alertDialog(`Move Class 失敗：${msg(e)}`);
      return;
    }
    await this.editor.applyWorkspaceEdit(result.changes);
    await this.editor.saveAll();

    if (result.newPath && result.newPath !== path) {
      const dir = result.newPath.slice(0, result.newPath.lastIndexOf("/"));
      try {
        await invoke("ensure_dir", { path: dir });
        await invoke("rename_path", { from: path, to: result.newPath });
      } catch (e) {
        void alertDialog(`namespace 已更新，但搬檔失敗：${msg(e)}`);
        return;
      }
      this.editor.closeWhere((p) => p === path);
      await this.editor.open(result.newPath);
      await this.onFileMoved?.(path, result.newPath);
    }
  }

  /** 檔案樹拖曳搬移：PHP 類別檔走 PSR-4（由 composer.json 推導目標 namespace，
   *  連同全專案引用更新），推不出 namespace 或非類別檔則純搬移。 */
  async moveToDir(path: string, targetDir: string): Promise<void> {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const to = `${targetDir}/${name}`;
    if (to === path) return;
    const entries = await invoke<{ name: string }[]>("list_dir", { path: targetDir }).catch(() => []);
    if (entries.some((e) => e.name === name)) {
      toastError(`目標已有同名檔案：${name}`);
      return;
    }
    if (path.endsWith(".php") && this.lsp.ready) {
      const ns = await this.namespaceForDir(targetDir);
      if (ns) {
        await this.editor.saveAll();
        let result: MoveClassResult | null = null;
        try {
          result = await this.lsp.request<MoveClassResult>("phpls/moveClass", {
            uri: pathToUri(path),
            newNamespace: ns,
          });
        } catch {
          result = null; // 無類別宣告等：退回純搬移
        }
        if (result) {
          await this.editor.applyWorkspaceEdit(result.changes);
          await this.editor.saveAll();
          const newPath = result.newPath && result.newPath !== path ? result.newPath : to;
          try {
            await invoke("ensure_dir", { path: newPath.slice(0, newPath.lastIndexOf("/")) });
            await invoke("rename_path", { from: path, to: newPath });
          } catch (e) {
            void alertDialog(`namespace 已更新，但搬檔失敗：${msg(e)}`);
            return;
          }
          this.editor.closeWhere((p) => p === path);
          await this.onFileMoved?.(path, newPath);
          return;
        }
      }
    }
    try {
      await invoke("rename_path", { from: path, to });
    } catch (e) {
      toastError(`搬移失敗：${msg(e)}`);
      return;
    }
    this.editor.closeWhere((p) => p === path);
    await this.onFileMoved?.(path, to);
  }

  /** 由 composer.json 的 PSR-4 對照推導目錄對應的 namespace；推不出回 null。
   *  （拖曳搬移與「新增 PHP 類別」對話框共用。） */
  async namespaceForDir(dir: string): Promise<string | null> {
    const root = this.editor.projectRoot;
    if (!root || (dir !== root && !dir.startsWith(`${root}/`))) return null;
    let composer: {
      autoload?: { "psr-4"?: Record<string, string | string[]> };
      "autoload-dev"?: { "psr-4"?: Record<string, string | string[]> };
    };
    try {
      composer = JSON.parse(await invoke<string>("read_file", { path: `${root}/composer.json` }));
    } catch {
      return null;
    }
    const maps = {
      ...(composer.autoload?.["psr-4"] ?? {}),
      ...(composer["autoload-dev"]?.["psr-4"] ?? {}),
    };
    const rel = dir === root ? "" : dir.slice(root.length + 1);
    let best: { prefix: string; src: string } | null = null;
    for (const [prefix, dirs] of Object.entries(maps)) {
      for (const d of Array.isArray(dirs) ? dirs : [dirs]) {
        const src = String(d).replace(/\/+$/, "");
        if (rel === src || rel.startsWith(`${src}/`)) {
          if (!best || src.length > best.src.length) best = { prefix, src };
        }
      }
    }
    if (!best) return null;
    const rest = rel === best.src ? "" : rel.slice(best.src.length + 1);
    return best.prefix.replace(/\\+$/, "") + (rest ? `\\${rest.split("/").join("\\")}` : "");
  }

  // ── Change Signature ──────────────────────────────
  async changeSignature(): Promise<void> {
    const path = this.editor.activePath;
    const view = this.editor.activeView;
    if (!path?.endsWith(".php") || !view || !this.lsp.ready) return;
    const head = view.state.selection.main.head;
    const line = view.state.doc.lineAt(head);
    const position = { line: line.number - 1, character: head - line.from };
    const uri = pathToUri(path);

    let prep: PrepareChangeSig;
    try {
      prep = await this.lsp.request<PrepareChangeSig>("phpls/prepareChangeSignature", {
        uri,
        position,
      });
    } catch (e) {
      void alertDialog(`Change Signature：${msg(e)}`);
      return;
    }
    const rows = await changeSigDialog(prep.name, prep.params);
    if (!rows) return;

    try {
      const result = await this.lsp.request<{ changes: WorkspaceChanges }>(
        "phpls/changeSignature",
        { uri, position, params: rows },
      );
      await this.editor.applyWorkspaceEdit(result.changes);
    } catch (e) {
      void alertDialog(`Change Signature 失敗：${msg(e)}`);
    }
  }

  // ── Safe Delete ───────────────────────────────────
  /** 回傳是否真的刪了（呼叫端負責關分頁與刷新檔案樹）。 */
  async safeDelete(path: string): Promise<boolean> {
    if (!this.lsp.ready) {
      void alertDialog("LSP 尚未就緒，無法檢查引用");
      return false;
    }
    let res: SafeDeleteResult;
    try {
      res = await this.lsp.request<SafeDeleteResult>("phpls/safeDeleteCheck", {
        uri: pathToUri(path),
      });
    } catch (e) {
      void alertDialog(`Safe Delete 檢查失敗：${msg(e)}`);
      return false;
    }
    const name = path.split("/").pop();
    if (res.refs.length > 0) {
      const go = await confirmDialog(
        `${name} 仍有 ${res.refs.length} 處引用，確定刪除？`,
        { ok: "仍要刪除", cancel: "檢視引用" },
      );
      if (!go) {
        this.onShowUsages?.(res.names.join(", "), res.refs);
        return false;
      }
    } else if (!(await confirmDialog(`${name} 沒有其他引用，確定刪除？`, { ok: "刪除" }))) {
      return false;
    }
    try {
      await invoke("delete_path", { path });
    } catch (e) {
      void alertDialog(`刪除失敗：${msg(e)}`);
      return false;
    }
    return true;
  }

  // ── Introduce Variable / Field / Constant ─────────
  /** 把游標選取的運算式抽成變數/欄位/常數（走 phpls/introduce）。 */
  async introduce(kind: "variable" | "field" | "constant"): Promise<void> {
    const path = this.editor.activePath;
    const view = this.editor.activeView;
    if (!path?.endsWith(".php") || !view || !this.lsp.ready) return;
    const sel = view.state.selection.main;
    if (sel.empty) {
      void alertDialog("請先選取一段運算式");
      return;
    }
    const toPos = (offset: number) => {
      const line = view.state.doc.lineAt(offset);
      return { line: line.number - 1, character: offset - line.from };
    };
    const label = kind === "variable" ? "變數 $" : kind === "field" ? "欄位 $this->" : "常數（大寫）";
    const name = await promptCenter(`Introduce ${kind}：名稱（${label}）`, "");
    if (!name) return;
    try {
      const result = await this.lsp.request<{ changes: WorkspaceChanges }>("phpls/introduce", {
        uri: pathToUri(path),
        start: toPos(sel.from),
        end: toPos(sel.to),
        kind,
        name,
      });
      await this.editor.applyWorkspaceEdit(result.changes);
    } catch (e) {
      void alertDialog(`Introduce 失敗：${msg(e)}`);
    }
  }
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** 畫面中央的單行輸入（Move Class 的 namespace 用）。 */
function promptCenter(placeholder: string, initial: string): Promise<string | null> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.className = "rename-input rename-input-center";
    input.placeholder = placeholder;
    input.value = initial;
    let done = false;
    const finish = (value: string | null) => {
      if (done) return;
      done = true;
      input.remove();
      resolve(value);
    };
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter") finish(input.value.trim() || null);
      else if (e.key === "Escape") finish(null);
      e.stopPropagation();
    });
    input.addEventListener("blur", () => finish(null));
    document.body.appendChild(input);
    input.focus();
    input.select();
  });
}

/** Change Signature 對話框：每列一個參數（完整文字），可增刪與上下移。 */
function changeSigDialog(name: string, params: string[]): Promise<ParamRow[] | null> {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.id = "chsig";
    const box = document.createElement("div");
    box.className = "chsig-box";
    const title = document.createElement("div");
    title.className = "git-title";
    title.textContent = `Change Signature：${name}()`;
    const list = document.createElement("div");
    list.className = "chsig-list";
    box.append(title, list);

    let rows: ParamRow[] = params.map((text, i) => ({ text, source: i }));
    const inputs: HTMLInputElement[] = [];

    const render = () => {
      // 先收現有輸入值再重畫
      inputs.forEach((input, i) => {
        if (rows[i]) rows[i].text = input.value;
      });
      inputs.length = 0;
      list.replaceChildren();
      rows.forEach((row, i) => {
        const rowEl = document.createElement("div");
        rowEl.className = "chsig-row";
        const input = document.createElement("input");
        input.value = row.text;
        input.placeholder = "如 int $count = 0";
        input.spellcheck = false;
        inputs.push(input);
        const up = smallBtn("↑", () => {
          if (i === 0) return;
          [rows[i - 1], rows[i]] = [rows[i]!, rows[i - 1]!];
          render();
        });
        const down = smallBtn("↓", () => {
          if (i === rows.length - 1) return;
          [rows[i], rows[i + 1]] = [rows[i + 1]!, rows[i]!];
          render();
        });
        const del = smallBtn("✕", () => {
          rows.splice(i, 1);
          render();
        });
        rowEl.append(input, up, down, del);
        list.append(rowEl);
      });
    };

    const footer = document.createElement("div");
    footer.className = "chsig-footer";
    const add = smallBtn("＋參數", () => {
      inputs.forEach((input, i) => {
        if (rows[i]) rows[i].text = input.value;
      });
      rows.push({ text: "", source: -1 });
      render();
      inputs[inputs.length - 1]?.focus();
    });
    const cancel = smallBtn("取消", () => finish(null));
    const ok = smallBtn("重構", () => {
      inputs.forEach((input, i) => {
        if (rows[i]) rows[i].text = input.value;
      });
      finish(rows.filter((r) => r.text.trim() !== ""));
    });
    ok.classList.add("chsig-ok");
    footer.append(add, cancel, ok);
    box.append(footer);
    overlay.append(box);

    let done = false;
    const finish = (value: ParamRow[] | null) => {
      if (done) return;
      done = true;
      document.removeEventListener("keydown", onKey, true);
      overlay.remove();
      resolve(value);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        finish(null);
      }
    };
    document.addEventListener("keydown", onKey, true);
    overlay.addEventListener("mousedown", (e) => {
      if (e.target === overlay) finish(null);
    });
    render();
    document.body.append(overlay);
    inputs[0]?.focus();
  });
}

function smallBtn(label: string, onClick: () => void): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.textContent = label;
  btn.addEventListener("click", onClick);
  return btn;
}
