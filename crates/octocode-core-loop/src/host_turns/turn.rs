//! The sequencer of a host-backed run: the order of the steps of `runLoop` in `agent-loop.ts`, with the host serving
//! each step through ports. The host keeps the canonical messages; the runtime decides what comes next: the turn
//! boundaries, steering and follow-up drain points, tool scheduling, cancel and termination.

use super::early::EarlyRuns;
use super::messages::{failure_assistant, user_message};
use super::stream::{Streamed, aborted_response, stream_assistant};
use super::tool_batch::{execute_batch, fail_truncated};
use super::{Ctx, Flow, RunFailure};
use crate::cache_ledger::{CacheLedger, now_ms};
use crate::queues::TurnQueues;
use octocode_core_contracts::events::AgentLoopEvent;
use octocode_core_contracts::host::{
    HostPort, InputKind, TurnBeginReply, TurnBeginRequest, TurnFinishReply, TurnFinishRequest,
    TurnPollReply, TurnPollRequest, TurnPrepareReply, TurnPrepareRequest,
};
use octocode_core_contracts::messages::TokenUsage;
use serde_json::{Value, json};
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

/// A message cut by the output limit (the host's stop reasons and the common wire spellings).
fn is_truncated(stop_reason: &str) -> bool {
    crate::session_loop::is_truncated_stop_reason(stop_reason)
}

pub(crate) struct Totals {
    pub usage: TokenUsage,
    pub cost: Option<f64>,
    pub requests: u32,
    pub last_text: String,
}

pub(crate) struct Run<'x, 'c> {
    pub ctx: &'x Ctx<'c>,
    pub queues: TurnQueues,
    pub ledger: Option<Arc<Mutex<CacheLedger>>>,
    /// Every message the run added: committed input, assistant messages, tool results (`agent_end`'s `messages`).
    new_messages: Vec<Value>,
    pub totals: Totals,
    /// Steering the host's last `turn.finish` reply held; read at the poll that follows it.
    host_steering: Vec<Value>,
    /// Follow-ups the host's `turn.finish` replies held, one reply's worth per poll.
    host_follow_ups: VecDeque<Vec<Value>>,
    /// `agent_end` was sent (or was being sent when it failed): nothing is reported after it.
    agent_end_sent: bool,
}

/// What the turn after `turn.finish` does.
struct Boundary {
    proceed: bool,
    explicit: bool,
    messages: Vec<Value>,
}

impl<'x, 'c> Run<'x, 'c> {
    pub(crate) fn new(
        ctx: &'x Ctx<'c>,
        queues: TurnQueues,
        ledger: Option<Arc<Mutex<CacheLedger>>>,
    ) -> Self {
        Self {
            ctx,
            queues,
            ledger,
            new_messages: Vec::new(),
            totals: Totals {
                usage: TokenUsage::default(),
                cost: None,
                requests: 0,
                last_text: String::new(),
            },
            host_steering: Vec::new(),
            host_follow_ups: VecDeque::new(),
            agent_end_sent: false,
        }
    }

    /// Steering at a poll point: what the host's `turn.finish` reply held, else the runtime's queue (so a one-at-a-time
    /// queue is not read twice in one turn).
    fn poll_steering(&mut self) -> Vec<Value> {
        if !self.host_steering.is_empty() {
            return std::mem::take(&mut self.host_steering);
        }
        self.queues
            .drain_steering()
            .iter()
            .map(|text| user_message(text))
            .collect()
    }

    /// Follow-ups, polled only when the run would otherwise stop, and never after a cancel.
    fn poll_follow_ups(&mut self) -> Vec<Value> {
        if self.ctx.cancel.is_cancelled() {
            return Vec::new();
        }
        while let Some(batch) = self.host_follow_ups.pop_front() {
            if !batch.is_empty() {
                return batch;
            }
        }
        self.queues
            .drain_follow_up()
            .iter()
            .map(|text| user_message(text))
            .collect()
    }

