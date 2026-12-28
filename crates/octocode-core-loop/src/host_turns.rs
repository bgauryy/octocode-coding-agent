//! A run the runtime sequences for a host that keeps the canonical messages (the main session). The loop here follows
//! the TypeScript agent loop step for step (`packages/agent/src/agent-loop.ts`): the host serves each step through the
//! `turn.begin`, `turn.finish`, `tool.prepare`, `tool.execute`, `model.stream` and `event` ports, and the loop decides
//! the order of steps, tool scheduling, steering and follow-up points, cancel and termination.

mod early;
mod events;
mod messages;
mod next_steps;
mod schedule;
mod stream;
mod tool_batch;
mod tool_call;
mod turn;

use crate::cache_ledger::CacheLedger;
use crate::host_ports::HostPorts;
use crate::queues::TurnQueues;
use crate::session_loop::SessionLoopSummary;
use events::Events;
use octocode_core_ai::cancellation::Cancellation;
use octocode_core_ai::stagger::PrefixStagger;
use octocode_core_contracts::events::AgentLoopEvent;
use octocode_core_contracts::host::{HostTurns, InputKind, ModelRef, ToolExecutionMode};
use octocode_core_contracts::rpc::LoopTexts;
use octocode_core_tools::shell_semaphore::ShellSemaphore;
use std::sync::{Arc, Mutex};
use std::time::Duration;

/// A run that waits for its siblings' cache entry before its first request: the leader of a prompt-cache key warms
/// the provider's prefix, and followers wait (at most `max_wait`) for its first response bytes.
#[derive(Clone)]
pub(crate) struct Stagger {
    pub gate: PrefixStagger,
    pub key: Option<String>,
    pub ttl: Duration,
    pub max_wait: Duration,
}

/// A failure that ends the run: the host could not serve a port, or a listener of an event failed.
#[derive(Debug)]
pub(crate) struct RunFailure(pub String);

pub(crate) type Flow<T> = Result<T, RunFailure>;

/// What a host-backed run reads on every step.
pub(crate) struct Ctx<'c> {
    pub ports: HostPorts,
    pub run_id: String,
    pub model: ModelRef,
    pub thinking: Option<String>,
    pub cancel: &'c Cancellation,
    pub events: Events<'c>,
    pub texts: LoopTexts,
    pub sequential: bool,
    pub early_start: bool,
    pub stagger: Option<Stagger>,
    /// The shell limit process-launching calls take a permit of; `None`: they never wait (the main session).
    pub processes: Option<ShellSemaphore>,
    /// The host's delta lane named by the run's start request, when the runtime holds it.
    pub lane: Option<Arc<dyn crate::delta_lane::DeltaLane>>,
}

/// What `AgentSessionLoop` hands over to run a host-backed run.
pub(crate) struct HostTurnsInput {
    pub ports: HostPorts,
    pub run_id: String,
    pub session_id: String,
    pub model: ModelRef,
    pub thinking: Option<String>,
    pub texts: LoopTexts,
    pub turns: HostTurns,
    pub queues: TurnQueues,
    pub ledger: Option<Arc<Mutex<CacheLedger>>>,
    pub stagger: Option<Stagger>,
    pub processes: Option<ShellSemaphore>,
}

pub(crate) async fn run<F>(
    input: HostTurnsInput,
    cancel: &Cancellation,
    mut on_event: F,
) -> SessionLoopSummary
where
    F: FnMut(AgentLoopEvent) + Send,
{
    let HostTurnsInput {
        ports,
        run_id,
        session_id,
        model,
        thinking,
        texts,
        turns,
        queues,
        ledger,
        stagger,
        processes,
    } = input;
    let sequential = turns.tool_execution == Some(ToolExecutionMode::Sequential);
    let lane = turns
        .delta_lane
        .as_deref()
        .and_then(crate::delta_lane::resolve);
    let events = Events::new(
        ports.clone(),
        run_id.clone(),
        cancel,
        lane.clone(),
        &mut on_event,
    );
    let ctx = Ctx {
        lane,
        ports,
        run_id,
        model,
        thinking,
        cancel,
        events,
        texts,
        sequential,
        early_start: turns.early_start.unwrap_or(false),
        stagger,
        processes,
    };
    let mut run = turn::Run::new(&ctx, queues, ledger);
    let kind = turns.input_kind.unwrap_or(InputKind::Initial);
    let failure = run
        .drive(turns.input, kind, turns.continue_from_context == Some(true))
        .await
        .err();
    if let Some(RunFailure(error)) = &failure {
        run.end_with_failure(error).await;
    }
    // A failed run may end with deltas the lane still holds: the host hears them before the run settles.
    ctx.events.flush_lane();
    let totals = run.totals;
    ctx.events.typed(AgentLoopEvent::AgentSettled {
        session_id,
        turns: totals.requests,
        usage: totals.usage,
        error: failure.as_ref().map(|failure| failure.0.clone()),
    });
    SessionLoopSummary {
        text: totals.last_text,
        usage: totals.usage,
        requests: totals.requests,
        exposed: false,
        cancelled: cancel.is_cancelled(),
        error: failure.map(|failure| failure.0),
        session_file: None,
        cost: totals.cost,
    }
}
