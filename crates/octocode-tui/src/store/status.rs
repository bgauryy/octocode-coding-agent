//! `StatusSlice`: the working state (run start times), the queue view, widgets, and the
//! terminal title a feature set.
//!
//! `store/wire.rs` writes `working`, `queue_view`,
//! `widgets` and `title`; this file adds the edit hold, the Alt+Up restore, and
//! typed fields for host data the wire does not carry yet (compaction progress, turn totals, a feature's working
//! message and frames).

use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::Value;

use crate::protocol::{
    AgentsWidget, CommandBody, DeliveryWidget, HostWidgets, InvokeOp, RpcCommand,
};

use super::Store;
use super::action::Outgoing;
use super::effect::Effect;
use super::overlay::{OverlayAction, OverlayKind};
use super::transcript::NoticeLevel;

/// The longest run a host start time is believed for (7 days, in ms).
const MAX_RUN_MS: f64 = 7.0 * 86_400_000.0;

/// A run in progress.
#[derive(Debug, Clone, PartialEq)]
pub struct Working {
    pub run_id: Option<String>,
    /// When this client saw the run start.
    pub started: Instant,
    /// When the job started on the host (ms since the epoch), when the host said (`jobStartedAt`).
    pub started_wall: Option<f64>,
}

impl Working {
    /// Elapsed time at `now`; prefers the host's job start so a reconnect keeps the clock. A host time that is not a
    /// positive epoch time, lies ahead of `wall_now_ms`, or is more than [`MAX_RUN_MS`] old is not trusted: the clock
    /// counts from when this client saw the run start instead.
    pub fn elapsed(&self, now: Instant, wall_now_ms: f64) -> Duration {
        match self.started_wall {
            Some(started)
                if started > 0.0
                    && wall_now_ms >= started
                    && wall_now_ms - started <= MAX_RUN_MS =>
            {
                Duration::from_secs_f64((wall_now_ms - started) / 1000.0)
            }
            _ => now.saturating_duration_since(self.started),
        }
    }
}

/// Delivery mode of a queued message.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum QueueMode {
    /// Next turn.
    Steer,
    /// After the run.
    FollowUp,
}

impl QueueMode {
    /// The label of the mode in the queue list.
    pub fn label(self) -> &'static str {
        match self {
            Self::Steer => "Next turn",
            Self::FollowUp => "After run",
        }
    }
}

/// One queued message (`host.queue` item, and the answer to `holdQueuedInput`): the handle `remove_queued` and
/// `move_queued` take.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct QueuedItem {
    pub id: String,
    pub mode: QueueMode,
    pub text: String,
    #[serde(default)]
    pub image_count: u32,
    /// Queued by a feature rather than typed by the user.
    #[serde(default)]
    pub source: Option<String>,
    /// Taken out of delivery while it is edited.
    #[serde(default)]
    pub held: Option<bool>,
    /// Held by the bridge over a session switch: it waits for Enter in an empty editor.
    #[serde(default)]
    pub carried: bool,
}

impl QueuedItem {
    /// Whether a feature queued the message.
    pub fn is_feature(&self) -> bool {
        self.source.as_deref() == Some("feature")
    }
}

/// A message the host took out of delivery for editing (`holdQueuedInput`).
#[derive(Debug, Clone, PartialEq)]
pub struct Held {
    pub id: String,
    pub mode: QueueMode,
    pub text: String,
}

/// Why a compaction runs: asked for, the context reached its threshold, or a reply overflowed it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum CompactionReason {
    #[default]
    Manual,
    Threshold,
    Overflow,
}

/// `session.status.compaction`: why a compaction runs and what its summary requests have done so far (the host sends
/// the progress at most once a second).
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct CompactionInfo {
    pub reason: CompactionReason,
    pub elapsed_ms: f64,
    pub received_chars: u64,
}

/// Queue intents of the editor: Up on an empty editor and Alt+Up (`alt+q` on Windows).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QueueAction {
    /// Open the queue list on its last message (Up) or its first (`last: false`, as `/queue` does).
    Open { last: bool },
    /// Put the last queued message back in the editor, ahead of the draft.
    Restore,
}

/// Where a feature widget is drawn.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum WidgetPlacement {
    #[default]
    AboveEditor,
    BelowEditor,
}

