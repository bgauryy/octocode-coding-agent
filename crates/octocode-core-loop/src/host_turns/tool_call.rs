//! One tool call of a host-backed run: `tool.prepare` decides how it runs, `tool.execute` runs it. After a cancel a tool
//! keeps its grace period and is then abandoned (`tool-abort` in `octocode_core_ai::policy::tool_abort`).

use super::messages::{error_result, progress_text, result_event_value};
use super::{Ctx, Flow};
use crate::host_ports::{CallEvent, KIND_CANCELLED};
use octocode_core_ai::cancellation::Cancellation;
use octocode_core_ai::policy::tool_abort::{ABANDONED_TEXT, grace_ms};
use octocode_core_contracts::events::AgentLoopEvent;
use octocode_core_contracts::host::{
    HostPort, HostToolResult, NormalizedToolCall, ToolExecuteRequest, ToolPrepareReply,
    ToolPrepareRequest, ToolRun,
};
use serde_json::{Value, json};
use std::time::Duration;
use tokio::time::Instant;

pub(crate) const ABORTED_TEXT: &str = "Operation aborted";

const BLOCKED_TEXT: &str = "Tool execution was blocked";

/// What cancels a call: the run, and for an early call also its own token (a discard).
#[derive(Clone, Copy)]
pub(crate) struct Abort<'a> {
    pub run: &'a Cancellation,
    pub own: Option<&'a Cancellation>,
}

impl Abort<'_> {
    pub(crate) fn is_set(&self) -> bool {
        self.run.is_cancelled() || self.own.is_some_and(Cancellation::is_cancelled)
    }

    pub(crate) async fn fired(&self) {
        match self.own {
            Some(own) => tokio::select! {
                () = self.run.cancelled() => {}
                () = own.cancelled() => {}
            },
            None => self.run.cancelled().await,
        }
    }
}

/// What only the runtime sees of a call's time (`ToolCallPhases`): the schedule wait, whether it started while the
/// model streamed, and when it ended (the result message is recorded once the batch returns).
#[derive(Clone, Copy, Debug, Default)]
pub(crate) struct Timing {
    pub queued_ms: u64,
    pub early: bool,
    pub ended: Option<Instant>,
}

/// How one call of a message ended.
#[derive(Clone, Debug)]
pub(crate) struct Outcome {
    pub call_id: String,
    pub name: String,
    /// The result is the host's `tool.execute` reply: the host holds it and need not be sent it back.
    pub from_host: bool,
    pub result: HostToolResult,
    pub is_error: bool,
    pub duration_ms: Option<u64>,
    pub timing: Timing,
}

impl Outcome {
    pub(crate) fn error(call: &NormalizedToolCall, text: impl Into<String>) -> Self {
        Self {
            call_id: call.id.clone(),
            name: call.name.clone(),
            from_host: false,
            result: error_result(text),
            is_error: true,
            duration_ms: None,
            timing: Timing::default(),
        }
    }

    pub(crate) fn aborted(call: &NormalizedToolCall) -> Self {
        Self::error(call, ABORTED_TEXT)
    }
}

/// What preparation decided.
pub(crate) enum Prepared {
    Run {
        exclusive: bool,
        input: Value,
        grace: Duration,
        /// Holds a shell permit while `tool.execute` runs.
        launches_process: bool,
    },
    /// The call ends here: blocked, unknown, aborted. `halt` ends the batch after it.
    Immediate { outcome: Box<Outcome>, halt: bool },
    /// An early attempt that did not start the call; nothing ran and nothing is reported.
    Deferred,
}

