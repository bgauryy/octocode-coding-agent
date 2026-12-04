//! Contained `bash` execution bounded by `ShellSemaphore` (`min(8, cores)`),
//! running each command in an isolated Unix process group with `SIGSTOP` + `SIGKILL`
//! group teardown on timeout or cancellation (zero `ps` subprocess storms) and secret scrubbing.

use crate::read_search::ToolExecutionOutput;
use octocode_core_ai::cancellation::Cancellation;
use octocode_core_policy::file_guard::{
    FileGuard, KnownContent, LineRange, canonicalize_tool_path, sha256_hex,
};
use octocode_core_policy::scrubber::scrub_secrets;
use regex::Regex;
use serde_json::{Value, json};
use std::path::Path;
use std::process::Stdio;
use std::sync::{Arc, LazyLock};
use std::time::Duration;
use tokio::io::AsyncReadExt;
use tokio::process::Command;
use tokio::sync::Semaphore;

const DEFAULT_BASH_TIMEOUT_SECS: u64 = 120;
const MAX_BASH_OUTPUT_BYTES: usize = 128 * 1024;

static PLAIN_CAT_RE: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"^\s*cat\s+([^\s|;&><]+)\s*$").ok());
static PLAIN_SED_RANGE_RE: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"^\s*sed\s+-n\s+['\x22]?(\d+),(\d+)p['\x22]?\s+([^\s|;&><]+)\s*$").ok()
});

/// Process-wide semaphore capping concurrent `bash` child processes across all 100+ pooled agents.
#[derive(Clone, Debug)]
pub struct ShellSemaphore {
    permits: usize,
    sem: Arc<Semaphore>,
}

impl ShellSemaphore {
    #[must_use]
    pub fn new(permits: usize) -> Self {
        let clamped = permits.max(1);
        Self {
            permits: clamped,
            sem: Arc::new(Semaphore::new(clamped)),
        }
    }

    #[must_use]
    pub fn default_for_host() -> Self {
        let cores = std::thread::available_parallelism().map_or(4, usize::from);
        Self::new(cores.min(8))
    }

    #[must_use]
    pub const fn max_permits(&self) -> usize {
        self.permits
    }
}

#[cfg(unix)]
fn kill_process_group(raw_pid: u32) {
    let Ok(pgid) = libc::pid_t::try_from(raw_pid) else {
        return;
    };
    if pgid <= 1 {
        return;
    }
    // SAFETY: `child` was spawned with `process_group(0)`, making `pgid` its dedicated
    // process group ID (`pgid > 1`). Freezing with `SIGSTOP` before `SIGKILL` halts fork races.
    unsafe {
        let _ = libc::killpg(pgid, libc::SIGSTOP);
        let _ = libc::killpg(pgid, libc::SIGKILL);
    }
}

#[cfg(not(unix))]
fn kill_process_group(_raw_pid: u32) {}

fn known_content_from_disk(resolved: &Path) -> Option<KnownContent> {
    let bytes = std::fs::read(resolved).ok()?;
    let size = u64::try_from(bytes.len()).unwrap_or(u64::MAX);
    Some(KnownContent {
        sha256: sha256_hex(&bytes),
        size,
    })
}

fn credit_plain_bash_read(
    command: &str,
    cwd: &Path,
    stdout_truncated: bool,
    guard: &mut FileGuard,
) {
    if stdout_truncated {
        return;
    }
    if let Some(re) = PLAIN_CAT_RE.as_ref()
        && let Some(caps) = re.captures(command)
        && let Some(raw) = caps.get(1)
    {
        let cleaned = raw.as_str().trim_matches(|c| c == '"' || c == '\'');
        let resolved = canonicalize_tool_path(cwd, Path::new(cleaned));
        let Some(known) = known_content_from_disk(&resolved) else {
            return;
        };
        guard.record_read(&resolved, Some(known), false, None);
        return;
    }
    if let Some(re) = PLAIN_SED_RANGE_RE.as_ref()
        && let Some(caps) = re.captures(command)
        && let (Some(from_m), Some(to_m), Some(path_m)) = (caps.get(1), caps.get(2), caps.get(3))
        && let (Ok(from), Ok(to)) = (
            from_m.as_str().parse::<usize>(),
            to_m.as_str().parse::<usize>(),
        )
    {
        let cleaned = path_m.as_str().trim_matches(|c| c == '"' || c == '\'');
        let resolved = canonicalize_tool_path(cwd, Path::new(cleaned));
        let Some(known) = known_content_from_disk(&resolved) else {
            return;
        };
        guard.record_read(&resolved, Some(known), true, Some(LineRange { from, to }));
    }
}

async fn read_capped<R: tokio::io::AsyncRead + Unpin>(
    mut reader: R,
    cap: usize,
) -> (Vec<u8>, bool) {
    let mut out = Vec::new();
    let mut truncated = false;
    let mut chunk = [0_u8; 4096];
    while let Ok(n) = reader.read(&mut chunk).await {
        if n == 0 {
            break;
        }
        let room = cap.saturating_sub(out.len());
        if room > 0 {
            let take = room.min(n);
            out.extend_from_slice(&chunk[..take]);
            if take < n {
                truncated = true;
            }
        } else {
            truncated = true;
        }
    }
    (out, truncated)
}

