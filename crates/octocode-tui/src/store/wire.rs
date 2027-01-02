//! Applies host frames to the slices. The event rules mirror `ApplicationStream` (`packages/projections/src/
//! application-stream.ts`): cursor and sequence checks, coalesced deltas, append-only deltas checked by block length
//! (UTF-16 code units, as JavaScript measures), tool merges that drop the previous result when a new one arrives.
//! Anything inconsistent requests a resync instead of guessing.

use std::collections::{BTreeMap, HashSet};
use std::sync::Arc;

use octocode_core_app::text::{OUTPUT_CHARS, append_preview_text, keep_ends};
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

mod blocks;
mod events;
mod response;
mod snapshot;
mod ui_request;
use blocks::*;
use events::*;
pub(super) use response::restore_withdrawn;
use response::*;
use snapshot::*;
use ui_request::*;
/// Whether applying `frame` would change nothing drawn: a beat while no `host busy` label shows, a footer equal to the
/// one held, a desktop notification, or an event other frames draw. A frame that would clear a decode fault changes what
/// is drawn.
pub fn changes_nothing_shown(store: &Store, frame: &HostFrame) -> bool {
    let session = &store.session;
    if !session.decode_faults.is_empty()
        || (session.streaming && session.host_quiet(store.now).is_some())
    {
        return false;
    }
    match frame {
        HostFrame::HostTick(_) => true,
        HostFrame::HostFooter(footer) => **footer == session.footer,
        HostFrame::HostWidgets(widgets) => store.status.structured_widgets_unchanged(widgets),
        HostFrame::Notify(notify) => crate::text::escape::is_notification(&notify.sequence),
        HostFrame::Event(frame) => event_draws_nothing(store, frame),
        _ => false,
    }
}

/// Whether `frame` is the next event in order and its kind is not drawn: a quota or, once the host's footer is here, the
/// usage it also carries, or a command that did not fail. An event out of order may ask for a new snapshot.
fn event_draws_nothing(store: &Store, frame: &EventFrame) -> bool {
    let in_order = store.session.cursor.as_ref().is_some_and(|cursor| {
        frame.cursor.session_id == store.session.session_id
            && frame.cursor.epoch == cursor.epoch
            && frame.cursor.sequence == cursor.sequence + 1
    });
    in_order
        && match &frame.event {
            ApplicationEvent::SessionQuota(_) => true,
            ApplicationEvent::SessionUsage(_) => store.session.footer != Default::default(),
            ApplicationEvent::CommandReceipt(event) => {
                event.receipt.status != crate::protocol::ReceiptStatus::Failed
            }
            _ => false,
        }
}

