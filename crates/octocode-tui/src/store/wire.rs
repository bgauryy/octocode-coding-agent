//! Applies host frames to the slices. The event rules mirror `ApplicationStream` (`packages/projections/src/
//! application-stream.ts`): cursor and sequence checks, coalesced deltas, append-only deltas checked by block length
//! (UTF-16 code units, as JavaScript measures), tool merges that drop the previous result when a new one arrives.
//! Anything inconsistent requests a resync instead of guessing.

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

use serde_json::Value;

use crate::protocol::{
    Activity, ActivitySource, ApplicationEvent, BlockAppend, ClientFrame, CompactionReasonWire,
    ContentBlock, DecodeError, EventFrame, History, HostFrame, HostMeta, Message, MessageStatus,
    OpenResult, ReceiptStatus, ResponseFrame, RunOutcome, RunOutcomeStatus, SessionCompaction,
    SessionList, SessionStatus, SlashOpen, SnapshotFrame, SubmitOutcome, TextContent, Tool,
    ToolData, ToolEvent, ToolStatus, UiAnswer, UiRequest, UiResponse, js_length,
};
use crate::store::editor::history::{History as PromptHistory, HistoryEntry};
use crate::store::editor::paste::large_marker;

use super::editor::EditorSlice;
use super::overlay::{OverlayAction, OverlayKind};
use super::status::{
    CompactionInfo, CompactionReason, StatusSlice, Widget, WidgetPlacement, Working,
};
use super::transcript::{CellBody, CellId, NoticeLevel, Report, TranscriptAction};
use super::{Action, Draft, Effect, Link, Purpose, Store};

/// Applies one host frame.
pub fn apply(store: &mut Store, frame: HostFrame) -> Vec<Effect> {
    store.session.host_heard = Some(store.now);
    clear_decode_fault(store, &frame);
    match frame {
        HostFrame::Snapshot(frame) => apply_snapshot(store, *frame),
        HostFrame::Event(frame) => apply_event_frame(store, *frame),
        HostFrame::Resumed(frame) => {
            let consistent = store.session.cursor.as_ref().is_some_and(|cursor| {
                cursor.epoch == frame.cursor.epoch && cursor.sequence == frame.cursor.sequence
            });
            if consistent {
                Vec::new()
            } else {
                request_resync(store, "resumed at another position")
            }
        }
        HostFrame::Resync(_) => {
            // The bridge reconnects on its own when it forwards a resync; wait for its snapshot.
            store.session.cursor = None;
            store.session.resyncing = true;
            Vec::new()
        }
        HostFrame::HostMeta(meta) => apply_meta(store, *meta),
        HostFrame::HostFooter(footer) => {
            store.session.footer = *footer;
            Vec::new()
        }
        HostFrame::HostCommands(commands) => {
            store.session.commands = commands.commands;
            Vec::new()
        }
        HostFrame::UiRequest(frame) => apply_ui_request(store, frame.request),
        HostFrame::UiDismiss(frame) => {
            store.overlay.dismiss_ui(&frame.id);
            Vec::new()
        }
        HostFrame::Response(response) => apply_response(store, response),
        HostFrame::HostQueue(frame) => {
            store.status.queue_view.apply(frame);
            Vec::new()
        }
        // A beat only: `apply` stamped the time it arrived.
        HostFrame::HostTick(_) => Vec::new(),
        // WIRE.md 4.8: written unchanged between frames, when it is a notification escape and nothing else.
        HostFrame::Notify(frame) => {
            if crate::text::escape::is_notification(&frame.sequence) {
                vec![Effect::Notify(frame.sequence)]
            } else {
                store.notice(
                    NoticeLevel::Error,
                    "Host sent a notification this client does not write",
                );
                Vec::new()
            }
        }
        // A report block the host keeps writing (`/btw`, `/context`): a known id replaces its block in place.
        HostFrame::Report(frame) => {
            store.transcript.put_report(
                Some(frame.id),
                Report {
                    title: frame.title,
                    markdown: frame.markdown,
                },
            );
            Vec::new()
        }
        HostFrame::Unknown { type_name, raw } => {
            match crate::protocol::extension::ExtensionFrame::decode(&type_name, &raw) {
                Ok(Some(frame)) => return super::extension::apply(store, frame),
                Ok(None) => {}
                Err(error) => return decode_failed(store, &error),
            }
            store.debug.record("frame.unknown", || {
                vec![("type", type_name), ("bytes", json_len(&raw))]
            });
            Vec::new()
        }
    }
}

/// The length of `value` as JSON, for the debug log.
fn json_len(value: &Value) -> String {
    serde_json::to_string(value)
        .map_or(0, |json| json.len())
        .to_string()
}

/// A host line that did not decode: a notice naming it, then one resync request. The host resends what it holds
/// after a snapshot, so a kind that fails again is a fault in the frame, not in the stream. Faulted kinds are a
/// set: a kind already in it asks for no further resync (several bad kinds would otherwise ask in turn, forever),
/// shows one fault notice, and the last good state stays.
pub fn decode_failed(store: &mut Store, error: &DecodeError) -> Vec<Effect> {
    let kind = error
        .frame_type
        .clone()
        .unwrap_or_else(|| "unparsable".to_string());
    store.debug.record("frame.undecodable", || {
        vec![("type", kind.clone()), ("error", error.to_string())]
    });
    match store.session.decode_faults.get_mut(&kind) {
        Some(reported) => {
            if !*reported {
                *reported = true;
                store.notice(
                    NoticeLevel::Error,
                    format!("Host keeps sending a frame this client cannot read ({error}); keeping the last good state"),
                );
            }
            Vec::new()
        }
        None => {
            store.session.decode_faults.insert(kind, false);
            store.notice(
                NoticeLevel::Error,
                format!("Host sent a frame this client cannot read ({error}); resynchronizing"),
            );
            request_resync(store, &error.to_string())
        }
    }
}

/// A frame of a faulted kind now applies: that kind's fault is over. Other kinds stay faulted.
fn clear_decode_fault(store: &mut Store, frame: &HostFrame) {
    if store.session.decode_faults.is_empty() {
        return;
    }
    let faults = &mut store.session.decode_faults;
    match frame {
        HostFrame::Snapshot(_) => {
            faults.remove("snapshot");
            // A line with no readable type names no kind that could ever apply again; the snapshot ends it.
            faults.remove("unparsable");
        }
        // The decoded event does not name its wire type here, so a clean event ends every event fault.
        HostFrame::Event(_) => faults.retain(|kind, _| !kind.starts_with("event")),
        HostFrame::Resumed(_) => {
            faults.remove("resumed");
        }
        HostFrame::Resync(_) => {
            faults.remove("resync");
        }
        HostFrame::HostMeta(_) => {
            faults.remove("host.meta");
        }
        HostFrame::HostFooter(_) => {
            faults.remove("host.footer");
        }
        HostFrame::HostCommands(_) => {
            faults.remove("host.commands");
        }
        HostFrame::UiRequest(_) => {
            faults.remove("ui.request");
        }
        HostFrame::UiDismiss(_) => {
            faults.remove("ui.dismiss");
        }
        HostFrame::Response(_) => {
            faults.remove("response");
        }
        HostFrame::HostQueue(_) => {
            faults.remove("host.queue");
        }
        HostFrame::HostTick(_) => {
            faults.remove("host.tick");
        }
        HostFrame::Notify(_) => {
            faults.remove("notify");
        }
        HostFrame::Report(_) => {
            faults.remove("report");
        }
        HostFrame::Unknown { .. } => {}
    }
}

