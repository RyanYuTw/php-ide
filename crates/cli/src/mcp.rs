//! MCP stdio server：把索引曝露給 Claude（Agent SDK 以 stdio MCP server 掛入）。
//!
//! 傳輸為 newline-delimited JSON-RPC 2.0（MCP stdio transport）。
//! 啟動時全量索引，之後以檔案 watcher 保持索引即時。

use std::collections::HashMap;
use std::io::{BufRead, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;

use indexer::Index;
use serde_json::{json, Value};

pub fn run(root: PathBuf) -> anyhow::Result<()> {
    let root = root.canonicalize()?;
    let index = Arc::new(Index::new());
    let stats = index.index_dir(&root);
    eprintln!(
        "phpls mcp：已索引 {} 檔案、{} 符號，耗時 {:.2?}",
        stats.files, stats.symbols, stats.elapsed
    );
    {
        let index = Arc::clone(&index);
        let watch_root = root.clone();
        std::thread::spawn(move || {
            let _ = indexer::watcher::watch(&index, &watch_root, |_, _, _| {});
        });
    }

    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let Ok(msg) = serde_json::from_str::<Value>(&line) else {
            continue;
        };
        if let Some(reply) = handle(&index, &root, &msg) {
            serde_json::to_writer(&mut stdout, &reply)?;
            stdout.write_all(b"\n")?;
            stdout.flush()?;
        }
    }
    Ok(())
}

/// 處理一則 JSON-RPC 訊息；通知（無 id）不回覆。
fn handle(index: &Index, root: &Path, msg: &Value) -> Option<Value> {
    let method = msg.get("method")?.as_str()?;
    let id = msg.get("id");
    if id.is_none() {
        return None; // notifications/initialized 等通知
    }
    let id = id.unwrap().clone();
    let params = msg.get("params").cloned().unwrap_or(Value::Null);

    let result = match method {
        "initialize" => {
            // 回應 client 要求的協定版本（我們不依賴新版特性）
            let version = params
                .get("protocolVersion")
                .and_then(Value::as_str)
                .unwrap_or("2024-11-05");
            json!({
                "protocolVersion": version,
                "capabilities": { "tools": {} },
                "serverInfo": { "name": "phpls", "version": env!("CARGO_PKG_VERSION") }
            })
        }
        "ping" => json!({}),
        "tools/list" => json!({ "tools": tool_definitions() }),
        "tools/call" => match call_tool(index, root, &params) {
            Ok(text) => json!({ "content": [{ "type": "text", "text": text }] }),
            Err(e) => json!({ "content": [{ "type": "text", "text": e }], "isError": true }),
        },
        _ => {
            return Some(json!({
                "jsonrpc": "2.0", "id": id,
                "error": { "code": -32601, "message": format!("未知方法：{method}") }
            }));
        }
    };
    Some(json!({ "jsonrpc": "2.0", "id": id, "result": result }))
}

fn tool_definitions() -> Value {
    json!([
        {
            "name": "search_symbols",
            "description": "以子字串搜尋 PHP 專案符號（class/interface/trait/enum/function/method/const/property）。回傳 種類、FQN 與 檔案:行號。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "符號名稱或 FQN 的子字串，不分大小寫" },
                    "limit": { "type": "integer", "description": "最多回傳筆數，預設 30" }
                },
                "required": ["query"]
            }
        },
        {
            "name": "find_definition",
            "description": "找符號的定義位置。給短名稱（如 getName）或 FQN（如 App\\Models\\User::getName）。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "符號短名稱或 FQN" }
                },
                "required": ["name"]
            }
        },
        {
            "name": "find_references",
            "description": "全專案找符號引用（word-boundary 文字比對）。回傳 檔案:行:列 清單。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "name": { "type": "string", "description": "識別字，例如方法名或類別名" },
                    "limit": { "type": "integer", "description": "最多回傳筆數，預設 100" }
                },
                "required": ["name"]
            }
        },
        {
            "name": "class_info",
            "description": "類別的繼承鏈與全部成員（含繼承而來的）。給 FQN，例如 App\\Models\\User。",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "fqn": { "type": "string", "description": "類別/interface/trait/enum 的 FQN" }
                },
                "required": ["fqn"]
            }
        }
    ])
}