    async fn agent_end(&mut self) -> Flow<()> {
        self.agent_end_sent = true;
        let messages = self.new_messages.clone();
        let mut event = json!({ "type": "agent_end", "messages": messages });
        // Messages a host reply drained that no poll read: the host puts them back in its queues.
        let steering = std::mem::take(&mut self.host_steering);
        let follow_ups: Vec<Value> = self.host_follow_ups.drain(..).flatten().collect();
        if !steering.is_empty() {
            event["unreadSteering"] = Value::Array(steering);
        }
        if !follow_ups.is_empty() {
            event["unreadFollowUps"] = Value::Array(follow_ups);
        }
        self.ctx.events.emit(event).await
    }

    async fn turn_start(&self, turn: u32) -> Flow<()> {
        self.ctx.events.typed(AgentLoopEvent::TurnStart { turn });
        self.ctx.events.emit(json!({ "type": "turn_start" })).await
    }

    /// Commits a batch: each message is announced and becomes part of the run. A message the host sent is kept as it
    /// came.
    async fn commit(&mut self, messages: Vec<Value>) -> Flow<()> {
        for message in messages {
            self.ctx
                .events
                .emit(json!({ "type": "message_start", "message": message }))
                .await?;
            self.ctx
                .events
                .emit(json!({ "type": "message_end", "message": message }))
                .await?;
            self.new_messages.push(message);
        }
        Ok(())
    }

    async fn call<Req: serde::Serialize, Rep: serde::de::DeserializeOwned>(
        &self,
        port: HostPort,
        request: &Req,
    ) -> Flow<Rep> {
        let payload = serde_json::to_value(request).map_err(|err| {
            RunFailure(format!("{} request is not JSON: {err}", port.wire_name()))
        })?;
        let mut open = self
            .ctx
            .ports
            .open(&self.ctx.run_id, port, payload)
            .map_err(|err| RunFailure(err.message))?;
        loop {
            match open.next().await {
                crate::host_ports::CallEvent::Chunk(_) => {}
                crate::host_ports::CallEvent::Reply(Ok(payload)) => {
                    return serde_json::from_value(payload).map_err(|err| {
                        RunFailure(format!("{} reply is malformed: {err}", port.wire_name()))
                    });
                }
                crate::host_ports::CallEvent::Reply(Err(err)) => {
                    return Err(RunFailure(err.message));
                }
            }
        }
    }