/// Forgets the cursor and asks the host for a fresh snapshot (once until it arrives).
pub fn request_resync(store: &mut Store, reason: &str) -> Vec<Effect> {
    store.session.cursor = None;
    if store.session.resyncing {
        return Vec::new();
    }
    store.session.resyncing = true;
    vec![Effect::Send(ClientFrame::Resync {
        reason: reason.to_string(),
    })]
}

fn apply_meta(store: &mut Store, meta: HostMeta) -> Vec<Effect> {
    let mut effects = Vec::new();
    if meta.session_id != store.session.meta.session_id && store.session.meta.session_id.is_some() {
        // A rebind (`/new`, resume, fork): what the client drew for the old session goes (kitty images), and so do its
        // local notices and reports, as the Node UI clears its chat; the new session's snapshot follows.
        store.app.session_rev += 1;
        store.transcript.clear_locals();
    }
    if !meta.cwd.is_empty() && meta.cwd != store.session.meta.cwd {
        // The `@` index follows the session's folder (a resume can change it).
        store.session.files_status.start();
        effects.push(Effect::IndexFiles {
            root: std::path::PathBuf::from(&meta.cwd),
        });
    }
    if meta.theme != store.session.meta.theme
        || meta.terminal.color_mode != store.session.meta.terminal.color_mode
    {
        store.app.theme_rev += 1;
        store.transcript.invalidate_layout();
    }
    settings_change(store, &meta.settings);
    if meta.keybindings != store.session.meta.keybindings
        || meta.platform != store.session.meta.platform
    {
        store.keymap = std::sync::Arc::new(crate::keymap::Keymap::for_host(
            meta.platform.as_deref(),
            &meta.keybindings,
        ));
    }
    if store.session.session_id.is_empty()
        && let Some(id) = &meta.session_id
    {
        store.session.session_id = id.clone();
    }
    store.session.meta = meta;
    effects
}

/// The host's settings are about to become `next`: every cell lays out again when they differ, and a new
/// `hideThinkingBlock` is the default from now on, so the Ctrl+T flip that asked for it (or that it overrides) is spent.
fn settings_change(store: &mut Store, next: &crate::protocol::HostSettings) {
    let current = &store.session.meta.settings;
    if next == current {
        return;
    }
    if next.hide_thinking_block != current.hide_thinking_block {
        store.transcript.thinking_hidden = false;
    }
    store.transcript.invalidate_layout();
}

// ---------------------------------------------------------------------------------------------------------------
// Snapshot and transcript building
// ---------------------------------------------------------------------------------------------------------------

type WireCell = (CellId, Option<u64>, CellBody);

/// Times the thinking blocks of a snapshot's messages: one that still streams is timed from here on, one that is
/// complete has no time.
fn observe_thinking(store: &mut Store, messages: &[Message]) {
    for message in messages {
        store
            .transcript
            .thinking_spans
            .observe_message(message, store.now);
    }
}

/// The failed assistant replies the host set aside from the model context: a retry (or a fallback, or a recovery)
/// omits the failed reply by a context edit, which a resumed or reset session replays as a `context_edit` activity
/// with `operation: omit`. Each marks the newest reply no younger than the edit (host `at` and message `timestamp`
/// share the host's clock) when that reply ended in an error, so it reads `Retried after error:` as it did live.
fn replayed_retries(messages: &[Message], activities: &[crate::protocol::Activity]) -> Vec<String> {
    let session =
        |activity: &&crate::protocol::Activity| activity.source == ActivitySource::Session;
    let target = |activity: &crate::protocol::Activity| {
        activity
            .data
            .as_ref()
            .and_then(|data| data.get("targetId"))
            .and_then(Value::as_str)
            .map(str::to_string)
    };
    // A retry cancelled before it ran (`octocode-retry-cancelled`) names the entry its edit set aside.
    let cancelled: HashSet<String> = activities
        .iter()
        .filter(session)
        .filter(|activity| {
            activity
                .data
                .as_ref()
                .and_then(|data| data.get("customType"))
                .and_then(Value::as_str)
                == Some("octocode-retry-cancelled")
        })
        .filter_map(target)
        .collect();
    activities
        .iter()
        .filter(session)
        .filter(|activity| activity.kind == "context_edit")
        .filter(|activity| !target(activity).is_some_and(|id| cancelled.contains(&id)))
        .filter(|activity| {
            activity
                .data
                .as_ref()
                .and_then(|data| data.get("operation"))
                .and_then(Value::as_str)
                == Some("omit")
        })
        .filter_map(|activity| {
            messages
                .iter()
                .filter(|message| message.role == "assistant")
                .filter(|message| message.timestamp.is_some_and(|at| at <= activity.at))
                .max_by(|a, b| {
                    a.timestamp
                        .unwrap_or(0.0)
                        .total_cmp(&b.timestamp.unwrap_or(0.0))
                })
                .filter(|message| message.stop_reason.as_deref() == Some("error"))
                .map(|message| message.id.clone())
        })
        .collect()
}

fn wire_cells(
    messages: Vec<Message>,
    tools: Vec<Tool>,
    activities: Vec<crate::protocol::Activity>,
    errors: Vec<crate::protocol::ApplicationError>,
) -> Vec<WireCell> {
    // An activity sits after the newest message that is no younger than it (by host timestamps).
    let stamps: Vec<(f64, u64)> = messages
        .iter()
        .filter_map(|message| Some((message.timestamp?, message.order?)))
        .collect();
    let mut cells: Vec<WireCell> =
        Vec::with_capacity(messages.len() + tools.len() + activities.len());
    for message in messages {
        cells.push((
            CellId::Message(message.id.clone()),
            message.order,
            CellBody::Message(Box::new(message)),
        ));
    }
    for tool in tools {
        cells.push((
            CellId::Tool(tool.tool_call_id.clone()),
            tool.order,
            CellBody::Tool(Box::new(tool)),
        ));
    }
    for activity in activities {
        let order = stamps
            .iter()
            .filter(|(at, _)| *at <= activity.at)
            .map(|(_, order)| *order)
            .max();
        cells.push((
            CellId::Activity(activity.id.clone()),
            order,
            activity_body(activity),
        ));
    }
    for error in errors {
        cells.push((
            CellId::Error(error.id.clone()),
            None,
            CellBody::Error(error),
        ));
    }
    cells
}

