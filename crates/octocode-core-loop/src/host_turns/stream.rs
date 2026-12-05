//! One model request of a host-backed run: `model.stream` streams the assistant message as chunks, each of which
//! becomes the `message_start` / `message_update` / `message_end` events the agent loop emits
//! (`agent-loop/assistant-stream.ts`), awaited one at a time. The same chunks feed early start.

use super::early::EarlyRuns;
use super::messages::aborted_assistant;
use super::{Ctx, Flow, RunFailure};
use crate::host_ports::{CallEvent, KIND_CANCELLED, delta_of_chunk};
use octocode_core_contracts::events::AgentLoopEvent;
use octocode_core_contracts::host::{
    HostPort, ModelStreamReply, ModelStreamRequest, NormalizedMessage, NormalizedUsage,
};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::Instant;

/// How long a cancelled request waits for the provider's own aborted reply (it carries the partial message) before the
/// loop makes one from what it saw.
const ABORT_REPLY_WAIT: Duration = if cfg!(test) {
    Duration::from_millis(200)
} else {
    Duration::from_secs(2)
};

pub(crate) struct Streamed {
    pub message: Value,
    pub normalized: NormalizedMessage,
}

/// The reply a provider gives a request whose run was cancelled before it was sent, made without sending one.
pub(crate) async fn aborted_response(ctx: &Ctx<'_>) -> Flow<Streamed> {
    let message = aborted_assistant(&ctx.model, ctx.thinking.as_deref());
    announce(ctx, &message, false).await?;
    Ok(Streamed {
        normalized: aborted_normalized(),
        message,
    })
}

fn aborted_normalized() -> NormalizedMessage {
    NormalizedMessage {
        text: String::new(),
        tool_calls: Vec::new(),
        stop_reason: "aborted".to_owned(),
        usage: NormalizedUsage {
            input: 0,
            output: 0,
            cache_read: 0,
            cache_write: 0,
            total_tokens: 0,
            cost: None,
        },
        error_message: Some("Request was aborted".to_owned()),
    }
}

/// `message_start` (unless the stream already sent it) and `message_end` for a message that was not streamed.
async fn announce(ctx: &Ctx<'_>, message: &Value, started: bool) -> Flow<()> {
    if !started {
        ctx.events
            .emit(json!({ "type": "message_start", "message": message }))
            .await?;
    }
    ctx.events
        .emit(json!({ "type": "message_end", "message": message }))
        .await
}

/// Streams the assistant message. A cancel tells the host to abort the request; the message that ends the turn is the
/// provider's aborted reply.
///
/// # Errors
/// The host's failure to run the request, or a listener's failure on one of its events: the run fails with it.
pub(crate) async fn stream_assistant(
    ctx: &Ctx<'_>,
    early: &mut EarlyRuns<'_, '_>,
    turn: u32,
) -> Flow<Streamed> {
    // The host builds the request from its own context.
    let request = serde_json::to_value(ModelStreamRequest {})
        .map_err(|err| RunFailure(format!("model.stream request is not JSON: {err}")))?;
    // Only a run the host told to wait for its siblings' cache entry waits, and only before its first request.
    let mut leader = match &ctx.stagger {
        Some(stagger) if turn == 1 => {
            match stagger
                .gate
                .acquire(
                    stagger.key.as_deref(),
                    stagger.ttl,
                    Some(stagger.max_wait),
                    ctx.cancel,
                )
                .await
            {
                Ok(permit) => Some(permit),
                // Cancelled while waiting: no request is sent, the turn ends as a cancelled one does.
                Err(_) => return aborted_response(ctx).await,
            }
        }
        _ => None,
    };
    ctx.events.typed(AgentLoopEvent::MessageStart { turn });
    let mut open = ctx
        .ports
        .open(&ctx.run_id, HostPort::ModelStream, request)
        .map_err(|err| RunFailure(err.message))?;
    let mut partial: Option<Value> = None;
    let mut started = false;
    let mut responded = false;
    let mut deadline: Option<Instant> = None;
    loop {
        let reply_overdue = async {
            match deadline {
                Some(at) => tokio::time::sleep_until(at).await,
                None => std::future::pending().await,
            }
        };
        let event = tokio::select! {
            biased;
            event = open.next() => event,
            () = early.drive(), if early.busy() => continue,
            () = ctx.cancel.cancelled(), if deadline.is_none() => {
                open.abort();
                deadline = Some(Instant::now() + ABORT_REPLY_WAIT);
                continue;
            }
            () = reply_overdue => {
                return cut_stream(ctx, partial, started).await;
            }
        };
        match event {
            CallEvent::Chunk(chunk) => {
                // First response bytes: the provider's cache prefix is warm for the waiting siblings.
                if let Some(permit) = leader.as_mut() {
                    permit.mark_warm();
                }
                if !responded {
                    responded = true;
                    ctx.events.typed(AgentLoopEvent::MessageUpdate {
                        turn,
                        delta: delta_of_chunk(&chunk),
                    });
                }
                let Some(event) = chunk.get("event") else {
                    continue;
                };
                early.observe(event);
                match event.get("type").and_then(Value::as_str) {
                    Some("start") => {
                        let message = event.get("partial").cloned().unwrap_or(Value::Null);
                        partial = Some(message.clone());
                        started = true;
                        ctx.events
                            .emit(json!({ "type": "message_start", "message": message }))
                            .await?;
                    }
                    Some(
                        "text_start" | "text_delta" | "text_end" | "thinking_start"
                        | "thinking_delta" | "thinking_end" | "toolcall_start" | "toolcall_delta"
                        | "toolcall_end" | "content_update",
                    ) if partial.is_some() => {
                        // The host reads the streaming message from the delta's own `partial`, sent once.
                        let update = match event.get("partial") {
                            Some(message) => {
                                partial = Some(message.clone());
                                json!({ "type": "message_update", "assistantMessageEvent": event })
                            }
                            None => {
                                partial = Some(Value::Null);
                                json!({
                                    "type": "message_update",
                                    "assistantMessageEvent": event,
                                    "message": Value::Null,
                                })
                            }
                        };
                        ctx.events.emit(update).await?;
                    }
                    _ => {}
                }
            }
            CallEvent::Reply(Ok(payload)) => {
                let reply: ModelStreamReply = serde_json::from_value(payload)
                    .map_err(|err| RunFailure(format!("model.stream reply is malformed: {err}")))?;
                announce(ctx, &reply.message, started).await?;
                return Ok(Streamed {
                    message: reply.message,
                    normalized: reply.normalized,
                });
            }
            CallEvent::Reply(Err(err)) => {
                if err.kind.as_deref() == Some(KIND_CANCELLED) && ctx.cancel.is_cancelled() {
                    return cut_stream(ctx, partial, started).await;
                }
                return Err(RunFailure(err.message));
            }
        }
    }
}

/// A cancelled request the provider never answered: the turn ends with what was streamed, marked aborted.
async fn cut_stream(ctx: &Ctx<'_>, partial: Option<Value>, started: bool) -> Flow<Streamed> {
    let message = match partial {
        Some(Value::Object(mut map)) => {
            map.insert("stopReason".to_owned(), json!("aborted"));
            map.insert("errorMessage".to_owned(), json!("Request was aborted"));
            Value::Object(map)
        }
        _ => aborted_assistant(&ctx.model, ctx.thinking.as_deref()),
    };
    announce(ctx, &message, started).await?;
    Ok(Streamed {
        normalized: aborted_normalized(),
        message,
    })
}
