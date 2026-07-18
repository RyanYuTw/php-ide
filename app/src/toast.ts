// Toast 通知：右下角堆疊、自動消失、點擊關閉。
// 給「不在任何面板脈絡裡」的錯誤與提示用（啟動失敗、背景作業結果），
// 面板內的操作結果仍走各面板自己的 status 區。
// 每則同時進通知中心（狀態列鈴鐺），toast 消失後仍可回看。
let container: HTMLElement | null = null;

function ensureContainer(): HTMLElement {
  if (!container) {
    container = document.createElement("div");
    container.id = "toasts";
    document.body.append(container);
  }
  return container;
}

// ── 通知中心 ─────────────────────────────────────
interface NotifEntry {
  message: string;
  kind: "info" | "error";
  time: Date;
}

const LOG_MAX = 100;
const log: NotifEntry[] = [];
let unread = 0;

const bellEl = document.getElementById("status-bell");
const badgeEl = document.getElementById("status-bell-badge");
let panelEl: HTMLElement | null = null;

function renderBadge(): void {
  if (!badgeEl) return;
  badgeEl.textContent = unread > 0 ? String(Math.min(unread, 99)) : "";
}

function ensurePanel(): HTMLElement {
  if (panelEl) return panelEl;
  panelEl = document.createElement("div");
  panelEl.id = "notif-panel";
  const head = document.createElement("div");
  head.className = "notif-head";
  const title = document.createElement("span");
  title.textContent = "通知";
  const clear = document.createElement("button");
  clear.textContent = "清空";
  clear.addEventListener("click", () => {
    log.length = 0;
    renderList();
  });
  head.append(title, clear);
  const list = document.createElement("div");
  list.className = "notif-list";
  panelEl.append(head, list);
  document.body.append(panelEl);
  // 點面板外關閉（capture 才能搶在其他 handler 之前）
  document.addEventListener(
    "mousedown",
    (e) => {
      if (!panelEl?.classList.contains("show")) return;
      const t = e.target as HTMLElement;
      if (!panelEl.contains(t) && !bellEl?.contains(t)) panelEl.classList.remove("show");
    },
    true,
  );
  return panelEl;
}

function renderList(): void {
  const list = ensurePanel().querySelector(".notif-list")!;
  list.replaceChildren();
  if (log.length === 0) {
    const empty = document.createElement("div");
    empty.className = "notif-empty";
    empty.textContent = "沒有通知";
    list.append(empty);
    return;
  }
  // 新的在上面
  for (const entry of [...log].reverse()) {
    const row = document.createElement("div");
    row.className = `notif-row notif-${entry.kind}`;
    const time = document.createElement("span");
    time.className = "notif-time";
    const hh = String(entry.time.getHours()).padStart(2, "0");
    const mm = String(entry.time.getMinutes()).padStart(2, "0");
    time.textContent = `${hh}:${mm}`;
    const msg = document.createElement("span");
    msg.className = "notif-msg";
    msg.textContent = entry.message;
    row.append(time, msg);
    list.append(row);
  }
}

bellEl?.addEventListener("click", () => {
  const panel = ensurePanel();
  const showing = panel.classList.toggle("show");
  if (showing) {
    unread = 0;
    renderBadge();
    renderList();
  }
});

function show(message: string, kind: "info" | "error", ms: number): void {
  log.push({ message, kind, time: new Date() });
  if (log.length > LOG_MAX) log.splice(0, log.length - LOG_MAX);
  if (panelEl?.classList.contains("show")) renderList();
  else {
    unread++;
    renderBadge();
  }

  const el = document.createElement("div");
  el.className = `toast toast-${kind}`;
  el.textContent = message;
  el.title = "點擊關閉";
  const dismiss = () => {
    el.classList.add("out");
    window.setTimeout(() => el.remove(), 200);
  };
  el.addEventListener("click", dismiss);
  ensureContainer().append(el);
  window.setTimeout(dismiss, ms);
}

export function toastInfo(message: string): void {
  show(message, "info", 3500);
}

export function toastError(message: string): void {
  show(message, "error", 8000);
}
