//! In-process `napi-rs` addon exposing the Rust core layers (policy, session, pool, fs/archive, process/codec, team, event/tui) to Node.

pub mod event_tui;
pub mod fs_index;
pub mod proc_codec;
pub mod team_coord;

use napi::bindgen_prelude::within_runtime_if_available;
use napi_derive::napi;
use octocode_core_contracts::rpc::{PoolCommand, PoolEvent};
use octocode_core_loop::pool::AgentPool;
use octocode_core_policy::file_guard::{FileGuard, FileMutationMode, KnownContent, LineRange};
use octocode_core_session::sqlite_mux::{AgentEventRow, AgentPresenceRow, SqlitePoolStore};
use std::path::Path;
use std::sync::Mutex;
use tokio::sync::{mpsc, watch};

fn err(message: impl Into<String>) -> napi::Error {
    napi::Error::from_reason(message.into())
}

fn to_u64(value: i64, what: &str) -> napi::Result<u64> {
    u64::try_from(value).map_err(|_| err(format!("{what} must be non-negative")))
}

/// Crate version of the addon.
#[napi]
#[must_use]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_owned()
}

/// Outcome of `FileGuardHandle.inspectMutation`.
#[napi(object)]
pub struct MutationInspectionJs {
    pub canonical_path: String,
    pub exists: bool,
    pub stale: bool,
    pub unread: bool,
    /// SHA-256 of the current bytes (absent when the file does not exist).
    pub current_sha256: Option<String>,
}

/// Per-agent read-before-write guard.
#[napi]
pub struct FileGuardHandle {
    inner: FileGuard,
}

#[napi]
impl FileGuardHandle {
    #[napi(constructor)]
    pub fn new(cwd: String) -> Self {
        Self {
            inner: FileGuard::new(cwd),
        }
    }

    #[napi(getter)]
    pub fn cwd(&self) -> String {
        self.inner.cwd().to_string_lossy().into_owned()
    }

    #[napi(getter)]
    pub fn reader_name(&self) -> String {
        self.inner.reader_name().to_owned()
    }

    #[napi]
    pub fn set_reader_name(&mut self, name: String) {
        self.inner.set_reader_name(name);
    }

    /// Record a read. `sha256`/`size` describe known content; `fromLine`/`toLine` a partial range.
    #[napi]
    pub fn record_read(
        &mut self,
        path: String,
        sha256: Option<String>,
        size: Option<i64>,
        partial: Option<bool>,
        from_line: Option<u32>,
        to_line: Option<u32>,
    ) -> napi::Result<()> {
        let known = known_content(sha256, size)?;
        let lines = match (from_line, to_line) {
            (Some(from), Some(to)) => Some(LineRange {
                from: from as usize,
                to: to as usize,
            }),
            (None, None) => None,
            _ => return Err(err("fromLine and toLine must be given together")),
        };
        self.inner
            .record_read(Path::new(&path), known, partial.unwrap_or(false), lines);
        Ok(())
    }

    #[napi]
    pub fn record_edit(
        &mut self,
        path: String,
        sha256: Option<String>,
        size: Option<i64>,
        line_delta: Option<i32>,
    ) -> napi::Result<()> {
        let known = known_content(sha256, size)?;
        self.inner.record_edit(
            Path::new(&path),
            known,
            line_delta.and_then(|d| isize::try_from(d).ok()),
        );
        Ok(())
    }

    #[napi]
    pub fn forget(&mut self, path: String) {
        self.inner.forget(Path::new(&path));
    }

    #[napi]
    pub fn mark_dropped_from_context(&mut self, path: String) {
        self.inner.mark_dropped_from_context(Path::new(&path));
    }

    /// Check a mutation (`mode`: "edit" | "write" | "delete"); throws with the refusal text.
    #[napi]
    pub fn inspect_mutation(
        &self,
        path: String,
        mode: String,
        display: Option<String>,
    ) -> napi::Result<MutationInspectionJs> {
        let mode = match mode.as_str() {
            "edit" => FileMutationMode::Edit,
            "write" => FileMutationMode::Write,
            "delete" => FileMutationMode::Delete,
            other => return Err(err(format!("unknown mutation mode: {other}"))),
        };
        let display = display.unwrap_or_else(|| path.clone());
        let inspection = self
            .inner
            .inspect_mutation(Path::new(&path), mode, &display)
            .map_err(err)?;
        Ok(MutationInspectionJs {
            canonical_path: inspection.canonical_path.to_string_lossy().into_owned(),
            exists: inspection.exists,
            stale: inspection.stale,
            unread: inspection.unread,
            current_sha256: inspection
                .current_bytes
                .as_deref()
                .map(octocode_core_policy::file_guard::sha256_hex),
        })
    }
}

