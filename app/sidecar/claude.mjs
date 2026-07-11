// Claude sidecar：Tauri 沒有 Node runtime，Agent SDK 在此子行程執行。
// 與 IDE 的協定為 stdin/stdout JSON lines：
//   收 {type:"user", text} / {type:"interrupt"} / {type:"permission", id, allow}
//   發 {type:"sdk", message} / {type:"permission-request", id, toolName, input} / {type:"fatal", error}
import { createInterface } from "node:readline";

import { query } from "@anthropic-ai/claude-agent-sdk";

const cwd = process.argv[2];
if (!cwd) {
  process.stderr.write("用法：node claude.mjs <專案路徑> [resume-session-id]\n");
  process.exit(2);
}
const resume = process.argv[3] || undefined;

const out = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

// ── 使用者輸入佇列（streaming input mode，query 跨回合存活）──
const queue = [];
let wake = null;
async function* userMessages() {
  for (;;) {
    if (queue.length === 0) {
      await new Promise((resolve) => (wake = resolve));
      wake = null;
    }
    while (queue.length > 0) {
      yield {
        type: "user",
        message: { role: "user", content: [{ type: "text", text: queue.shift() }] },
        parent_tool_use_id: null,
      };
    }
  }
}

// ── 權限審批：轉發 UI，等使用者按「允許/拒絕」──
const pendingPermissions = new Map();
let permissionSeq = 0;

function canUseTool(toolName, input, { signal }) {
  return new Promise((resolve) => {
    const id = String(++permissionSeq);
    pendingPermissions.set(id, { resolve, input });
    out({ type: "permission-request", id, toolName, input });
    signal.addEventListener("abort", () => {
      if (pendingPermissions.delete(id)) {
        resolve({ behavior: "deny", message: "已中斷" });
        out({ type: "permission-cancel", id });
      }
    });
  });
}

const mcpServers = {};
if (process.env.PHPLS_BIN) {
  mcpServers.phpls = { type: "stdio", command: process.env.PHPLS_BIN, args: ["mcp", cwd] };
}

const q = query({
  prompt: userMessages(),
  options: {
    cwd,
    systemPrompt: { type: "preset", preset: "claude_code" },
    // 只載專案層設定；不拖使用者全域的 plugin/MCP 生態進 IDE
    settingSources: ["project"],
    ...(resume ? { resume } : {}),
    ...(process.env.CLAUDE_MODEL ? { model: process.env.CLAUDE_MODEL } : {}),
    permissionMode: "default",
    includePartialMessages: true,
    mcpServers,
    canUseTool,
  },
});

(async () => {
  try {
    for await (const message of q) {
      out({ type: "sdk", message });
    }
    process.exit(0);
  } catch (e) {
    out({ type: "fatal", error: String(e?.stack ?? e) });
    process.exit(1);
  }
})();

createInterface({ input: process.stdin }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return;
  }
  if (msg.type === "user" && typeof msg.text === "string") {
    queue.push(msg.text);
    wake?.();
  } else if (msg.type === "interrupt") {
    q.interrupt().catch(() => {});
  } else if (msg.type === "set-model") {
    q.setModel(msg.model || undefined).catch((e) => out({ type: "error", error: String(e) }));
  } else if (msg.type === "set-permission-mode") {
    q.setPermissionMode(msg.mode).catch((e) => out({ type: "error", error: String(e) }));
  } else if (msg.type === "permission") {
    const pending = pendingPermissions.get(msg.id);
    if (pending) {
      pendingPermissions.delete(msg.id);
      pending.resolve(
        msg.allow
          ? { behavior: "allow", updatedInput: pending.input }
          : { behavior: "deny", message: "使用者拒絕" }
      );
    }
  }
});
process.stdin.on("end", () => process.exit(0));
