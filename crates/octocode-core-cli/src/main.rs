//! `octocode-core`: high-efficiency Rust agentic core binary for Octocode.
//!
//! Subcommands:
//! - `octocode-core pool`: NDJSON stdio server executing 1..=256 concurrent subagents.
//! - `octocode-core rpc`: NDJSON stdio server driving the interactive/headless session
//!   event loop consumed by the Node TUI (`packages/tui` + `coding-agent`).

#![cfg_attr(
    not(test),
    warn(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_possible_wrap
    )
)]

use clap::{Parser, Subcommand};
use octocode_core_contracts::rpc::{HostRpcCommand, HostRpcEvent, PoolCommand, PoolEvent};
use octocode_core_loop::pool::AgentPool;
use octocode_core_loop::rpc_server::RpcSessionController;
use serde::Serialize;
use std::process::ExitCode;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::sync::mpsc;

#[derive(Parser, Debug)]
#[command(name = "octocode-core", version, about = "Octocode Rust Agentic Core")]
struct Cli {
    #[command(subcommand)]
    command: Subcommands,
}

#[derive(Subcommand, Debug)]
enum Subcommands {
    /// Multiplexed parallel subagent pool server over NDJSON stdin/stdout.
    Pool {
        #[arg(long, default_value_t = 64)]
        max_concurrency: usize,
        #[arg(long, default_value_t = default_shell_concurrency())]
        shell_concurrency: usize,
    },
    /// Interactive / headless session loop RPC server for the Node TUI & SDK.
    Rpc {
        #[arg(long, default_value_t = default_shell_concurrency())]
        shell_concurrency: usize,
    },
}

fn default_shell_concurrency() -> usize {
    std::thread::available_parallelism()
        .map_or(4, usize::from)
        .min(8)
}

fn default_worker_threads() -> usize {
    std::thread::available_parallelism()
        .map_or(2, usize::from)
        .clamp(2, 4)
}

async fn write_ndjson_stream<T: Serialize + Send + 'static>(mut rx: mpsc::UnboundedReceiver<T>) {
    let mut stdout = tokio::io::stdout();
    while let Some(frame) = rx.recv().await {
        let Ok(mut line) = serde_json::to_string(&frame) else {
            continue;
        };
        line.push('\n');
        if stdout.write_all(line.as_bytes()).await.is_err() {
            break;
        }
        if stdout.flush().await.is_err() {
            break;
        }
    }
}

async fn run_pool_mode(max_concurrency: usize, shell_concurrency: usize) -> Result<(), String> {
    let (events_tx, events_rx) = mpsc::unbounded_channel::<PoolEvent>();
    let writer_task = tokio::spawn(write_ndjson_stream(events_rx));

    let pool = AgentPool::new(max_concurrency, shell_concurrency, None, events_tx.clone())?;
    let _ = events_tx.send(PoolEvent::Ready {
        pid: std::process::id(),
        max_concurrency: pool.max_concurrency(),
        shell_concurrency: pool.shell_concurrency(),
    });

    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let cmd = match serde_json::from_str::<PoolCommand>(trimmed) {
            Ok(cmd) => cmd,
            Err(err) => {
                report_invalid_pool_command(&events_tx, trimmed, &err.to_string());
                continue;
            }
        };
        if !pool.handle_command(cmd) {
            break;
        }
    }

    // Cancel any leftover runs when stdin closes
    let _ = pool.handle_command(PoolCommand::Shutdown);
    drop(pool);
    drop(events_tx);
    let _ = writer_task.await;
    Ok(())
}

/// Surfaces an unparseable pool command: a `start_run` carrying a `runId` settles
/// with an error so the coordinator does not wait forever; anything else is
/// reported on stderr.
fn report_invalid_pool_command(
    events_tx: &mpsc::UnboundedSender<PoolEvent>,
    line: &str,
    err: &str,
) {
    let run_id = serde_json::from_str::<serde_json::Value>(line)
        .ok()
        .and_then(|v| {
            v.get("run")
                .and_then(|r| r.get("runId"))
                .or_else(|| v.get("runId"))
                .and_then(|id| id.as_str().map(str::to_owned))
        });
    match run_id {
        Some(run_id) => {
            let _ = events_tx.send(PoolEvent::RunSettled {
                run_id,
                text: String::new(),
                outcome: None,
                usage: octocode_core_contracts::messages::TokenUsage::default(),
                error: Some(format!("Invalid pool command: {err}")),
                requests: 0,
                exposed: false,
                cancelled: false,
                session_file: None,
            });
        }
        None => eprintln!("octocode-core pool: invalid command JSON: {err}"),
    }
}

async fn run_rpc_mode(shell_concurrency: usize) -> Result<(), String> {
    let (events_tx, events_rx) = mpsc::unbounded_channel::<HostRpcEvent>();
    let writer_task = tokio::spawn(write_ndjson_stream(events_rx));

    let mut controller = RpcSessionController::new(shell_concurrency, None, events_tx.clone())?;
    let mut lines = BufReader::new(tokio::io::stdin()).lines();
    while let Ok(Some(line)) = lines.next_line().await {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        match serde_json::from_str::<HostRpcCommand>(trimmed) {
            Ok(cmd) => {
                if !controller.handle_command(cmd) {
                    break;
                }
            }
            Err(err) => {
                let _ = events_tx.send(HostRpcEvent::Error {
                    message: format!("Invalid RPC command JSON: {err}"),
                });
            }
        }
    }

    let _ = controller.handle_command(HostRpcCommand::Shutdown);
    drop(controller);
    drop(events_tx);
    let _ = writer_task.await;
    Ok(())
}

fn main() -> ExitCode {
    let cli = Cli::parse();
    let runtime = match tokio::runtime::Builder::new_multi_thread()
        .worker_threads(default_worker_threads())
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(err) => {
            eprintln!("octocode-core runtime init failed: {err}");
            return ExitCode::FAILURE;
        }
    };

    let result = runtime.block_on(async move {
        match cli.command {
            Subcommands::Pool {
                max_concurrency,
                shell_concurrency,
            } => run_pool_mode(max_concurrency, shell_concurrency).await,
            Subcommands::Rpc { shell_concurrency } => run_rpc_mode(shell_concurrency).await,
        }
    });

    if let Err(err) = result {
        eprintln!("octocode-core error: {err}");
        return ExitCode::FAILURE;
    }
    ExitCode::SUCCESS
}