fn known_content(sha256: Option<String>, size: Option<i64>) -> napi::Result<Option<KnownContent>> {
    match (sha256, size) {
        (Some(sha256), Some(size)) => Ok(Some(KnownContent {
            sha256,
            size: to_u64(size, "size")?,
        })),
        (None, None) => Ok(None),
        _ => Err(err("sha256 and size must be given together")),
    }
}

/// Agent presence row.
#[napi(object)]
pub struct AgentPresenceJs {
    pub agent_id: String,
    pub run_id: String,
    pub role: String,
    pub status: String,
    pub phase: String,
    pub requests: u32,
    pub total_tokens: i64,
    pub updated_at_ms: i64,
}

/// Agent event row.
#[napi(object)]
pub struct AgentEventJs {
    pub run_id: String,
    pub agent_id: String,
    pub kind: String,
    pub detail: String,
    pub created_at_ms: i64,
}

/// Single-writer SQLite WAL batch store. Methods throw after `close()`.
#[napi]
pub struct SqliteMuxHandle {
    inner: Mutex<Option<SqlitePoolStore>>,
}

#[napi]
impl SqliteMuxHandle {
    /// Open a database at `path`, or in memory when `path` is omitted.
    #[napi(constructor)]
    pub fn new(path: Option<String>) -> napi::Result<Self> {
        let store = match path {
            Some(path) => SqlitePoolStore::open(Path::new(&path)),
            None => SqlitePoolStore::open_in_memory(),
        }
        .map_err(err)?;
        Ok(Self {
            inner: Mutex::new(Some(store)),
        })
    }

    fn with_store<T>(
        &self,
        f: impl FnOnce(&mut SqlitePoolStore) -> Result<T, String>,
    ) -> napi::Result<T> {
        let mut guard = self.inner.lock().map_err(|_| err("sqlite mux poisoned"))?;
        let store = guard.as_mut().ok_or_else(|| err("sqlite mux is closed"))?;
        f(store).map_err(err)
    }

    /// Write presence upserts and events in one transaction.
    #[napi]
    pub fn write(
        &self,
        presence: Vec<AgentPresenceJs>,
        events: Option<Vec<AgentEventJs>>,
    ) -> napi::Result<()> {
        let presence = presence
            .into_iter()
            .map(|p| {
                Ok(AgentPresenceRow {
                    agent_id: p.agent_id,
                    run_id: p.run_id,
                    role: p.role,
                    status: p.status,
                    phase: p.phase,
                    requests: p.requests,
                    total_tokens: to_u64(p.total_tokens, "totalTokens")?,
                    updated_at_ms: p.updated_at_ms,
                })
            })
            .collect::<napi::Result<Vec<_>>>()?;
        let events: Vec<AgentEventRow> = events
            .unwrap_or_default()
            .into_iter()
            .map(|e| AgentEventRow {
                run_id: e.run_id,
                agent_id: e.agent_id,
                kind: e.kind,
                detail: e.detail,
                created_at_ms: e.created_at_ms,
            })
            .collect();
        self.with_store(|store| store.flush_batch(&presence, &events))
    }

    /// All presence rows ordered by agent id.
    #[napi]
    pub fn list_presence(&self) -> napi::Result<Vec<AgentPresenceJs>> {
        let rows = self.with_store(|store| store.list_presence())?;
        Ok(rows
            .into_iter()
            .map(|r| AgentPresenceJs {
                agent_id: r.agent_id,
                run_id: r.run_id,
                role: r.role,
                status: r.status,
                phase: r.phase,
                requests: r.requests,
                total_tokens: i64::try_from(r.total_tokens).unwrap_or(i64::MAX),
                updated_at_ms: r.updated_at_ms,
            })
            .collect())
    }

