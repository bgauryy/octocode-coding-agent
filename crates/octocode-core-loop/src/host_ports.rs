//! The host port channel on the Rust side: `HostPorts::call` asks the TypeScript host to run a port for a run and
//! waits for its reply, forwarding the chunks the host streams meanwhile. The wire frames are the contract types in
//! `octocode_core_contracts::host`; they travel as `PoolEvent::HostCall` / `HostCancel` out and
//! `PoolCommand::HostChunk` / `HostReply` in.

use octocode_core_ai::cancellation::Cancellation;
use octocode_core_contracts::events::AssistantDelta;
use octocode_core_contracts::host::{
    HostCall, HostCancel, HostChunk, HostError, HostPort, HostReply,
};
use octocode_core_contracts::rpc::PoolEvent;
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::{mpsc, oneshot};

/// `HostError::kind` of a call stopped by its run's cancellation or by the run ending.
pub const KIND_CANCELLED: &str = "cancelled";
/// `HostError::kind` of a call whose reply can no longer arrive (the channel closed).
pub const KIND_CLOSED: &str = "closed";
/// `HostError::kind` of a call or delta rejected because the outbound event channel is full.
pub const KIND_OVERLOADED: &str = "overloaded";
/// `HostError::kind` of a call aborted because unconsumed inbound chunks exceeded capacity.
pub const KIND_OVERFLOW: &str = "overflow";

/// Maximum unconsumed inbound chunks buffered per open host call before it is aborted as `overflow`.
pub const DEFAULT_INBOUND_CAPACITY: usize = 4_096;

type InboundSenders = (
    mpsc::Sender<Value>,
    oneshot::Sender<Result<Value, HostError>>,
);

struct Pending {
    run_id: String,
    abort_sent: bool,
    chunks: mpsc::Sender<Value>,
    reply: oneshot::Sender<Result<Value, HostError>>,
}

struct Shared {
    events_tx: mpsc::Sender<PoolEvent>,
    inbound_capacity: usize,
    pending: Mutex<BTreeMap<String, Pending>>,
    next_id: AtomicU64,
    closed: AtomicBool,
}

impl Shared {
    fn lock(&self) -> std::sync::MutexGuard<'_, BTreeMap<String, Pending>> {
        self.pending
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    fn cancel_host(&self, call_id: String) {
        let _ = self
            .events_tx
            .try_send(PoolEvent::HostCancel(HostCancel { call_id }));
    }
}

/// What the host sent for an open call.
pub enum CallEvent {
    Chunk(Value),
    /// The end of the call: the host's reply, or an error of kind `cancelled` when the run ended first.
    Reply(Result<Value, HostError>),
}

/// A call in flight. It removes its entry when it is dropped, however it ends; one dropped before it settled also
/// tells the host to abort.
pub struct OpenCall {
    shared: Arc<Shared>,
    call_id: String,
    chunks: mpsc::Receiver<Value>,
    reply: Option<oneshot::Receiver<Result<Value, HostError>>>,
}

impl OpenCall {
    /// The next chunk, or the reply. Cancel-safe: nothing is lost when the future is dropped.
    pub async fn next(&mut self) -> CallEvent {
        // Prefer queued chunks or a settled reply when the host exits just after sending it.
        let chunk = tokio::select! {
            biased;
            chunk = self.chunks.recv() => chunk,
            () = self.shared.events_tx.closed() => {
                self.shared.lock().remove(&self.call_id);
                return CallEvent::Reply(Err(error(KIND_CLOSED, "host channel closed")));
            }
        };
        if let Some(payload) = chunk {
            return CallEvent::Chunk(payload);
        }
        match self.reply.take().and_then(|mut rx| rx.try_recv().ok()) {
            Some(result) => CallEvent::Reply(result),
            None => {
                // `end_run` dropped the entry: the host was told already.
                CallEvent::Reply(Err(error(KIND_CANCELLED, "run ended")))
            }
        }
    }

    /// Tells the host to abort the call and keeps the call open: the host may still reply (a tool that stops in its
    /// grace period reports its own result). The call is not aborted a second time when it is dropped.
    pub fn abort(&mut self) {
        // The host can reply before the consumer polls next(). Only pending calls can be aborted.
        if let Some(entry) = self.shared.lock().get_mut(&self.call_id)
            && !entry.abort_sent
        {
            entry.abort_sent = true;
            self.shared.cancel_host(self.call_id.clone());
        }
    }

    /// Forgets the call without telling the host: a reply that arrives later is ignored.
    pub fn detach(self) {
        self.shared.lock().remove(&self.call_id);
    }
}

impl Drop for OpenCall {
    fn drop(&mut self) {
        if let Some(entry) = self.shared.lock().remove(&self.call_id)
            && !entry.abort_sent
        {
            self.shared.cancel_host(self.call_id.clone());
        }
    }
}