/// A feature widget (`ui.setWidget` with lines).
#[derive(Debug, Clone, PartialEq)]
pub struct Widget {
    pub lines: Vec<String>,
    pub placement: WidgetPlacement,
}

/// The feature widgets by key, in the order they were first set (the host keeps them in a `Map`): setting a key
/// again replaces its widget in place; a cleared key that is set again goes last.
#[derive(Debug, Clone, Default)]
pub struct Widgets {
    items: Vec<(String, Widget)>,
    /// Monotonic revision bumped whenever a widget is inserted, updated, or removed.
    rev: u64,
}

impl PartialEq for Widgets {
    fn eq(&self, other: &Self) -> bool {
        self.items == other.items
    }
}

impl Widgets {
    pub fn insert(&mut self, key: String, widget: Widget) {
        match self.items.iter_mut().find(|(known, _)| *known == key) {
            Some((_, kept)) => {
                if *kept == widget {
                    return;
                }
                *kept = widget;
            }
            None => self.items.push((key, widget)),
        }
        self.rev = self.rev.wrapping_add(1);
    }

    pub fn remove(&mut self, key: &str) {
        let before = self.items.len();
        self.items.retain(|(known, _)| known != key);
        if self.items.len() != before {
            self.rev = self.rev.wrapping_add(1);
        }
    }

    /// Monotonic revision for caching wrapped widget rows across frames.
    pub fn rev(&self) -> u64 {
        self.rev
    }

    /// The widgets with their keys, in the order they were first set.
    pub fn iter_keyed(&self) -> impl Iterator<Item = (&str, &Widget)> {
        self.items
            .iter()
            .map(|(key, widget)| (key.as_str(), widget))
    }

    /// The widgets in the order they were first set.
    #[cfg(test)]
    pub fn values(&self) -> impl Iterator<Item = &Widget> {
        self.items.iter().map(|(_, widget)| widget)
    }
}

/// The message of Alt+Up while its `remove_queued` answer is awaited.
#[derive(Debug, Clone, PartialEq)]
pub struct Restoring {
    pub request_id: String,
    pub text: String,
    /// Messages left queued after this one.
    pub remaining: usize,
}

/// Key used when surfacing an optimistic client-side status in the footer status strip.
pub const OPTIMISTIC_STATUS_KEY: &str = "octocode-optimistic";

/// The status slice.
#[derive(Debug, Clone, Default)]
pub struct StatusSlice {
    pub working: Option<Working>,
    /// The whole queue (`host.queue`): the only source of the queue.
    pub queue_view: super::queue::QueueView,
    pub widgets: Widgets,
    /// The message the host took out of delivery for the queue list's editor.
    pub held: Option<Held>,
    /// Bumps whenever `held` is set (or a hold was refused), so the list notices an answer.
    pub held_rev: u64,
    pub restoring: Option<Restoring>,
    /// The queue list entry (overlay id) that opens on its last message (Up on an empty editor); any other opening
    /// starts on the first.
    pub list_focus_last: Option<u64>,
    /// Why and how far the running compaction is (`session.status` with `compacting`); `None` otherwise.
    pub compaction: Option<CompactionInfo>,
    /// A feature's `ui.setWorkingMessage` and `ui.setWorkingIndicator` requests (`Some(vec![])` hides the spinner;
    /// `working_interval` is the frames' `intervalMs`, the default 200 ms when absent). The host's own working line
    /// arrives the same way, with ` · no model event for Ns` already in it once the model has been silent for 30 s.
    pub working_message: Option<String>,
    pub working_frames: Option<Vec<String>>,
    pub working_interval: Option<std::time::Duration>,
    /// Structured `octocode-agents` below-editor widget (`host.widgets`).
    pub agents_widget: Option<AgentsWidget>,
    /// Structured `octocode-queued` delivery above-editor widget (`host.widgets`).
    pub delivery_widget: Option<DeliveryWidget>,
    /// Monotonic revision bumped whenever `agents_widget` or `delivery_widget` changes.
    pub structured_widgets_rev: u64,
    /// Transient client-side status shown immediately (<16 ms) while a model or thinking-level switch is in flight.
    pub optimistic_status: Option<String>,
}

impl StatusSlice {
    /// Whether `frame` would leave the structured status widgets unchanged.
    pub fn structured_widgets_unchanged(&self, frame: &HostWidgets) -> bool {
        self.agents_widget == frame.agents && self.delivery_widget == frame.delivery
    }