fn apply_snapshot(store: &mut Store, frame: SnapshotFrame) -> Vec<Effect> {
    let SnapshotFrame {
        cursor, snapshot, ..
    } = frame;
    if snapshot.session_id != cursor.session_id {
        store.notice(
            NoticeLevel::Error,
            "Host sent a snapshot under another session's cursor; resynchronizing",
        );
        return request_resync(store, "snapshot session mismatch");
    }
    if store.session.session_id != snapshot.session_id {
        // Another session: nothing kept by the old one's ids is of use, and an `asset.read` still under way is the old
        // session's (its answer is ignored).
        store.transcript.clear_session();
        store
            .requests
            .forget(|purpose| matches!(purpose, Purpose::AssetRead(_)));
        // What the old session's features and run put on screen goes with it; the new session sets its own. The first
        // snapshot has no old session: what the host sent before it is kept.
        if !store.session.session_id.is_empty() {
            clear_session_indicators(&mut store.status);
            store.overlay.close_ui_dialogs();
            store.extension.drop_completions();
        }
    }
    let session = &mut store.session;
    if session.link != Link::Demo {
        session.link = Link::Connected;
    }
    if session.history_session.as_deref() != Some(snapshot.session_id.as_str()) {
        session.history_session = Some(snapshot.session_id.clone());
        load_prompt_history(&mut store.editor, &snapshot.messages);
    }
    session.session_id = snapshot.session_id;
    session.cursor = Some(cursor);
    session.resyncing = false;
    session.streaming = snapshot.streaming;
    session.run_id = snapshot.run_id;
    session.phase = snapshot.phase;
    session.job_started_at = snapshot.job_started_at;
    session.status = snapshot.status.unwrap_or_default();
    session.status_detail = snapshot.status_detail;
    session.status_until = snapshot.status_until;
    session.status_retry = snapshot.status_retry;
    store.status.compaction = compaction_info(&store.session.status, snapshot.status_compaction);
    let session = &mut store.session;
    session.awaiting = snapshot.awaiting;
    session.model = snapshot.model;
    session.models = snapshot.models;
    session.startup_model = snapshot.startup_model;
    session.usage = snapshot.usage;
    session.capabilities = snapshot.capabilities;
    sync_working(store);
    observe_thinking(store, &snapshot.messages);
    let retried = replayed_retries(&snapshot.messages, &snapshot.activities);
    store.transcript.replace_wire(wire_cells(
        snapshot.messages,
        snapshot.tools,
        snapshot.activities,
        snapshot.errors,
    ));
    store.transcript.mark_replayed_retries(retried);
    store.transcript.retire_shell_output();
    super::history::on_window(
        &mut store.transcript,
        snapshot.activity_before,
        snapshot.has_more_activities,
    );
    // The window's truncated bodies.
    super::history::asset_requests(store)
}

/// Drops what one session's features and run showed: widgets, queue marker, held and restoring messages, the
/// compaction label and the working message, indicator and interval.
fn clear_session_indicators(status: &mut StatusSlice) {
    status.widgets = Default::default();
    status.queue_view = Default::default();
    status.held = None;
    status.restoring = None;
    status.compaction = None;
    status.working_message = None;
    status.working_frames = None;
    status.working_interval = None;
}

/// Keeps `status.working` in step with the session's run.
fn sync_working(store: &mut Store) {
    let session = &store.session;
    if !session.streaming {
        // The run's own working message and indicator end with it; the next run sets its own.
        if store.status.working.take().is_some() {
            store.status.working_message = None;
            store.status.working_frames = None;
        }
        return;
    }
    let same_run = store
        .status
        .working
        .as_ref()
        .is_some_and(|working| working.run_id == session.run_id);
    if same_run {
        if let Some(working) = store.status.working.as_mut()
            && working.started_wall.is_none()
        {
            working.started_wall = session.job_started_at;
        }
        return;
    }
    store.status.working = Some(Working {
        run_id: session.run_id.clone(),
        started: store.now,
        started_wall: session.job_started_at,
    });
}

// ---------------------------------------------------------------------------------------------------------------
// Events
// ---------------------------------------------------------------------------------------------------------------

fn apply_event_frame(store: &mut Store, frame: EventFrame) -> Vec<Effect> {
    let Some(cursor) = store.session.cursor.clone() else {
        return request_resync(store, "event before snapshot");
    };
    if frame.cursor.session_id != store.session.session_id {
        store.debug.record("event.other_session", || {
            vec![
                ("session", frame.cursor.session_id.clone()),
                ("sequence", frame.cursor.sequence.to_string()),
            ]
        });
        return Vec::new();
    }
    if frame.cursor.epoch != cursor.epoch {
        return request_resync(store, "epoch changed");
    }
    if frame.cursor.sequence <= cursor.sequence {
        return Vec::new();
    }
    if frame.cursor.sequence != cursor.sequence + 1 {
        let coalesced = match &frame.event {
            ApplicationEvent::MessageDelta(delta) => {
                (delta.text.is_some() || delta.block.is_some())
                    && frame.from_sequence == Some(cursor.sequence + 1)
                    && frame
                        .from_sequence
                        .is_some_and(|from| from < frame.cursor.sequence)
            }
            _ => false,
        };
        if !coalesced {
            return request_resync(store, "sequence gap");
        }
    }
    match apply_event(store, frame.event) {
        Ok(effects) => {
            store.session.cursor = Some(frame.cursor);
            effects
        }
        Err(reason) => request_resync(store, reason),
    }
}

fn apply_event(store: &mut Store, event: ApplicationEvent) -> Result<Vec<Effect>, &'static str> {
    let mut effects = Vec::new();
    match event {
        ApplicationEvent::ApplicationError(error) => {
            let id = CellId::Error(error.id.clone());
            let key = match store.transcript.get(&id) {
                Some(cell) => cell.key,
                None => store.transcript.key_after_last(),
            };
            store.transcript.upsert(id, key, CellBody::Error(error));
        }
        ApplicationEvent::SessionModel(event) => store.session.model = event.model,
        // `crates/octocode-tui/WIRE.md` §ui.request `notify`: the live notice activity that repeats a drawn notice is dropped.
        ApplicationEvent::SessionActivity(event)
            if store.transcript.repeats_local_notice(&event.activity) => {}
        ApplicationEvent::SessionActivity(event) => apply_activity(store, event.activity),
        ApplicationEvent::SessionReset(event) => {
            observe_thinking(store, &event.messages);
            let retried = replayed_retries(&event.messages, &event.activities);
            store.transcript.replace_wire(wire_cells(
                event.messages,
                event.tools,
                event.activities,
                event.errors,
            ));
            store.transcript.mark_replayed_retries(retried);
            store.transcript.retire_shell_output();
            super::history::on_window(
                &mut store.transcript,
                event.activity_before,
                event.has_more_activities,
            );
            effects.extend(super::history::asset_requests(store));
        }
        ApplicationEvent::MessageStarted(event) | ApplicationEvent::MessageCompleted(event) => {
            // Thinking spans are timed as the message changes, drawn or not (`observeThinking`).
            store
                .transcript
                .thinking_spans
                .observe_message(&event.message, store.now);
            let id = CellId::Message(event.message.id.clone());
            upsert_message(store, event.message);
            // A final message's truncated bodies.
            effects.extend(super::history::message_requests(store, &id));
        }
        ApplicationEvent::MessageDelta(delta) => {
            let id = CellId::Message(delta.message_id.clone());
            let message = store
                .transcript
                .get(&id)
                .and_then(|cell| cell.message())
                .ok_or("delta for an unknown message")?;
            let updated = match &delta.block {
                Some(block) => append_block(message, block, &delta.delta)
                    .ok_or("delta does not extend its block")?,
                None => {
                    let replacement =
                        delta.text.is_some() || delta.content.is_some() || delta.full.is_some();
                    let mut next = message.clone();
                    next.text = delta
                        .text
                        .clone()
                        .unwrap_or_else(|| format!("{}{}", message.text, delta.delta));
                    if replacement {
                        next.content = delta.content;
                        next.full = delta.full;
                    }
                    next
                }
            };
            store
                .transcript
                .thinking_spans
                .observe_message(&updated, store.now);
            store
                .transcript
                .update(&id, |cell| cell.body = CellBody::Message(Box::new(updated)));
        }
        ApplicationEvent::ToolStarted(event) => upsert_tool(store, event, ToolPhase::Running),
        ApplicationEvent::ToolProgress(event) => upsert_tool(store, event, ToolPhase::Running),
        ApplicationEvent::ToolCompleted(event) => upsert_tool(store, event, ToolPhase::Completed),
        ApplicationEvent::RunStarted(event) => {
            store.session.run_id = Some(event.run_id);
            store.session.streaming = true;
            sync_working(store);
        }
        ApplicationEvent::RunSettled(event) => {
            store.session.run_id = None;
            store.session.streaming = false;
            sync_working(store);
            if let Some(outcome) = event.outcome {
                show_run_outcome(store, outcome);
            }
        }
        // The queue comes from `host.queue` alone; this event only reaches the stream's sequence check (and a hold
        // the closed list left behind).
        ApplicationEvent::QueueChanged(_) => {
            effects.extend(super::status::release_orphaned_hold(store));
        }
        ApplicationEvent::SessionStatus(event) => {
            // The detail and the deadline belong to this status: an event without them clears the earlier ones.
            store.status.compaction = compaction_info(&event.status, event.compaction);
            store.session.status = event.status;
            store.session.status_detail = event.detail.filter(|detail| !detail.is_empty());
            store.session.status_until = event.until;
            store.session.status_retry = event.retry;
        }
        // The phase, the title and the footer read it; the dialog itself comes as `ui.request` (`crates/octocode-tui/WIRE.md` 4.1).
        ApplicationEvent::SessionAwaiting(event) => store.session.awaiting = event.awaiting,
        ApplicationEvent::SessionPhase(event) => {
            store.session.phase = Some(event.phase);
            store.session.job_started_at = event.job_started_at;
            sync_working(store);
        }
        // The receipt of a command arrives as its `response`; the event carries nothing the client shows.
        ApplicationEvent::CommandReceipt(_) => {}
        ApplicationEvent::SessionUsage(event) => store.session.usage = Some(event.usage),
        // The footer's quota chip comes from `host.footer`.
        ApplicationEvent::SessionQuota(_) => {}
        ApplicationEvent::SessionModels(event) => {
            store.session.models = event.models;
            store.session.startup_model = event.startup_model;
        }
        ApplicationEvent::Unknown { type_name, raw } => {
            store.debug.record("event.unknown", || {
                vec![("type", type_name), ("bytes", json_len(&raw))]
            });
        }
    }
    Ok(effects)
}