/// The handle a loop holds to call host ports. Cheap to clone.
#[derive(Clone)]
pub struct HostPorts {
    shared: Arc<Shared>,
}

impl HostPorts {
    #[must_use]
    pub fn new(events_tx: mpsc::Sender<PoolEvent>) -> Self {
        Self::with_inbound_capacity(events_tx, DEFAULT_INBOUND_CAPACITY)
    }

    #[must_use]
    pub fn with_inbound_capacity(
        events_tx: mpsc::Sender<PoolEvent>,
        inbound_capacity: usize,
    ) -> Self {
        Self {
            shared: Arc::new(Shared {
                events_tx,
                inbound_capacity: inbound_capacity.max(1),
                pending: Mutex::new(BTreeMap::new()),
                next_id: AtomicU64::new(1),
                closed: AtomicBool::new(false),
            }),
        }
    }

    /// Opens a call: sends the `host_call` and returns the handle that reads what the host answers. A call that is
    /// dropped before its reply is aborted on the host.
    ///
    /// # Errors
    /// An error of kind `closed` when the channel to the host is gone, or `overloaded` when it is full.
    pub fn open(
        &self,
        run_id: &str,
        port: HostPort,
        payload: Value,
    ) -> Result<OpenCall, HostError> {
        let call = self.request(run_id, port, payload);
        let call_id = call.call_id.clone();
        let (chunks_tx, chunks) = mpsc::channel(self.shared.inbound_capacity);
        let (reply_tx, reply) = oneshot::channel();
        self.publish(call, Some((chunks_tx, reply_tx)))?;
        Ok(OpenCall {
            shared: Arc::clone(&self.shared),
            call_id,
            chunks,
            reply: Some(reply),
        })
    }

    async fn open_backpressured(
        &self,
        run_id: &str,
        port: HostPort,
        payload: Value,
        cancel: &Cancellation,
    ) -> Result<OpenCall, HostError> {
        let permit = tokio::select! {
            biased;
            () = cancel.cancelled() => return Err(error(KIND_CANCELLED, "cancelled")),
            res = self.shared.events_tx.reserve() => {
                res.map_err(|_| error(KIND_CLOSED, "host channel closed"))?
            }
        };
        let call = self.request(run_id, port, payload);
        let call_id = call.call_id.clone();
        let (chunks_tx, chunks) = mpsc::channel(self.shared.inbound_capacity);
        let (reply_tx, reply) = oneshot::channel();
        {
            let mut pending = self.shared.lock();
            if self.is_closed() {
                return Err(error(KIND_CLOSED, "host channel closed"));
            }
            pending.insert(
                call_id.clone(),
                Pending {
                    run_id: call.run_id.clone(),
                    abort_sent: false,
                    chunks: chunks_tx,
                    reply: reply_tx,
                },
            );
            permit.send(PoolEvent::HostCall(call));
        }
        Ok(OpenCall {
            shared: Arc::clone(&self.shared),
            call_id,
            chunks,
            reply: Some(reply),
        })
    }

    /// Unacknowledged deltas are ordered with normal calls, but never wait for a
    /// reply. They need neither a per-delta channel nor a pending map entry.
    pub(crate) fn send_delta(&self, run_id: &str, payload: Value) -> Result<(), HostError> {
        self.publish(self.request(run_id, HostPort::Event, payload), None)
    }

    fn request(&self, run_id: &str, port: HostPort, payload: Value) -> HostCall {
        let id = self.shared.next_id.fetch_add(1, Ordering::Relaxed);
        HostCall {
            call_id: format!("hc-{id}"),
            run_id: run_id.to_owned(),
            port,
            payload,
        }
    }

    fn publish(&self, call: HostCall, inbound: Option<InboundSenders>) -> Result<(), HostError> {
        // Publish under the same lock as close. A reply racing publication
        // takes this lock too, so the entry is installed before it can arrive.
        let mut pending = self.shared.lock();
        if self.is_closed() {
            return Err(error(KIND_CLOSED, "host channel closed"));
        }
        let entry = inbound.map(|(chunks, reply)| {
            (
                call.call_id.clone(),
                Pending {
                    run_id: call.run_id.clone(),
                    abort_sent: false,
                    chunks,
                    reply,
                },
            )
        });
        self.shared
            .events_tx
            .try_send(PoolEvent::HostCall(call))
            .map_err(|err| match err {
                mpsc::error::TrySendError::Closed(_) => error(KIND_CLOSED, "host channel closed"),
                mpsc::error::TrySendError::Full(_) => {
                    error(KIND_OVERLOADED, "host event channel full")
                }
            })?;
        if let Some((id, entry)) = entry {
            pending.insert(id, entry);
        }
        Ok(())
    }