    /// Runs the loop to its end (`agent_end` sent). The caller ends a run that failed.
    pub(crate) async fn drive(
        &mut self,
        prompts: Vec<Value>,
        kind: InputKind,
        continue_from_context: bool,
    ) -> Flow<()> {
        self.ctx.events.typed(AgentLoopEvent::AgentStart {
            session_id: self.ctx.run_id.clone(),
        });
        self.ctx
            .events
            .emit(json!({ "type": "agent_start" }))
            .await?;
        self.turn_start(1).await?;

        // A steer typed while the run waited to start joins the first request, after the prompt.
        let mut pending = prompts;
        let prompt_count = pending.len();
        pending.extend(self.poll_steering());
        let prompt_count =
            (pending.len() > prompt_count && prompt_count > 0).then_some(prompt_count);
        let mut kind = if pending.is_empty() || continue_from_context {
            InputKind::Steer
        } else {
            kind
        };
        let mut boundary: Vec<Value> = Vec::new();
        let mut explicit = false;
        let mut turn = 0_u32;
        let mut first = true;

        loop {
            let mut has_more = true;
            while has_more || !pending.is_empty() {
                turn += 1;
                let aborted = self.ctx.cancel.is_cancelled();
                let selected = !pending.is_empty();
                let mut input = std::mem::take(&mut boundary);
                input.append(&mut pending);
                if !first {
                    // The host prepares the turn, then listeners see it start, then its input is committed.
                    let prepared: TurnPrepareReply = self
                        .call(
                            HostPort::TurnPrepare,
                            &TurnPrepareRequest {
                                turn,
                                pending_input: input.clone(),
                                kind: Some(kind),
                                aborted: aborted.then_some(true),
                            },
                        )
                        .await?;
                    if !selected {
                        // Preparation can be long: pick up steering queued while it ran.
                        input.extend(prepared.messages.unwrap_or_default());
                        input.extend(self.poll_steering());
                    }
                    self.turn_start(turn).await?;
                }
                let begin: TurnBeginReply = self
                    .call(
                        HostPort::TurnBegin,
                        &TurnBeginRequest {
                            turn,
                            first,
                            pending_input: input.clone(),
                            kind: Some(kind),
                            prompt_count: prompt_count
                                .filter(|_| first)
                                .and_then(|count| u32::try_from(count).ok()),
                            aborted: aborted.then_some(true),
                        },
                    )
                    .await?;
                first = false;
                kind = InputKind::Steer;
                let batch = begin.messages.unwrap_or(input);
                if begin.stop.is_some() || !begin.proceed {
                    // A cancelled run commits nothing it was told to stop on.
                    if !self.ctx.cancel.is_cancelled() {
                        self.commit(batch).await?;
                    }
                    return self.agent_end().await;
                }
                self.commit(batch).await?;

                let ctx = self.ctx;
                let mut early = EarlyRuns::new(ctx, true);
                // A request on a cancelled run is not sent: the turn ends with the aborted reply a provider gives.
                let streamed = if ctx.cancel.is_cancelled() {
                    aborted_response(ctx).await?
                } else {
                    match stream_assistant(ctx, &mut early, turn).await {
                        Ok(streamed) => streamed,
                        Err(err) => {
                            let _ = early.discard().await;
                            return Err(err);
                        }
                    }
                };
                let Streamed {
                    message,
                    normalized,
                } = streamed;
                self.new_messages.push(message.clone());
                self.totals.requests += 1;
                let usage = TokenUsage {
                    input: normalized.usage.input,
                    output: normalized.usage.output,
                    cache_read: normalized.usage.cache_read,
                    cache_write: normalized.usage.cache_write,
                    total_tokens: normalized.usage.total_tokens,
                };
                self.totals.usage = self.totals.usage.add(usage);
                if let Some(cost) = normalized.usage.cost {
                    self.totals.cost = Some(self.totals.cost.unwrap_or(0.0) + cost);
                }
                if !normalized.text.trim().is_empty() {
                    self.totals.last_text.clone_from(&normalized.text);
                }
                if let Some(ledger) = &self.ledger
                    && let Ok(mut ledger) = ledger.lock()
                {
                    ledger.record_reply(now_ms(), usage);
                }
                let stop_reason = normalized.stop_reason.clone();
                let cut = matches!(stop_reason.as_str(), "error" | "aborted");
                // A message cut by error, abort or the output limit runs none of its calls, early ones included.
                if cut || is_truncated(&stop_reason) {
                    early.discard().await?;
                }
                if cut {
                    // The reply is still a drain: what it held and nothing read comes back on `agent_end`.
                    let finish: TurnFinishReply = self
                        .call(
                            HostPort::TurnFinish,
                            &TurnFinishRequest {
                                turn,
                                message: message.clone(),
                                tool_results: Vec::new(),
                            },
                        )
                        .await?;
                    let _ = self.take_decision(finish);
                    self.ctx
                        .events
                        .typed(AgentLoopEvent::TurnEnd { turn, usage });
                    self.ctx
                        .events
                        .emit(json!({ "type": "turn_end", "message": message, "toolResults": [] }))
                        .await?;
                    return self.agent_end().await;
                }

                let calls = &normalized.tool_calls;
                let mut results = Vec::new();
                let (mut terminate, mut halted) = (false, false);
                if calls.is_empty() {
                    early.dispose().await?;
                } else {
                    let batch = if is_truncated(&stop_reason) {
                        fail_truncated(ctx, calls, &stop_reason).await
                    } else {
                        match early.take(calls).await {
                            Ok(taken) => execute_batch(ctx, calls, &taken, &mut early).await,
                            Err(err) => Err(err),
                        }
                    };
                    let batch = match batch {
                        Ok(batch) => batch,
                        Err(err) => {
                            let _ = early.discard().await;
                            return Err(err);
                        }
                    };
                    early.dispose().await?;
                    results = batch.messages;
                    terminate = batch.terminate;
                    halted = batch.halted;
                }
                has_more = !terminate && !calls.is_empty();
                self.new_messages.extend(results.iter().cloned());

                let aborted_before = self.ctx.cancel.is_cancelled();
                let finish: TurnFinishReply = self
                    .call(
                        HostPort::TurnFinish,
                        &TurnFinishRequest {
                            turn,
                            message: message.clone(),
                            tool_results: results.clone(),
                        },
                    )
                    .await?;
                self.ctx
                    .events
                    .typed(AgentLoopEvent::TurnEnd { turn, usage });
                self.ctx
                    .events
                    .emit(json!({ "type": "turn_end", "message": message, "toolResults": results }))
                    .await?;
                let decision = self.take_decision(finish);
                // A run cancelled during its tools goes on to record the interruption; one cancelled by the turn
                // boundary itself, a decision to end, or a halted batch stops here.
                if (!aborted_before && self.ctx.cancel.is_cancelled())
                    || !decision.proceed
                    || halted
                {
                    return self.agent_end().await;
                }
                explicit = decision.explicit;
                if !decision.messages.is_empty() {
                    boundary = decision.messages;
                    has_more = true;
                }
                // The queue polls come after the listeners saw `turn_end`.
                self.poll_host(turn, has_more).await?;
                pending = self.poll_steering();
                if has_more || !pending.is_empty() {
                    explicit = false;
                }
            }

            // The run would stop here: follow-ups come first, then a turn the host asked for.
            let follow_ups = self.poll_follow_ups();
            if !follow_ups.is_empty() {
                explicit = false;
                pending = follow_ups;
                kind = InputKind::FollowUp;
                continue;
            }
            if explicit {
                explicit = false;
                continue;
            }
            break;
        }
        self.agent_end().await
    }