/// A live or replayed activity: a retry's start marks the attempt that failed as retried and a cancel before the retry
/// takes that back (`markRetriedAttempt`); a feature's row goes above a reply that streams (`addAboveStreaming`); the
/// rest goes after the last row.
fn apply_activity(store: &mut Store, activity: Activity) {
    if activity.source == ActivitySource::Live {
        let cancelled = activity
            .data
            .as_ref()
            .and_then(|data| data.get("cancelledBeforeRetry"))
            .and_then(Value::as_bool)
            == Some(true);
        match activity.kind.as_str() {
            "auto_retry_start" => store.transcript.mark_retried(true),
            "auto_retry_end" if cancelled => store.transcript.mark_retried(false),
            _ => {}
        }
    }
    if activity.kind == "bash_execution_update"
        && store.transcript.shell_output_retired(activity.at)
    {
        return;
    }
    let id = CellId::Activity(activity.id.clone());
    let feature_row = matches!(activity.kind.as_str(), "custom" | "octocode-wake");
    let body = activity_body(activity);
    if feature_row && store.session.streaming {
        store.transcript.upsert_above_streaming(id, body);
        return;
    }
    let key = match store.transcript.get(&id) {
        Some(cell) => cell.key,
        None => store.transcript.key_after_last(),
    };
    store.transcript.upsert(id, key, body);
}

/// What an activity draws as: a user command's live output that names its command is that command's running card
/// (an incomplete `bashExecution` message: the last lines, the elapsed time and `esc cancel`), which its finished card
/// replaces; any other activity is itself.
fn activity_body(activity: Activity) -> CellBody {
    match running_shell(&activity) {
        Some(message) => CellBody::Message(Box::new(message)),
        None => CellBody::Activity(Box::new(activity)),
    }
}

/// The card of a `bash_execution_update` activity whose data names the command; its output is the activity's text, or
/// the latest lines (`tail`) once the output outgrew the text. It runs until the data says the command `ended` (with
/// its exit code or cancel; without either it could not run), which the host says before a streaming run records the
/// result.
fn running_shell(activity: &Activity) -> Option<Message> {
    if activity.kind != "bash_execution_update" {
        return None;
    }
    let data = activity.data.as_ref()?;
    let command = data.get("command").and_then(Value::as_str)?;
    let output = data
        .get("tail")
        .and_then(Value::as_str)
        .unwrap_or(&activity.text);
    let exclude = data.get("excludeFromContext").and_then(Value::as_bool) == Some(true);
    let ended = data.get("ended").and_then(Value::as_bool) == Some(true);
    let exit_code = data.get("exitCode").and_then(Value::as_i64);
    let cancelled = data.get("cancelled").and_then(Value::as_bool) == Some(true);
    let status = match (ended, exit_code, cancelled) {
        (false, _, _) => MessageStatus::Streaming,
        (true, _, true) => MessageStatus::Aborted,
        (true, Some(0), false) => MessageStatus::Completed,
        (true, _, false) => MessageStatus::Failed,
    };
    let mut details = serde_json::json!({ "command": command, "excludeFromContext": exclude });
    if let (Some(code), Some(fields)) = (exit_code, details.as_object_mut()) {
        fields.insert("exitCode".to_string(), Value::from(code));
    }
    let block = |id: &str, text: String| {
        ContentBlock::Text(TextContent {
            id: id.to_string(),
            text,
            full: None,
            annotations: Vec::new(),
        })
    };
    Some(Message {
        id: activity.id.clone(),
        role: "bashExecution".to_string(),
        text: format!("$ {command}\n{output}"),
        complete: ended,
        order: None,
        content: Some(vec![
            block("command", format!("$ {command}")),
            block("output", output.to_string()),
        ]),
        full: None,
        status: Some(status),
        timestamp: Some(activity.at),
        duration_ms: None,
        provider: None,
        model: None,
        response_id: None,
        stop_reason: None,
        error_message: None,
        error_kind: None,
        retried: None,
        usage: None,
        tool_call_id: None,
        custom_type: None,
        display: None,
        details: Some(details),
        origin: None,
        label: None,
        collapse: None,
        tone: None,
        rendered: None,
    })
}

/// The compaction's reason and progress while the session compacts (`compaction_progress`); nothing otherwise.
fn compaction_info(
    status: &SessionStatus,
    compaction: Option<SessionCompaction>,
) -> Option<CompactionInfo> {
    let compaction = compaction.filter(|_| *status == SessionStatus::Compacting)?;
    Some(CompactionInfo {
        // A reason this client does not know reads as the plain `Compacting context…`.
        reason: match compaction.reason {
            CompactionReasonWire::Threshold => CompactionReason::Threshold,
            CompactionReasonWire::Overflow => CompactionReason::Overflow,
            CompactionReasonWire::Manual | CompactionReasonWire::Other(_) => {
                CompactionReason::Manual
            }
        },
        elapsed_ms: compaction.elapsed_ms.unwrap_or(0.0),
        received_chars: compaction.received_chars.unwrap_or(0),
    })
}