/// Asks the host how `call` runs (`tool.prepare`). An early attempt starts the call only for a `shared` answer that
/// says `mayStartEarly`; any other answer defers it.
pub(crate) async fn prepare(
    ctx: &Ctx<'_>,
    call: &NormalizedToolCall,
    early: bool,
    abort: &Abort<'_>,
) -> Prepared {
    let aborted = || Prepared::Immediate {
        outcome: Box::new(Outcome::aborted(call)),
        halt: false,
    };
    if abort.is_set() {
        return aborted();
    }
    let mut request = match serde_json::to_value(ToolPrepareRequest {
        tool_call_id: call.id.clone(),
        name: call.name.clone(),
        input: Value::Null,
        early,
    }) {
        Ok(request) => request,
        Err(err) => return immediate_error(call, err.to_string()),
    };
    request["input"] = call.arguments.clone();
    let mut open = match ctx.ports.open(&ctx.run_id, HostPort::ToolPrepare, request) {
        Ok(open) => open,
        Err(err) => return immediate_error(call, err.message),
    };
    let reply = loop {
        tokio::select! {
            biased;
            event = open.next() => match event {
                CallEvent::Chunk(_) => {}
                CallEvent::Reply(reply) => break reply,
            },
            () = abort.fired() => return aborted(),
        }
    };
    let reply = match reply {
        Ok(payload) => match serde_json::from_value::<ToolPrepareReply>(payload) {
            Ok(reply) => reply,
            Err(err) => {
                return immediate_error(call, format!("tool.prepare reply is malformed: {err}"));
            }
        },
        Err(err) if err.kind.as_deref() == Some(KIND_CANCELLED) && abort.is_set() => {
            return aborted();
        }
        Err(err) => return immediate_error(call, err.message),
    };
    // A run cancelled while the host prepared the call ends it as aborted, whatever the host answered.
    if abort.is_set() {
        return aborted();
    }
    let halt = reply.halt == Some(true);
    if reply.run == ToolRun::Blocked || halt {
        let mut result = reply.result.unwrap_or_else(|| error_result(BLOCKED_TEXT));
        result.is_error = true;
        if halt {
            result.terminate = Some(true);
        }
        return Prepared::Immediate {
            outcome: Box::new(Outcome {
                call_id: call.id.clone(),
                name: call.name.clone(),
                from_host: false,
                result,
                is_error: true,
                duration_ms: None,
                timing: Timing::default(),
            }),
            halt,
        };
    }
    if early && !(reply.run == ToolRun::Shared && reply.may_start_early == Some(true)) {
        return Prepared::Deferred;
    }
    Prepared::Run {
        exclusive: reply.run != ToolRun::Shared,
        input: reply.input.unwrap_or_else(|| call.arguments.clone()),
        grace: Duration::from_millis(grace_ms(reply.abort_grace_ms)),
        launches_process: reply.launches_process == Some(true),
    }
}

fn immediate_error(call: &NormalizedToolCall, text: String) -> Prepared {
    Prepared::Immediate {
        outcome: Box::new(Outcome::error(call, text)),
        halt: false,
    }
}

/// Where a running call's progress goes. An early call buffers it until the batch reaches the call and has sent
/// `tool_execution_start`; after that it goes out as it comes, in order.
pub(crate) struct UpdateGate {
    state: tokio::sync::Mutex<GateState>,
}

struct GateState {
    attached: bool,
    /// Progress is cumulative (each partial replaces the last), so only the latest one is kept.
    buffered: Option<Value>,
}

impl UpdateGate {
    pub(crate) fn live() -> Self {
        Self {
            state: tokio::sync::Mutex::new(GateState {
                attached: true,
                buffered: None,
            }),
        }
    }

    pub(crate) fn buffering() -> Self {
        Self {
            state: tokio::sync::Mutex::new(GateState {
                attached: false,
                buffered: None,
            }),
        }
    }

    /// A partial result: sent now, or kept until `attach`. A failing listener costs neither the tool's result nor the
    /// batch (as in `executePreparedToolCall`).
    pub(crate) async fn deliver(&self, ctx: &Ctx<'_>, call: &NormalizedToolCall, chunk: Value) {
        let partial = match chunk {
            Value::Object(mut map) if map.contains_key("partial") => {
                map.remove("partial").unwrap_or(Value::Null)
            }
            other => other,
        };
        let mut state = self.state.lock().await;
        if state.attached {
            let _ = send_update(ctx, call, partial).await;
        } else {
            state.buffered = Some(partial);
        }
    }

    /// Sends what was buffered, then lets later updates through.
    pub(crate) async fn attach(&self, ctx: &Ctx<'_>, call: &NormalizedToolCall) {
        let mut state = self.state.lock().await;
        if let Some(partial) = state.buffered.take() {
            let _ = send_update(ctx, call, partial).await;
        }
        state.attached = true;
    }
}

