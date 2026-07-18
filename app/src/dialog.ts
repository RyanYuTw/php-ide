// 自訂對話框：取代原生 alert/confirm/prompt（原生樣式與 IDE 不符，
// 且會凍住整個 WebView）。Promise API，Enter 確認、Esc 取消。
interface ConfirmOpts {
  ok?: string;
  cancel?: string;
}

interface PromptOpts {
  placeholder?: string;
}

/** 蓋一層 overlay 放對話框，回傳收尾函式；期間按鍵不外漏給編輯器快捷鍵。 */
function openDialog(build: (box: HTMLElement, finish: () => void) => void): void {
  const overlay = document.createElement("div");
  overlay.className = "dialog-overlay";
  const box = document.createElement("div");
  box.className = "dialog-box";
  overlay.append(box);

  const finish = () => {
    document.removeEventListener("keydown", trap, true);
    overlay.remove();
  };
  // 對話框開啟期間攔住所有 keydown，避免觸發全域快捷鍵（各對話框自己處理 Enter/Esc）
  const trap = (e: KeyboardEvent) => {
    if (!overlay.contains(e.target as Node)) e.stopPropagation();
  };
  document.addEventListener("keydown", trap, true);
  build(box, finish);
  document.body.append(overlay);
}

function messageEl(message: string): HTMLElement {
  const msg = document.createElement("div");
  msg.className = "dialog-msg";
  msg.textContent = message;
  return msg;
}

function button(label: string, primary: boolean, onClick: () => void): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.className = primary ? "dialog-btn dialog-btn-primary" : "dialog-btn";
  btn.textContent = label;
  btn.addEventListener("click", onClick);
  return btn;
}

export function alertDialog(message: string): Promise<void> {
  return new Promise((resolve) => {
    openDialog((box, finish) => {
      const done = () => (finish(), resolve());
      const ok = button("確定", true, done);
      const row = document.createElement("div");
      row.className = "dialog-buttons";
      row.append(ok);
      box.append(messageEl(message), row);
      box.addEventListener("keydown", (e) => {
        if (e.key === "Enter" || e.key === "Escape") (e.preventDefault(), done());
      });
      setTimeout(() => ok.focus());
    });
  });
}

export function confirmDialog(message: string, opts: ConfirmOpts = {}): Promise<boolean> {
  return new Promise((resolve) => {
    openDialog((box, finish) => {
      const done = (val: boolean) => (finish(), resolve(val));
      const cancel = button(opts.cancel ?? "取消", false, () => done(false));
      const ok = button(opts.ok ?? "確定", true, () => done(true));
      const row = document.createElement("div");
      row.className = "dialog-buttons";
      row.append(cancel, ok);
      box.append(messageEl(message), row);
      box.addEventListener("keydown", (e) => {
        // Enter 落在按鈕上時交給按鈕自己的 click（Tab 到「取消」按 Enter 才不會誤觸確定）
        if (e.key === "Enter" && (e.target as HTMLElement).tagName !== "BUTTON") {
          (e.preventDefault(), done(true));
        } else if (e.key === "Escape") (e.preventDefault(), done(false));
      });
      setTimeout(() => ok.focus());
    });
  });
}

/** 單行輸入；確認回傳 trim 後字串（可為空字串），取消回 null。 */
export function promptDialog(
  title: string,
  initial = "",
  opts: PromptOpts = {},
): Promise<string | null> {
  return new Promise((resolve) => {
    openDialog((box, finish) => {
      const done = (val: string | null) => (finish(), resolve(val));
      const input = document.createElement("input");
      input.className = "dialog-input";
      input.value = initial;
      input.placeholder = opts.placeholder ?? "";
      input.spellcheck = false;
      const cancel = button("取消", false, () => done(null));
      const ok = button("確定", true, () => done(input.value.trim()));
      const row = document.createElement("div");
      row.className = "dialog-buttons";
      row.append(cancel, ok);
      box.append(messageEl(title), input, row);
      box.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && (e.target as HTMLElement).tagName !== "BUTTON") {
          (e.preventDefault(), done(input.value.trim()));
        } else if (e.key === "Escape") (e.preventDefault(), done(null));
      });
      setTimeout(() => (input.focus(), input.select()));
    });
  });
}
