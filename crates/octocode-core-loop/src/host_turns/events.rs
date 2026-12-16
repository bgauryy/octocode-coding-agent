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
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use tokio::time::{Duration, Instant};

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
    abort_deadline: OnceLock<Instant>,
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
            abort_deadline: OnceLock::new(),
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

    /// After cancellation, give the host a bounded chance to finish bookkeeping.
    /// One deadline covers all remaining turn and event acknowledgements. Running
    /// tools keep their own declared abort grace.
    pub(crate) async fn acknowledgement(
        &self,
        call: &mut crate::host_ports::OpenCall,
    ) -> Flow<CallEvent> {
        tokio::select! {
            biased;
            event = call.next() => Ok(event),
            () = self.cancel.cancelled() => {
                let until = self.abort_deadline.get_or_init(|| Instant::now() + Duration::from_secs(2));
                tokio::time::timeout_at(*until, call.next()).await
                    .map_err(|_| RunFailure("Host did not acknowledge cancellation".into()))
            }
        }
    }

    /// Preserve the start/end pair for non-streamed messages. When the
    /// provider already announced the start, transfer the final tree directly.
    pub(crate) async fn announce(&self, message: Value, started: bool) -> Flow<()> {
        if !started {
            self.start_message(message.clone()).await?;
        }
        let mut end = serde_json::json!({"type":"message_end"});
        end["message"] = message;
        self.emit(end).await
    }

    pub(crate) async fn start_message(&self, message: Value) -> Flow<()> {
        let mut start = serde_json::json!({"type":"message_start"});
        start["message"] = message;
        self.emit(start).await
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
        // Serialize the envelope, moving the potentially large event tree into
        // it. Re-serializing Value would duplicate every string and nested block.
        let mut request = serde_json::to_value(EventRequest {
            event: Value::Null,
            ack,
        })
        .map_err(|err| RunFailure(format!("event is not JSON: {err}")))?;
        request["event"] = event;
        if !ack {
            return self
                .ports
                .send_delta(&self.run_id, request)
                .map_err(|err| RunFailure(err.message));
        }
        let mut call = self
            .ports
            .open(&self.run_id, HostPort::Event, request)
            .map_err(|err| RunFailure(err.message))?;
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
                self.acknowledgement(&mut call).await?
            };
            match next {
                CallEvent::Chunk(_) => {}
                CallEvent::Reply(Ok(_)) => return Ok(()),
                CallEvent::Reply(Err(err)) => return Err(RunFailure(err.message)),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use octocode_core_contracts::{host::HostReply, rpc::PoolEvent};
    use tokio::{sync::mpsc, task::JoinSet};

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn parallel_updates_preserve_order_and_acknowledgement_boundaries() {
        tokio::time::timeout(Duration::from_secs(30), parallel_updates())
            .await
            .expect("all streams settle without losing an acknowledgement");
    }

    async fn parallel_updates() {
        let runs = 100;
        let per_run = UNACKED_LIMIT
            * if std::env::var_os("OCTOCODE_STRESS_EVENTS").is_some() {
                32
            } else {
                2
            };
        let (tx, mut rx) = mpsc::channel(crate::pool::DEFAULT_EVENT_CAPACITY);
        let ports = HostPorts::new(tx);
        let mut jobs = JoinSet::new();
        for run in 0..runs {
            let ports = ports.clone();
            jobs.spawn(async move {
                let cancel = Cancellation::new();
                let mut sink = |_| {};
                let events = Events::new(ports, run.to_string(), &cancel, None, &mut sink);
                for index in 0..per_run {
                    let event = serde_json::json!({
                        "type": "message_update",
                        "assistantMessageEvent": {
                            "type": "text_delta", "delta": "abcdefghijk",
                            "contentIndex": 0, "index": index
                        }
                    });
                    events.emit(event).await.expect("event");
                }
            });
        }
        let mut received = vec![0; runs];
        for _ in 0..runs * per_run {
            let Some(PoolEvent::HostCall(call)) = rx.recv().await else {
                panic!("expected event")
            };
            let count = &mut received[call.run_id.parse::<usize>().expect("run id")];
            assert_eq!(
                call.payload["event"]["assistantMessageEvent"]["index"],
                *count
            );
            *count += 1;
            let ack = *count % UNACKED_LIMIT == 0;
            assert_eq!(call.payload["ack"], ack);
            if ack {
                ports.handle_reply(HostReply {
                    call_id: call.call_id,
                    result: Ok(Value::Null),
                });
            }
        }
        while let Some(job) = jobs.join_next().await {
            job.expect("worker");
        }
        assert_eq!(received, vec![per_run; runs]);
        assert_eq!(ports.pending_calls(), 0);
    }
}
