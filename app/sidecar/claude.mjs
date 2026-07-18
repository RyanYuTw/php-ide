// Claude sidecar：Tauri 沒有 Node runtime，Agent SDK 在此子行程執行。
// 與 IDE 的協定為 stdin/stdout JSON lines：
//   收 {type:"user", text} / {type:"interrupt"} / {type:"permission", id, allow}
//     / {type:"complete", id, path, prefix, suffix, model} / {type:"complete-cancel", id}
//   發 {type:"sdk", message} / {type:"permission-request", id, toolName, input} / {type:"fatal", error}
//     / {type:"complete-result", id, text} / {type:"complete-error", id, error}
import { createInterface } from "node:readline";

import { query } from "@anthropic-ai/claude-agent-sdk";
import Anthropic from "@anthropic-ai/sdk";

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

// ── 權限審批：轉發 UI，等使用者按「允許/拒絕/一律允許」──
const pendingPermissions = new Map();
const alwaysAllowTools = new Set(); // 「一律允許」的工具（本 session 行程內有效）
let permissionSeq = 0;

function canUseTool(toolName, input, { signal }) {
  if (alwaysAllowTools.has(toolName)) {
    return Promise.resolve({ behavior: "allow", updatedInput: input });
  }
  return new Promise((resolve) => {
    const id = String(++permissionSeq);
    pendingPermissions.set(id, { resolve, input, toolName });
    out({ type: "permission-request", id, toolName, input });
    signal.addEventListener("abort", () => {
      if (pendingPermissions.delete(id)) {
        resolve({ behavior: "deny", message: "已中斷" });
        out({ type: "permission-cancel", id });
      }
    });
  });
}

// ── AI inline 補全：單發請求（不走 Agent SDK 的 agent loop，延遲與成本
// 都遠低於完整 agent turn）。依模型字首路由供應商：
//   claude-* → Anthropic Messages API（ANTHROPIC_API_KEY 或 ant auth login）
//   gpt-*    → OpenAI Chat Completions（OPENAI_API_KEY）
//   gemini-* → Google Gemini generateContent（GEMINI_API_KEY / GOOGLE_API_KEY）
let anthropicClient = null;
const inflightCompletions = new Map(); // id -> AbortController

const COMPLETE_SYSTEM =
  "You are an inline code completion engine inside an IDE. " +
  "The user message contains a source file with a <CURSOR> marker. " +
  "Output ONLY the text to insert at <CURSOR> — no markdown fences, no explanations, " +
  "no repetition of code that already appears before or after the cursor. " +
  "Match the surrounding indentation. Prefer short completions that finish the " +
  "current statement or block. If nothing sensible can be completed, output nothing.";

const completePrompt = (msg) => `File: ${msg.path}\n\n${msg.prefix}<CURSOR>${msg.suffix}`;

async function completeAnthropic(model, msg, signal) {
  anthropicClient ??= new Anthropic();
  const res = await anthropicClient.messages.create(
    {
      model,
      max_tokens: 300,
      system: COMPLETE_SYSTEM,
      messages: [{ role: "user", content: completePrompt(msg) }],
    },
    { signal },
  );
  if (res.stop_reason === "refusal") return "";
  return res.content.filter((b) => b.type === "text").map((b) => b.text).join("");
}

async function completeOpenAI(model, msg, signal) {
  const key = process.env.OPENAI_API_KEY;
  if (!key) throw new Error("未設定 OPENAI_API_KEY（設在 shell 環境後重開 app）");
  const body = {
    model,
    max_completion_tokens: 300,
    messages: [
      { role: "system", content: COMPLETE_SYSTEM },
      { role: "user", content: completePrompt(msg) },
    ],
  };
  // gpt-5 系列是 reasoning model：關到最低降延遲（gpt-4.1 等不吃此參數，不能亂送）
  if (/^gpt-5/.test(model)) body.reasoning_effort = "minimal";
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw new Error(`OpenAI HTTP ${res.status}：${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content ?? "";
}

async function completeGemini(model, msg, signal) {
  const key = process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY;
  if (!key) throw new Error("未設定 GEMINI_API_KEY（設在 shell 環境後重開 app）");
  const generationConfig = { maxOutputTokens: 300 };
  // flash 系列可整個關掉 thinking 降延遲；pro 不允許 0，不送
  if (model.includes("flash")) generationConfig.thinkingConfig = { thinkingBudget: 0 };
  const res = await fetch(
    `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`,
    {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: COMPLETE_SYSTEM }] },
        contents: [{ role: "user", parts: [{ text: completePrompt(msg) }] }],
        generationConfig,
      }),
      signal,
    },
  );
  if (!res.ok) throw new Error(`Gemini HTTP ${res.status}：${(await res.text()).slice(0, 200)}`);
  const data = await res.json();
  return data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("") ?? "";
}

async function handleComplete(msg) {
  const controller = new AbortController();
  inflightCompletions.set(msg.id, controller);
  try {
    const model = msg.model || "claude-opus-4-8";
    const run = model.startsWith("gpt-")
      ? completeOpenAI
      : model.startsWith("gemini-")
        ? completeGemini
        : completeAnthropic;
    const text = await run(model, msg, controller.signal);
    out({ type: "complete-result", id: msg.id, text });
  } catch (e) {
    if (!controller.signal.aborted) {
      out({ type: "complete-error", id: msg.id, error: String(e?.message ?? e) });
    }
  } finally {
    inflightCompletions.delete(msg.id);
  }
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
  } else if (msg.type === "complete") {
    void handleComplete(msg);
  } else if (msg.type === "complete-cancel") {
    inflightCompletions.get(msg.id)?.abort();
  } else if (msg.type === "permission") {
    const pending = pendingPermissions.get(msg.id);
    if (pending) {
      pendingPermissions.delete(msg.id);
      if (msg.allow && msg.always && pending.toolName) alwaysAllowTools.add(pending.toolName);
      pending.resolve(
        msg.allow
          ? { behavior: "allow", updatedInput: pending.input }
          : { behavior: "deny", message: "使用者拒絕" }
      );
    }
  }
});
process.stdin.on("end", () => process.exit(0));
