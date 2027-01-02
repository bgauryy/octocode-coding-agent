//! Snapshot frames and the transcript cells they build.

use super::*;

// ---------------------------------------------------------------------------------------------------------------
// Snapshot and transcript building
// ---------------------------------------------------------------------------------------------------------------

type WireCell = (CellId, Option<u64>, CellBody);

/// Times the thinking blocks of a snapshot's messages: one that still streams is timed from here on, one that is
/// complete has no time.
pub(super) fn observe_thinking(store: &mut Store, messages: &[Message]) {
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
pub(super) fn replayed_retries(
    messages: &[Message],
    activities: &[crate::protocol::Activity],
) -> Vec<String> {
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

pub(super) fn wire_cells(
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
    for activity in activities
        .into_iter()
        .filter(|activity| !activity.is_stall_notice())
    {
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

/// Only the tail of a live window can still be streaming. A resync may
/// repeat a partial that the local view already saw cancelled.
pub(super) fn reconcile_replies(
    store: &Store,
    messages: &mut [Message],
    live: bool,
    same_session: bool,
) {
    let count = messages.len();
    for (index, message) in messages.iter_mut().enumerate() {
        if message.role != "assistant" {
            continue;
        }
        let aborted = same_session
            && store
                .transcript
                .get(&CellId::Message(message.id.clone()))
                .and_then(|cell| cell.message())
                .is_some_and(|old| old.status == Some(MessageStatus::Aborted));
        if aborted {
            message.complete = true;
            message.status = Some(MessageStatus::Aborted);
            message.stop_reason = Some("aborted".into());
        } else if (!live || index + 1 < count)
            && !message.complete
            && message.status == Some(MessageStatus::Streaming)
        {
            super::super::thinking::finish_reply(message, false, None);
        }
    }
}

pub(super) fn apply_snapshot(store: &mut Store, frame: SnapshotFrame) -> Vec<Effect> {
    let SnapshotFrame {
        cursor,
        mut snapshot,
        ..
    } = frame;
    if snapshot.session_id != cursor.session_id {
        store.notice(
            NoticeLevel::Error,
            "Host sent a snapshot under another session's cursor; resynchronizing",
        );
        return request_resync(store, "snapshot session mismatch");
    }
    let same_session = store.session.session_id == snapshot.session_id;
    reconcile_replies(
        store,
        &mut snapshot.messages,
        snapshot.streaming,
        same_session,
    );
    let prev_wait_started_at = store.session.wait_started_at;
    let run_started_wall = snapshot_run_started_wall(
        &snapshot.messages,
        &snapshot.tools,
        snapshot.job_started_at,
        frame.at,
    );
    let wait_started_at = snapshot_wait_started_at(
        &snapshot,
        frame.at,
        store.now,
        same_session,
        prev_wait_started_at,
    );
    if !same_session {
        // Another session: nothing kept by the old one's ids is of use, and an `asset.read` still under way is the old
        // session's (its answer is ignored).
        store.transcript.clear_session();
        store
            .requests
            .forget(|purpose| matches!(purpose, Purpose::AssetRead(_)));
        // The first snapshot has no old session, and a `host.meta` that named this one already left the old: what the
        // host sent since is this session's and is kept.
        let announced = store.session.meta.session_id.as_deref() == Some(&*snapshot.session_id);
        if !store.session.session_id.is_empty() && !announced {
            leave_session(store);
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
    session.wait_started_at = wait_started_at;
    session.status = snapshot.status.unwrap_or_default();
    session.status_detail = snapshot.status_detail;
    session.status_until = snapshot.status_until;
    session.status_retry = snapshot.status_retry;
    store.status.compaction = compaction_info(&store.session.status, snapshot.status_compaction);
    store.status.clear_optimistic();
    let session = &mut store.session;
    session.awaiting = snapshot.awaiting;
    session.model = snapshot.model;
    session.models = snapshot.models;
    session.startup_model = snapshot.startup_model;
    session.usage = snapshot.usage;
    session.capabilities = snapshot.capabilities;
    sync_working(store, run_started_wall);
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
    super::super::history::on_window(
        &mut store.transcript,
        snapshot.activity_before,
        snapshot.has_more_activities,
    );
    // The window's truncated bodies + any overlays opened while the lazy host was booting.
    let mut effects = super::super::history::asset_requests(store);
    effects.extend(super::super::overlay::refresh_open_overlays(store));
    effects
}

/// Drops what one session's features and run showed: widgets, queue marker, held and restoring messages, the
/// compaction label and the working message, indicator and interval.
/// What the old session's features and run put on screen goes with it; the new session sets its own.
pub(super) fn leave_session(store: &mut Store) {
    store.transcript.clear_locals();
    clear_session_indicators(&mut store.status);
    store.session.footer = Default::default();
    store.overlay.close_ui_dialogs();
    store.extension.drop_completions();
}

fn clear_session_indicators(status: &mut StatusSlice) {
    status.widgets = Default::default();
    status.queue_view = Default::default();
    status.held = None;
    status.restoring = None;
    status.compaction = None;
    status.working_message = None;
    status.working_frames = None;
    status.working_interval = None;
    status.optimistic_status = None;
}

/// The earliest wall-clock time (ms since the epoch) taken as real: anything before it is a placeholder or a
/// non-epoch value, not a run start.
const MIN_EPOCH_MS: f64 = 1_600_000_000_000.0;
/// How far ahead of the frame's own time a start may be (clock skew between host and message source).
const MAX_FUTURE_MS: f64 = 60_000.0;
/// How old a start may be before it needs a running tool's start to back it.
const MAX_AGE_MS: f64 = 86_400_000.0;

/// Derives the current run's start wall-clock timestamp on snapshot attach/resync. Takes the latest user (or any)
/// message's time when it is a plausible epoch time (after [`MIN_EPOCH_MS`], at most [`MAX_FUTURE_MS`] after
/// `frame_at`, and at most [`MAX_AGE_MS`] old unless a running tool started after it); else the earliest running
/// tool's start; else a plausible, recent `job_started_at`; else `None`, so the clock counts from attach.
fn snapshot_run_started_wall(
    messages: &[Message],
    tools: &[Tool],
    job_started_at: Option<f64>,
    frame_at: f64,
) -> Option<f64> {
    let known_now = frame_at > 0.0;
    let plausible = |ts: f64| {
        ts.is_finite() && ts >= MIN_EPOCH_MS && (!known_now || ts <= frame_at + MAX_FUTURE_MS)
    };
    let recent = |ts: f64| !known_now || frame_at - ts <= MAX_AGE_MS;
    let tool_start = tools
        .iter()
        .filter(|tool| tool.status == ToolStatus::Running)
        .filter_map(|tool| tool.data.started_at)
        .filter(|&ts| plausible(ts))
        .min_by(f64::total_cmp);
    let message = messages
        .iter()
        .rev()
        .find(|m| m.role == "user" && m.timestamp.is_some())
        .and_then(|m| m.timestamp)
        .or_else(|| messages.iter().rev().find_map(|m| m.timestamp))
        .filter(|&ts| plausible(ts));
    match message {
        Some(ts) if recent(ts) || tool_start.is_some_and(|tool| tool >= ts) => Some(ts),
        _ => tool_start.or_else(|| job_started_at.filter(|&ts| plausible(ts) && recent(ts))),
    }
}

/// Derives `session.wait_started_at` on snapshot attach/resync when waiting/resuming while not streaming:
/// preserves an existing live wait clock on same-session resync, else anchors to the latest settled message
/// relative to `frame.at` (leaving `None` when no messages exist so snapshots fall back to `job_started_at`).
fn snapshot_wait_started_at(
    snapshot: &crate::protocol::Snapshot,
    frame_at: f64,
    now: std::time::Instant,
    same_session: bool,
    prev_wait_started_at: Option<std::time::Instant>,
) -> Option<std::time::Instant> {
    let waiting = !snapshot.streaming
        && matches!(
            snapshot.phase,
            Some(crate::protocol::Phase::Waiting(_) | crate::protocol::Phase::Resuming(_))
        );
    if !waiting {
        return None;
    }
    if same_session && prev_wait_started_at.is_some() {
        return prev_wait_started_at;
    }
    if frame_at <= 0.0 {
        return None;
    }
    let msg_ts = snapshot
        .messages
        .iter()
        .rev()
        .find(|m| m.role == "assistant" && m.complete && m.timestamp.is_some())
        .and_then(|m| m.timestamp)
        .or_else(|| snapshot.messages.iter().rev().find_map(|m| m.timestamp))?;
    if msg_ts <= frame_at {
        let age_ms = (frame_at - msg_ts).clamp(0.0, u64::MAX as f64) as u64;
        now.checked_sub(std::time::Duration::from_millis(age_ms))
    } else {
        None
    }
}

/// Keeps `status.working` in step with the session's run.
/// `snapshot_started_wall` is `Some` only on snapshot attach/resync; live `RunStarted` passes `None` so every new
/// live turn counts from `0s`.
pub(super) fn sync_working(store: &mut Store, snapshot_started_wall: Option<f64>) {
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
        return;
    }
    store.status.working = Some(Working {
        run_id: session.run_id.clone(),
        started: store.now,
        started_wall: snapshot_started_wall,
    });
}

/// Keeps `session.wait_started_at` in step with live transitions into/out of `Waiting`/`Resuming`.
pub(super) fn sync_wait_clock(store: &mut Store) {
    let waiting = !store.session.streaming
        && matches!(
            store.session.phase,
            Some(crate::protocol::Phase::Waiting(_) | crate::protocol::Phase::Resuming(_))
        );
    if waiting {
        store.session.wait_started_at.get_or_insert(store.now);
    } else {
        store.session.wait_started_at = None;
    }
}

#[cfg(test)]
mod run_start_tests {
    use serde_json::json;

    use super::*;

    const NOW: f64 = 1_700_000_000_000.0;

    fn user(timestamp: f64) -> Vec<Message> {
        serde_json::from_value(json!([
            { "id": "u1", "role": "user", "complete": true, "text": "go", "timestamp": timestamp }
        ]))
        .unwrap()
    }

    fn running(started_at: f64) -> Vec<Tool> {
        serde_json::from_value(json!([
            { "toolCallId": "t1", "toolName": "read", "status": "running", "text": "", "startedAt": started_at }
        ]))
        .unwrap()
    }

    #[test]
    fn a_non_epoch_message_time_falls_back_to_the_earliest_running_tool() {
        let start = snapshot_run_started_wall(&user(1.0), &running(NOW - 12_000.0), None, NOW);
        assert_eq!(start, Some(NOW - 12_000.0));
    }

    #[test]
    fn an_implausible_start_with_nothing_to_back_it_is_none() {
        // A placeholder, a time far in the future, and a stale job start are all rejected.
        assert_eq!(snapshot_run_started_wall(&user(1.0), &[], None, NOW), None);
        assert_eq!(
            snapshot_run_started_wall(&user(NOW + 3_600_000.0), &[], None, NOW),
            None
        );
        let two_days_ago = NOW - 2.0 * 86_400_000.0;
        assert_eq!(
            snapshot_run_started_wall(&[], &[], Some(two_days_ago), NOW),
            None
        );
    }

    #[test]
    fn an_old_message_backed_by_a_running_tool_is_kept() {
        let two_days_ago = NOW - 2.0 * 86_400_000.0;
        let start = snapshot_run_started_wall(
            &user(two_days_ago),
            &running(two_days_ago + 1_000.0),
            None,
            NOW,
        );
        assert_eq!(start, Some(two_days_ago));
        assert_eq!(
            snapshot_run_started_wall(&user(two_days_ago), &[], None, NOW),
            None
        );
    }
}
