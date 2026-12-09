//! The calls of one assistant message (`agent-loop/tool-batch.ts`). Parallel (the default): calls are prepared in source
//! order, each runs shared or exclusive as `tool.prepare` says, `tool_execution_end` fires in completion order and the
//! result messages are recorded in source order. Sequential: one call after the other, each result recorded as it ends.
//! A cancel stops the batch and every call not reached still gets an aborted result.

use super::early::{EarlyEntry, EarlyPrep, EarlyRuns, early_outcome};
use super::messages::{merged_phases, tool_result_message};
use super::schedule::{Slot, ToolSchedule};
use super::tool_call::{Abort, Outcome, Prepared, UpdateGate, end_event, execute, prepare};
use super::{Ctx, Flow};
use futures_util::future::BoxFuture;
use futures_util::stream::{FuturesUnordered, StreamExt};
use octocode_core_contracts::events::AgentLoopEvent;
use octocode_core_contracts::host::NormalizedToolCall;
use serde_json::{Value, json};
use std::sync::Arc;
use tokio::time::Instant;

fn elapsed_ms(since: Instant) -> u64 {
    u64::try_from(since.elapsed().as_millis()).unwrap_or(u64::MAX)
}

/// What a batch hands back to the turn.
pub(crate) struct Batch {
    pub messages: Vec<Value>,
    /// Every result asked to stop (or a call halted): no request follows unless something is queued.
    pub terminate: bool,
    pub halted: bool,
}

type Task<'t> = BoxFuture<'t, (usize, Flow<Outcome>)>;

async fn start_event(ctx: &Ctx<'_>, call: &NormalizedToolCall) -> Flow<()> {
    ctx.events.typed(AgentLoopEvent::ToolExecutionStart {
        tool_call_id: call.id.clone(),
        tool_name: call.name.clone(),
        input: call.arguments.clone(),
    });
    ctx.events
        .emit(json!({
            "type": "tool_execution_start",
            "toolCallId": call.id,
            "toolName": call.name,
            "args": call.arguments,
        }))
        .await
}

async fn end_events(ctx: &Ctx<'_>, outcome: &mut Outcome) -> Flow<()> {
    outcome.timing.ended = Some(Instant::now());
    ctx.events.typed(AgentLoopEvent::ToolExecutionEnd {
        tool_call_id: outcome.call.id.clone(),
        tool_name: outcome.call.name.clone(),
        is_error: outcome.is_error,
        details: outcome.result.details.clone().filter(|d| !d.is_null()),
    });
    ctx.events.emit(end_event(outcome)).await
}

/// The result message of an outcome, announced as `message_start` and `message_end`.
async fn record(ctx: &Ctx<'_>, outcome: &Outcome) -> Flow<Value> {
    let message = tool_result_message(
        &outcome.call.id,
        &outcome.call.name,
        &outcome.result,
        outcome.is_error,
        outcome.duration_ms,
        merged_phases(
            outcome.result.phases.as_ref(),
            outcome.timing.queued_ms,
            outcome.timing.ended.map_or(0, elapsed_ms),
            outcome.timing.early,
        ),
    );
    ctx.events
        .emit(json!({ "type": "message_start", "message": message }))
        .await?;
    ctx.events
        // The host kept the object `message_start` announced: it is the result.
        .emit(json!({ "type": "message_end", "toolCallId": outcome.call.id }))
        .await?;
    Ok(message)
}

fn should_terminate(outcomes: &[Outcome]) -> bool {
    !outcomes.is_empty()
        && outcomes
            .iter()
            .all(|outcome| outcome.result.terminate == Some(true))
}

/// Records an aborted result for each call the loop did not reach, so every call has a start, an end and a result.
async fn skip_remaining(ctx: &Ctx<'_>, calls: &[NormalizedToolCall]) -> Flow<Vec<Outcome>> {
    let mut skipped = Vec::new();
    for call in calls {
        start_event(ctx, call).await?;
        let mut outcome = Outcome::aborted(call);
        end_events(ctx, &mut outcome).await?;
        skipped.push(outcome);
    }
    Ok(skipped)
}

