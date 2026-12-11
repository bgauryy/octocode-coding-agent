//! In-process `napi-rs` addon exposing the Rust core layers (policy, session, pool, fs/archive, process/codec) to Node.

pub mod application_projection;
pub mod dir_watch;
pub mod edit_engine;
pub mod file_guard;
pub mod frame_info;
pub mod fs_index;
pub mod image_ops;
pub mod proc_codec;
pub mod secret_stream;
pub mod session_io;
pub mod sse_decoder;

use napi::bindgen_prelude::{Function, Unknown, spawn, within_runtime_if_available};
use napi::threadsafe_function::ThreadsafeFunctionCallMode;
use napi_derive::napi;
use octocode_core_ai::cancellation::Cancellation;
use octocode_core_contracts::host::HostPort;
use octocode_core_contracts::rpc::{PoolCommand, PoolEvent};
use octocode_core_loop::pool::{AgentPool, DEFAULT_MAX_PENDING};
use octocode_core_session::sqlite_mux::{AgentEventRow, AgentPresenceRow, SqlitePoolStore};
use std::collections::BTreeMap;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, watch};

fn err(message: impl Into<String>) -> napi::Error {
    napi::Error::from_reason(message.into())
}

/// The wire name of a pool event's kind, for reports that must not carry its payload.
const fn event_kind(event: &PoolEvent) -> &'static str {
    match event {
        PoolEvent::Pong { .. } => "pong",
        PoolEvent::Progress { .. } => "progress",
        PoolEvent::HostCall(_) => "host_call",
        PoolEvent::HostCancel(_) => "host_cancel",
        PoolEvent::RunSettled { .. } => "run_settled",
    }
}

/// An event as the JSON line a callback receives. A callback cannot be handed an error, so a failure is reported on
/// stderr with the event's kind (never its payload, which can carry secrets) instead of being dropped unseen.
fn callback_line(event: &PoolEvent) -> Option<String> {
    match serde_json::to_string(event) {
        Ok(line) => Some(line),
        Err(error) => {
            eprintln!(
                "Rust agent pool could not serialize a {} event: {error}",
                event_kind(event)
            );
            None
        }
    }
}

/// One event with its routing keys beside the JSON line, so the host can skip parsing frames nobody owns.
#[napi(object)]
pub struct NapiRoutedFrame {
    /// The run the event belongs to; `None` for events that name no run (`pong`, `host_cancel`).
    pub run_id: Option<String>,
    /// The wire `type` of the event.
    pub frame_type: String,
    /// The event as a JSON line.
    pub line: String,
}

const fn event_run_id(event: &PoolEvent) -> Option<&String> {
    match event {
        PoolEvent::Progress { run_id, .. } | PoolEvent::RunSettled { run_id, .. } => Some(run_id),
        PoolEvent::HostCall(call) => Some(&call.run_id),
        PoolEvent::Pong { .. } | PoolEvent::HostCancel(_) => None,
    }
}