fn call_tool(index: &Index, root: &Path, params: &Value) -> Result<String, String> {
    let name = params
        .get("name")
        .and_then(Value::as_str)
        .ok_or("缺少工具名稱")?;
    let args = params.get("arguments").cloned().unwrap_or(json!({}));
    let str_arg = |key: &str| -> Result<String, String> {
        args.get(key)
            .and_then(Value::as_str)
            .map(str::to_owned)
            .ok_or(format!("缺少參數 {key}"))
    };
    let int_arg = |key: &str, default: usize| -> usize {
        args.get(key).and_then(Value::as_u64).map_or(default, |v| v as usize)
    };

    match name {
        "search_symbols" => {
            let query = str_arg("query")?;
            let limit = int_arg("limit", 30);
            let hits = index.query(&query);
            Ok(format_symbols(root, &hits, limit))
        }
        "find_definition" => {
            let target = str_arg("name")?;
            let mut hits = if target.contains('\\') {
                index.find_by_fqn(&target)
            } else {
                index.find_by_name(&target)
            };
            if hits.is_empty() {
                hits = index.query(&target);
            }
            Ok(format_symbols(root, &hits, 20))
        }
        "find_references" => {
            let word = str_arg("name")?;
            let limit = int_arg("limit", 100);
            let hits = index.find_references(&word, &HashMap::new(), limit);
            if hits.is_empty() {
                return Ok("找不到引用".into());
            }
            Ok(hits
                .iter()
                .map(|(path, line, col)| {
                    format!("{}:{}:{}", rel(root, path), line + 1, col + 1)
                })
                .collect::<Vec<_>>()
                .join("\n"))
        }
        "class_info" => {
            let fqn = str_arg("fqn")?;
            let Some(info) = index.class_info(&fqn) else {
                return Ok(format!("找不到類別 {fqn}"));
            };
            let mut out = format!("類別 {}", info.fqn);
            let ancestors = index.ancestors(&info.fqn);
            if !ancestors.is_empty() {
                out.push_str(&format!("\n繼承鏈：{}", ancestors.join(" → ")));
            }
            out.push_str("\n成員：\n");
            out.push_str(&format_symbols(
                root,
                &index.members_of_inherited(&info.fqn),
                200,
            ));
            Ok(out)
        }
        _ => Err(format!("未知工具：{name}")),
    }
}

fn format_symbols(root: &Path, hits: &[(PathBuf, indexer::Symbol)], limit: usize) -> String {
    if hits.is_empty() {
        return "找不到符號".into();
    }
    let mut lines: Vec<String> = hits
        .iter()
        .take(limit)
        .map(|(path, sym)| {
            format!(
                "{:<9} {}  ({}:{})",
                sym.kind.label(),
                sym.fqn,
                rel(root, path),
                sym.line + 1
            )
        })
        .collect();
    if hits.len() > limit {
        lines.push(format!("…其餘 {} 筆已省略", hits.len() - limit));
    }
    lines.join("\n")
}

fn rel(root: &Path, path: &Path) -> String {
    path.strip_prefix(root).unwrap_or(path).display().to_string()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn setup() -> (Index, PathBuf) {
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../fixtures");
        let root = root.canonicalize().unwrap();
        let index = Index::new();
        index.index_dir(&root);
        (index, root)
    }

    #[test]
    fn initialize_echoes_protocol_version() {
        let (index, root) = setup();
        let msg = json!({
            "jsonrpc": "2.0", "id": 1, "method": "initialize",
            "params": { "protocolVersion": "2025-06-18" }
        });
        let reply = handle(&index, &root, &msg).unwrap();
        assert_eq!(reply["result"]["protocolVersion"], "2025-06-18");
        assert_eq!(reply["result"]["serverInfo"]["name"], "phpls");
    }

    #[test]
    fn notifications_get_no_reply() {
        let (index, root) = setup();
        let msg = json!({ "jsonrpc": "2.0", "method": "notifications/initialized" });
        assert!(handle(&index, &root, &msg).is_none());
    }

    #[test]
    fn tools_call_search_symbols_finds_user() {
        let (index, root) = setup();
        let msg = json!({
            "jsonrpc": "2.0", "id": 2, "method": "tools/call",
            "params": { "name": "search_symbols", "arguments": { "query": "User" } }
        });
        let reply = handle(&index, &root, &msg).unwrap();
        let text = reply["result"]["content"][0]["text"].as_str().unwrap();
        assert!(text.contains("App\\Models\\User"), "{text}");
    }

    #[test]
    fn tools_call_unknown_tool_is_error() {
        let (index, root) = setup();
        let msg = json!({
            "jsonrpc": "2.0", "id": 3, "method": "tools/call",
            "params": { "name": "nope", "arguments": {} }
        });
        let reply = handle(&index, &root, &msg).unwrap();
        assert_eq!(reply["result"]["isError"], true);
    }
}