    /// Replaces the structured status widgets from `host.widgets`, bumping `structured_widgets_rev` on change.
    pub fn apply_structured_widgets(&mut self, frame: HostWidgets) {
        if self.structured_widgets_unchanged(&frame) {
            return;
        }
        self.agents_widget = frame.agents;
        self.delivery_widget = frame.delivery;
        self.structured_widgets_rev = self.structured_widgets_rev.wrapping_add(1);
    }

    /// Sets transient optimistic status (<16 ms) when a model or thinking-level switch is dispatched.
    pub fn note_outgoing(&mut self, outgoing: &Outgoing) {
        let text = match outgoing {
            Outgoing::App(CommandBody::SetModel {
                provider,
                model_id,
                persist,
                scope,
            }) => {
                if *persist {
                    if scope.as_deref() == Some("project") {
                        format!("Saving project default {provider}/{model_id}…")
                    } else {
                        format!("Saving default {provider}/{model_id}…")
                    }
                } else {
                    format!("Switching to {provider}/{model_id}…")
                }
            }
            Outgoing::App(CommandBody::SetThinking { level, .. })
            | Outgoing::Rpc(RpcCommand::SetThinkingLevel { level }) => {
                format!("Thinking: {}…", level.as_str())
            }
            _ => return,
        };
        self.optimistic_status = Some(text);
    }

    /// Clears any active optimistic status (when a host response/receipt or snapshot lands).
    pub fn clear_optimistic(&mut self) {
        self.optimistic_status = None;
    }

    /// Current optimistic status text, if any.
    pub fn optimistic_text(&self) -> Option<&str> {
        self.optimistic_status.as_deref()
    }
}

/// Alt+Up: take the last queued message out of the queue and put it in the editor ahead of the draft.
fn restore_last(store: &mut Store) -> Vec<Effect> {
    if store.status.restoring.is_some() {
        return Vec::new();
    }
    let items = store.status.queue_view.items();
    let Some(last) = items.last() else {
        store.notice(NoticeLevel::Info, "No queued messages to restore");
        return Vec::new();
    };
    if last.image_count > 0 {
        let count = last.image_count;
        store.notice(
            NoticeLevel::Info,
            format!(
                "The last queued message has {count} attachment{}; press ↑ in an empty editor to edit or remove it",
                if count == 1 { "" } else { "s" }
            ),
        );
        return Vec::new();
    }
    let (id, text, remaining) = (last.id.clone(), last.text.clone(), items.len() - 1);
    let Some(effect) = store.send(Outgoing::Rpc(RpcCommand::RemoveQueued { queue_id: id })) else {
        return Vec::new();
    };
    if let Effect::Send(crate::protocol::ClientFrame::Rpc { id, .. }) = &effect {
        store.status.restoring = Some(Restoring {
            request_id: id.clone(),
            text,
            remaining,
        });
    }
    vec![effect]
}

/// Applies a `QueueAction`.
pub fn reduce(store: &mut Store, action: QueueAction) -> Vec<Effect> {
    match action {
        QueueAction::Open { last } => {
            let effects =
                super::overlay::reduce(store, OverlayAction::Open(OverlayKind::QueueList));
            store.status.list_focus_last = if last {
                store
                    .overlay
                    .stack()
                    .iter()
                    .find(|entry| entry.kind == OverlayKind::QueueList)
                    .map(|entry| entry.id)
            } else {
                None
            };
            effects
        }
        QueueAction::Restore => restore_last(store),
    }
}

/// The queue list closed by another route than its own Escape while a message was held for editing: the message goes
/// back unchanged, so none stays out of delivery (`dispose` → `finishEdit()` in Node). Whoever closes a `QueueList`
/// entry calls this after removing it; a `queue.changed` event calls it too.
pub fn release_orphaned_hold(store: &mut Store) -> Vec<Effect> {
    if store.overlay.is_open(&OverlayKind::QueueList) {
        return Vec::new();
    }
    let Some(held) = store.status.held.take() else {
        return Vec::new();
    };
    store
        .send(Outgoing::Invoke {
            op: InvokeOp::ReleaseQueuedInput,
            args: vec![Value::String(held.id)],
        })
        .into_iter()
        .collect()
}