/// Execute `bash` inside a dedicated process group under `semaphore`, scrubbing secrets
/// and tearing down the entire process group on timeout or cancellation.
pub async fn execute_bash(
    input: &Value,
    cwd: &Path,
    semaphore: &ShellSemaphore,
    guard: &mut FileGuard,
    cancel: &Cancellation,
) -> ToolExecutionOutput {
    let Some(command_str) = input.get("command").and_then(Value::as_str) else {
        return ToolExecutionOutput {
            content: "Missing required string parameter `command`.".to_owned(),
            is_error: true,
            details: None,
        };
    };

    let timeout_secs =
        input
            .get("timeout")
            .and_then(Value::as_u64)
            .map_or(DEFAULT_BASH_TIMEOUT_SECS, |ms_or_s| {
                if ms_or_s > 600 {
                    (ms_or_s / 1000).clamp(1, 600)
                } else {
                    ms_or_s.clamp(1, 600)
                }
            });

    let _permit = tokio::select! {
        biased;
        () = cancel.cancelled() => {
            return ToolExecutionOutput {
                content: "Command cancelled before execution started.".to_owned(),
                is_error: true,
                details: Some(json!({ "cancelled": true })),
            };
        }
        res = semaphore.sem.acquire() => match res {
            Ok(p) => p,
            Err(_) => {
                return ToolExecutionOutput {
                    content: "Shell semaphore closed.".to_owned(),
                    is_error: true,
                    details: None,
                };
            }
        }
    };

    let mut cmd = Command::new("/bin/bash");
    cmd.arg("-c")
        .arg(command_str)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .env("GIT_TERMINAL_PROMPT", "0");

    #[cfg(unix)]
    cmd.process_group(0);

    let mut child = match cmd.spawn() {
        Ok(c) => c,
        Err(err) => {
            return ToolExecutionOutput {
                content: format!("Failed spawning `/bin/bash`: {err}"),
                is_error: true,
                details: None,
            };
        }
    };

    let child_pid = child.id();
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let stdout_task = tokio::spawn(async move {
        match stdout_pipe {
            Some(pipe) => read_capped(pipe, MAX_BASH_OUTPUT_BYTES).await,
            None => (Vec::new(), false),
        }
    });
    let stderr_task = tokio::spawn(async move {
        match stderr_pipe {
            Some(pipe) => read_capped(pipe, MAX_BASH_OUTPUT_BYTES).await,
            None => (Vec::new(), false),
        }
    });

    enum Outcome {
        Exited(Option<i32>),
        TimedOut,
        Cancelled,
    }

    let outcome = tokio::select! {
        biased;
        () = cancel.cancelled() => {
            if let Some(pid) = child_pid {
                kill_process_group(pid);
            }
            let _ = child.kill().await;
            let _ = child.wait().await;
            Outcome::Cancelled
        }
        () = tokio::time::sleep(Duration::from_secs(timeout_secs)) => {
            if let Some(pid) = child_pid {
                kill_process_group(pid);
            }
            let _ = child.kill().await;
            let _ = child.wait().await;
            Outcome::TimedOut
        }
        status = child.wait() => {
            Outcome::Exited(status.ok().and_then(|s| s.code()))
        }
    };

    let (stdout_bytes, stdout_truncated) = stdout_task.await.unwrap_or_default();
    let (stderr_bytes, stderr_truncated) = stderr_task.await.unwrap_or_default();
    let mut combined = String::from_utf8_lossy(&stdout_bytes).into_owned();
    if !stderr_bytes.is_empty() {
        if !combined.is_empty() && !combined.ends_with('\n') {
            combined.push('\n');
        }
        combined.push_str(&String::from_utf8_lossy(&stderr_bytes));
    }
    let scrubbed = scrub_secrets(&combined);

    match outcome {
        Outcome::Cancelled => ToolExecutionOutput {
            content: if scrubbed.is_empty() {
                "Command cancelled.".to_owned()
            } else {
                format!("{scrubbed}\n[Command cancelled]")
            },
            is_error: true,
            details: Some(json!({ "cancelled": true })),
        },
        Outcome::TimedOut => ToolExecutionOutput {
            content: format!("{scrubbed}\n[Command timed out after {timeout_secs}s]"),
            is_error: true,
            details: Some(json!({ "timedOut": true, "timeoutSecs": timeout_secs })),
        },
        Outcome::Exited(code) => {
            let exit_code = code.unwrap_or(-1);
            if exit_code == 0 {
                credit_plain_bash_read(command_str, cwd, stdout_truncated, guard);
            }
            let truncated = stdout_truncated || stderr_truncated;
            let body = if scrubbed.trim().is_empty() {
                format!("(exit code {exit_code})")
            } else if exit_code != 0 {
                format!("{scrubbed}\n[exit code {exit_code}]")
            } else {
                scrubbed
            };
            ToolExecutionOutput {
                content: body,
                is_error: exit_code != 0,
                details: Some(json!({ "exitCode": exit_code, "truncated": truncated })),
            }
        }
    }
}