    /// `turn.poll`: what the host's queues hold at this turn boundary, read after `turn_end`.
    async fn poll_host(&mut self, turn: u32, has_more: bool) -> Flow<()> {
        let polled: TurnPollReply = self
            .call(HostPort::TurnPoll, &TurnPollRequest { turn, has_more })
            .await?;
        self.host_steering
            .extend(polled.steering.unwrap_or_default());
        if let Some(follow_ups) = polled.follow_ups
            && !follow_ups.is_empty()
        {
            self.host_follow_ups.push_back(follow_ups);
        }
        Ok(())
    }

    fn take_decision(&mut self, finish: TurnFinishReply) -> Boundary {
        self.host_steering
            .extend(finish.steering.unwrap_or_default());
        if let Some(follow_ups) = finish.follow_ups
            && !follow_ups.is_empty()
        {
            self.host_follow_ups.push_back(follow_ups);
        }
        Boundary {
            proceed: finish.proceed,
            explicit: finish.explicit == Some(true),
            messages: finish.messages.unwrap_or_default(),
        }
    }

    /// Ends a run whose loop failed with a failure message and `agent_end` (`endWithFailure`). The host may be what
    /// failed, so a failure of these events is not reported again.
    pub(crate) async fn end_with_failure(&mut self, error: &str) {
        // A run whose `agent_end` failed in a listener is over: the failure is not announced after its end.
        if self.agent_end_sent {
            return;
        }
        let message = failure_assistant(&self.ctx.model, error, self.ctx.cancel.is_cancelled());
        let events = &self.ctx.events;
        let _ = async {
            events
                .emit(json!({ "type": "message_start", "message": message }))
                .await?;
            events
                .emit(json!({ "type": "message_end", "message": message }))
                .await?;
            events
                .emit(json!({ "type": "turn_end", "message": message, "toolResults": [] }))
                .await?;
            events
                .emit(json!({ "type": "agent_end", "messages": [message] }))
                .await
        }
        .await;
    }
}
