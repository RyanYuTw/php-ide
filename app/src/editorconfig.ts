// EditorConfig 支援（子集）：讀專案根目錄 .editorconfig，開分頁時套縮排、
// 存檔時套 trim_trailing_whitespace / insert_final_newline。
// 只讀根目錄一份（不往上層找、不處理巢狀覆蓋），涵蓋團隊協作的大宗場景。
import { invoke } from "@tauri-apps/api/core";

export interface EcProps {
  indentStyle?: "space" | "tab";
  indentSize?: number;
  trimTrailingWhitespace?: boolean;
  insertFinalNewline?: boolean;
}

interface EcSection {
  regex: RegExp;
  props: EcProps;
}

let sections: EcSection[] = [];
let ecRoot = "";

/** glob → RegExp：支援 `*`（不跨 /）、`**`、`?`、`{a,b}`、`[abc]`。 */
function globToRegex(glob: string): RegExp | null {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") {
      if (glob[i + 1] === "*") {
        re += ".*";
        i++;
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else if (c === "{") {
      const end = glob.indexOf("}", i);
      if (end === -1) return null;
      const alts = glob
        .slice(i + 1, end)
        .split(",")
        .map((a) => a.replace(/[.+^${}()|[\]\\]/g, "\\$&"));
      re += `(${alts.join("|")})`;
      i = end;
    } else if (c === "[") {
      const end = glob.indexOf("]", i);
      if (end === -1) return null;
      re += glob.slice(i, end + 1);
      i = end;
    } else {
      re += c.replace(/[.+^${}()|\\]/g, "\\$&");
    }
  }
  // EditorConfig 慣例：不含 / 的 pattern 匹配任意目錄下的檔名
  return new RegExp(glob.includes("/") ? `^${re}$` : `(^|/)${re}$`);
}

function parseEditorConfig(text: string): EcSection[] {
  const result: EcSection[] = [];
  let current: EcSection | null = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#") || line.startsWith(";")) continue;
    const sec = /^\[(.+)\]$/.exec(line);
    if (sec) {
      const regex = globToRegex(sec[1]);
      current = regex ? { regex, props: {} } : null;
      if (current) result.push(current);
      continue;
    }
    if (!current) continue; // root=true 等 preamble
    const kv = /^([\w-]+)\s*=\s*(.+)$/.exec(line);
    if (!kv) continue;
    const key = kv[1].toLowerCase();
    const value = kv[2].trim().toLowerCase();
    if (key === "indent_style" && (value === "space" || value === "tab")) {
      current.props.indentStyle = value;
    } else if ((key === "indent_size" || key === "tab_width") && /^\d+$/.test(value)) {
      // indent_size 優先；tab_width 只在沒有 indent_size 時補位
      if (key === "indent_size" || current.props.indentSize === undefined) {
        current.props.indentSize = Number(value);
      }
    } else if (key === "trim_trailing_whitespace") {
      current.props.trimTrailingWhitespace = value === "true";
    } else if (key === "insert_final_newline") {
      current.props.insertFinalNewline = value === "true";
    }
  }
  return result;
}

/** openFolder 時呼叫；沒有 .editorconfig 就清空（一切回歸 IDE 設定）。 */
export async function loadEditorConfig(root: string): Promise<void> {
  ecRoot = root;
  sections = [];
  try {
    const text = await invoke<string>("read_file", { path: `${root}/.editorconfig` });
    sections = parseEditorConfig(text);
  } catch {
    /* 專案沒有 .editorconfig */
  }
}

/** 依相對路徑合併所有命中 section（後面的覆蓋前面的，同 EditorConfig 規範）。 */
export function editorConfigFor(path: string): EcProps {
  if (sections.length === 0) return {};
  const rel = ecRoot && path.startsWith(`${ecRoot}/`) ? path.slice(ecRoot.length + 1) : path;
  const merged: EcProps = {};
  for (const s of sections) {
    if (s.regex.test(rel)) Object.assign(merged, s.props);
  }
  return merged;
}
