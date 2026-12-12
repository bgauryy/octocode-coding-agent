//! Early start (`agent-loop/early-start.ts`): a call whose content block ended while the model still streams may start
//! at once when the host's `tool.prepare` says so. A call counts as settled once a later block starts, so an
//! output-limit cut, which only ever ends the last block, never reaches a started call. Calls are prepared one after
//! the other: an answer that does not start a call also withdraws the calls queued behind it.

use super::tool_call::{Abort, Outcome, Prepared, UpdateGate, execute, prepare};
use super::{Ctx, Flow};
use futures_util::future::BoxFuture;
use futures_util::stream::{FuturesUnordered, StreamExt};
use octocode_core_ai::cancellation::Cancellation;
use octocode_core_contracts::events::AgentLoopEvent;
use octocode_core_contracts::host::NormalizedToolCall;
use serde_json::{Value, json};
use std::sync::{Arc, Mutex};
use tokio::sync::oneshot;

/// How an early call's preparation settled.
pub(crate) enum EarlyPrep {
    /// Nothing ran; the batch prepares the call as any other.
    Deferred,
    /// The call ended in preparation (blocked, aborted).
    Immediate { outcome: Box<Outcome>, halt: bool },
    /// The call is running.
    Running,
}

#[derive(Default)]
struct Inner {
    prep: Option<oneshot::Receiver<EarlyPrep>>,
    exec: Option<oneshot::Receiver<Outcome>>,
    consumed: bool,
    discarded: bool,
    /// The host may have observed preparation and has not deferred it.
    prepared: bool,
}

/// One call started before its message ended.
pub(crate) struct EarlyEntry {
    pub(crate) call: NormalizedToolCall,
    pub(crate) gate: UpdateGate,
    own: Cancellation,
    inner: Mutex<Inner>,
}

impl EarlyEntry {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.inner
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
    }

    /// Waits for the preparation. An entry whose run was dropped reads as deferred.
    pub(crate) async fn preparation(&self) -> EarlyPrep {
        let rx = self.lock().prep.take();
        match rx {
            Some(rx) => rx.await.unwrap_or(EarlyPrep::Deferred),
            None => EarlyPrep::Deferred,
        }
    }

    /// Waits for the running call's outcome; `None` when its run was dropped.
    pub(crate) async fn executed(&self) -> Option<Outcome> {
        let rx = self.lock().exec.take()?;
        rx.await.ok()
    }

    /// The batch took the call: cleanup leaves it to the batch's schedule.
    pub(crate) fn consume(&self) {
        self.lock().consumed = true;
    }

    /// Aborts a call the batch did not take. Returns whether the host should hear it was discarded: its preparation
    /// ran (and may have asked a person), so the host closes what it opened.
    fn abandon(&self) -> Option<bool> {
        let mut inner = self.lock();
        if inner.consumed || inner.discarded {
            return None;
        }
        inner.discarded = true;
        self.own.cancel();
        Some(inner.prepared)
    }
}

type Pool<'x> = FuturesUnordered<BoxFuture<'x, ()>>;

pub(crate) struct EarlyRuns<'x, 'c> {
    ctx: &'x Ctx<'c>,
    enabled: bool,
    closed: bool,
    /// `(content index, tool call)` of blocks that ended and are not settled yet.
    ended: Vec<(u64, Value)>,
    entries: Vec<Arc<EarlyEntry>>,
    /// Resolves with whether the last preparation closed early starts.
    chain: Option<oneshot::Receiver<bool>>,
    pool: Pool<'x>,
}

const BLOCK_STARTS: [&str; 3] = ["text_start", "thinking_start", "toolcall_start"];

impl<'x, 'c> EarlyRuns<'x, 'c> {
    pub(crate) fn new(ctx: &'x Ctx<'c>, enabled: bool) -> Self {
        Self {
            ctx,
            enabled: enabled && ctx.early_start && !ctx.sequential,
            closed: false,
            ended: Vec::new(),
            entries: Vec::new(),
            chain: None,
            pool: FuturesUnordered::new(),
        }
    }

    /// Whether started calls are in flight and need polling.
    pub(crate) fn busy(&self) -> bool {
        !self.pool.is_empty()
    }

    /// Advances the started calls. Never resolves when none is in flight.
    pub(crate) async fn drive(&mut self) {
        if self.pool.is_empty() {
            std::future::pending::<()>().await;
        }
        self.pool.next().await;
    }

    /// Feed every event of the assistant stream, in order.
    pub(crate) fn observe(&mut self, event: &Value) {
        if !self.enabled || self.closed {
            return;
        }
        let kind = event.get("type").and_then(Value::as_str).unwrap_or("");
        let index = event.get("contentIndex").and_then(Value::as_u64);
        if kind == "toolcall_end" {
            if let (Some(index), Some(call)) = (index, event.get("toolCall")) {
                self.ended.push((index, call.clone()));
            }
            return;
        }
        let Some(index) = index else { return };
        if !BLOCK_STARTS.contains(&kind) {
            return;
        }
        let (settled, rest): (Vec<_>, Vec<_>) = std::mem::take(&mut self.ended)
            .into_iter()
            .partition(|(at, _)| *at < index);
        self.ended = rest;
        for (_, call) in settled {
            self.consider(call);
        }
    }

