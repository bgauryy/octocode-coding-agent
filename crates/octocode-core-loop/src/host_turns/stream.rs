//! One model request of a host-backed run: `model.stream` streams the assistant message as chunks, each of which
//! becomes the `message_start` / `message_update` / `message_end` events the agent loop emits
//! (`agent-loop/assistant-stream.ts`), awaited one at a time. The same chunks feed early start.

use super::early::EarlyRuns;
use super::events::UNACKED_LIMIT;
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
    pub normalized: NormalizedMessage,
    pub next_steps_raw: Option<String>,
}

/// The reply a provider gives a request whose run was cancelled before it was sent, made without sending one.
pub(crate) async fn aborted_response(ctx: &Ctx<'_>) -> Flow<Streamed> {
    let message = aborted_assistant(&ctx.model, ctx.thinking.as_deref());
    ctx.events.announce(message, false).await?;
    Ok(Streamed {
        normalized: aborted_normalized(),
        next_steps_raw: None,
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
    let request = serde_json::to_value(ModelStreamRequest {
        max_pending_updates: std::num::NonZeroU32::new(SNAPSHOT_WINDOW),
    })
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
    // The message's text and thinking deltas go through the host's lane: the host said so when it started the message.
    let mut lane_message = false;
    // Whether a non-blank delta has crossed + when any delta last crossed (`LANE_CROSSING`).
    let mut crossed: (bool, Option<Instant>) = (false, None);
    // Deltas the lane took since the last update that crossed: the host forwarded each, and drops those entries.
    let mut lane_skipped: u64 = 0;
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
            () = ctx.cancel.cancelled(), if deadline.is_none() => {
                open.abort();
                deadline = Some(Instant::now() + ABORT_REPLY_WAIT);
                continue;
            }
            () = reply_overdue => {
                return cut_stream(ctx, partial, started).await;
            }
            // A continuous stream must not starve cancellation or a runnable
            // early tool. drive polls pending tools and yields at their next wait.
            () = early.drive(), if early.busy() => continue,
            event = open.next() => event,
        };
        match event {
            CallEvent::Chunk(mut chunk) => {
                // First response bytes: the provider's cache prefix is warm for the waiting siblings.
                if let Some(mut permit) = leader.take() {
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
                        started = true;
                        lane_message = chunk.get("lane") == Some(&Value::Bool(true));
                        if lane_message && ctx.lane.is_none() {
                            return Err(RunFailure(
                                "the host took a message's deltas through a lane the runtime does not hold".to_owned(),
                            ));
                        }
                        let message = chunk["event"]
                            .get_mut("partial")
                            .map(Value::take)
                            .unwrap_or(Value::Null);
                        partial = Some(message.clone());
                        ctx.events.start_message(message).await?;
                    }
                    Some(
                        "text_start" | "text_delta" | "text_end" | "thinking_start"
                        | "thinking_delta" | "thinking_end" | "toolcall_start" | "toolcall_delta"
                        | "toolcall_end" | "content_update",
                    ) if partial.is_some() => {
                        // The host reads the streaming message from the event's own `partial`, sent once. An event
                        // the host sent without one (a delta, a text start or end, a tool call's end) takes the
                        // message the host kept for it, and is applied to the partial kept here, so a cut stream
                        // ends with everything that streamed.
                        match (event.get("partial"), partial.as_mut()) {
                            (Some(message), _) => partial = Some(message.clone()),
                            (None, Some(kept)) => apply_delta(kept, event),
                            (None, None) => {}
                        }
                        // Report skipped snapshots before the host fills its window, even on a burst
                        // of blank deltas with no timer crossing. Otherwise each side waits for the other.
                        if lane_message
                            && lane_skipped < u64::from(SNAPSHOT_WINDOW - 1)
                            && lane_due(&mut crossed, event)
                            && feed_lane(ctx, event)
                        {
                            lane_skipped += 1;
                            continue;
                        }
                        let mut update = json!({ "type": "message_update" });
                        update["assistantMessageEvent"] = chunk["event"].take();
                        if lane_skipped > 0 {
                            update["laneSkipped"] = json!(std::mem::take(&mut lane_skipped));
                        }
                        if lane_message {
                            ctx.events.emit_awaited(update).await?;
                        } else {
                            ctx.events.emit(update).await?;
                        }
                    }
                    _ => {}
                }
            }
            CallEvent::Reply(Ok(payload)) => {
                let reply: ModelStreamReply = serde_json::from_value(payload)
                    .map_err(|err| RunFailure(format!("model.stream reply is malformed: {err}")))?;
                ctx.events.announce(reply.message, started).await?;
                return Ok(Streamed {
                    normalized: reply.normalized,
                    next_steps_raw: reply.next_steps_raw,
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

/// Allow a second batch to be in flight while the host processes an acknowledgement.
const SNAPSHOT_WINDOW: u32 = 128;
const _: () = assert!(SNAPSHOT_WINDOW as usize == UNACKED_LIMIT * 2);

/// How often a delta of a lane message crosses as an event anyway: the host's model-wait watch counts the request's
/// silence from the events it hears, and its replay guard marks an attempt that showed text by the first text delta.
const LANE_CROSSING: Duration = Duration::from_millis(250);

/// Whether this delta may go to the lane: the first non-blank text delta, and one in every [`LANE_CROSSING`], cross to
/// the host as events (`crossed` records when).
fn lane_due(crossed: &mut (bool, Option<Instant>), event: &Value) -> bool {
    let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
    if !matches!(kind, "text_delta" | "thinking_delta") {
        return true;
    }
    let blank = event
        .get("delta")
        .and_then(Value::as_str)
        .is_none_or(|delta| delta.trim().is_empty());
    let (seen_non_blank, last_crossed) = crossed;
    let first_non_blank = !*seen_non_blank && !blank;
    let periodic = last_crossed.is_some_and(|at| at.elapsed() >= LANE_CROSSING);
    let first_blank_heartbeat = last_crossed.is_none() && blank;
    let due = first_non_blank || periodic;
    if first_non_blank {
        *seen_non_blank = true;
    }
    if due || first_blank_heartbeat {
        *last_crossed = Some(Instant::now());
    }
    !due
}

/// Gives a text or thinking delta to the host's lane; false for every other event, which goes to the host as usual.
/// A delta the lane refuses is not sent either: the host has no record of it, and the message's end carries the text.
fn feed_lane(ctx: &Ctx<'_>, event: &Value) -> bool {
    let Some(lane) = &ctx.lane else {
        return false;
    };
    let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
    if !matches!(kind, "text_delta" | "thinking_delta") {
        return false;
    }
    let index = event
        .get("contentIndex")
        .and_then(Value::as_u64)
        .and_then(|raw| usize::try_from(raw).ok());
    let delta = event.get("delta").and_then(Value::as_str);
    let (Some(index), Some(delta)) = (index, delta) else {
        return false;
    };
    lane.append(kind, index, delta);
    true
}

/// Apply an event sent without its `partial` to the kept message: a delta extends its block's field, a text start
/// opens an empty block, a text end gives the block its whole text and a tool call's end gives the whole call. The block
/// is opened when the message does not have it yet.
fn apply_delta(message: &mut Value, event: &Value) {
    let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
    let Some(index) = event
        .get("contentIndex")
        .and_then(Value::as_u64)
        .and_then(|raw| usize::try_from(raw).ok())
    else {
        return;
    };
    let Some(content) = message.get_mut("content").and_then(Value::as_array_mut) else {
        return;
    };
    if kind == "toolcall_end" {
        if let Some(call) = event.get("toolCall") {
            if index == content.len() {
                content.push(call.clone());
            } else if let Some(slot) = content.get_mut(index) {
                *slot = call.clone();
            }
        }
        return;
    }
    let (block_type, field) = match kind {
        "text_start" | "text_delta" | "text_end" => ("text", "text"),
        "thinking_delta" => ("thinking", "thinking"),
        // Arguments parse only once whole: the streamed JSON is kept as the provider keeps it.
        "toolcall_delta" => ("toolCall", "partialJson"),
        _ => return,
    };
    if index == content.len() {
        content.push(json!({ "type": block_type, field: "" }));
    }
    let Some(block) = content.get_mut(index).and_then(Value::as_object_mut) else {
        return;
    };
    let text = match kind {
        "text_start" => return,
        "text_end" => event.get("content").and_then(Value::as_str),
        _ => event.get("delta").and_then(Value::as_str),
    };
    let Some(text) = text else { return };
    match block.get_mut(field) {
        Some(Value::String(kept)) if kind != "text_end" => kept.push_str(text),
        _ => {
            block.insert(field.to_owned(), Value::String(text.to_owned()));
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
    ctx.events.announce(message, started).await?;
    Ok(Streamed {
        normalized: aborted_normalized(),
        next_steps_raw: None,
    })
}