/// Applies one host frame.
pub fn apply(store: &mut Store, frame: HostFrame) -> Vec<Effect> {
    store.session.host_heard = Some(store.now);
    clear_decode_fault(store, &frame);
    match frame {
        HostFrame::Snapshot(frame) => {
            store.next_steps = None;
            apply_snapshot(store, *frame)
        }
        HostFrame::HostNextSteps(frame) => {
            super::next_steps::receive(store, frame);
            Vec::new()
        }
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
        HostFrame::HostWidgets(widgets) => {
            store.status.apply_structured_widgets(*widgets);
            Vec::new()
        }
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
                Ok(Some(frame)) => {
                    store.session.decode_faults.remove(&type_name);
                    return super::extension::apply(store, frame);
                }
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
    // An optional private offer is never replayed. Resync cannot recover it,
    // and a decoder error could echo its text into a notice or debug log.
    if error.frame_type.as_deref() == Some("host.nextSteps") {
        store.next_steps = None;
        return Vec::new();
    }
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
                    format!(
                        "Host keeps sending a frame this client cannot read ({error}); keeping the last good state — run /reload or restart octocode"
                    ),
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
        HostFrame::HostNextSteps(_) => {}
        HostFrame::HostQueue(_) => {
            faults.remove("host.queue");
        }
        HostFrame::HostTick(_) => {
            faults.remove("host.tick");
        }
        HostFrame::HostWidgets(_) => {
            faults.remove("host.widgets");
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
        // A rebind (`/new`, resume, fork): what the client drew for the old session goes (kitty images). The host names
        // the new session before its features start, so what they send from here on is the new session's and its
        // snapshot, which follows, keeps it.
        store.app.session_rev += 1;
        leave_session(store);
    }
    let needs_first_index =
        store.session.files_status.built_at.is_none() && !store.session.files_status.building;
    if !meta.cwd.is_empty() && (meta.cwd != store.session.meta.cwd || needs_first_index) {
        // The `@` index follows the session's folder (a resume can change it, and a pre-seeded
        // `cwd` without a build yet still kicks off its first index).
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
    // A host this process started asks its questions on this client and then binds the session on it.
    if store.app.owns_host && store.app.pre_session && meta.session_id.is_some() {
        store.app.pre_session = false;
    }
    if store.session.session_id.is_empty()
        && let Some(id) = &meta.session_id
    {
        store.session.session_id = id.clone();
    }
    store.session.meta = meta;
    effects
}

/// The host's settings are about to become `next`: every cell lays out again when a setting the layout reads differs,
/// and a new `hideThinkingBlock` is the default from now on, so the Ctrl+T flip that asked for it (or that it
/// overrides) is spent.
fn settings_change(store: &mut Store, next: &crate::protocol::HostSettings) {
    let current = &store.session.meta.settings;
    if next == current {
        return;
    }
    if next.hide_thinking_block != current.hide_thinking_block {
        store.transcript.thinking_hidden = false;
    }
    if layout_settings_differ(current, next) {
        store.transcript.invalidate_layout();
    }
}

/// Whether `a` and `b` differ in a setting a cell's layout may read. Only settings known to steer input, the terminal or
/// the editor are ignored, so a setting added later relays out by default.
fn layout_settings_differ(
    a: &crate::protocol::HostSettings,
    b: &crate::protocol::HostSettings,
) -> bool {
    let mut b = b.clone();
    b.show_terminal_progress = a.show_terminal_progress;
    b.double_escape_action.clone_from(&a.double_escape_action);
    b.tree_filter_mode.clone_from(&a.tree_filter_mode);
    b.wheel_scroll_lines.clone_from(&a.wheel_scroll_lines);
    b.copy_on_select = a.copy_on_select;
    b.show_hardware_cursor = a.show_hardware_cursor;
    b.external_editor.clone_from(&a.external_editor);
    b.fullscreen_exit_output
        .clone_from(&a.fullscreen_exit_output);
    b.frame_queue_limit_bytes = a.frame_queue_limit_bytes;
    b.autocomplete_max_visible = a.autocomplete_max_visible;
    b.editor_padding_x = a.editor_padding_x;
    let scrollbar = std::mem::take(&mut b.interaction.scrollbar);
    b.interaction.clone_from(&a.interaction);
    b.interaction.scrollbar = scrollbar;
    *a != b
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

    #[test]
    fn new_run_starts_working_clock_at_zero_even_with_old_job_started_at() {
        let mut store = connected();
        let now_ms = 1_700_000_000_000.0;
        let twenty_five_min_ago = now_ms - 25.0 * 60.0 * 1_000.0 - 35_000.0;
        let event_frame = |seq: u64, event: serde_json::Value| {
            host(json!({
                "type": "event",
                "protocolVersion": 1,
                "at": 0,
                "cursor": cursor("s1", seq),
                "event": event,
            }))
        };
        reduce(
            &mut store,
            event_frame(
                1,
                json!({
                    "type": "session.phase",
                    "phase": { "state": "working", "words": "Working" },
                    "jobStartedAt": twenty_five_min_ago
                }),
            ),
        );
        reduce(
            &mut store,
            event_frame(2, json!({ "type": "run.started", "runId": "r-fresh" })),
        );
        let working = store.status.working.as_ref().expect("working set");
        assert_eq!(working.started_wall, None);
        assert_eq!(
            working.elapsed(store.now, now_ms),
            std::time::Duration::ZERO
        );
    }

    #[test]
    fn live_run_settled_waiting_counts_from_settle_not_old_job_started_at() {
        let mut store = connected();
        let now_ms = 1_700_000_000_000.0;
        let fourteen_hours_ago = now_ms - 14.0 * 3600.0 * 1_000.0 - 32.0 * 60.0 * 1_000.0;
        let event_frame = |seq: u64, event: serde_json::Value| {
            host(json!({
                "type": "event",
                "protocolVersion": 1,
                "at": 0,
                "cursor": cursor("s1", seq),
                "event": event,
            }))
        };
        reduce(
            &mut store,
            event_frame(1, json!({ "type": "run.started", "runId": "r1" })),
        );
        reduce(
            &mut store,
            event_frame(
                2,
                json!({
                    "type": "session.phase",
                    "phase": {
                        "state": "waiting",
                        "agents": 1,
                        "queued": 0,
                        "bash": 0,
                        "external": 0,
                        "words": "Waiting on 1 agent"
                    },
                    "jobStartedAt": fourteen_hours_ago
                }),
            ),
        );
        // Still streaming: wait clock has not started yet.
        assert_eq!(store.session.wait_started_at, None);
        let settled_at = store.now;
        reduce(
            &mut store,
            event_frame(
                3,
                json!({ "type": "run.settled", "runId": "r1", "aborted": false }),
            ),
        );
        assert_eq!(store.session.wait_started_at, Some(settled_at));
        // Next run clears wait_started_at.
        reduce(
            &mut store,
            event_frame(4, json!({ "type": "run.started", "runId": "r2" })),
        );
        assert_eq!(store.session.wait_started_at, None);
    }

    #[test]
    fn mid_run_snapshot_attach_uses_current_turn_message_timestamp_not_stale_job_started_at() {
        let mut store = Store::new();
        let now_ms = 1_700_000_000_000.0;
        let fourteen_hours_ago = now_ms - 14.0 * 3600.0 * 1_000.0;
        let twelve_sec_ago = now_ms - 12_000.0;
        reduce(
            &mut store,
            host(json!({
                "type": "snapshot",
                "protocolVersion": 1,
                "cursor": cursor("s1", 5),
                "at": now_ms,
                "snapshot": {
                    "sessionId": "s1",
                    "streaming": true,
                    "runId": "r-mid",
                    "jobStartedAt": fourteen_hours_ago,
                    "steering": [],
                    "followUp": [],
                    "receipts": [],
                    "capabilities": [],
                    "messages": [
                        {
                            "id": "u1",
                            "role": "user",
                            "text": "check status",
                            "complete": true,
                            "timestamp": twelve_sec_ago
                        }
                    ],
                    "tools": []
                }
            })),
        );
        let working = store.status.working.as_ref().expect("working set");
        assert_eq!(working.started_wall, Some(twelve_sec_ago));
        assert_eq!(
            working.elapsed(store.now, now_ms),
            std::time::Duration::from_secs(12)
        );
    }

    #[test]
    fn mid_wait_snapshot_attach_anchors_wait_clock_to_latest_settled_message() {
        let mut store = Store::new();
        let now_ms = 1_700_000_000_000.0;
        let fourteen_hours_ago = now_ms - 14.0 * 3600.0 * 1_000.0;
        let eight_sec_ago = now_ms - 8_000.0;
        reduce(
            &mut store,
            host(json!({
                "type": "snapshot",
                "protocolVersion": 1,
                "cursor": cursor("s1", 5),
                "at": now_ms,
                "snapshot": {
                    "sessionId": "s1",
                    "streaming": false,
                    "phase": {
                        "state": "waiting",
                        "agents": 1,
                        "queued": 0,
                        "bash": 0,
                        "external": 0,
                        "words": "Waiting on 1 agent"
                    },
                    "jobStartedAt": fourteen_hours_ago,
                    "steering": [],
                    "followUp": [],
                    "receipts": [],
                    "capabilities": [],
                    "messages": [
                        {
                            "id": "a1",
                            "role": "assistant",
                            "text": "waiting for agent",
                            "complete": true,
                            "timestamp": eight_sec_ago
                        }
                    ],
                    "tools": []
                }
            })),
        );
        let started = store
            .session
            .wait_started_at
            .expect("wait_started_at anchored");
        assert_eq!(
            store.now.saturating_duration_since(started),
            std::time::Duration::from_secs(8)
        );
    }
}

#[cfg(test)]
#[path = "wire_append_tests.rs"]
mod append_tests;

#[cfg(test)]
mod redraw_tests {
    use std::time::Duration;

    use super::*;
    use crate::protocol::{HostSettings, HostTick};

    #[test]
    fn only_settings_the_layout_reads_relay_out_the_transcript() {
        let mut store = Store::new();
        let epoch = store.transcript.layout_epoch;
        let mut next = store.session.meta.settings.clone();
        next.copy_on_select = !next.copy_on_select;
        next.double_escape_action = "tree".to_string();
        next.interaction.esc_timeout_ms += 10;
        settings_change(&mut store, &next);
        assert_eq!(store.transcript.layout_epoch, epoch, "input settings only");
        let mut next = HostSettings {
            show_images: !store.session.meta.settings.show_images,
            ..store.session.meta.settings.clone()
        };
        settings_change(&mut store, &next);
        assert_eq!(store.transcript.layout_epoch, epoch + 1);
        next.show_images = store.session.meta.settings.show_images;
        next.interaction.scrollbar = "always".to_string();
        settings_change(&mut store, &next);
        assert_eq!(
            store.transcript.layout_epoch,
            epoch + 2,
            "the scrollbar takes a column"
        );
    }

    #[test]
    fn a_beat_and_an_unchanged_footer_change_nothing_shown() {
        let mut store = Store::new();
        store.now = std::time::Instant::now();
        store.session.host_heard = Some(store.now);
        let tick = HostFrame::HostTick(HostTick {});
        let same = HostFrame::HostFooter(Box::new(store.session.footer.clone()));
        assert!(changes_nothing_shown(&store, &tick));
        assert!(changes_nothing_shown(&store, &same));
        let mut moved = store.session.footer.clone();
        moved.state.checklist.push(crate::protocol::ChecklistItem {
            id: "x".to_string(),
            label: "x".to_string(),
            state: crate::protocol::UiState::Running,
            kind: crate::protocol::ChecklistKind::Subagent,
            detail: None,
            started_at: None,
        });
        assert!(!changes_nothing_shown(
            &store,
            &HostFrame::HostFooter(Box::new(moved))
        ));
        // While a run shows `host busy`, the beat clears it.
        store.session.streaming = true;
        store.session.host_heard = Some(store.now - Duration::from_secs(5));
        assert!(!changes_nothing_shown(&store, &tick));
        // A frame that would clear a decode fault changes what is drawn.
        store.session.streaming = false;
        store
            .session
            .decode_faults
            .insert("host.tick".to_string(), true);
        assert!(!changes_nothing_shown(&store, &tick));
    }
}