    /// Close the connection; later calls throw.
    #[napi]
    pub fn close(&self) -> napi::Result<()> {
        let mut guard = self.inner.lock().map_err(|_| err("sqlite mux poisoned"))?;
        guard.take();
        Ok(())
    }
}

/// Parallel subagent pool running on the addon's Tokio runtime.
/// Commands and events use the same JSON shapes as the `octocode-core pool` NDJSON protocol.
#[napi]
pub struct NapiPoolHandle {
    pool: AgentPool,
    events: tokio::sync::Mutex<mpsc::UnboundedReceiver<PoolEvent>>,
    closed: watch::Sender<bool>,
}

#[napi]
impl NapiPoolHandle {
    #[napi(constructor)]
    pub fn new(max_concurrency: Option<u32>, shell_concurrency: Option<u32>) -> napi::Result<Self> {
        let (tx, rx) = mpsc::unbounded_channel();
        let max = max_concurrency.map_or(8, |v| v as usize);
        let shell = shell_concurrency.map_or(4, |v| v as usize);
        let pool = AgentPool::new(max, shell, None, tx).map_err(err)?;
        Ok(Self {
            pool,
            events: tokio::sync::Mutex::new(rx),
            closed: watch::channel(false).0,
        })
    }

    #[napi(getter)]
    pub fn max_concurrency(&self) -> u32 {
        u32::try_from(self.pool.max_concurrency()).unwrap_or(u32::MAX)
    }

    #[napi(getter)]
    pub fn active_runs(&self) -> u32 {
        u32::try_from(self.pool.active_runs()).unwrap_or(u32::MAX)
    }

    /// Start a run from a `StartRunRequest` JSON object string.
    #[napi]
    pub fn start_run(&self, run_json: String) -> napi::Result<()> {
        let run = serde_json::from_str(&run_json).map_err(|e| err(format!("invalid run: {e}")))?;
        self.dispatch(PoolCommand::StartRun { run: Box::new(run) });
        Ok(())
    }

    /// Cancel a run by id (no-op when unknown).
    #[napi]
    pub fn cancel_run(&self, run_id: String, user_stop: Option<bool>) {
        self.dispatch(PoolCommand::CancelRun {
            run_id,
            user_stop: user_stop.unwrap_or(false),
        });
    }

    /// Answer a `gate_ask` event with a `PoolCommand::GateReply` JSON string.
    #[napi]
    pub fn send_command(&self, command_json: String) -> napi::Result<bool> {
        let cmd: PoolCommand = serde_json::from_str(&command_json)
            .map_err(|e| err(format!("invalid command: {e}")))?;
        Ok(self.dispatch(cmd))
    }

    /// Cancel every active run.
    #[napi]
    pub fn shutdown(&self) {
        self.dispatch(PoolCommand::Shutdown);
        self.closed.send_replace(true);
    }

    /// Take all queued events as JSON strings.
    #[napi]
    pub fn drain_events(&self) -> napi::Result<Vec<String>> {
        let mut rx = self
            .events
            .try_lock()
            .map_err(|_| err("pool events are being awaited by nextEvent"))?;
        let mut out = Vec::new();
        while let Ok(event) = rx.try_recv() {
            out.push(serde_json::to_string(&event).map_err(|e| err(e.to_string()))?);
        }
        Ok(out)
    }

    /// Await the next event as a JSON string; resolves `null` once the pool is shut down
    /// (after already-queued events are delivered) or its event channel closes.
    #[napi]
    pub async fn next_event(&self) -> napi::Result<Option<String>> {
        let mut closed = self.closed.subscribe();
        let mut rx = self.events.lock().await;
        let event = loop {
            if let Ok(event) = rx.try_recv() {
                break Some(event);
            }
            if *closed.borrow_and_update() {
                break None;
            }
            tokio::select! {
                event = rx.recv() => break event,
                _ = closed.changed() => {}
            }
        };
        event
            .map(|event| serde_json::to_string(&event).map_err(|e| err(e.to_string())))
            .transpose()
    }

    fn dispatch(&self, cmd: PoolCommand) -> bool {
        within_runtime_if_available(|| self.pool.handle_command(cmd))
    }
}