async fn send_update(ctx: &Ctx<'_>, call: &NormalizedToolCall, partial: Value) -> Flow<()> {
    let output = progress_text(&partial);
    ctx.events.typed(AgentLoopEvent::ToolExecutionUpdate {
        tool_call_id: call.id.clone(),
        output,
    });
    let mut event = json!({
        "type": "tool_execution_update",
        "toolCallId": call.id,
        "toolName": call.name,
        "args": call.arguments,
    });
    event["partialResult"] = partial;
    ctx.events.emit(event).await
}

/// Runs a prepared call through `tool.execute`. A cancel tells the host to abort the call; the tool then has `grace` to
/// settle and keep its own result, after which the call is abandoned and reports [`ABANDONED_TEXT`]. A call that
/// launches a process first waits for a shell permit (a cancel during that wait runs nothing) and holds it until the
/// host's reply, which comes after its process ended and was cleaned up, or until the call is abandoned.
pub(crate) async fn execute(
    ctx: &Ctx<'_>,
    call: &NormalizedToolCall,
    input: Value,
    early: bool,
    grace: Duration,
    launches_process: bool,
    abort: &Abort<'_>,
    updates: &UpdateGate,
) -> Outcome {
    let _permit = match ctx.processes.as_ref().filter(|_| launches_process) {
        Some(shells) => tokio::select! {
            biased;
            () = abort.fired() => return Outcome::aborted(call),
            permit = shells.acquire() => permit,
        },
        None => None,
    };
    let started = Instant::now();
    let elapsed = || u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
    let failed = |text: String| Outcome {
        call_id: call.id.clone(),
        name: call.name.clone(),
        from_host: false,
        result: error_result(text),
        is_error: true,
        duration_ms: Some(elapsed()),
        timing: Timing::default(),
    };
    let mut request = match serde_json::to_value(ToolExecuteRequest {
        tool_call_id: call.id.clone(),
        name: call.name.clone(),
        input: Value::Null,
        early: Some(early),
    }) {
        Ok(request) => request,
        Err(err) => return failed(format!("tool.execute request failed: {err}")),
    };
    request["input"] = input;
    let mut open = match ctx.ports.open(&ctx.run_id, HostPort::ToolExecute, request) {
        Ok(open) => open,
        Err(err) => return failed(err.message),
    };
    let mut deadline: Option<Instant> = None;
    let reply = loop {
        let grace_over = async {
            match deadline {
                Some(at) => tokio::time::sleep_until(at).await,
                None => std::future::pending().await,
            }
        };
        tokio::select! {
            biased;
            () = abort.fired(), if deadline.is_none() => {
                open.abort();
                deadline = Some(Instant::now() + grace);
            }
            () = grace_over => {
                // Dropping the call forgets its late reply, updates and errors.
                return Outcome {
                    call_id: call.id.clone(),
            name: call.name.clone(),
                    from_host: false,
                    result: error_result(ABANDONED_TEXT),
                    is_error: true,
                    duration_ms: Some(elapsed()),
                    timing: Timing::default(),
                };
            }
            event = open.next() => match event {
                CallEvent::Chunk(partial) => updates.deliver(ctx, call, partial).await,
                CallEvent::Reply(reply) => break reply,
            },
        }
    };
    match reply {
        Ok(payload) => match serde_json::from_value::<HostToolResult>(payload) {
            Ok(result) => Outcome {
                call_id: call.id.clone(),
                name: call.name.clone(),
                from_host: true,
                is_error: result.is_error,
                result,
                duration_ms: Some(elapsed()),
                timing: Timing::default(),
            },
            Err(err) => failed(format!("tool.execute reply is malformed: {err}")),
        },
        Err(err) if abort.is_set() && err.kind.as_deref() == Some(KIND_CANCELLED) => {
            failed(ABORTED_TEXT.to_owned())
        }
        Err(err) => failed(err.message),
    }
}

/// The `tool_execution_end` event of an outcome.
pub(crate) fn end_event(outcome: &Outcome) -> Value {
    let mut event = json!({
        "type": "tool_execution_end",
        "toolCallId": outcome.call_id,
        "toolName": outcome.name,
        "isError": outcome.is_error,
    });
    // A result the host made is the host's own object: only the runtime's results are sent.
    if !outcome.from_host
        && let Some(map) = event.as_object_mut()
    {
        map.insert("result".to_owned(), result_event_value(&outcome.result));
    }
    if let (Some(duration), Some(map)) = (outcome.duration_ms, event.as_object_mut()) {
        map.insert("durationMs".to_owned(), json!(duration));
    }
    event
}