    /// Calls `port` for `run_id`. `on_chunk` sees every chunk in order before this returns; a reply ends the call. When
    /// `cancel` fires, the host is told to abort and the call resolves with a `cancelled` error. A call that is
    /// dropped before it settles is aborted on the host the same way.
    ///
    /// # Errors
    /// The host's error reply, or an error of kind `cancelled` / `closed`.
    pub async fn call(
        &self,
        run_id: &str,
        port: HostPort,
        payload: Value,
        mut on_chunk: impl FnMut(Value) + Send,
        cancel: &Cancellation,
    ) -> Result<Value, HostError> {
        if cancel.is_cancelled() {
            return Err(error(KIND_CANCELLED, "cancelled"));
        }
        let mut open = self
            .open_backpressured(run_id, port, payload, cancel)
            .await?;
        loop {
            tokio::select! {
                biased;
                () = cancel.cancelled() => {
                    // Dropping the handle removes the entry and tells the host.
                    return Err(error(KIND_CANCELLED, "cancelled"));
                }
                event = open.next() => match event {
                    CallEvent::Chunk(payload) => on_chunk(payload),
                    CallEvent::Reply(result) => return result,
                },
            }
        }
    }

    /// Delivers a chunk of the host to its call. A call that is unknown (settled, cancelled) ignores it; a call whose
    /// chunk buffer overflows is aborted on the host and settled with an `overflow` error so memory stays bounded.
    pub fn handle_chunk(&self, chunk: HostChunk) {
        let mut pending = self.shared.lock();
        let overflow = if let Some(entry) = pending.get(&chunk.call_id) {
            matches!(
                entry.chunks.try_send(chunk.payload),
                Err(mpsc::error::TrySendError::Full(_))
            )
        } else {
            false
        };
        if overflow && let Some(entry) = pending.remove(&chunk.call_id) {
            if !entry.abort_sent {
                self.shared.cancel_host(chunk.call_id);
            }
            let _ = entry.reply.send(Err(error(
                KIND_OVERFLOW,
                "host call chunk buffer exceeded capacity",
            )));
        }
    }

    /// Delivers the reply of the host to its call. A call that is unknown (settled, cancelled) ignores it.
    pub fn handle_reply(&self, reply: HostReply) {
        if let Some(pending) = self.shared.lock().remove(&reply.call_id) {
            let _ = pending.reply.send(reply.result);
        }
    }

    /// Ends every call of a run: each resolves as `cancelled` and the host is told to abort it.
    pub fn end_run(&self, run_id: &str) {
        let mut pending = self.shared.lock();
        for (id, entry) in pending.extract_if(.., |_, entry| entry.run_id == run_id) {
            if !entry.abort_sent {
                self.shared.cancel_host(id);
            }
        }
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.shared.closed.load(Ordering::Acquire)
    }

    /// No further replies can arrive. Wake even calls that normally await a final acknowledgement.
    pub(crate) fn close(&self) {
        let mut pending = self.shared.lock();
        self.shared.closed.store(true, Ordering::Release);
        for (id, entry) in std::mem::take(&mut *pending) {
            if !entry.abort_sent {
                self.shared.cancel_host(id);
            }
        }
    }

    /// How many calls wait for a reply.
    #[must_use]
    pub fn pending_calls(&self) -> usize {
        self.shared.lock().len()
    }
}

fn error(kind: &str, message: &str) -> HostError {
    HostError {
        message: message.to_owned(),
        kind: Some(kind.to_owned()),
    }
}

/// A `model.stream` chunk as the loop event it becomes: text, thinking and tool-call deltas map to their variants, every
/// other event (block starts and ends, partial messages) travels as `HostEvent`.
#[must_use]
pub fn delta_of_chunk(payload: &Value) -> AssistantDelta {
    let Some(event) = payload.get("event") else {
        return AssistantDelta::HostEvent {
            event: payload.clone(),
        };
    };
    let text = |key: &str| event.get(key).and_then(Value::as_str).map(str::to_owned);
    let index = event
        .get("contentIndex")
        .and_then(Value::as_u64)
        .and_then(|raw| usize::try_from(raw).ok());
    let mapped = match (event.get("type").and_then(Value::as_str), index) {
        (Some("text_delta"), _) => text("delta").map(|delta| AssistantDelta::Text { delta }),
        (Some("thinking_delta"), _) => {
            text("delta").map(|delta| AssistantDelta::Thinking { delta })
        }
        (Some("toolcall_delta"), Some(index)) => {
            text("delta").map(|delta| AssistantDelta::ToolCallArguments { index, delta })
        }
        (Some("toolcall_start"), Some(index)) => event
            .pointer(&format!("/partial/content/{index}"))
            .and_then(|block| {
                Some(AssistantDelta::ToolCallStart {
                    index,
                    id: block.get("id")?.as_str()?.to_owned(),
                    name: block.get("name")?.as_str()?.to_owned(),
                })
            }),
        _ => None,
    };
    mapped.unwrap_or_else(|| AssistantDelta::HostEvent {
        event: event.clone(),
    })
}

#[cfg(test)]
#[path = "host_ports_tests.rs"]
mod tests;