fn routed_frame(event: &PoolEvent) -> Option<NapiRoutedFrame> {
    callback_line(event).map(|line| NapiRoutedFrame {
        run_id: event_run_id(event).cloned(),
        frame_type: event_kind(event).to_owned(),
        line,
    })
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
/// Commands and events are the JSON shapes of `PoolCommand` and `PoolEvent` in the contracts crate.
#[napi]
pub struct NapiPoolHandle {
    pool: AgentPool,
    events: Arc<tokio::sync::Mutex<mpsc::UnboundedReceiver<PoolEvent>>>,
    closed: watch::Sender<bool>,
    /// Stop handles of `probeHostCall` calls in flight, by run id.
    probes: Mutex<BTreeMap<String, Cancellation>>,
    /// Set once `onEvent` registered its callback; a second registration is refused.
    event_callback: AtomicBool,
}

/// The next event, or `None` once the pool is shut down (after queued events) or its channel closes.
async fn recv_event(
    events: &tokio::sync::Mutex<mpsc::UnboundedReceiver<PoolEvent>>,
    mut closed: watch::Receiver<bool>,
) -> Option<PoolEvent> {
    let mut rx = events.lock().await;
    loop {
        if let Ok(event) = rx.try_recv() {
            return Some(event);
        }
        if *closed.borrow_and_update() {
            return None;
        }
        tokio::select! {
            event = rx.recv() => return event,
            _ = closed.changed() => {}
        }
    }
}

/// A batch of up to `max_batch` events (at least 1), or `None` once the pool is shut down (after queued events) or
/// its channel closes. Awaits the first event, then drains up to `max_batch - 1` immediately-ready events under the
/// same lock acquisition so burst traffic wakes Node once instead of once per frame.
async fn recv_event_batch(
    events: &tokio::sync::Mutex<mpsc::UnboundedReceiver<PoolEvent>>,
    mut closed: watch::Receiver<bool>,
    max_batch: usize,
) -> Option<Vec<PoolEvent>> {
    let mut rx = events.lock().await;
    let first = loop {
        if let Ok(event) = rx.try_recv() {
            break event;
        }
        if *closed.borrow_and_update() {
            return None;
        }
        tokio::select! {
            event = rx.recv() => break event?,
            _ = closed.changed() => {}
        }
    };
    let limit = max_batch.max(1);
    let mut batch = Vec::with_capacity(limit.min(16));
    batch.push(first);
    while batch.len() < limit {
        match rx.try_recv() {
            Ok(event) => batch.push(event),
            Err(_) => break,
        }
    }
    Some(coalesce_deltas(batch))
}

/// The unawaited `message_update` event of a text or thinking delta, as the pieces a join needs: the update's
/// `assistantMessageEvent` when nothing else rides on the update or the delta, else `None`.
fn plain_delta(event: &PoolEvent) -> Option<(&str, &serde_json::Value)> {
    let PoolEvent::HostCall(call) = event else {
        return None;
    };
    if !matches!(call.port, HostPort::Event) {
        return None;
    }
    let request = call.payload.as_object()?;
    if request.len() != 2 || request.get("ack")? != &serde_json::Value::Bool(false) {
        return None;
    }
    let update = request.get("event")?.as_object()?;
    if update.len() != 2 || update.get("type")?.as_str()? != "message_update" {
        return None;
    }
    let inner = update.get("assistantMessageEvent")?.as_object()?;
    let kind = inner.get("type")?.as_str()?;
    if !matches!(kind, "text_delta" | "thinking_delta")
        || inner
            .keys()
            .any(|key| !matches!(key.as_str(), "type" | "contentIndex" | "delta" | "partial"))
    {
        return None;
    }
    inner.get("delta")?.as_str()?;
    inner.get("contentIndex")?.as_u64()?;
    Some((kind, update.get("assistantMessageEvent")?))
}

/// Whether `next` continues `previous`'s delta: the same run, delta kind and block, both with or both without the
/// message's `partial` (a later `partial` already holds the earlier text).
fn continues(previous: &PoolEvent, next: &PoolEvent) -> bool {
    let (PoolEvent::HostCall(a), PoolEvent::HostCall(b)) = (previous, next) else {
        return false;
    };
    let (Some((kind_a, inner_a)), Some((kind_b, inner_b))) =
        (plain_delta(previous), plain_delta(next))
    else {
        return false;
    };
    a.run_id == b.run_id
        && kind_a == kind_b
        && inner_a.get("contentIndex") == inner_b.get("contentIndex")
        && inner_a.get("partial").is_some() == inner_b.get("partial").is_some()
}

/// Joins runs of consecutive deltas of one block of one run into the first one's call, so Node parses and delivers
/// one event for a burst. Events are never reordered, and only unawaited deltas join: the host answers none of them.
fn coalesce_deltas(batch: Vec<PoolEvent>) -> Vec<PoolEvent> {
    let mut out: Vec<PoolEvent> = Vec::with_capacity(batch.len());
    for event in batch {
        match (out.last_mut(), event) {
            (Some(last), event) if continues(last, &event) => {
                if let (PoolEvent::HostCall(into), PoolEvent::HostCall(from)) = (last, event) {
                    merge_delta(&mut into.payload, from.payload);
                }
            }
            (_, event) => out.push(event),
        }
    }
    out
}

fn merge_delta(into: &mut serde_json::Value, from: serde_json::Value) {
    let mut from_inner = from;
    let later = from_inner["event"]["assistantMessageEvent"].take();
    let Some(inner) = into["event"]["assistantMessageEvent"].as_object_mut() else {
        return;
    };
    if let Some(serde_json::Value::String(text)) = inner.get_mut("delta")
        && let Some(more) = later.get("delta").and_then(serde_json::Value::as_str)
    {
        text.push_str(more);
    }
    if let Some(partial) = later.get("partial") {
        inner.insert("partial".to_owned(), partial.clone());
    }
}

/// The prompt-cache state of an agent: the one rule (`cache_state` in the loop crate) applied to saved or live
/// `CacheFacts` JSON at `now_ms` (epoch milliseconds); returns `CacheState` JSON.
#[napi]
pub fn cache_state(facts_json: String, now_ms: i64) -> napi::Result<String> {
    let facts: octocode_core_contracts::rpc::CacheFacts =
        serde_json::from_str(&facts_json).map_err(|e| err(format!("invalid cache facts: {e}")))?;
    let state = octocode_core_loop::cache_ledger::cache_state(&facts, to_u64(now_ms, "nowMs")?);
    serde_json::to_string(&state).map_err(|e| err(e.to_string()))
}

/// A model policy decision: the plan of `kind` (`anthropic-cache`, `anthropic-thinking`, `anthropic-request`,
/// `output-limit`, `responses-request`, `responses-limits`, `completions-marks`, `completions-reasoning`,
/// `completions-request`, `bedrock-cache`, `bedrock-request`, `bedrock-thinking`, `google-thinking`, `google-request`)
/// from `facts_json`, returned as JSON. Pure and synchronous; unknown kinds and facts that do not
/// fit the kind are errors.
#[napi]
pub fn model_plan(kind: String, facts_json: String) -> napi::Result<String> {
    octocode_core_ai::policy::plan(&kind, &facts_json).map_err(err)
}

/// One permission decision: the question (`GateQuestion` JSON: a family of the `GATE_STEPS` pipeline, the call and the
/// facts the family reads) answered as `GateAnswer` JSON (a decision, a stable reason code and the parameters the reply
/// text needs). Pure and synchronous; a question that does not fit its family is an error.
#[napi]
pub fn gate_decide(question_json: String) -> napi::Result<String> {
    octocode_core_policy::gate_question::decide(&question_json).map_err(err)
}

/// One shell parse fact: `kind` names it and `input_json` is a `ShellParseInput` (the command and, by kind, where it
/// runs); the answer is JSON. Pure and synchronous; throws on an unknown kind or input that does not fit.
#[napi]
pub fn shell_parse(kind: String, input_json: String) -> napi::Result<String> {
    octocode_core_policy::shell_parse::shell_parse(&kind, &input_json).map_err(err)
}

/// The change-notice rule: `ChangeNoticeFacts` JSON (buffered changes to held paths, their writers, waits and the
/// debounce state) in, `ChangeNoticePlan` JSON out. Pure and synchronous.
#[napi]
pub fn change_notice_plan(facts_json: String) -> napi::Result<String> {
    let facts: octocode_core_contracts::change_notice::ChangeNoticeFacts =
        serde_json::from_str(&facts_json)
            .map_err(|e| err(format!("invalid change-notice facts: {e}")))?;
    let plan = octocode_core_loop::change_notice::plan(&facts);
    serde_json::to_string(&plan).map_err(|e| err(e.to_string()))
}

#[napi]
impl NapiPoolHandle {
    #[napi(constructor)]
    pub fn new(
        max_concurrency: Option<u32>,
        shell_concurrency: Option<u32>,
        max_pending: Option<u32>,
    ) -> napi::Result<Self> {
        let (tx, rx) = mpsc::unbounded_channel();
        let max = max_concurrency.map_or(8, |v| v as usize);
        let shell = shell_concurrency.map_or_else(
            || octocode_core_tools::bash_tool::ShellSemaphore::default_for_host().max_permits(),
            |v| v as usize,
        );
        let pending = max_pending.map_or(DEFAULT_MAX_PENDING, |v| v as usize);
        let pool = AgentPool::new(max, shell, tx)
            .map_err(err)?
            .with_max_pending(pending);
        Ok(Self {
            pool,
            events: Arc::new(tokio::sync::Mutex::new(rx)),
            closed: watch::channel(false).0,
            probes: Mutex::new(BTreeMap::new()),
            event_callback: AtomicBool::new(false),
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

    /// How many shell commands the runtime's own tools may run at once across all runs.
    #[napi(getter)]
    pub fn shell_concurrency(&self) -> u32 {
        u32::try_from(self.pool.shell_concurrency()).unwrap_or(u32::MAX)
    }

    /// Runs that hold a concurrency permit now (at most `maxConcurrency`); `activeRuns` also counts queued ones.
    #[napi(getter)]
    pub fn running_runs(&self) -> u32 {
        u32::try_from(self.pool.running_runs()).unwrap_or(u32::MAX)
    }

    /// Children that may wait for a permit beyond those running; the next one settles `overloaded`.
    #[napi(getter)]
    pub fn max_pending(&self) -> u32 {
        u32::try_from(self.pool.max_pending()).unwrap_or(u32::MAX)
    }

    /// Children admitted and not settled, running or pending.
    #[napi(getter)]
    pub fn admitted_children(&self) -> u32 {
        u32::try_from(self.pool.admitted_children()).unwrap_or(u32::MAX)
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

    /// The cache ledger entry of a live run as `CacheFacts` JSON; `null` for an unknown or finished run, or one that
    /// has made no request and continues no earlier one.
    #[napi]
    pub fn cache_facts(&self, run_id: String) -> Option<String> {
        self.pool
            .cache_facts(&run_id)
            .and_then(|facts| serde_json::to_string(&facts).ok())
    }

    /// Send any `PoolCommand` JSON string (steer, follow-up, host reply or chunk, ping); `false` after shutdown.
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
    /// Not for use together with `onEvent`, which owns the event stream once registered.
    #[napi]
    pub async fn next_event(&self) -> napi::Result<Option<String>> {
        recv_event(&self.events, self.closed.subscribe())
            .await
            .map(|event| serde_json::to_string(&event).map_err(|e| err(e.to_string())))
            .transpose()
    }

    /// Deliver every event to `callback` as a JSON string, in order, without polling; the callback gets `null` once
    /// when the pool is shut down or its event channel closes, after the queued events. The callback does not keep
    /// the process alive. Once registered the callback owns the event stream: `nextEvent` waits behind it and
    /// `drainEvents` throws. One callback per handle: a second registration throws.
    #[napi(ts_args_type = "callback: (line: string | null) => void")]
    pub fn on_event(
        &self,
        callback: Function<Option<String>, Unknown<'static>>,
    ) -> napi::Result<()> {
        if self.event_callback.swap(true, Ordering::AcqRel) {
            return Err(err("onEvent callback is already registered"));
        }
        let tsfn = callback
            .build_threadsafe_function::<Option<String>>()
            .callee_handled::<false>()
            .weak::<true>()
            .build()?;
        let events = Arc::clone(&self.events);
        let closed = self.closed.subscribe();
        spawn(async move {
            while let Some(event) = recv_event(&events, closed.clone()).await {
                if let Some(line) = callback_line(&event) {
                    tsfn.call(Some(line), ThreadsafeFunctionCallMode::NonBlocking);
                }
            }
            tsfn.call(None, ThreadsafeFunctionCallMode::NonBlocking);
        });
        Ok(())
    }

    /// Deliver events in batches of up to 64 JSON strings to `callback`, in order, without polling; the callback gets
    /// `null` once when the pool is shut down or its event channel closes, after the queued events. Shares the single
    /// callback registration slot with `onEvent`.
    #[napi(ts_args_type = "callback: (lines: Array<string> | null) => void")]
    pub fn on_events(
        &self,
        callback: Function<Option<Vec<String>>, Unknown<'static>>,
    ) -> napi::Result<()> {
        if self.event_callback.swap(true, Ordering::AcqRel) {
            return Err(err("onEvent callback is already registered"));
        }
        let tsfn = callback
            .build_threadsafe_function::<Option<Vec<String>>>()
            .callee_handled::<false>()
            .weak::<true>()
            .build()?;
        let events = Arc::clone(&self.events);
        let closed = self.closed.subscribe();
        spawn(async move {
            while let Some(batch) = recv_event_batch(&events, closed.clone(), 64).await {
                let lines: Vec<String> = batch.iter().filter_map(callback_line).collect();
                if !lines.is_empty() {
                    tsfn.call(Some(lines), ThreadsafeFunctionCallMode::NonBlocking);
                }
            }
            tsfn.call(None, ThreadsafeFunctionCallMode::NonBlocking);
        });
        Ok(())
    }

    /// Like `onEvents`, but each event arrives as `{ runId, frameType, line }` so the host can route by run without
    /// parsing `line`. Shares the single callback registration slot with `onEvent` and `onEvents`.
    #[napi(ts_args_type = "callback: (frames: Array<NapiRoutedFrame> | null) => void")]
    pub fn on_events_routed(
        &self,
        callback: Function<Option<Vec<NapiRoutedFrame>>, Unknown<'static>>,
    ) -> napi::Result<()> {
        if self.event_callback.swap(true, Ordering::AcqRel) {
            return Err(err("onEvent callback is already registered"));
        }
        let tsfn = callback
            .build_threadsafe_function::<Option<Vec<NapiRoutedFrame>>>()
            .callee_handled::<false>()
            .weak::<true>()
            .build()?;
        let events = Arc::clone(&self.events);
        let closed = self.closed.subscribe();
        spawn(async move {
            while let Some(batch) = recv_event_batch(&events, closed.clone(), 64).await {
                let frames: Vec<NapiRoutedFrame> = batch.iter().filter_map(routed_frame).collect();
                if !frames.is_empty() {
                    tsfn.call(Some(frames), ThreadsafeFunctionCallMode::NonBlocking);
                }
            }
            tsfn.call(None, ThreadsafeFunctionCallMode::NonBlocking);
        });
        Ok(())
    }

    /// Diagnostic: call the host `echo` port for `runId` from Rust and resolve with
    /// `{"chunkCount":n,"chunks":[...],"result":{"ok":true,"payload":...}|{"ok":false,"error":{...}}}`. `chunks`
    /// lists the chunk payloads in arrival order only when `collectChunks` is true. Used by tests and measurements;
    /// `cancelProbe` stops it.
    #[napi]
    pub async fn probe_host_call(
        &self,
        run_id: String,
        payload_json: String,
        collect_chunks: Option<bool>,
    ) -> napi::Result<String> {
        let payload = serde_json::from_str(&payload_json)
            .map_err(|e| err(format!("invalid payload: {e}")))?;
        let cancel = Cancellation::new();
        self.probes
            .lock()
            .map_err(|_| err("probes poisoned"))?
            .insert(run_id.clone(), cancel.clone());
        let collect = collect_chunks.unwrap_or(false);
        let mut chunk_count = 0_u64;
        let mut chunks = Vec::new();
        let result = self
            .pool
            .host_ports()
            .call(
                &run_id,
                HostPort::Echo,
                payload,
                |chunk| {
                    chunk_count += 1;
                    if collect {
                        chunks.push(chunk);
                    }
                },
                &cancel,
            )
            .await;
        if let Ok(mut probes) = self.probes.lock() {
            probes.remove(&run_id);
        }
        let result = match result {
            Ok(payload) => serde_json::json!({ "ok": true, "payload": payload }),
            Err(error) => serde_json::json!({ "ok": false, "error": error }),
        };
        serde_json::to_string(&serde_json::json!({
            "chunkCount": chunk_count,
            "chunks": chunks,
            "result": result,
        }))
        .map_err(|e| err(e.to_string()))
    }

    /// Diagnostic: stop the `probeHostCall` of `runId` as a cancelled run would; a no-op when none is in flight.
    #[napi]
    pub fn cancel_probe(&self, run_id: String) {
        if let Ok(probes) = self.probes.lock()
            && let Some(cancel) = probes.get(&run_id)
        {
            cancel.cancel();
        }
    }

    /// How many host calls wait for a reply.
    #[napi(getter)]
    pub fn pending_host_calls(&self) -> u32 {
        u32::try_from(self.pool.host_ports().pending_calls()).unwrap_or(u32::MAX)
    }

    fn dispatch(&self, cmd: PoolCommand) -> bool {
        within_runtime_if_available(|| self.pool.handle_command(cmd))
    }
}

#[cfg(test)]
mod coalesce_tests {
    use super::*;
    use octocode_core_contracts::host::HostCall;
    use serde_json::json;

    fn delta(run: &str, kind: &str, index: u64, text: &str, ack: bool) -> PoolEvent {
        PoolEvent::HostCall(HostCall {
            call_id: format!("c-{run}-{text}"),
            run_id: run.to_owned(),
            port: HostPort::Event,
            payload: json!({ "ack": ack, "event": { "type": "message_update",
                "assistantMessageEvent": { "type": kind, "contentIndex": index, "delta": text } } }),
        })
    }

    fn texts(events: &[PoolEvent]) -> Vec<String> {
        events
            .iter()
            .map(|event| match event {
                PoolEvent::HostCall(call) => {
                    call.payload["event"]["assistantMessageEvent"]["delta"]
                        .as_str()
                        .unwrap_or("?")
                        .to_owned()
                }
                _ => "-".to_owned(),
            })
            .collect()
    }

    #[test]
    fn consecutive_deltas_of_one_block_join() {
        let batch = vec![
            delta("r", "text_delta", 0, "a", false),
            delta("r", "text_delta", 0, "b", false),
            delta("r", "text_delta", 0, "c", false),
        ];
        assert_eq!(texts(&coalesce_deltas(batch)), ["abc"]);
    }

    #[test]
    fn other_runs_kinds_blocks_awaited_and_interleaved_events_stay_apart() {
        let pong = PoolEvent::Pong {
            id: "p".to_owned(),
            active_runs: 0,
        };
        let batch = vec![
            delta("r1", "text_delta", 0, "a", false),
            delta("r2", "text_delta", 0, "b", false),
            delta("r2", "thinking_delta", 0, "c", false),
            delta("r2", "thinking_delta", 1, "d", false),
            delta("r2", "thinking_delta", 1, "e", true),
            delta("r2", "thinking_delta", 1, "f", false),
            pong.clone(),
            delta("r2", "thinking_delta", 1, "g", false),
        ];
        assert_eq!(
            texts(&coalesce_deltas(batch)),
            ["a", "b", "c", "d", "e", "f", "-", "g"]
        );
    }
}
