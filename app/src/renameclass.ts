// 檔案改名同步類別：Old.php → New.php 時，把檔內宣告的類別 Old
// 連同全專案引用一併改名（走 LSP textDocument/rename）。
import { invoke } from "@tauri-apps/api/core";

import type { Editor } from "./editor";
import { LspClient, pathToUri } from "./lsp/client";
import type { WorkspaceChanges } from "./lsp/cm";

const IDENT = /^[A-Za-z_][A-Za-z0-9_]*$/;

function baseName(path: string): string | null {
  const name = path.slice(path.lastIndexOf("/") + 1);
  return name.endsWith(".php") ? name.slice(0, -4) : null;
}

/** 在改名檔案前呼叫；找不到同名類別或名稱不合法時安靜跳過。 */
export async function syncClassOnFileRename(
  lsp: LspClient,
  editor: Editor,
  from: string,
  to: string,
): Promise<void> {
  const oldName = baseName(from);
  const newName = baseName(to);
  if (!oldName || !newName || oldName === newName) return;
  if (!IDENT.test(oldName) || !IDENT.test(newName)) return;

  // 先存檔讓磁碟與 LSP overlay 一致，改完再存讓被關閉的分頁不掉編輯
  await editor.saveAll();
  const text = await invoke<string>("read_file", { path: from });
  const decl = new RegExp(`\\b(?:class|interface|trait|enum)\\s+(${oldName})\\b`).exec(text);
  if (!decl) return;
  const idx = decl.index + decl[0].length - oldName.length;
  const before = text.slice(0, idx);
  const line = (before.match(/\n/g) ?? []).length;
  const character = idx - (before.lastIndexOf("\n") + 1);

  const edit = await lsp.request<{ changes?: WorkspaceChanges } | null>("textDocument/rename", {
    textDocument: { uri: pathToUri(from) },
    position: { line, character },
    newName,
  });
  if (edit?.changes) {
    await editor.applyWorkspaceEdit(edit.changes);
    await editor.saveAll();
  }
}
