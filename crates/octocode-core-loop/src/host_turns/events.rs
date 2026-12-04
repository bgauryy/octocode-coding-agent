//! Agent events of a host-backed run: each goes to the host's `event` port, and the loop waits for the reply where
//! the TypeScript agent waits for its listeners (`agent/event-delivery.ts`): every event is awaited, except that after
//! a cancel `message_update` and `tool_execution_update` are not.

use super::{Flow, RunFailure};
use octocode_core_ai::cancellation::Cancellation;
use octocode_core_contracts::events::AgentLoopEvent;
use octocode_core_contracts::host::{EventRequest, HostPort};
use serde_json::Value;
use std::sync::Mutex;

use crate::host_ports::{CallEvent, HostPorts};

/// Streaming deltas: a later event carries their final state, so no listener's answer for one is needed to finish.
fn released_on_abort(event: &Value) -> bool {
    matches!(
        event.get("type").and_then(Value::as_str),
        Some("message_update" | "tool_execution_update")
    )
}

pub(crate) struct Events<'a> {
    ports: HostPorts,
    run_id: String,
    cancel: &'a Cancellation,
    /// The typed stream the pool's progress and the run table read.
    sink: Mutex<&'a mut (dyn FnMut(AgentLoopEvent) + Send + 'a)>,
}

impl<'a> Events<'a> {
    pub(crate) fn new(
        ports: HostPorts,
        run_id: String,
        cancel: &'a Cancellation,
        sink: &'a mut (dyn FnMut(AgentLoopEvent) + Send + 'a),
    ) -> Self {
        Self {
            ports,
            run_id,
            cancel,
            sink: Mutex::new(sink),
        }
    }

    pub(crate) fn typed(&self, event: AgentLoopEvent) {
        if let Ok(mut sink) = self.sink.lock() {
            (*sink)(event);
        }
    }

    /// Sends `event` to the host and waits for its listeners, in order: the next event is not sent before this returns.
    ///
    /// # Errors
    /// A listener's failure, which the TypeScript agent also lets fail the run.
    pub(crate) async fn emit(&self, event: Value) -> Flow<()> {
        let releasable = released_on_abort(&event);
        let ack = !(releasable && self.cancel.is_cancelled());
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
