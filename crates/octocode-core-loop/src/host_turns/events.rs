//! Agent events of a host-backed run: each goes to the host's `event` port, and the loop waits for the reply where
//! the TypeScript agent waits for its listeners (`agent/event-delivery.ts`): every event is awaited, except the
//! streaming deltas (`message_update`, `tool_execution_update`): the host queues those in order and answers at once,
//! and every [`UNACKED_LIMIT`]th one is awaited, which bounds the host's queue (the runtime blocks there until the
//! listeners caught up, it never drops one). After a cancel no delta is awaited.

use super::{Flow, RunFailure};
use octocode_core_ai::cancellation::Cancellation;
use octocode_core_contracts::events::AgentLoopEvent;
use octocode_core_contracts::host::{EventRequest, HostPort};
use serde_json::Value;
use std::sync::Mutex;
use std::sync::atomic::{AtomicUsize, Ordering};

use crate::delta_lane::DeltaLane;
use crate::host_ports::{CallEvent, HostPorts};
use std::sync::Arc;

/// Streaming deltas: a later event carries their final state, so no listener's answer for one is needed to finish.
fn released_on_abort(event: &Value) -> bool {
    matches!(
        event.get("type").and_then(Value::as_str),
        Some("message_update" | "tool_execution_update")
    )
}

/// Streaming deltas the host may hold unanswered before the next one is awaited.
pub(crate) const UNACKED_LIMIT: usize = 64;

pub(crate) struct Events<'a> {
    ports: HostPorts,
    run_id: String,
    cancel: &'a Cancellation,
    /// Deltas sent since the host last answered an event.
    unacked: AtomicUsize,
    /// Where the deltas of a message the host took through its lane go; applied before any other event is sent.
    lane: Option<Arc<dyn DeltaLane>>,
    /// The typed stream the pool's progress and the run table read.
    sink: Mutex<&'a mut (dyn FnMut(AgentLoopEvent) + Send + 'a)>,
}

impl<'a> Events<'a> {
    pub(crate) fn new(
        ports: HostPorts,
        run_id: String,
        cancel: &'a Cancellation,
        lane: Option<Arc<dyn DeltaLane>>,
        sink: &'a mut (dyn FnMut(AgentLoopEvent) + Send + 'a),
    ) -> Self {
        Self {
            ports,
            run_id,
            cancel,
            unacked: AtomicUsize::new(0),
            lane,
            sink: Mutex::new(sink),
        }
    }

    /// Applies the deltas the lane holds.
    pub(crate) fn flush_lane(&self) {
        if let Some(lane) = &self.lane {
            lane.flush();
        }
    }

    pub(crate) fn typed(&self, event: AgentLoopEvent) {
        if let Ok(mut sink) = self.sink.lock() {
            (*sink)(event);
        }
    }

    /// Whether this delta is awaited: after a cancel never, else every [`UNACKED_LIMIT`]th, which waits for the queue.
    fn must_ack(&self) -> bool {
        if self.cancel.is_cancelled() {
            return false;
        }
        let sent = self.unacked.fetch_add(1, Ordering::Relaxed) + 1;
        if sent < UNACKED_LIMIT {
            return false;
        }
        self.unacked.store(0, Ordering::Relaxed);
        true
    }

    /// Sends `event` to the host and waits for its listeners, in order: the next event is not sent before this returns.
    ///
    /// # Errors
    /// A listener's failure, which the TypeScript agent also lets fail the run.
    pub(crate) async fn emit(&self, event: Value) -> Flow<()> {
        self.emit_with(event, false).await
    }

    /// [`Self::emit`] for an update of a message whose deltas go through the lane: awaited, so the lane applies no
    /// later delta before the host's projection took this one (it would then show the text out of order).
    pub(crate) async fn emit_awaited(&self, event: Value) -> Flow<()> {
        self.emit_with(event, true).await
    }

    async fn emit_with(&self, event: Value, awaited: bool) -> Flow<()> {
        // The host hears the lane's deltas before this event, as it would have heard them one by one.
        self.flush_lane();
        let releasable = released_on_abort(&event);
        let ack = if releasable && !awaited {
            self.must_ack()
        } else {
            // The host answers this one after everything before it: its queue is empty again.
            self.unacked.store(0, Ordering::Relaxed);
            true
        };
        let request = serde_json::to_value(EventRequest { event, ack })
            .map_err(|err| RunFailure(format!("event is not JSON: {err}")))?;
        let mut call = self
            .ports
            .open(&self.run_id, HostPort::Event, request)
            .map_err(|err| RunFailure(err.message))?;
        if !ack {
            call.detach();
            return Ok(());
        }
        loop {
            let next = if releasable {
                tokio::select! {
                    biased;
                    event = call.next() => event,
                    () = self.cancel.cancelled() => {
                        // The listener may still finish; the run stops waiting for it.
                        call.detach();
                        return Ok(());
                    }
                }
            } else {
                call.next().await
            };
            match next {
                CallEvent::Chunk(_) => {}
                CallEvent::Reply(Ok(_)) => return Ok(()),
                CallEvent::Reply(Err(err)) => return Err(RunFailure(err.message)),
            }
        }
    }
}
