mod mcp;

use std::path::PathBuf;

use clap::{Parser, Subcommand};
use indexer::watcher::{self, UpdateKind};
use indexer::Index;

#[derive(Parser)]
#[command(name = "phpls", about = "PHP 專案索引驗證工具")]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// 索引整個專案並顯示統計
    Index { path: PathBuf },
    /// 索引後查詢符號
    Symbols {
        path: PathBuf,
        query: String,
        #[arg(long, default_value_t = 50)]
        limit: usize,
    },
    /// 索引後持續監控檔案變動，顯示增量更新耗時
    Watch { path: PathBuf },
    /// 以 MCP stdio server 曝露索引（給 Claude 等 agent 使用）
    Mcp { path: PathBuf },
}

fn main() -> anyhow::Result<()> {
    match Cli::parse().command {
        Command::Index { path } => {
            let index = Index::new();
            let stats = index.index_dir(&path);
            print_stats(&stats);
        }
        Command::Symbols { path, query, limit } => {
            let index = Index::new();
            let stats = index.index_dir(&path);
            print_stats(&stats);
            let hits = index.query(&query);
            println!("\n符合 \"{query}\" 的符號：{} 筆", hits.len());
            for (file, sym) in hits.iter().take(limit) {
                println!(
                    "  {:<9} {}  ({}:{})",
                    sym.kind.label(),
                    sym.fqn,
                    file.display(),
                    sym.line + 1
                );
            }
            if hits.len() > limit {
                println!("  …其餘 {} 筆已省略（--limit 調整）", hits.len() - limit);
            }
        }
        Command::Watch { path } => {
            let index = Index::new();
            let stats = index.index_dir(&path);
            print_stats(&stats);
            println!("\n監控中（Ctrl-C 結束）…");
            watcher::watch(&index, &path, |file, kind, elapsed| {
                let action = match kind {
                    UpdateKind::Indexed => "更新",
                    UpdateKind::Removed => "移除",
                };
                println!("  {action} {} ({:.1?})", file.display(), elapsed);
            })?;
        }
        Command::Mcp { path } => mcp::run(path)?,
    }
    Ok(())
}

fn print_stats(stats: &indexer::IndexStats) {
    println!(
        "已索引 {} 檔案、{} 符號（錯誤 {}），耗時 {:.2?}",
        stats.files, stats.symbols, stats.errors, stats.elapsed
    );
}