/// Fails every call of a message cut by the output limit without running any: a salvaged call may hold arguments that
/// parse and validate but are silently incomplete. The host says why (`tool.prepare` of a cut message answers a blocked
/// result that names the limit and how much was cut off); a host that does not block the call gets the loop's own text.
pub(crate) async fn fail_truncated(
    ctx: &Ctx<'_>,
    calls: &[NormalizedToolCall],
    stop_reason: &str,
) -> Flow<Batch> {
    let abort = Abort {
        run: ctx.cancel,
        own: None,
    };
    let mut messages = Vec::new();
    for call in calls {
        start_event(ctx, call).await?;
        let mut outcome = match prepare(ctx, call, false, &abort).await {
            Prepared::Immediate { outcome, .. } if outcome.is_error => *outcome,
            _ => {
                let template = ctx
                    .texts
                    .truncated_turn
                    .as_deref()
                    .unwrap_or(FALLBACK_TRUNCATED);
                let text = template
                    .replace("{tool}", &call.name)
                    .replace("{stopReason}", stop_reason);
                let mut outcome = Outcome::error(call, text);
                outcome.result.details =
                    Some(json!({ "truncatedTurn": true, "stopReason": stop_reason }));
                outcome
            }
        };
        // A cut message never ends the run through its calls.
        outcome.result.terminate = None;
        end_events(ctx, &mut outcome).await?;
        messages.push(record(ctx, &outcome).await?);
    }
    Ok(Batch {
        messages,
        terminate: false,
        halted: false,
    })
}

/// Used only when the host sent no text.
const FALLBACK_TRUNCATED: &str = "Tool call `{tool}` was not executed: the turn hit the output limit (`stop_reason={stopReason}`).";

pub(crate) async fn execute_batch<'x>(
    ctx: &'x Ctx<'_>,
    calls: &[NormalizedToolCall],
    entries: &[Arc<EarlyEntry>],
    early: &mut EarlyRuns<'x, '_>,
) -> Flow<Batch> {
    if ctx.sequential {
        sequential(ctx, calls).await
    } else {
        parallel(ctx, calls, entries, early).await
    }
}

async fn sequential(ctx: &Ctx<'_>, calls: &[NormalizedToolCall]) -> Flow<Batch> {
    let abort = Abort {
        run: ctx.cancel,
        own: None,
    };
    let live = UpdateGate::live();
    let mut outcomes: Vec<Outcome> = Vec::new();
    let mut messages = Vec::new();
    let mut halted = false;
    for (index, call) in calls.iter().enumerate() {
        start_event(ctx, call).await?;
        let mut outcome = match prepare(ctx, call, false, &abort).await {
            Prepared::Immediate { outcome, halt } => {
                halted |= halt;
                *outcome
            }
            Prepared::Run {
                input,
                grace,
                launches_process,
                ..
            } => {
                execute(
                    ctx,
                    call,
                    input,
                    false,
                    grace,
                    launches_process,
                    &abort,
                    &live,
                )
                .await
            }
            Prepared::Deferred => Outcome::aborted(call),
        };
        end_events(ctx, &mut outcome).await?;
        messages.push(record(ctx, &outcome).await?);
        outcomes.push(outcome);
        if ctx.cancel.is_cancelled() || halted {
            for skipped in skip_remaining(ctx, &calls[index + 1..]).await? {
                messages.push(record(ctx, &skipped).await?);
                outcomes.push(skipped);
            }
            break;
        }
    }
    Ok(Batch {
        messages,
        terminate: halted || should_terminate(&outcomes),
        halted,
    })
}

/// What preparing one call of a parallel batch led to.
enum Step<'t> {
    /// The call runs (or joins an early run) on the schedule.
    Task(Task<'t>),
    /// The call ended in preparation; its end was reported.
    Done { outcome: Outcome, halt: bool },
    /// The run was cancelled at this call; its aborted end was reported and the rest is skipped.
    Aborted(Outcome),
}

async fn parallel<'x>(
    ctx: &'x Ctx<'_>,
    calls: &[NormalizedToolCall],
    entries: &[Arc<EarlyEntry>],
    early: &mut EarlyRuns<'x, '_>,
) -> Flow<Batch> {
    let mut schedule = ToolSchedule::default();
    let mut tasks: FuturesUnordered<Task<'_>> = FuturesUnordered::new();
    let mut results: Vec<Option<Outcome>> = vec![None; calls.len()];
    let mut halted = false;
    for (index, call) in calls.iter().enumerate() {
        let entry = entries.get(index).cloned();
        let step = prepare_step(ctx, index, call, entry, &mut schedule);
        tokio::pin!(step);
        let step = loop {
            tokio::select! {
                biased;
                step = &mut step => break step?,
                Some((at, outcome)) = tasks.next(), if !tasks.is_empty() => results[at] = Some(outcome?),
                () = early.drive(), if early.busy() => {}
            }
        };
        let stop_here = match step {
            Step::Task(task) => {
                tasks.push(task);
                ctx.cancel.is_cancelled()
            }
            Step::Done { outcome, halt } => {
                halted |= halt;
                results[index] = Some(outcome);
                ctx.cancel.is_cancelled() || halted
            }
            Step::Aborted(outcome) => {
                results[index] = Some(outcome);
                true
            }
        };
        if stop_here {
            early.abandon_remaining().await?;
            for (offset, skipped) in skip_remaining(ctx, &calls[index + 1..])
                .await?
                .into_iter()
                .enumerate()
            {
                results[index + 1 + offset] = Some(skipped);
            }
            break;
        }
    }
    loop {
        tokio::select! {
            biased;
            next = tasks.next() => match next {
                Some((at, outcome)) => results[at] = Some(outcome?),
                None => break,
            },
            () = early.drive(), if early.busy() => {}
        }
    }
    let outcomes: Vec<Outcome> = results.into_iter().flatten().collect();
    let mut messages = Vec::with_capacity(outcomes.len());
    for outcome in &outcomes {
        messages.push(record(ctx, outcome).await?);
    }
    Ok(Batch {
        messages,
        terminate: halted || should_terminate(&outcomes),
        halted,
    })
}

