// Docblock 自動生成：行內容是 `/**` 時按 Enter，
// 解析下一個宣告（函式 → @param/@return、屬性 → @var）展開骨架。
import { Prec } from "@codemirror/state";
import { keymap } from "@codemirror/view";

export interface SignatureInfo {
  params: { type: string; name: string }[];
  ret: string | null;
}

/** 從宣告原始碼抽函式參數與回傳型別；不是函式回 null。 */
export function parseSignature(src: string): SignatureInfo | null {
  const m = src.match(/function\s+&?\w+\s*\(([^)]*)\)\s*(?::\s*(\??[\w|\\]+))?/);
  if (!m) return null;
  const params: SignatureInfo["params"] = [];
  const re = /(?:(\??[\w|\\]+(?:\[\])?)\s+)?(?:\.\.\.\s*)?&?\$(\w+)/g;
  for (let p = re.exec(m[1]!); p; p = re.exec(m[1]!)) {
    params.push({ type: p[1] ?? "mixed", name: p[2]! });
  }
  return { params, ret: m[2]?.trim() ?? null };
}

/** 屬性宣告的型別（`private ?int $x`）；不是屬性回 null。 */
export function parsePropertyType(src: string): string | null {
  const m = src.match(/(?:public|protected|private)(?:\s+(?:static|readonly))*\s+(\??[\w|\\]+)?\s*\$\w+/);
  return m ? (m[1] ?? "mixed") : null;
}

export const docblockKeymap = Prec.high(
  keymap.of([
    {
      key: "Enter",
      run: (view) => {
        const { state } = view;
        const pos = state.selection.main.head;
        const line = state.doc.lineAt(pos);
        if (line.text.trim() !== "/**" || pos !== line.to) return false;
        const indent = line.text.match(/^\s*/)![0];

        // 往下找目標宣告（略過空行）；函式簽名可能折行，接到出現 ) 為止
        let target = "";
        for (let n = line.number + 1; n <= Math.min(line.number + 5, state.doc.lines); n++) {
          const t = state.doc.line(n).text;
          if (t.trim() === "") continue;
          target = t;
          for (let extra = n + 1; !target.includes(")") && extra <= Math.min(n + 4, state.doc.lines); extra++) {
            target += " " + state.doc.line(extra).text;
          }
          break;
        }

        const tags: string[] = [];
        const sig = parseSignature(target);
        if (sig) {
          for (const p of sig.params) tags.push(`@param ${p.type} $${p.name}`);
          if (sig.ret && sig.ret !== "void") tags.push(`@return ${sig.ret}`);
        } else {
          const prop = parsePropertyType(target);
          if (prop) tags.push(`@var ${prop}`);
        }

        const lines = [" * ", ...tags.map((t) => ` * ${t}`), " */"];
        const insert = "\n" + lines.map((l) => indent + l).join("\n");
        view.dispatch({
          changes: { from: pos, insert },
          selection: { anchor: pos + 1 + indent.length + 3 }, // 游標落在第一行 " * " 之後
        });
        return true;
      },
    },
  ])
);