    fn consider(&mut self, mut raw: Value) {
        if self.closed {
            return;
        }
        let call = match (
            raw.get("id").and_then(Value::as_str),
            raw.get("name").and_then(Value::as_str),
        ) {
            // A call whose arguments did not parse is never started.
            (Some(id), Some(name)) if raw.get("argumentsError").is_none_or(Value::is_null) => {
                NormalizedToolCall {
                    id: id.to_owned(),
                    name: name.to_owned(),
                    arguments: raw
                        .get_mut("arguments")
                        .map(Value::take)
                        .unwrap_or(Value::Null),
                }
            }
            _ => {
                self.closed = true;
                return;
            }
        };
        if !call.arguments.is_object() {
            self.closed = true;
            return;
        }
        let (prep_tx, prep_rx) = oneshot::channel();
        let (exec_tx, exec_rx) = oneshot::channel();
        let (chain_tx, chain_rx) = oneshot::channel();
        let before = self.chain.replace(chain_rx);
        let entry = Arc::new(EarlyEntry {
            call,
            gate: UpdateGate::buffering(),
            own: Cancellation::new(),
            inner: Mutex::new(Inner {
                prep: Some(prep_rx),
                exec: Some(exec_rx),
                ..Inner::default()
            }),
        });
        self.entries.push(Arc::clone(&entry));
        let ctx = self.ctx;
        self.pool.push(Box::pin(async move {
            let abort = Abort {
                run: ctx.cancel,
                own: Some(&entry.own),
            };
            let closed_before = match before {
                Some(rx) => rx.await.unwrap_or(true),
                None => false,
            };
            let prepared = if closed_before {
                Prepared::Deferred
            } else {
                entry.lock().prepared = true;
                prepare(ctx, &entry.call, true, &abort).await
            };
            let _ = chain_tx.send(matches!(
                prepared,
                Prepared::Deferred | Prepared::Immediate { halt: true, .. }
            ));
            match prepared {
                Prepared::Deferred => {
                    entry.lock().prepared = false;
                    let _ = prep_tx.send(EarlyPrep::Deferred);
                }
                Prepared::Immediate { outcome, halt } => {
                    let _ = prep_tx.send(EarlyPrep::Immediate { outcome, halt });
                }
                Prepared::Run {
                    input,
                    grace,
                    launches_process,
                    ..
                } => {
                    let _ = prep_tx.send(EarlyPrep::Running);
                    let outcome = execute(
                        ctx,
                        &entry.call,
                        input,
                        true,
                        grace,
                        launches_process,
                        &abort,
                        &entry.gate,
                    )
                    .await;
                    let _ = exec_tx.send(outcome);
                }
            }
        }));
    }

    /// The message ended cleanly: stop starting calls and hand over the started ones, a prefix of `calls` in call
    /// order. A mismatch (a call the final message does not carry at that place) discards them all.
    pub(crate) async fn take(
        &mut self,
        calls: &[NormalizedToolCall],
    ) -> Flow<Vec<Arc<EarlyEntry>>> {
        self.closed = true;
        let matches = self.entries.iter().enumerate().all(|(index, entry)| {
            calls
                .get(index)
                .is_some_and(|call| call.id == entry.call.id)
        });
        if !matches {
            self.discard().await?;
            return Ok(Vec::new());
        }
        Ok(self.entries.clone())
    }

    /// Aborts every started call the batch never took and tells the host which ones had been prepared.
    pub(crate) async fn abandon_remaining(&mut self) -> Flow<()> {
        self.closed = true;
        let ctx = self.ctx;
        for entry in &self.entries {
            if entry.abandon() == Some(true) {
                ctx.events.typed(AgentLoopEvent::ToolCallDiscarded {
                    tool_call_id: entry.call.id.clone(),
                });
                ctx.events
                    .emit(json!({ "type": "tool_call_discarded", "toolCallId": entry.call.id }))
                    .await?;
            }
        }
        // Taken calls keep running: the batch drives them to their result or their abort grace.
        Ok(())
    }

    /// The batch that took the calls ended: stop what is left (calls nobody took, still in their grace).
    pub(crate) async fn dispose(&mut self) -> Flow<()> {
        self.abandon_remaining().await?;
        // Dropping the in-flight calls tells the host to abort them.
        self.pool = FuturesUnordered::new();
        Ok(())
    }

    /// The message ended by error, abort or the output limit: abort every started call and report it discarded.
    pub(crate) async fn discard(&mut self) -> Flow<()> {
        self.abandon_remaining().await?;
        self.pool = FuturesUnordered::new();
        self.entries.clear();
        Ok(())
    }
}

/// An early call's outcome for the batch, or an aborted one when its run was dropped.
pub(crate) async fn early_outcome(entry: &EarlyEntry) -> Outcome {
    entry
        .executed()
        .await
        .unwrap_or_else(|| Outcome::aborted(&entry.call))
}
