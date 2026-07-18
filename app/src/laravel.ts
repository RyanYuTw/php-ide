// Laravel 支援：view()/route()/config()/env() 與 Blade @extends/@include
// 的字串補全與跳轉。索引來自 Rust laravel_scan，前端快取 15 秒。
import type { CompletionContext, CompletionResult } from "@codemirror/autocomplete";
import type { EditorView } from "@codemirror/view";
import { invoke } from "@tauri-apps/api/core";

import type { OpenTarget } from "./lsp/cm";

interface Item {
  name: string;
  path: string; // 專案相對路徑
  line: number; // 0-based
}

interface LaravelIndex {
  views: Item[];
  routes: Item[];
  configs: Item[];
  envs: Item[];
}

let root = "";
let cache: LaravelIndex | null = null;
let cacheAt = 0;

export function setLaravelRoot(r: string): void {
  root = r;
  cache = null;
  cacheAt = 0;
}

async function index(): Promise<LaravelIndex | null> {
  if (!root) return null;
  if (cache && Date.now() - cacheAt < 15_000) return cache;
  try {
    cache = await invoke<LaravelIndex>("laravel_scan", { root });
    cacheAt = Date.now();
  } catch {
    cache = null;
  }
  return cache;
}

/** 呼叫端字面（view/route/…、Blade 指令）對應到索引分類。 */
function kindOf(fn: string): keyof LaravelIndex | null {
  switch (fn) {
    case "view":
    case "extends":
    case "include":
    case "includeIf":
    case "each":
      return "views";
    case "route":
      return "routes";
    case "config":
      return "configs";
    case "env":
      return "envs";
    default:
      return null;
  }
}

// view('partial…   或   @include('partial…（游標在字串中）
const PREFIX_RE = /(?:\b(view|route|config|env)\s*\(|@(extends|include|includeIf|each)\s*\()\s*['"]([\w.\-/]*)$/;

export async function laravelCompletionSource(ctx: CompletionContext): Promise<CompletionResult | null> {
  const line = ctx.state.doc.lineAt(ctx.pos);
  const before = line.text.slice(0, ctx.pos - line.from);
  const m = before.match(PREFIX_RE);
  if (!m) return null;
  const kind = kindOf(m[1] ?? m[2] ?? "");
  if (!kind) return null;
  const list = (await index())?.[kind] ?? [];
  if (list.length === 0) return null;
  const partial = m[3] ?? "";
  return {
    from: ctx.pos - partial.length,
    options: list.map((i) => ({ label: i.name, type: "text", detail: i.path })),
    validFor: /^[\w.\-/]*$/,
  };
}

// 整行掃描版：找游標落在哪個 call('…') 的字串內
const CALL_RE = /(?:\b(view|route|config|env)\s*\(|@(extends|include|includeIf|each)\s*\()\s*(['"])([\w.\-/]+)\3/g;

/** F12 / Cmd+Click 跳轉：游標在 Laravel 字串上就回目標檔案，否則 null 交給 LSP。 */
export async function laravelResolve(view: EditorView, offset: number): Promise<OpenTarget | null> {
  if (!root) return null;
  const line = view.state.doc.lineAt(offset);
  const col = offset - line.from;
  CALL_RE.lastIndex = 0;
  for (let m = CALL_RE.exec(line.text); m; m = CALL_RE.exec(line.text)) {
    const name = m[4]!;
    const nameStart = m.index + m[0].length - 1 - name.length; // 收尾引號前就是字串
    if (col < nameStart || col > nameStart + name.length) continue;
    const kind = kindOf(m[1] ?? m[2] ?? "");
    if (!kind) return null;
    const hit = (await index())?.[kind]?.find((i) => i.name === name);
    if (!hit) return null;
    return { path: `${root}/${hit.path}`, line: hit.line, character: 0 };
  }
  return null;
}
