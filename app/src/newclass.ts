// 檔案樹「新增 PHP 類別…」：依 composer.json PSR-4 預填 namespace（可改），
// class / interface / trait / enum 模板，建檔後開啟。
import { invoke } from "@tauri-apps/api/core";

import { toastError } from "./toast";

const KINDS = ["class", "interface", "trait", "enum"] as const;

export function openNewClassDialog(
  dir: string,
  ns: string | null,
  onCreated: (path: string) => void,
): void {
  const overlay = document.createElement("div");
  overlay.className = "dialog-overlay";
  const box = document.createElement("div");
  box.className = "dialog-box";

  const msg = document.createElement("div");
  msg.className = "dialog-msg";
  msg.textContent = "新增 PHP 類別";
  const name = document.createElement("input");
  name.className = "dialog-input";
  name.placeholder = "名稱（如 UserService）";
  name.spellcheck = false;
  const kind = document.createElement("select");
  kind.className = "dialog-input";
  for (const k of KINDS) {
    const opt = document.createElement("option");
    opt.value = k;
    opt.textContent = k.charAt(0).toUpperCase() + k.slice(1);
    kind.append(opt);
  }
  const nsInput = document.createElement("input");
  nsInput.className = "dialog-input";
  nsInput.placeholder = "namespace（留空則不加）";
  nsInput.spellcheck = false;
  nsInput.value = ns ?? "";

  const row = document.createElement("div");
  row.className = "dialog-buttons";
  const cancel = document.createElement("button");
  cancel.className = "dialog-btn";
  cancel.textContent = "取消";
  const ok = document.createElement("button");
  ok.className = "dialog-btn dialog-btn-primary";
  ok.textContent = "建立";
  row.append(cancel, ok);
  box.append(msg, name, kind, nsInput, row);
  overlay.append(box);

  const finish = () => {
    document.removeEventListener("keydown", trap, true);
    overlay.remove();
  };
  // 對話框開啟期間攔住外部 keydown（比照 dialog.ts）
  const trap = (e: KeyboardEvent) => {
    if (!overlay.contains(e.target as Node)) e.stopPropagation();
  };
  document.addEventListener("keydown", trap, true);

  const create = async () => {
    const clsName = name.value.trim();
    if (!/^[A-Za-z_]\w*$/.test(clsName)) {
      toastError(`類別名稱不合法：「${clsName}」`);
      return;
    }
    const path = `${dir}/${clsName}.php`;
    const entries = await invoke<{ name: string }[]>("list_dir", { path: dir }).catch(() => []);
    if (entries.some((e) => e.name === `${clsName}.php`)) {
      toastError(`檔案已存在：${clsName}.php`);
      return;
    }
    const nsVal = nsInput.value.trim().replace(/^\\+|\\+$/g, "");
    const nsLine = nsVal ? `namespace ${nsVal};\n\n` : "";
    const content = `<?php\n\n${nsLine}${kind.value} ${clsName}\n{\n}\n`;
    try {
      await invoke("write_file", { path, content });
    } catch (e) {
      toastError(`建立失敗：${e}`);
      return;
    }
    finish();
    onCreated(path);
  };

  cancel.addEventListener("click", finish);
  ok.addEventListener("click", () => void create());
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) finish();
  });
  box.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && (e.target as HTMLElement).tagName !== "BUTTON") {
      e.preventDefault();
      void create();
    } else if (e.key === "Escape") {
      e.preventDefault();
      finish();
    }
  });
  document.body.append(overlay);
  setTimeout(() => name.focus());
}