/// `tool_execution_start`, then the call's preparation (an early run's, or `tool.prepare`), then its place on the
/// schedule. The run itself is the returned task.
async fn prepare_step<'t>(
    ctx: &'t Ctx<'_>,
    index: usize,
    call: &'t NormalizedToolCall,
    entry: Option<Arc<EarlyEntry>>,
    schedule: &mut ToolSchedule,
) -> Flow<Step<'t>> {
    start_event(ctx, call).await?;
    if ctx.cancel.is_cancelled() {
        let mut outcome = Outcome::aborted(call);
        end_events(ctx, &mut outcome).await?;
        return Ok(Step::Aborted(outcome));
    }
    let abort = Abort {
        run: ctx.cancel,
        own: None,
    };
    let early_prep = match &entry {
        Some(entry) => Some(entry.preparation().await),
        None => None,
    };
    // A deferred early attempt left no trace: the call is prepared now, as any call that was not started early.
    let (entry, prepared) = match (entry, early_prep) {
        (Some(entry), Some(EarlyPrep::Running)) => {
            entry.consume();
            return Ok(join_early(ctx, index, entry, schedule.add(false)));
        }
        (Some(entry), Some(EarlyPrep::Immediate { outcome, halt })) => {
            entry.consume();
            (None, Prepared::Immediate { outcome, halt })
        }
        _ => (
            None::<Arc<EarlyEntry>>,
            prepare(ctx, call, false, &abort).await,
        ),
    };
    let _ = entry;
    match prepared {
        Prepared::Immediate { outcome, halt } => {
            let mut outcome = *outcome;
            end_events(ctx, &mut outcome).await?;
            Ok(Step::Done { outcome, halt })
        }
        Prepared::Run {
            exclusive,
            input,
            grace,
            launches_process,
        } => Ok(Step::Task(run_scheduled(
            ctx,
            index,
            call,
            input,
            grace,
            launches_process,
            schedule.add(exclusive),
        ))),
        Prepared::Deferred => {
            let mut outcome = Outcome::aborted(call);
            end_events(ctx, &mut outcome).await?;
            Ok(Step::Done {
                outcome,
                halt: false,
            })
        }
    }
}

/// An early call already runs, shared: it joins the schedule so a later exclusive call still waits for it.
fn join_early<'t>(
    ctx: &'t Ctx<'_>,
    index: usize,
    entry: Arc<EarlyEntry>,
    mut slot: Slot,
) -> Step<'t> {
    Step::Task(Box::pin(async move {
        slot.wait().await;
        entry.gate.attach(ctx, &entry.call).await;
        let mut outcome = early_outcome(&entry).await;
        // Its preparation overlapped the model's stream, so it did not delay the batch.
        outcome.timing.early = true;
        let ended = end_events(ctx, &mut outcome).await.map(|()| outcome);
        slot.finish();
        (index, ended)
    }))
}

fn run_scheduled<'t>(
    ctx: &'t Ctx<'_>,
    index: usize,
    call: &'t NormalizedToolCall,
    input: Value,
    grace: std::time::Duration,
    launches_process: bool,
    mut slot: Slot,
) -> Task<'t> {
    Box::pin(async move {
        let queued = Instant::now();
        slot.wait().await;
        let queued_ms = elapsed_ms(queued);
        let abort = Abort {
            run: ctx.cancel,
            own: None,
        };
        // A call reached after a cancel reports "Operation aborted" without running.
        let mut outcome = if ctx.cancel.is_cancelled() {
            Outcome::aborted(call)
        } else {
            execute(
                ctx,
                call,
                input,
                false,
                grace,
                launches_process,
                &abort,
                &UpdateGate::live(),
            )
            .await
        };
        outcome.timing.queued_ms = queued_ms;
        let ended = end_events(ctx, &mut outcome).await.map(|()| outcome);
        slot.finish();
        (index, ended)
    })
}