/// What a settled run's outcome adds beyond its messages (`showRunOutcome`): why the session ended a run for repeated
/// cut-off replies, and a warning about a run that still produced its result.
fn show_run_outcome(store: &mut Store, outcome: RunOutcome) {
    let error = outcome.error_message.filter(|error| !error.is_empty());
    if outcome.status == RunOutcomeStatus::Truncated
        && let Some(error) = &error
    {
        store.notice(NoticeLevel::Error, error.clone());
    }
    if let Some(warning) = outcome
        .warning
        .filter(|warning| !warning.is_empty() && error.as_ref() != Some(warning))
    {
        store.notice(NoticeLevel::Warning, warning);
    }
}

/// The user prompts of the session a snapshot shows become the editor's history, oldest first, as a resumed Node
/// session fills it (`populateHistory`, newest five kept): the previous session's prompts go. A prompt as large as a
/// paste is kept behind a paste marker; one that arrived as a preview is left out, since recalling it would send the
/// preview.
fn load_prompt_history(editor: &mut EditorSlice, messages: &[Message]) {
    editor.history = PromptHistory::default();
    for text in messages
        .iter()
        .filter(|message| message.role == "user")
        .filter_map(prompt_text)
    {
        let entry = match large_marker(1, &text) {
            Some(marker) => HistoryEntry {
                text: marker,
                pastes: BTreeMap::from([(1, Arc::from(text.as_str()))]),
            },
            None => HistoryEntry::plain(text),
        };
        editor.history.add(entry);
    }
}

/// A user message's text blocks joined, trimmed; `None` when empty or when any of it is a preview.
fn prompt_text(message: &Message) -> Option<String> {
    if message.full.is_some() {
        return None;
    }
    let text = match &message.content {
        Some(content) => {
            let mut text = String::new();
            for block in content {
                if let ContentBlock::Text(block) = block {
                    if block.full.is_some() {
                        return None;
                    }
                    text.push_str(&block.text);
                }
            }
            text
        }
        None => message.text.clone(),
    };
    let text = text.trim();
    (!text.is_empty()).then(|| text.to_string())
}

