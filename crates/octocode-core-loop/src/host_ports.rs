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
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc;

/// `HostError::kind` of a call stopped by its run's cancellation or by the run ending.
pub const KIND_CANCELLED: &str = "cancelled";
/// `HostError::kind` of a call whose reply can no longer arrive (the channel closed).
pub const KIND_CLOSED: &str = "closed";

/// What the host sent for one call, in arrival order: one queue keeps chunks ahead of the reply.
enum Inbound {
    Chunk(Value),
    Reply(Result<Value, HostError>),
}

struct Pending {
    run_id: String,
    inbound: mpsc::UnboundedSender<Inbound>,
}

struct Shared {
    events_tx: mpsc::UnboundedSender<PoolEvent>,
    pending: Mutex<BTreeMap<String, Pending>>,
    next_id: AtomicU64,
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
            .send(PoolEvent::HostCancel(HostCancel { call_id }));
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
    inbound: mpsc::UnboundedReceiver<Inbound>,
    settled: bool,
}

impl OpenCall {
    /// The next chunk, or the reply. Cancel-safe: nothing is lost when the future is dropped.
    pub async fn next(&mut self) -> CallEvent {
        match self.inbound.recv().await {
            Some(Inbound::Chunk(payload)) => CallEvent::Chunk(payload),
            Some(Inbound::Reply(result)) => {
                self.settled = true;
                CallEvent::Reply(result)
            }
            None => {
                // `end_run` dropped the entry: the host was told already.
                self.settled = true;
                CallEvent::Reply(Err(error(KIND_CANCELLED, "run ended")))
            }
        }
    }

    /// Tells the host to abort the call and keeps the call open: the host may still reply (a tool that stops in its
    /// grace period reports its own result). The call is not aborted a second time when it is dropped.
    pub fn abort(&mut self) {
        if !self.settled {
            self.settled = true;
            self.shared.cancel_host(self.call_id.clone());
        }
    }

    /// Forgets the call without telling the host: a reply that arrives later is ignored.
    pub fn detach(mut self) {
        self.settled = true;
    }
}

impl Drop for OpenCall {
    fn drop(&mut self) {
        let removed = self.shared.lock().remove(&self.call_id).is_some();
        if removed && !self.settled {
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
    pub fn new(events_tx: mpsc::UnboundedSender<PoolEvent>) -> Self {
        Self {
            shared: Arc::new(Shared {
                events_tx,
                pending: Mutex::new(BTreeMap::new()),
                next_id: AtomicU64::new(1),
            }),
        }
    }

    /// Opens a call: sends the `host_call` and returns the handle that reads what the host answers. A call that is
    /// dropped before its reply is aborted on the host.
    ///
    /// # Errors
    /// An error of kind `closed` when the channel to the host is gone.
    pub fn open(
        &self,
        run_id: &str,
        port: HostPort,
        payload: Value,
    ) -> Result<OpenCall, HostError> {
        let id = self.shared.next_id.fetch_add(1, Ordering::Relaxed);
        let call_id = format!("hc-{id}");
        let (tx, rx) = mpsc::unbounded_channel();
        self.shared.lock().insert(
            call_id.clone(),
            Pending {
                run_id: run_id.to_owned(),
                inbound: tx,
            },
        );
        let mut open = OpenCall {
            shared: Arc::clone(&self.shared),
            call_id: call_id.clone(),
            inbound: rx,
            settled: false,
        };
        let sent = self.shared.events_tx.send(PoolEvent::HostCall(HostCall {
            call_id,
            run_id: run_id.to_owned(),
            port,
            payload,
        }));
        if sent.is_err() {
            open.settled = true;
            return Err(error(KIND_CLOSED, "host channel closed"));
        }
        Ok(open)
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
        let mut open = self.open(run_id, port, payload)?;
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

    /// Delivers a chunk of the host to its call. A call that is unknown (settled, cancelled) ignores it.
    pub fn handle_chunk(&self, chunk: HostChunk) {
        if let Some(pending) = self.shared.lock().get(&chunk.call_id) {
            let _ = pending.inbound.send(Inbound::Chunk(chunk.payload));
        }
    }

    /// Delivers the reply of the host to its call. A call that is unknown (settled, cancelled) ignores it.
    pub fn handle_reply(&self, reply: HostReply) {
        if let Some(pending) = self.shared.lock().remove(&reply.call_id) {
            let _ = pending.inbound.send(Inbound::Reply(reply.result));
        }
    }

    /// Ends every call of a run: each resolves as `cancelled` and the host is told to abort it.
    pub fn end_run(&self, run_id: &str) {
        let ended: Vec<String> = {
            let mut map = self.shared.lock();
            let ids: Vec<String> = map
                .iter()
                .filter(|(_, pending)| pending.run_id == run_id)
                .map(|(id, _)| id.clone())
                .collect();
            for id in &ids {
                map.remove(id);
            }
            ids
        };
        for call_id in ended {
            self.shared.cancel_host(call_id);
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
mod tests {
    use super::*;

    #[test]
    fn open_assigns_monotonic_call_ids_without_uuid() {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let ports = HostPorts::new(tx);
        let call_a = ports
            .open("run-1", HostPort::Echo, Value::Null)
            .expect("open first call");
        let call_b = ports
            .open("run-1", HostPort::Echo, Value::Null)
            .expect("open second call");

        let first = match rx.try_recv().expect("first event") {
            PoolEvent::HostCall(call) => call.call_id,
            other => panic!("unexpected event: {other:?}"),
        };
        let second = match rx.try_recv().expect("second event") {
            PoolEvent::HostCall(call) => call.call_id,
            other => panic!("unexpected event: {other:?}"),
        };
        assert_eq!(first, "hc-1");
        assert_eq!(second, "hc-2");

        call_a.detach();
        call_b.detach();
    }
}
