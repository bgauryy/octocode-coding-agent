//! The host port channel on the Rust side: `HostPorts::call` asks the TypeScript host to run a port for a run and
//! waits for its reply, forwarding the chunks the host streams meanwhile. The wire frames are the contract types in
//! `octocode_core_contracts::host`; they travel as `PoolEvent::HostCall` / `HostCancel` out and
//! `PoolCommand::HostChunk` / `HostReply` in.

use octocode_core_ai::cancellation::Cancellation;
use octocode_core_ai::stream::{CompletedAssistantTurn, ProviderError};
use octocode_core_ai::transport::{ModelTransport, TransportTurn, TurnFuture, TurnRequest};
use octocode_core_contracts::events::AssistantDelta;
use octocode_core_contracts::host::{
    HostCall, HostCancel, HostChunk, HostError, HostPort, HostReply, ModelRef, ModelStreamOptions,
    ModelStreamReply, ModelStreamRequest,
};
use octocode_core_contracts::messages::{AgentMessage, TokenUsage, ToolCall};
use octocode_core_contracts::rpc::PoolEvent;
use serde_json::Value;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use tokio::sync::mpsc;
use uuid::Uuid;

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

/// Removes a call's entry when its future ends, however it ends; a call dropped before it settled also tells the
/// host to abort.
struct CallGuard {
    shared: Arc<Shared>,
    call_id: String,
    settled: bool,
}

impl Drop for CallGuard {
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
            }),
        }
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
        let call_id = Uuid::new_v4().to_string();
        let (tx, mut rx) = mpsc::unbounded_channel();
        self.shared.lock().insert(
            call_id.clone(),
            Pending {
                run_id: run_id.to_owned(),
                inbound: tx,
            },
        );
        let mut guard = CallGuard {
            shared: Arc::clone(&self.shared),
            call_id: call_id.clone(),
            settled: false,
        };
        let sent = self.shared.events_tx.send(PoolEvent::HostCall(HostCall {
            call_id,
            run_id: run_id.to_owned(),
            port,
            payload,
        }));
        if sent.is_err() {
            guard.settled = true;
            return Err(error(KIND_CLOSED, "host channel closed"));
        }
        loop {
            tokio::select! {
                biased;
                () = cancel.cancelled() => {
                    // The guard removes the entry and tells the host.
                    return Err(error(KIND_CANCELLED, "cancelled"));
                }
                inbound = rx.recv() => match inbound {
                    Some(Inbound::Chunk(payload)) => on_chunk(payload),
                    Some(Inbound::Reply(result)) => {
                        guard.settled = true;
                        return result;
                    }
                    None => {
                        // `end_run` dropped the entry: the host was told already.
                        guard.settled = true;
                        return Err(error(KIND_CANCELLED, "run ended"));
                    }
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

// ---------------------------------------------------------------------------------------------------------------
// The host model transport
// ---------------------------------------------------------------------------------------------------------------

/// Streams the model through the `model.stream` port: the host maps the request onto its provider SDK and sends the
/// events back as chunks. The reply's `message` is kept untouched; the loop decides on `normalized`.
pub struct HostModelTransport {
    ports: HostPorts,
    run_id: String,
    model: ModelRef,
    options: ModelStreamOptions,
}

impl HostModelTransport {
    #[must_use]
    pub const fn new(
        ports: HostPorts,
        run_id: String,
        model: ModelRef,
        options: ModelStreamOptions,
    ) -> Self {
        Self {
            ports,
            run_id,
            model,
            options,
        }
    }
}

fn failure(message: impl Into<String>) -> ProviderError {
    ProviderError {
        message: message.into(),
        status: None,
        retry_after: None,
        cancelled: false,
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

/// The turn a `model.stream` reply stands for, or the error it reports. A reply that reports an error kind or stops
/// with `error` / `aborted` is an error: `rate_limit` is a 429 with the host's retry delay, so the loop's existing rate
/// limit retry handles it.
fn turn_of_reply(
    reply: ModelStreamReply,
    cancel: &Cancellation,
) -> Result<TransportTurn, ProviderError> {
    let normalized = reply.normalized;
    let failed = normalized.error_kind.is_some()
        || matches!(normalized.stop_reason.as_str(), "error" | "aborted");
    if failed {
        let rate_limited = normalized.error_kind.as_deref() == Some("rate_limit");
        return Err(ProviderError {
            message: normalized
                .error_message
                .unwrap_or_else(|| format!("model request ended with {}", normalized.stop_reason)),
            status: rate_limited.then_some(429),
            retry_after: normalized
                .retry_after_ms
                .map(std::time::Duration::from_millis),
            cancelled: normalized.stop_reason == "aborted" && cancel.is_cancelled(),
        });
    }
    let message: AgentMessage = serde_json::from_value(reply.message).map_err(|err| {
        failure(format!(
            "model.stream reply message is not a message: {err}"
        ))
    })?;
    let usage = TokenUsage {
        input: normalized.usage.input,
        output: normalized.usage.output,
        cache_read: normalized.usage.cache_read,
        cache_write: normalized.usage.cache_write,
        total_tokens: normalized.usage.total_tokens,
    };
    Ok(TransportTurn {
        turn: CompletedAssistantTurn {
            text: normalized.text,
            thinking: message.thinking(),
            tool_calls: normalized
                .tool_calls
                .into_iter()
                .map(|call| ToolCall {
                    id: call.id,
                    name: call.name,
                    arguments: call.arguments,
                })
                .collect(),
            usage,
            stop_reason: normalized.stop_reason,
        },
        message: Some(message),
        cost: normalized.usage.cost,
    })
}

impl ModelTransport for HostModelTransport {
    fn stream_turn<'a>(
        &'a self,
        request: TurnRequest<'a>,
        cancel: &'a Cancellation,
        on_delta: &'a mut (dyn FnMut(AssistantDelta) + Send),
        _on_early_call: &'a mut (dyn FnMut(ToolCall) + Send),
    ) -> TurnFuture<'a> {
        Box::pin(async move {
            if cancel.is_cancelled() {
                return Err(ProviderError {
                    message: "Cancelled".to_owned(),
                    status: None,
                    retry_after: None,
                    cancelled: true,
                });
            }
            let messages = request
                .messages
                .iter()
                .map(serde_json::to_value)
                .collect::<Result<Vec<_>, _>>()
                .map_err(|err| failure(format!("history is not JSON: {err}")))?;
            let payload = serde_json::to_value(ModelStreamRequest {
                model: self.model.clone(),
                system_prompt: request.system_prompt.to_owned(),
                messages,
                tools: request.tools.to_vec(),
                options: self.options.clone(),
            })
            .map_err(|err| failure(format!("model.stream request is not JSON: {err}")))?;
            let reply = self
                .ports
                .call(
                    &self.run_id,
                    HostPort::ModelStream,
                    payload,
                    |chunk| on_delta(delta_of_chunk(&chunk)),
                    cancel,
                )
                .await
                .map_err(|err| ProviderError {
                    cancelled: err.kind.as_deref() == Some(KIND_CANCELLED),
                    message: err.message,
                    status: None,
                    retry_after: None,
                })?;
            let reply: ModelStreamReply = serde_json::from_value(reply)
                .map_err(|err| failure(format!("model.stream reply is malformed: {err}")))?;
            turn_of_reply(reply, cancel)
        })
    }
}