/// Only the response to Alt+Up can restore a draft. List deletions use the same RPC.
pub fn on_queue_rpc(store: &mut Store, request_id: &str, data: Option<&Value>) {
    let Some(restoring) = store
        .status
        .restoring
        .take_if(|pending| pending.request_id == request_id)
    else {
        return;
    };
    // Failed requests already report their host error.
    let Some(data) = data else {
        return;
    };
    let removed = data
        .get("removed")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if !removed {
        store.notice(
            NoticeLevel::Info,
            "The last queued message is already being delivered",
        );
        return;
    }
    super::editor::reduce(store, super::EditorAction::PrependText(restoring.text));
    store.notice(
        NoticeLevel::Info,
        if restoring.remaining > 0 {
            format!(
                "Restored the last queued message to the editor; {} still queued",
                restoring.remaining
            )
        } else {
            "Restored the queued message to the editor".to_string()
        },
    );
}

/// The answer to `holdQueuedInput` (the message to edit, or nothing when its delivery began),
/// `releaseQueuedInput` (what became of it) and `stopActiveWork` (what the Stop withdrew).
pub fn on_invoke(store: &mut Store, op: InvokeOp, data: &Value) -> Vec<Effect> {
    match op {
        InvokeOp::HoldQueuedInput => {
            store.status.held_rev += 1;
            match serde_json::from_value::<QueuedItem>(data.clone()) {
                // The list closed before the host answered: nothing edits the message, so it goes back unchanged
                // rather than staying out of delivery for good.
                Ok(item) if !store.overlay.is_open(&OverlayKind::QueueList) => {
                    store.status.held = None;
                    store
                        .send(Outgoing::Invoke {
                            op: InvokeOp::ReleaseQueuedInput,
                            args: vec![Value::String(item.id)],
                        })
                        .into_iter()
                        .collect()
                }
                Ok(item) => {
                    store.status.held = Some(Held {
                        id: item.id,
                        mode: item.mode,
                        text: item.text,
                    });
                    Vec::new()
                }
                Err(_) => {
                    store.status.held = None;
                    store.notice(NoticeLevel::Info, "That message is already being delivered");
                    Vec::new()
                }
            }
        }
        InvokeOp::ReleaseQueuedInput => {
            store.status.held = None;
            let effects = Vec::new();
            let outcome = data.get("outcome").and_then(Value::as_str).unwrap_or("");
            match outcome {
                "removed" => store.notice(NoticeLevel::Info, "Removed the queued message"),
                "missing" => store.notice(
                    NoticeLevel::Info,
                    "The queue was cleared while you edited; nothing changed",
                ),
                // No run was active: the bridge sent the released message itself (`sendReleased`).
                "sent" => store.notice(
                    NoticeLevel::Info,
                    "The run had ended, so the message was sent",
                ),
                _ => {}
            }
            effects
        }
        // The Stop of a preparing prompt answers with what it withdrew, as the `abort` receipt does; a null answer
        // withdrew nothing.
        InvokeOp::StopActiveWork => {
            let withdrawn = data
                .get("withdrawn")
                .and_then(|items| serde_json::from_value::<Vec<String>>(items.clone()).ok());
            super::wire::restore_withdrawn(store, withdrawn.as_deref());
            Vec::new()
        }
        _ => Vec::new(),
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    /// Puts `raw` items (ids, modes and texts, in delivery order) in the queue view, as a `host.queue` frame does.
    fn queue(store: &mut Store, raw: Value) {
        let frame = serde_json::from_value(json!({ "items": raw })).expect("host.queue");
        store.status.queue_view.apply(frame);
    }

    fn item(id: &str, mode: &str, text: &str, images: u32) -> Value {
        json!({"id": id, "mode": mode, "text": text, "imageCount": images, "source": "interactive", "carried": false})
    }

    #[test]
    fn alt_up_restores_the_last_message_ahead_of_the_draft() {
        let mut store = Store::new();
        store.editor.set_text("draft");
        queue(
            &mut store,
            json!([
                item("a", "steer", "first", 0),
                item("b", "followUp", "last", 0)
            ]),
        );
        let effects = reduce(&mut store, QueueAction::Restore);
        assert!(
            matches!(
                sent(&effects).as_slice(),
                [crate::protocol::ClientFrame::Rpc { command: RpcCommand::RemoveQueued { queue_id }, .. }] if queue_id == "b"
            ),
            "remove_queued is sent for the last message: {effects:?}"
        );
        let request = store
            .status
            .restoring
            .as_ref()
            .expect("pending restore")
            .request_id
            .clone();
        on_queue_rpc(&mut store, &request, Some(&json!({"removed": true})));
        assert_eq!(store.editor.text(), "last\n\ndraft");
        assert!(store.status.restoring.is_none());
    }

    #[test]
    fn restore_leaves_a_message_with_attachments_queued() {
        let mut store = Store::new();
        queue(&mut store, json!([item("a", "steer", "pic", 2)]));
        let effects = reduce(&mut store, QueueAction::Restore);
        assert!(effects.is_empty());
        assert!(store.editor.is_empty());
    }

    #[test]
    fn restore_with_an_empty_queue_says_so() {
        let mut store = Store::new();
        let effects = reduce(&mut store, QueueAction::Restore);
        assert!(effects.is_empty());
        assert!(store.status.restoring.is_none());
        assert!(store.transcript.cells().iter().any(|cell| matches!(
            &cell.body,
            crate::store::CellBody::Notice(notice) if notice.text.contains("No queued")
        )));
    }

    #[test]
    fn a_refused_remove_keeps_the_editor() {
        let mut store = Store::new();
        queue(&mut store, json!([item("a", "steer", "x", 0)]));
        reduce(&mut store, QueueAction::Restore);
        let request = store
            .status
            .restoring
            .as_ref()
            .expect("pending restore")
            .request_id
            .clone();
        on_queue_rpc(&mut store, &request, Some(&json!({"removed": false})));
        assert!(store.editor.is_empty());
    }

    fn sent(effects: &[Effect]) -> Vec<crate::protocol::ClientFrame> {
        effects
            .iter()
            .filter_map(|effect| match effect {
                Effect::Send(frame) => Some(frame.clone()),
                _ => None,
            })
            .collect()
    }

    #[test]
    fn hold_answers_set_the_edit_target() {
        let mut store = Store::new();
        store.overlay.push(OverlayKind::QueueList);
        on_invoke(
            &mut store,
            InvokeOp::HoldQueuedInput,
            &json!({"id": "a", "mode": "steer", "text": "edit me", "imageCount": 0, "held": true}),
        );
        assert_eq!(
            store.status.held.as_ref().map(|held| held.text.as_str()),
            Some("edit me")
        );
        assert_eq!(store.status.held_rev, 1);
        on_invoke(&mut store, InvokeOp::HoldQueuedInput, &Value::Null);
        assert!(store.status.held.is_none());
        assert_eq!(store.status.held_rev, 2);
    }

    #[test]
    fn a_released_message_the_bridge_sent_is_not_sent_again() {
        use crate::protocol::ClientFrame;
        let mut store = Store::new();
        store.session.session_id = "s1".to_string();
        // The bridge sends a message released after the run ended itself (`sendReleased`) and answers `sent`.
        let effects = on_invoke(
            &mut store,
            InvokeOp::ReleaseQueuedInput,
            &json!({"outcome": "sent"}),
        );
        assert!(
            !sent(&effects)
                .iter()
                .any(|frame| matches!(frame, ClientFrame::App { .. } | ClientFrame::Submit { .. })),
            "{effects:?}"
        );
        assert!(store.status.held.is_none());
        assert!(store.transcript.cells().iter().any(|cell| matches!(
            &cell.body,
            crate::store::CellBody::Notice(notice) if notice.level == NoticeLevel::Info
        )));
    }

    #[test]
    fn a_hold_answered_after_the_list_closed_is_released_unchanged() {
        use crate::protocol::ClientFrame;
        let mut store = Store::new();
        let effects = on_invoke(
            &mut store,
            InvokeOp::HoldQueuedInput,
            &json!({"id": "a", "mode": "steer", "text": "edit me", "imageCount": 0, "held": true}),
        );
        assert!(store.status.held.is_none());
        match sent(&effects).as_slice() {
            [
                ClientFrame::Invoke {
                    op: InvokeOp::ReleaseQueuedInput,
                    args,
                    ..
                },
            ] => assert_eq!(args, &vec![json!("a")]),
            other => panic!("expected a release, got {other:?}"),
        }
    }

    #[test]
    fn a_hold_left_by_a_closed_list_is_released() {
        use crate::protocol::ClientFrame;
        let mut store = Store::new();
        let id = store.overlay.push(OverlayKind::QueueList);
        on_invoke(
            &mut store,
            InvokeOp::HoldQueuedInput,
            &json!({"id": "a", "mode": "steer", "text": "edit me", "imageCount": 0}),
        );
        assert!(store.status.held.is_some());
        // Still open: nothing to release.
        assert!(release_orphaned_hold(&mut store).is_empty());
        store.overlay.remove(id);
        let effects = release_orphaned_hold(&mut store);
        assert!(store.status.held.is_none());
        assert!(matches!(
            sent(&effects).as_slice(),
            [ClientFrame::Invoke { op: InvokeOp::ReleaseQueuedInput, args, .. }] if args == &vec![json!("a")]
        ));
        assert!(release_orphaned_hold(&mut store).is_empty());
    }

    #[test]
    fn queue_actions_open_the_list_and_restore() {
        let mut store = Store::new();
        let effects = reduce(&mut store, QueueAction::Open { last: true });
        assert!(
            effects.is_empty(),
            "the list reads the queue the host published"
        );
        let id = store
            .overlay
            .stack()
            .iter()
            .find(|entry| entry.kind == OverlayKind::QueueList)
            .map(|entry| entry.id);
        assert!(id.is_some());
        assert_eq!(store.status.list_focus_last, id);
        reduce(&mut store, QueueAction::Open { last: false });
        assert_eq!(store.status.list_focus_last, None);
        // An empty queue has nothing to restore.
        assert!(reduce(&mut store, QueueAction::Restore).is_empty());
    }

    #[test]
    fn an_implausible_host_clock_counts_from_the_local_start() {
        let started = Instant::now();
        let working = Working {
            run_id: None,
            started,
            started_wall: Some(-1e300),
        };
        assert_eq!(working.elapsed(started, 1_000.0), Duration::ZERO);
        // A start more than a week back is a stale or non-epoch value, not a live run.
        let stale = Working {
            started_wall: Some(1.0),
            ..working.clone()
        };
        assert_eq!(
            stale.elapsed(started + Duration::from_secs(5), 1_700_000_000_000.0),
            Duration::from_secs(5)
        );
        let working = Working {
            started_wall: Some(1_000.0),
            ..working
        };
        assert_eq!(
            working.elapsed(Instant::now(), 4_000.0),
            Duration::from_secs(3)
        );
    }

    #[test]
    fn optimistic_status_tracks_model_and_thinking_outgoing_and_clears() {
        use crate::protocol::ThinkingLevel;
        let mut status = StatusSlice::default();
        assert_eq!(status.optimistic_text(), None);

        status.note_outgoing(&Outgoing::App(CommandBody::SetModel {
            provider: "anthropic".into(),
            model_id: "claude-opus-4-6".into(),
            persist: false,
            scope: None,
        }));
        assert_eq!(
            status.optimistic_text(),
            Some("Switching to anthropic/claude-opus-4-6…")
        );

        status.note_outgoing(&Outgoing::App(CommandBody::SetModel {
            provider: "anthropic".into(),
            model_id: "claude-opus-4-6".into(),
            persist: true,
            scope: None,
        }));
        assert_eq!(
            status.optimistic_text(),
            Some("Saving default anthropic/claude-opus-4-6…")
        );

        status.note_outgoing(&Outgoing::App(CommandBody::SetModel {
            provider: "anthropic".into(),
            model_id: "claude-opus-4-6".into(),
            persist: true,
            scope: Some("project".into()),
        }));
        assert_eq!(
            status.optimistic_text(),
            Some("Saving project default anthropic/claude-opus-4-6…")
        );

        status.note_outgoing(&Outgoing::App(CommandBody::SetThinking {
            level: ThinkingLevel::High,
            persist: false,
            scope: None,
        }));
        assert_eq!(status.optimistic_text(), Some("Thinking: high…"));

        // Unrelated outgoing commands leave optimistic status untouched.
        status.note_outgoing(&Outgoing::PermissionCycle);
        assert_eq!(status.optimistic_text(), Some("Thinking: high…"));

        status.clear_optimistic();
        assert_eq!(status.optimistic_text(), None);

        status.note_outgoing(&Outgoing::Rpc(RpcCommand::SetThinkingLevel {
            level: ThinkingLevel::Medium,
        }));
        assert_eq!(status.optimistic_text(), Some("Thinking: medium…"));
        status.clear_optimistic();
        assert_eq!(status.optimistic_text(), None);
    }
}
