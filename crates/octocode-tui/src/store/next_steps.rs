//! Private choices never enter transcript/history. Track only the current submit, through its
//! first run, last complete answer and settlement. Any competing input retires that submit.

use octocode_core_contracts::next_steps::valid;

use super::{EditorAction, Effect, Link, Store, SubmitKind, editor};
use crate::protocol::{
    ApplicationEvent, HostNextSteps, MessageStatus, Phase, RunOutcomeStatus, SessionStatus,
};

#[derive(Debug, Clone)]
pub struct Submission {
    id: String,
    session_id: String,
    revision: u64,
    run_id: Option<String>,
    message_id: Option<String>,
    settled: bool,
    offer: Option<Box<HostNextSteps>>,
    selected: Option<usize>,
}

#[derive(Debug, Clone, PartialEq)]
pub enum Choice {
    Select(usize),
    Accept(usize),
    Dismiss,
}

fn available(store: &Store) -> bool {
    let session = &store.session;
    session.meta.next_steps
        && session.link == Link::Connected
        && session.cursor.is_some()
        && !session.resyncing
        && !store.app.pre_session
        && !store.app.demo
        && session.awaiting.is_none()
        && store.overlay.stack().is_empty()
        && store.status.queue_view.is_empty()
        && !store.status.queue_view.compacting
        && store.editor.is_empty()
        && store.extension.ghost("", 0).is_none()
}

fn idle(store: &Store) -> bool {
    !store.session.is_busy()
        && store.session.run_id.is_none()
        && !store.session.phase.as_ref().is_some_and(Phase::is_pending)
}

/// Only Enter in the bound editor opts in. Startup, picker, queued and command input never do.
pub(super) fn begin(store: &mut Store, id: &str, text: &str, kind: SubmitKind) -> bool {
    let enabled = kind == SubmitKind::Default
        && !text.is_empty()
        && !text.starts_with(['!', '/'])
        && available(store)
        && idle(store);
    store.next_steps = enabled.then(|| Submission {
        id: id.to_owned(),
        session_id: store.session.session_id.clone(),
        revision: store.editor.rev,
        run_id: None,
        message_id: None,
        settled: false,
        offer: None,
        selected: None,
    });
    enabled
}

impl Submission {
    fn current(&self, store: &Store) -> bool {
        self.revision == store.editor.rev
            && self.session_id == store.session.session_id
            && store.session.meta.session_id.as_ref() == Some(&self.session_id)
            && available(store)
    }
}

pub(super) fn invalidate_stale(store: &mut Store) {
    if store.next_steps.as_ref().is_some_and(|pending| {
        !pending.current(store)
            || (pending.offer.is_some() && !can_receive(store))
            || store.session.status == SessionStatus::Compacting
            // A provider's local rate limiter can pause the first attempt before
            // any bytes are sent. It does not replace this run or its prompt.
            || (store.session.status == SessionStatus::Retrying
                && !store.session.status_retry.as_ref().is_some_and(|retry| retry.kind == "cooldown"))
    }) {
        store.next_steps = None;
        store.bump_visual();
    }
}

/// Called only for application events whose session, epoch and sequence were checked.
pub(super) fn observe(store: &mut Store, event: &ApplicationEvent) {
    let Some(pending) = &mut store.next_steps else {
        return;
    };
    match event {
        ApplicationEvent::RunStarted(start) if pending.run_id.is_none() => {
            pending.run_id = Some(start.run_id.clone());
            pending.message_id = None;
        }
        ApplicationEvent::RunStarted(_)
        | ApplicationEvent::SessionReset(_)
        | ApplicationEvent::ApplicationError(_) => store.next_steps = None,
        ApplicationEvent::QueueChanged(queue)
            if !queue.steering.is_empty() || !queue.follow_up.is_empty() =>
        {
            store.next_steps = None;
        }
        ApplicationEvent::SessionPhase(phase)
            if pending.offer.is_some() && matches!(phase.phase, Phase::Working(_)) =>
        {
            store.next_steps = None;
        }
        ApplicationEvent::MessageStarted(_) | ApplicationEvent::MessageCompleted(_)
            if pending.settled =>
        {
            store.next_steps = None;
        }
        ApplicationEvent::MessageStarted(_) | ApplicationEvent::ToolStarted(_) => {
            pending.message_id = None
        }
        ApplicationEvent::MessageCompleted(done) if done.message.role == "assistant" => {
            let message = &done.message;
            pending.message_id = (message.complete
                && !message.text.trim().is_empty()
                && message.status == Some(MessageStatus::Completed)
                && message.error_message.is_none()
                && message.stop_reason.as_deref() == Some("stop"))
            .then(|| message.id.clone());
        }
        ApplicationEvent::RunSettled(done) if pending.run_id.as_ref() == Some(&done.run_id) => {
            if !done.aborted
                && pending.message_id.is_some()
                && done.outcome.as_ref().is_some_and(|outcome| {
                    outcome.status == RunOutcomeStatus::Completed
                        && outcome.warning.is_none()
                        && outcome.error_message.is_none()
                })
            {
                pending.settled = true;
            } else {
                store.next_steps = None;
            }
        }
        _ => {}
    }
}

// A working phase can trail run.settled by a frame. Keep the offer pending
// until the renderer sees the corresponding idle phase. A new run clears it.
fn can_receive(store: &Store) -> bool {
    !store.session.streaming
        && store.session.run_id.is_none()
        && store.session.status == SessionStatus::Idle
        && matches!(
            store.session.phase,
            None | Some(Phase::Idle(_) | Phase::Done(_) | Phase::Working(_))
        )
}

pub(super) fn receive(store: &mut Store, frame: Box<HostNextSteps>) {
    let Some(pending) = &store.next_steps else {
        return;
    };
    if pending.id != frame.submit_id || pending.offer.is_some() {
        return;
    }
    if !pending.settled
        || !pending.current(store)
        || !can_receive(store)
        || pending.session_id != frame.session_id
        || pending.run_id.as_ref() != Some(&frame.run_id)
        || pending.message_id.as_ref() != Some(&frame.message_id)
        || !valid(&frame.steps)
    {
        store.next_steps = None;
    } else if let Some(pending) = &mut store.next_steps {
        pending.offer = Some(frame);
    }
}

/// The same guard applies on render, key routing and the eventual edit.
pub fn offer(store: &Store) -> Option<(&HostNextSteps, Option<usize>)> {
    let pending = store.next_steps.as_ref()?;
    let frame = pending.offer.as_deref()?;
    (pending.current(store) && idle(store)).then_some((frame, pending.selected))
}

pub(super) fn reduce(store: &mut Store, id: &str, choice: Choice) -> Vec<Effect> {
    let Some((frame, selected)) = offer(store) else {
        return Vec::new();
    };
    if frame.submit_id != id {
        return Vec::new();
    }
    match choice {
        Choice::Select(index) if index < frame.steps.len() => {
            if let Some(pending) = &mut store.next_steps {
                pending.selected = Some(index);
            }
        }
        Choice::Accept(index) if selected == Some(index) => {
            let text = frame.steps[index].prompt.clone();
            store.next_steps = None;
            store.bump_visual();
            return editor::reduce(
                store,
                EditorAction::ReplaceRange {
                    start: 0,
                    end: 0,
                    text,
                },
            );
        }
        Choice::Dismiss => store.next_steps = None,
        _ => return Vec::new(),
    }
    store.bump_visual();
    Vec::new()
}