fn upsert_message(store: &mut Store, message: Message) {
    let shell_card = message.role == "bashExecution" && message.complete;
    let id = CellId::Message(message.id.clone());
    let previous = store.transcript.get(&id).map(|cell| cell.key.order);
    let order = message
        .order
        .or(previous)
        .unwrap_or_else(|| store.transcript.next_order());
    let key = store.transcript.wire_key(&id, order);
    store
        .transcript
        .upsert(id, key, CellBody::Message(Box::new(message)));
    if shell_card {
        store.transcript.retire_shell_output();
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum ToolPhase {
    Running,
    Completed,
}

/// A tool's data without its result fields, which the next result replaces.
fn without_result(mut data: ToolData) -> ToolData {
    data.full = None;
    data.details = None;
    data.structured_content = None;
    data.usage = None;
    data.progress = None;
    data
}

/// `{...kept, ...incoming}`: every field the event carries replaces the kept one.
fn merge_data(kept: ToolData, incoming: ToolData) -> ToolData {
    ToolData {
        content: incoming.content.or(kept.content),
        progress: incoming.progress.or(kept.progress),
        display: incoming.display.or(kept.display),
        started_at: incoming.started_at.or(kept.started_at),
        arguments: incoming.arguments.or(kept.arguments),
        parent_tool_call_id: incoming.parent_tool_call_id.or(kept.parent_tool_call_id),
        message_id: incoming.message_id.or(kept.message_id),
        duration_ms: incoming.duration_ms.or(kept.duration_ms),
        structured_content: incoming.structured_content.or(kept.structured_content),
        details: incoming.details.or(kept.details),
        usage: incoming.usage.or(kept.usage),
        full: incoming.full.or(kept.full),
        // `notRun` is the event's own: absent clears it.
        not_run: incoming.not_run,
    }
}

fn upsert_tool(store: &mut Store, event: ToolEvent, phase: ToolPhase) {
    let id = CellId::Tool(event.tool_call_id.clone());
    let previous = store
        .transcript
        .get(&id)
        .and_then(|cell| cell.tool())
        .cloned();
    let order = event
        .order
        .or_else(|| store.transcript.get(&id).map(|cell| cell.key.order))
        .unwrap_or_else(|| store.transcript.next_order());
    let kept = previous
        .as_ref()
        .map(|tool| tool.data.clone())
        .unwrap_or_default();
    let kept = if event.data.content.is_some() {
        without_result(kept)
    } else {
        kept
    };
    let status = match (phase, event.failed) {
        (ToolPhase::Completed, Some(true)) => ToolStatus::Failed,
        (ToolPhase::Completed, _) => ToolStatus::Completed,
        (ToolPhase::Running, _) => ToolStatus::Running,
    };
    let tool = Tool {
        tool_call_id: event.tool_call_id,
        order: Some(order),
        tool_name: event.tool_name,
        hint: event
            .hint
            .or_else(|| previous.as_ref().and_then(|tool| tool.hint.clone())),
        text: event
            .text
            .or_else(|| previous.as_ref().map(|tool| tool.text.clone()))
            .unwrap_or_default(),
        status,
        data: merge_data(kept, event.data),
    };
    let key = store.transcript.wire_key(&id, order);
    store
        .transcript
        .upsert(id, key, CellBody::Tool(Box::new(tool)));
}

// ---------------------------------------------------------------------------------------------------------------
// Append-only deltas (`stream.ts`), measured in UTF-16 code units like JavaScript
// ---------------------------------------------------------------------------------------------------------------

const OUTPUT_CHARS: usize = 16_000;
const HEAD_CHARS: usize = 4_000;
const PREVIEW_CHARS: usize = 4_000;
const PREVIEW_HEAD: usize = 2_000;
const PREVIEW_TAIL: usize = 1_900;
const PREVIEW_MARKER: &str = "\n… [Full content available]\n";

fn utf16(text: &str) -> Vec<u16> {
    text.encode_utf16().collect()
}

fn from_utf16(units: &[u16]) -> String {
    String::from_utf16_lossy(units)
}

/// `previewText`.
fn preview_text(text: &str) -> (String, bool) {
    let units = utf16(text);
    if units.len() <= PREVIEW_CHARS {
        return (text.to_string(), false);
    }
    let head = from_utf16(&units[..PREVIEW_HEAD]);
    let tail = from_utf16(&units[units.len() - PREVIEW_TAIL..]);
    (format!("{head}{PREVIEW_MARKER}{tail}"), true)
}

/// `appendPreviewText`.
fn append_preview_text(current: &str, previewed: bool, delta: &str) -> Option<(String, bool)> {
    if !previewed {
        return Some(preview_text(&format!("{current}{delta}")));
    }
    let units = utf16(current);
    let marker = utf16(PREVIEW_MARKER);
    let tail_start = PREVIEW_HEAD + marker.len();
    if units.len() != tail_start + PREVIEW_TAIL || units[PREVIEW_HEAD..tail_start] != marker[..] {
        return None;
    }
    let mut tail = units[tail_start..].to_vec();
    tail.extend(delta.encode_utf16());
    let tail = &tail[tail.len().saturating_sub(PREVIEW_TAIL)..];
    Some((
        format!("{}{}", from_utf16(&units[..tail_start]), from_utf16(tail)),
        true,
    ))
}

/// `keepEnds`.
fn keep_ends(text: &str, max: usize) -> String {
    let units = utf16(text);
    if units.len() <= max {
        return text.to_string();
    }
    let marker = |omitted: usize| format!("\n… [{omitted} characters omitted] …\n");
    let tail = max.saturating_sub(HEAD_CHARS + utf16(&marker(units.len())).len());
    let omitted = units.len() - HEAD_CHARS - tail;
    format!(
        "{}{}{}",
        from_utf16(&units[..HEAD_CHARS]),
        marker(omitted),
        from_utf16(&units[units.len() - tail..])
    )
}

/// `applicationMessageText`.
fn message_text(content: &[ContentBlock]) -> String {
    let joined = content
        .iter()
        .map(ContentBlock::plain_text)
        .collect::<Vec<_>>()
        .join("\n");
    keep_ends(&joined, OUTPUT_CHARS)
}

/// `appendApplicationMessage`: `None` when the message does not hold the block in the state the sender assumed.
fn append_block(message: &Message, append: &BlockAppend, delta: &str) -> Option<Message> {
    if message.full.is_some() {
        return None;
    }
    let content = message.content.as_ref()?;
    let block = content.get(append.index)?;
    let (text, previewed) = match block {
        ContentBlock::Text(block) => (&block.text, block.full.is_some()),
        ContentBlock::Thinking(block) if block.redacted != Some(true) => {
            (&block.text, block.full.is_some())
        }
        _ => return None,
    };
    if js_length(text) != append.length {
        return None;
    }
    let (next_text, previewed) = append_preview_text(text, previewed, delta)?;
    if previewed && append.full.is_none() {
        return None;
    }
    let full = if previewed { append.full.clone() } else { None };
    let next_block = match block {
        ContentBlock::Text(block) => {
            let mut block = block.clone();
            block.text = next_text;
            block.full = full;
            ContentBlock::Text(block)
        }
        ContentBlock::Thinking(block) => {
            let mut block = block.clone();
            block.text = next_text;
            block.full = full;
            ContentBlock::Thinking(block)
        }
        _ => return None,
    };
    let mut content = content.clone();
    content[append.index] = next_block;
    let mut next = message.clone();
    next.text = message_text(&content);
    next.content = Some(content);
    Some(next)
}

// ---------------------------------------------------------------------------------------------------------------
// ui.request
// ---------------------------------------------------------------------------------------------------------------

fn notice_level(kind: Option<&str>) -> NoticeLevel {
    match kind {
        Some("warning") => NoticeLevel::Warning,
        Some("error") => NoticeLevel::Error,
        _ => NoticeLevel::Info,
    }
}

fn apply_ui_request(store: &mut Store, request: UiRequest) -> Vec<Effect> {
    match request {
        UiRequest::Notify(notify) => {
            let level = notice_level(notify.notify_type.as_deref());
            if notify.link.is_none() && store.transcript.repeats_wire_notice(level, &notify.message)
            {
                return Vec::new();
            }
            store.transcript.push_owned_notice(
                notice_level(notify.notify_type.as_deref()),
                notify.message,
                notify.owner,
                notify.link,
            );
            Vec::new()
        }
        UiRequest::SetWidget(widget) => {
            match widget.widget_lines {
                Some(lines) => {
                    let placement = match widget.widget_placement.as_deref() {
                        Some("belowEditor") => WidgetPlacement::BelowEditor,
                        _ => WidgetPlacement::AboveEditor,
                    };
                    store
                        .status
                        .widgets
                        .insert(widget.widget_key, Widget { lines, placement });
                }
                None => {
                    store.status.widgets.remove(&widget.widget_key);
                }
            }
            Vec::new()
        }
        // The host builds the title (`registerNotify`); the client only writes it.
        UiRequest::SetTitle(title) => vec![Effect::SetTitle(title.title)],
        // `prepend` keeps what was typed since, after the text (a prompt Esc stopped before the model saw it).
        UiRequest::SetEditorText(text) if text.prepend => {
            super::editor::reduce(store, super::EditorAction::PrependText(text.text))
        }
        UiRequest::SetEditorText(text) => {
            store.editor.set_text(&text.text);
            Vec::new()
        }
        UiRequest::OpenView(open) => open_view(
            store,
            SlashOpen {
                view: open.view,
                query: open.query,
            },
        ),
        dialog @ (UiRequest::Select(_)
        | UiRequest::Confirm(_)
        | UiRequest::Input(_)
        | UiRequest::Editor(_)
        | UiRequest::Ask(_)
        | UiRequest::Trust(_)
        | UiRequest::Page(_)) => {
            store.overlay.push_ui_request(dialog);
            Vec::new()
        }
        UiRequest::PickSession(request) => {
            // The session picker draws it (`ui/modals/session.rs`); its rows come from `sessions.list{picker}`, with
            // the transcript matches of a search it opens with.
            let (picker, scope) = (request.id.clone(), request.initial_scope.clone());
            let list = match request
                .initial_query
                .clone()
                .filter(|query| !query.trim().is_empty())
            {
                Some(query) => crate::store::Outgoing::SessionsSearch {
                    picker,
                    scope,
                    query,
                },
                None => crate::store::Outgoing::SessionsListPicker { picker, scope },
            };
            store.overlay.data.sessions = None;
            store.overlay.data.session_extras.clear();
            store
                .overlay
                .push_ui_request(UiRequest::PickSession(request));
            store.send(list).into_iter().collect()
        }
        // The working row's text and indicator (`registerActivity` in client mode); absent fields restore the default.
        UiRequest::SetWorkingMessage(request) => {
            store.status.working_message = request.message.filter(|message| !message.is_empty());
            Vec::new()
        }
        UiRequest::SetWorkingIndicator(request) => {
            store.status.working_frames = request.frames;
            store.status.working_interval = request
                .interval_ms
                .filter(|ms| *ms > 0)
                .map(std::time::Duration::from_millis);
            Vec::new()
        }
        UiRequest::Unknown { type_name, raw } => {
            // A dialog this client cannot draw must not leave the host waiting.
            match raw.get("id").and_then(Value::as_str) {
                Some(id) => vec![Effect::Send(ClientFrame::UiResponse {
                    response: UiResponse::new(id, UiAnswer::Cancelled(true)),
                })],
                None => {
                    store.notice(
                        NoticeLevel::Warning,
                        format!("Ignored host UI request `{type_name}`"),
                    );
                    Vec::new()
                }
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------
// response
// ---------------------------------------------------------------------------------------------------------------

fn parse<T: serde::de::DeserializeOwned>(store: &mut Store, label: &str, data: Value) -> Option<T> {
    match serde_json::from_value(data) {
        Ok(value) => Some(value),
        Err(error) => {
            store.notice(
                NoticeLevel::Error,
                format!("Unexpected {label} response: {error}"),
            );
            None
        }
    }
}

fn apply_response(store: &mut Store, response: ResponseFrame) -> Vec<Effect> {
    let Some(purpose) = store.requests.take(&response.id) else {
        store.debug.record("response.unknown_id", || {
            vec![
                ("id", response.id.clone()),
                ("ok", response.ok.to_string()),
                (
                    "bytes",
                    response.data.as_ref().map_or_else(|| "0".into(), json_len),
                ),
            ]
        });
        return Vec::new();
    };
    if !response.ok {
        match &purpose {
            Purpose::History => super::history::on_failed(&mut store.transcript, &response.id),
            // A body the host no longer has is marked in the cell, not reported.
            Purpose::AssetRead(asset_id) if super::history::owns_asset(store, asset_id) => {
                let mut effects = super::history::on_asset_failed(store, asset_id);
                if let Some(confirm) = store.app.copy_pending {
                    effects.extend(super::copy_last_reply(store, confirm));
                }
                return effects;
            }
            _ => {}
        }
        let error = response.error.unwrap_or_else(|| "failed".to_string());
        store.notice(NoticeLevel::Error, format!("{}: {error}", purpose.label()));
        // A line the host could not take goes back to the editor.
        if let Purpose::Submit {
            draft: Some(draft), ..
        } = purpose
        {
            super::restore_draft(store, draft);
        }
        return Vec::new();
    }
    let data = response.data.unwrap_or(Value::Null);
    match purpose {
        Purpose::App(_) => {
            if let Some(receipt) = parse::<crate::protocol::Receipt>(store, "command", data) {
                if receipt.status == ReceiptStatus::Failed {
                    store.notice(
                        NoticeLevel::Error,
                        receipt
                            .message
                            .clone()
                            .unwrap_or_else(|| "Command failed".to_string()),
                    );
                }
                restore_withdrawn(store, receipt.withdrawn.as_deref());
            }
            Vec::new()
        }
        Purpose::Submit { label, draft } => match parse::<SubmitOutcome>(store, &label, data) {
            Some(outcome) => apply_submit(store, outcome, draft),
            None => Vec::new(),
        },
        Purpose::Rpc(kind) => apply_rpc_data(store, kind, data),
        Purpose::SessionsList => {
            if let Some(list) = parse::<SessionList>(store, "sessions", data) {
                store.overlay.data.sessions = Some(list.sessions);
                store.overlay.data.session_extras = list.extras;
                store.overlay.data.sessions_rev += 1;
            }
            Vec::new()
        }
        Purpose::SessionsRemove => {
            if let Some(removal) =
                parse::<crate::protocol::SessionRemoval>(store, "session removal", data)
            {
                if let Some(sessions) = store.overlay.data.sessions.as_mut() {
                    sessions.retain(|session| !removal.removed.contains(&session.path));
                }
                store.overlay.data.session_removal = Some(removal);
                store.overlay.data.session_removal_rev += 1;
            }
            Vec::new()
        }
        // The renamed row takes the listed one's place.
        Purpose::SessionsRename => {
            if let Some(renamed) =
                parse::<crate::protocol::SessionInfo>(store, "session rename", data)
                && let Some(row) =
                    store.overlay.data.sessions.as_mut().and_then(|sessions| {
                        sessions.iter_mut().find(|row| row.path == renamed.path)
                    })
            {
                *row = renamed;
                store.overlay.data.sessions_rev += 1;
            }
            Vec::new()
        }
        Purpose::SettingsList => {
            if let Some(list) = parse::<crate::protocol::SettingsList>(store, "settings", data) {
                store.overlay.data.settings = Some(list.settings);
            }
            Vec::new()
        }
        Purpose::ThemesList => {
            if let Some(list) = parse::<crate::protocol::ThemeList>(store, "themes", data) {
                store.overlay.data.themes = Some(list);
            }
            Vec::new()
        }
        Purpose::History => match parse::<History>(store, "history", data) {
            Some(history) => super::history::on_page(store, &response.id, history),
            None => {
                super::history::on_failed(&mut store.transcript, &response.id);
                Vec::new()
            }
        },
        Purpose::AssetRead(asset_id) => {
            if let Some(payload) = parse::<crate::protocol::AssetPayload>(store, "asset", data) {
                store.transcript.store_asset(asset_id.clone(), payload);
                store.transcript.invalidate_layout();
                let mut effects = super::history::on_asset_loaded(store, &asset_id);
                if let Some(confirm) = store.app.copy_pending {
                    effects.extend(super::copy_last_reply(store, confirm));
                }
                return effects;
            }
            Vec::new()
        }
        Purpose::Invoke(op) => super::status::on_invoke(store, op, &data),
        // A terminal editor the host chose for a path runs in the foreground, like `$EDITOR`.
        Purpose::Open => match parse::<OpenResult>(store, "open", data) {
            Some(OpenResult { run: Some(run) }) if !run.command.is_empty() => {
                vec![Effect::RunForeground {
                    command: run.command,
                    args: run.args,
                }]
            }
            _ => Vec::new(),
        },
        // The chip arrives in the next `host.footer`.
        Purpose::SettingsSet | Purpose::ThemeSet | Purpose::PermissionCycle => Vec::new(),
    }
}

/// What a Stop withdrew (it reached the host before a `clear_queue` did), as the `abort` receipt and the
/// `stopActiveWork` answer carry it: before the draft, as the `clear_queue` answer restores the rest.
pub(super) fn restore_withdrawn(store: &mut Store, withdrawn: Option<&[String]>) {
    if let Some(withdrawn) = withdrawn.filter(|items| !items.is_empty()) {
        super::editor::reduce(
            store,
            super::EditorAction::PrependText(withdrawn.join("\n\n")),
        );
    }
}

/// What the client does with a `submit` outcome (WIRE.md 5.1).
fn apply_submit(store: &mut Store, outcome: SubmitOutcome, draft: Option<Draft>) -> Vec<Effect> {
    match outcome {
        // The editor cleared when the line went out; the queue and `host.queue` show what waits.
        SubmitOutcome::Sent(_) | SubmitOutcome::Queued(_) | SubmitOutcome::Held(_) => Vec::new(),
        SubmitOutcome::Ran(ran) => {
            if let Some(message) = ran.message.filter(|message| !message.trim().is_empty()) {
                store
                    .transcript
                    .push_owned_notice(NoticeLevel::Info, message, ran.owner, ran.link);
            }
            Vec::new()
        }
        SubmitOutcome::Report(report) => {
            store.transcript.put_report(
                report.id,
                Report {
                    title: report.title,
                    markdown: report.markdown,
                },
            );
            Vec::new()
        }
        SubmitOutcome::Open(open) => open_view(store, open),
        // A typed `/copy` answers with a status line; one a key or a menu sent (no draft) flashes, as ctrl+x does.
        SubmitOutcome::Copy(_) => {
            let confirm = if draft.is_some() {
                super::CopyConfirm::Status
            } else {
                super::CopyConfirm::Flash
            };
            super::copy_last_reply(store, confirm)
        }
        SubmitOutcome::Mouse(mouse) => {
            let on = mouse.capture.unwrap_or(!store.app.mouse_capture);
            super::reduce(store, Action::SetMouseCapture(on))
        }
        // `editor{text: ""}` answers an empty Enter with nothing carried.
        SubmitOutcome::Editor(editor) => {
            if !editor.text.is_empty() {
                store.editor.set_text(&editor.text);
            }
            Vec::new()
        }
        SubmitOutcome::Exit(_) => {
            store.app.quit = true;
            Vec::new()
        }
        SubmitOutcome::Refused(refused) => {
            if let Some(draft) = draft {
                super::restore_draft(store, draft);
            }
            store.notice(NoticeLevel::Warning, refused.message);
            Vec::new()
        }
        SubmitOutcome::Unknown { type_name, .. } => {
            store.notice(
                NoticeLevel::Warning,
                format!("Unknown command outcome `{type_name}`"),
            );
            Vec::new()
        }
    }
}

/// `open{view, query}`: one of the client's own views.
fn open_view(store: &mut Store, open: SlashOpen) -> Vec<Effect> {
    let query = open.query.filter(|query| !query.is_empty());
    let kind = match open.view.as_str() {
        // `/model <term>` that matched no model opens the picker searching for it.
        "model" => {
            store.overlay.data.model_query = query;
            OverlayKind::ModelPicker
        }
        "thinking" => OverlayKind::ThinkingPicker,
        "tree" => OverlayKind::TreePicker,
        "fork" => OverlayKind::ForkPicker,
        "settings" => OverlayKind::SettingsPicker,
        "hotkeys" => OverlayKind::Hotkeys,
        "queue" => OverlayKind::QueueList,
        "links" => OverlayKind::Links,
        "commands" => OverlayKind::Commands { query },
        "search" => {
            return super::reduce(store, Action::Transcript(TranscriptAction::OpenSearch));
        }
        other => {
            store.notice(
                NoticeLevel::Warning,
                format!("This terminal has no `{other}` view"),
            );
            return Vec::new();
        }
    };
    super::overlay::reduce(store, OverlayAction::Open(kind))
}

fn apply_rpc_data(store: &mut Store, kind: &'static str, data: Value) -> Vec<Effect> {
    let text_field = |field: &str| data.get(field).and_then(Value::as_str).map(str::to_string);
    let cancelled = data.get("cancelled").and_then(Value::as_bool) == Some(true);
    match kind {
        "get_tree" => {
            store.overlay.data.tree = Some(crate::protocol::TreeData::decode(&data));
            store.overlay.data.tree_rev += 1;
        }
        "get_fork_messages" => {
            let messages = data.get("messages").cloned().unwrap_or(Value::Null);
            store.overlay.data.fork_messages = parse(store, "fork messages", messages);
        }
        "get_available_thinking_levels" => {
            if let Some(levels) =
                parse::<crate::protocol::ThinkingLevels>(store, "thinking levels", data)
            {
                store.overlay.data.thinking_levels = Some(levels.levels);
            }
        }
        // The messages Esc took back, whole.
        "clear_queue" => {
            if let Some(cleared) =
                parse::<crate::protocol::ClearedQueue>(store, "cleared queue", data)
            {
                let text = cleared.text();
                if !text.is_empty() {
                    super::editor::reduce(store, super::EditorAction::PrependText(text));
                }
            }
        }
        "remove_queued" | "move_queued" => {
            super::status::on_queue_rpc(store, kind, &data);
        }
        "fork" if !cancelled => {
            if let Some(text) = text_field("text") {
                store.editor.set_text(&text);
            }
        }
        "fork" if cancelled => {
            store.notice(NoticeLevel::Info, "Cancelled");
        }
        _ => {}
    }
    Vec::new()
}

#[cfg(test)]
mod debug_log_tests {
    use serde_json::json;

    use super::*;
    use crate::debug_log::testing::capture;
    use crate::protocol::decode_host_line;
    use crate::store::{Purpose, reduce};

    fn host(value: Value) -> Action {
        match decode_host_line(&value.to_string()) {
            Ok(frame) => Action::Host(frame),
            Err(error) => panic!("fixture did not decode: {error}"),
        }
    }

    fn cursor(session: &str, sequence: u64) -> Value {
        json!({ "sessionId": session, "epoch": "e1", "sequence": sequence })
    }

    fn connected() -> Store {
        let mut store = Store::new();
        reduce(
            &mut store,
            host(json!({
                "type": "snapshot", "protocolVersion": 1, "cursor": cursor("s1", 0), "at": 0,
                "snapshot": { "sessionId": "s1", "streaming": false, "steering": [], "followUp": [],
                    "receipts": [], "capabilities": [], "messages": [], "tools": [] }
            })),
        );
        store
    }

    fn event(session: &str, sequence: u64, event: Value) -> Action {
        host(
            json!({ "type": "event", "protocolVersion": 1, "cursor": cursor(session, sequence),
            "at": 0, "event": event }),
        )
    }

    #[test]
    fn an_unknown_frame_an_unknown_response_id_and_foreign_events_each_log_one_line() {
        let (log, written) = capture();
        let mut store = connected();
        store.debug = log;
        reduce(
            &mut store,
            host(json!({ "type": "future.frame", "secret": "do not log this" })),
        );
        reduce(
            &mut store,
            host(
                json!({ "type": "response", "id": "nobody-asked", "ok": true, "data": { "a": 1 } }),
            ),
        );
        reduce(
            &mut store,
            event("other", 1, json!({ "type": "future.event" })),
        );
        reduce(
            &mut store,
            event(
                "s1",
                1,
                json!({ "type": "future.event", "text": "do not log this" }),
            ),
        );
        store.debug.flush();
        let lines = written();
        assert_eq!(lines.len(), 4, "{lines:?}");
        assert!(
            lines[0].contains(" frame.unknown type=future.frame bytes="),
            "{lines:?}"
        );
        assert!(
            lines[1].contains(" response.unknown_id id=nobody-asked ok=true bytes=7"),
            "{lines:?}"
        );
        assert!(
            lines[2].contains(" event.other_session session=other sequence=1"),
            "{lines:?}"
        );
        assert!(
            lines[3].contains(" event.unknown type=future.event bytes="),
            "{lines:?}"
        );
        assert!(
            lines.iter().all(|line| !line.contains("do not log this")),
            "{lines:?}"
        );
    }

    #[test]
    fn a_response_somebody_waits_for_is_not_a_drop() {
        let (log, written) = capture();
        let mut store = connected();
        store.debug = log;
        let id = store.requests.issue(Purpose::Rpc("get_tree"));
        reduce(
            &mut store,
            host(
                json!({ "type": "response", "id": id, "ok": true, "data": { "nodes": [], "leafId": null } }),
            ),
        );
        store.debug.flush();
        assert!(written().is_empty(), "{:?}", written());
    }

    #[test]
    fn without_a_debug_log_nothing_is_recorded_and_the_flag_names_the_file() {
        let mut store = connected();
        assert!(!store.debug.enabled());
        reduce(&mut store, host(json!({ "type": "future.frame" })));
        assert!(!store.debug.enabled());
        let args = |list: &[&str]| crate::app::Args::parse(list.iter().map(ToString::to_string));
        assert_eq!(args(&["--ipc-fd", "3", "--images"]).debug_log, None);
        assert_eq!(
            args(&["--ipc-fd", "3", "--debug-log", "/tmp/x.log"]).debug_log,
            Some(std::path::PathBuf::from("/tmp/x.log"))
        );
    }

    #[test]
    fn a_get_tree_answer_decodes_into_the_store_and_bumps_the_revision() {
        let mut store = connected();
        for turn in 1..=2u64 {
            let id = store.requests.issue(Purpose::Rpc("get_tree"));
            reduce(
                &mut store,
                host(json!({ "type": "response", "id": id, "ok": true, "data": {
                    "leafId": "b", "nodes": [
                        { "entry": { "id": "a", "type": "message" }, "parent": null },
                        { "entry": { "id": "b", "type": "message" }, "parent": 0 }] } })),
            );
            assert_eq!(store.overlay.data.tree_rev, turn);
        }
        let tree = store.overlay.data.tree.as_ref().expect("tree");
        assert_eq!((tree.nodes.len(), tree.leaf), (2, Some(1)));
    }
}
