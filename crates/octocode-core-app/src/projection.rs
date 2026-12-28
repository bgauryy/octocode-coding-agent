//! A session's application projection: session events in; the events in-process listeners read and the frames
//! views read out. Ports the message path of `ApplicationService`, `ApplicationFrameStream` and `ReplayBuffer`
//! (`packages/coding-agent/src/core/application/service.ts`, `service/stream.ts`, `service/frames.ts`).

use crate::activities::Activities;
use crate::follow::Hint;
use crate::normalize::{Unported, str_at};
use crate::state::{RuntimeState, StatusTracker, lifecycle_event};
use crate::tools::{NoDisplays, ToolDisplays};
use crate::transcript::{Out, Transcript};
use crate::wire::Wire;
use octocode_core_session::js_json::{to_js_json, utf16_len};
use serde_json::{Map, Value, json};
use std::collections::{HashMap, HashSet, VecDeque};

/// `APPLICATION_PROTOCOL_VERSION`.
const PROTOCOL_VERSION: u64 = 1;
const REPLAY_FRAMES: usize = 200;
const REPLAY_CHARS: usize = 262_144;
const CAPABILITIES: [&str; 7] = [
    "prompt",
    "steer",
    "followUp",
    "abort",
    "answer",
    "setModel",
    "setThinking",
];

/// Pre-extracted metadata for an encoded frame in `Received::frames`, so N-API never re-parses serialized JSON.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FrameMeta {
    /// `event` or `delta` (a `message.delta` eligible for window coalescing).
    pub kind: &'static str,
    pub sequence: u64,
    pub message_id: Option<String>,
    pub block: Option<u32>,
    pub delta: Option<String>,
    pub has_full: bool,
}

impl FrameMeta {
    /// Extracts frame metadata directly from the in-memory wired event before JSON serialization.
    #[must_use]
    pub fn from_wired_event(sequence: u64, wired: &Value) -> Self {
        if str_at(wired, "type") == Some("message.delta") {
            let appends = wired.get("text").is_none()
                && wired.get("content").is_none()
                && wired.get("full").is_none();
            if let Some(message_id) = str_at(wired, "messageId") {
                if appends
                    && let Some(block) = wired.get("block").and_then(Value::as_object)
                    && let Some(index) = block
                        .get("index")
                        .and_then(Value::as_u64)
                        .and_then(|v| u32::try_from(v).ok())
                    && let Some(delta) = str_at(wired, "delta")
                {
                    return Self {
                        kind: "delta",
                        sequence,
                        message_id: Some(message_id.to_owned()),
                        block: Some(index),
                        delta: Some(delta.to_owned()),
                        has_full: block.get("full").is_some_and(|v| !v.is_null()),
                    };
                }
                if wired.get("block").is_none() {
                    return Self {
                        kind: "delta",
                        sequence,
                        message_id: Some(message_id.to_owned()),
                        block: None,
                        delta: None,
                        has_full: false,
                    };
                }
            }
        }
        Self {
            kind: "event",
            sequence,
            message_id: None,
            block: None,
            delta: None,
            has_full: false,
        }
    }
}

/// What one session event produced.
#[derive(Default)]
pub struct Received {
    /// For in-process listeners, before redaction.
    pub events: Vec<Value>,
    /// Encoded frames for every open view.
    pub frames: Vec<String>,
    /// Parallel metadata for `frames` so hosts avoid re-parsing every encoded JSON frame.
    pub frame_metas: Vec<FrameMeta>,
}

/// Event frames kept for reconnecting views: at most 200 within 256 KB of encoded text.
#[derive(Default)]
struct Replay {
    frames: VecDeque<(u64, usize, String)>,
    chars: usize,
}

impl Replay {
    fn push(&mut self, sequence: u64, line: String) {
        let len = utf16_len(&line);
        self.chars += len;
        self.frames.push_back((sequence, len, line));
        while self.frames.len() > REPLAY_FRAMES
            || 2 + self.chars + self.frames.len().saturating_sub(1) > REPLAY_CHARS
        {
            if let Some((_, dropped_len, _)) = self.frames.pop_front() {
                self.chars -= dropped_len;
            }
        }
    }
}

pub struct Projection {
    /// The session context and branch the projection was built from, for `sync_context`.
    context: Vec<Value>,
    branch: Vec<String>,
    /// Whether `context` was built from the session: the first sync of a session always builds.
    context_known: bool,
    /// While set, nothing is sent to views or listeners (the host's own rebuild of what views already hold).
    silent: bool,
    session_id: String,
    epoch: String,
    sequence: u64,
    connected: bool,
    views: usize,
    /// The sequence when the last view left; 200 events later no cursor of an earlier view can resume.
    disconnected_at: Option<u64>,
    /// Whether an in-process listener reads `Received::events`; none, and they are not built.
    listening: bool,
    clock: fn() -> u64,
    now_override: Option<u64>,
    replay: Replay,
    transcript: Transcript,
    wire: Wire,
    state: RuntimeState,
    activities: Activities,
    status: StatusTracker,
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| {
            u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
        })
}

impl Projection {
    #[must_use]
    pub fn new(session_id: &str, epoch: &str) -> Self {
        Self::with_clock(session_id, epoch, now_ms)
    }

    /// A projection whose display assets go to `assets` (`AssetStore::on_disk` for a real session).
    #[must_use]
    pub fn with_assets(mut self, assets: crate::assets::AssetStore) -> Self {
        self.transcript.assets = assets;
        self
    }

    /// A projection that stamps frames with `clock`'s milliseconds.
    #[must_use]
    pub fn with_clock(session_id: &str, epoch: &str, clock: fn() -> u64) -> Self {
        Self {
            session_id: session_id.to_owned(),
            epoch: epoch.to_owned(),
            sequence: 0,
            connected: false,
            views: 0,
            disconnected_at: None,
            context: Vec::new(),
            branch: Vec::new(),
            context_known: false,
            silent: false,
            listening: true,
            clock,
            now_override: None,
            replay: Replay::default(),
            transcript: Transcript::default(),
            wire: Wire::default(),
            state: RuntimeState::default(),
            activities: Activities::default(),
            status: StatusTracker::default(),
        }
    }

    /// Overrides the clock value for the next host call (`Date.now()` in JS so fake timers govern wire frames).
    pub fn set_now(&mut self, now_ms: Option<u64>) {
        self.now_override = now_ms;
    }

    fn now(&self) -> u64 {
        self.now_override.unwrap_or_else(self.clock)
    }

    fn cursor(&self) -> Value {
        json!({ "sessionId": self.session_id, "epoch": self.epoch, "sequence": self.sequence })
    }

    fn frame(&self, kind: &str, key: Option<(&str, Value)>) -> Value {
        let mut frame = json!({
            "protocolVersion": PROTOCOL_VERSION,
            "cursor": self.cursor(),
            "at": self.now(),
            "type": kind,
        });
        if let Some((key, value)) = key {
            frame[key] = value;
        }
        frame
    }

    /// The session's saved messages, shown as ended before any view connects.
    pub fn hydrate(&mut self, messages: &[Value]) -> Result<(), Unported> {
        for message in messages {
            self.receive(&json!({ "type": "message_end", "message": message }))?;
        }
        Ok(())
    }

    /// `hydrate` for a session whose tools draw themselves.
    pub fn hydrate_with(
        &mut self,
        messages: &[Value],
        displays: &dyn ToolDisplays,
    ) -> Result<(), Unported> {
        for message in messages {
            self.receive_with(
                &json!({ "type": "message_end", "message": message }),
                displays,
            )?;
        }
        Ok(())
    }

    /// The snapshot a view starts from.
    #[must_use]
    pub fn snapshot(&self) -> Value {
        let (messages, tools) = window(&self.transcript);
        let (activities, more) = self.activities.window();
        let mut snapshot = Map::new();
        snapshot.insert("sessionId".to_owned(), json!(self.session_id));
        for (key, value) in [
            ("model", &self.state.model),
            ("usage", &self.state.usage),
            ("quota", &self.state.quota),
            ("models", &self.state.models),
            ("startupModel", &self.state.startup_model),
        ] {
            if let Some(value) = value {
                snapshot.insert(key.to_owned(), value.clone());
            }
        }
        snapshot.insert("messages".to_owned(), Value::Array(messages));
        snapshot.insert("tools".to_owned(), Value::Array(tools));
        // The activities page lists `activities`, `activityBefore` and `hasMoreActivities`, in that order.
        snapshot.insert("activities".to_owned(), json!(activities));
        if let Some(first) = activities.first() {
            snapshot.insert("activityBefore".to_owned(), first["id"].clone());
        }
        snapshot.insert("hasMoreActivities".to_owned(), json!(more));
        snapshot.insert("errors".to_owned(), json!(self.state.errors));
        let status = &self.state.status;
        snapshot.insert("status".to_owned(), json!(status.status));
        if let Some(detail) = status.detail.as_ref().filter(|detail| !detail.is_empty()) {
            snapshot.insert("statusDetail".to_owned(), json!(detail));
        }
        if let Some(until) = status.until {
            snapshot.insert("statusUntil".to_owned(), json!(until));
        }
        if let Some(retry) = &status.retry {
            snapshot.insert("statusRetry".to_owned(), retry.clone());
        }
        if let Some(compaction) = &status.compaction {
            snapshot.insert("statusCompaction".to_owned(), compaction.clone());
        }
        for (key, value) in [
            ("awaiting", &self.state.awaiting),
            ("phase", &self.state.phase),
            ("jobStartedAt", &self.state.job_started_at),
        ] {
            if let Some(value) = value {
                snapshot.insert(key.to_owned(), value.clone());
            }
        }
        if let Some(run) = &self.state.run_id {
            snapshot.insert("runId".to_owned(), json!(run));
        }
        snapshot.insert("streaming".to_owned(), json!(self.state.streaming));
        snapshot.insert("steering".to_owned(), json!(self.state.steering));
        snapshot.insert("followUp".to_owned(), json!(self.state.follow_up));
        snapshot.insert("receipts".to_owned(), json!(self.state.snapshot_receipts()));
        snapshot.insert("capabilities".to_owned(), json!(CAPABILITIES));
        Value::Object(snapshot)
    }

    /// A view connects: the frames it starts with, after the cursor it resumes from or from a snapshot.
    pub fn connect(&mut self, cursor: Option<&Value>) -> Vec<String> {
        self.connected = true;
        self.views += 1;
        self.disconnected_at = None;
        let first = self
            .replay
            .frames
            .front()
            .map_or(self.sequence + 1, |(sequence, _, _)| *sequence);
        let resumes = cursor.and_then(|cursor| {
            let sequence = cursor.get("sequence")?.as_u64()?;
            let same = str_at(cursor, "sessionId") == Some(&self.session_id)
                && str_at(cursor, "epoch") == Some(&self.epoch);
            (same && sequence <= self.sequence && sequence + 1 >= first).then_some(sequence)
        });
        let Some(after) = resumes else {
            let snapshot = self.wire.snapshot(&self.snapshot());
            return vec![to_js_json(
                &self.frame("snapshot", Some(("snapshot", snapshot))),
            )];
        };
        let mut resumed = self.frame("resumed", None);
        resumed["cursor"] = cursor.cloned().unwrap_or(Value::Null);
        let mut lines = vec![to_js_json(&resumed)];
        lines.extend(
            self.replay
                .frames
                .iter()
                .filter(|(sequence, _, _)| *sequence > after)
                .map(|(_, _, line)| line.clone()),
        );
        lines
    }

    /// A notice the session's UI showed (`ApplicationService.notify`): its activity, unless the same notice was sent
    /// within ten seconds.
    pub fn notice(
        &mut self,
        text: &str,
        level: &str,
        topic: Option<&str>,
        displays: &dyn ToolDisplays,
    ) -> Result<Received, Unported> {
        let now = self.now();
        let activity =
            self.activities
                .notice(text, level, topic, now, &mut self.transcript.assets)?;
        self.activity_step(activity, displays)
    }

    /// The warnings list moved to `revision`.
    pub fn warnings_changed(
        &mut self,
        revision: u64,
        displays: &dyn ToolDisplays,
    ) -> Result<Received, Unported> {
        let now = self.now();
        let activity =
            self.activities
                .warnings_changed(revision, now, &mut self.transcript.assets)?;
        self.activity_step(Some(activity), displays)
    }

    /// A user command starts under execution id `id`; with `announce`, its first (empty) output activity is
    /// published too (the command began running), else the command is only recorded.
    pub fn shell_started(
        &mut self,
        id: &str,
        command: &str,
        exclude_from_context: bool,
        announce: bool,
        displays: &dyn ToolDisplays,
    ) -> Result<Received, Unported> {
        self.activities
            .shell_started(id, command, exclude_from_context);
        if !announce {
            return Ok(Received::default());
        }
        let now = self.now();
        let event = json!({ "type": "bash_execution_update", "id": id, "delta": "" });
        let activity = self
            .activities
            .project(&event, now, &mut self.transcript.assets)?;
        self.activity_step(activity, displays)
    }

    /// User command `id` ended, with its exit code and whether it was cancelled when it produced a result.
    pub fn shell_ended(
        &mut self,
        id: &str,
        result: Option<(Option<i64>, bool)>,
        displays: &dyn ToolDisplays,
    ) -> Result<Received, Unported> {
        let activity = self.activities.shell_ended(id, result);
        self.activity_step(activity, displays)
    }

    /// `SessionSync.check`: catches the projection up with the session whose context is `messages` and branch
    /// `branch`. A context that only grew (new messages at its end) shows just the new ones; anything else (another
    /// session, navigation, an edit, compaction) rebuilds the projection under a new epoch, sends open views a
    /// `resync` frame and then the `session.reset` event. `following` is false before the first observer: a new
    /// session only drops what the last one published. The host publishes the session's facts afterwards.
    pub fn sync_context(
        &mut self,
        session_id: &str,
        messages: &[Value],
        branch: &[Value],
        following: bool,
        displays: &dyn ToolDisplays,
    ) -> Result<Received, Unported> {
        let mut out = Received::default();
        let changed = self.session_id != session_id;
        let ids = crate::context::branch_ids(branch);
        if !following {
            if changed {
                self.restart(&uuid::Uuid::new_v4().to_string(), true);
                self.activities = Activities::default();
                self.state = crate::state::RuntimeState::default();
                self.status = StatusTracker::default();
                self.context_known = false;
                session_id.clone_into(&mut self.session_id);
            }
            return Ok(out);
        }
        if !changed && !self.context_known && !self.connected && self.views == 0 {
            self.context = messages.to_vec();
            self.branch = ids;
            self.context_known = true;
            for entry in branch {
                self.activities.entry(entry, &mut self.transcript.assets)?;
            }
            for message in crate::context::shown(messages, branch) {
                let step = self.receive_with(
                    &json!({ "type": "message_end", "message": message }),
                    displays,
                )?;
                out.frames.extend(step.frames);
                out.events.extend(step.events);
            }
            return Ok(out);
        }
        if !changed && self.context_known {
            let grew =
                ids.len() >= self.branch.len() && self.branch.iter().zip(&ids).all(|(a, b)| a == b);
            let sources = self.transcript.finished_sources();
            let adopted = if grew && self.context == messages && sources.len() == messages.len() {
                Some(Vec::new())
            } else if grew {
                crate::context::adopt(&self.context, messages, &sources)
                    .map(|adopted| adopted.unseen)
            } else {
                None
            };
            if let Some(unseen) = adopted {
                self.context = messages.to_vec();
                self.branch = ids;
                for message in &unseen {
                    let step = self.receive_with(
                        &json!({ "type": "message_end", "message": message }),
                        displays,
                    )?;
                    out.frames.extend(step.frames);
                    out.events.extend(step.events);
                }
                return Ok(out);
            }
        }
        self.context = messages.to_vec();
        self.branch = ids;
        self.context_known = true;
        self.restart(&uuid::Uuid::new_v4().to_string(), true);
        self.reset(changed.then_some(session_id));
        if let Some(resync) = self.resync("session-changed") {
            out.frames.push(resync);
        }
        self.silent = true;
        let hydrated = (|| {
            for message in crate::context::shown(messages, branch) {
                self.receive_with(
                    &json!({ "type": "message_end", "message": message }),
                    displays,
                )?;
            }
            for entry in branch {
                self.activities.entry(entry, &mut self.transcript.assets)?;
            }
            Ok::<(), Unported>(())
        })();
        self.silent = false;
        hydrated?;
        let snapshot = self.snapshot();
        let mut reset = Map::new();
        reset.insert("type".to_owned(), json!("session.reset"));
        for key in [
            "messages",
            "tools",
            "activities",
            "activityBefore",
            "hasMoreActivities",
            "errors",
        ] {
            if let Some(value) = snapshot.get(key) {
                reset.insert(key.to_owned(), value.clone());
            }
        }
        let step = self.publish_event(Value::Object(reset), displays)?;
        out.frames.extend(step.frames);
        out.events.extend(step.events);
        Ok(out)
    }

    /// `ApplicationService.normalizeMessage`.
    pub fn normalize(
        &mut self,
        source: &Value,
        id: Option<&str>,
        displays: &dyn ToolDisplays,
    ) -> Result<Value, Unported> {
        self.transcript.normalize(source, id, displays)
    }

    /// An output projector was registered (`true`) or removed: results are shown through it from now on.
    pub fn set_projecting(&mut self, projecting: bool) {
        self.transcript.set_projecting(projecting);
    }

    /// Shows every message and tool again with the projector as it is now; views must resync after it.
    pub fn reproject(&mut self, displays: &dyn ToolDisplays) -> Result<(), Unported> {
        self.transcript.reproject(displays)
    }

    /// Sets the lifecycle facts `event` carries without publishing it (the host seeds what it already shows).
    pub fn accept(&mut self, event: &Value) {
        self.state.accept(event);
    }

    /// The run in progress, if any.
    #[must_use]
    pub fn run_id(&self) -> Option<&str> {
        self.state.run_id.as_deref()
    }

    /// Starts the projection over: no messages, tools, activities or assets. A new session (`session_id` given) also
    /// forgets every fact, receipt and error; the same session only its errors. The epoch and views stay.
    pub fn reset(&mut self, session_id: Option<&str>) {
        self.transcript.clear();
        self.activities = Activities::default();
        match session_id {
            Some(id) => {
                id.clone_into(&mut self.session_id);
                self.state = RuntimeState::default();
                self.status = StatusTracker::default();
            }
            None => self.state.errors.clear(),
        }
    }

    /// Forgets the activities (a new session).
    pub fn clear_activities(&mut self) {
        self.activities.clear();
    }

    fn activity_step(
        &mut self,
        activity: Option<Value>,
        displays: &dyn ToolDisplays,
    ) -> Result<Received, Unported> {
        let mut out = Received::default();
        if let Some(activity) = activity {
            self.publish(
                json!({ "type": "session.activity", "activity": activity }),
                None,
                &mut out,
                displays,
            )?;
        }
        Ok(out)
    }

    /// One page of history, as `ApplicationService.history` returns it: messages with their tools, then activities.
    /// The error is the message TypeScript throws for a cursor this session does not hold.
    pub fn history(
        &self,
        before: Option<&str>,
        activity_before: Option<&str>,
        limit: Option<u64>,
    ) -> Result<Value, String> {
        let mut page = self.transcript.history(before, limit)?;
        let activities = self.activities.history(activity_before, limit)?;
        if let (Some(page), Some(activities)) = (page.as_object_mut(), activities.as_object()) {
            page.extend(
                activities
                    .iter()
                    .map(|(key, value)| (key.clone(), value.clone())),
            );
        }
        Ok(page)
    }

    /// The descriptor of display asset `id` (`ApplicationAssets.get(id)?.asset`).
    #[must_use]
    pub fn asset(&self, id: &str) -> Option<Value> {
        self.transcript.assets.get(id).cloned()
    }

    /// The payload of display asset `id`: its descriptor, encoding and data (`ApplicationService.readAsset`).
    pub fn asset_payload(&mut self, id: &str) -> Option<Value> {
        self.transcript.assets.payload(id)
    }

    /// An image the user attached (`ApplicationService.uploadAsset`); the error is the message TypeScript throws.
    pub fn upload_asset(
        &mut self,
        mime_type: &str,
        data: &str,
        name: Option<&str>,
    ) -> Result<Value, String> {
        self.transcript
            .assets
            .upload(mime_type, data, name)
            .map_err(|error| error.0)
    }

    /// Whether in-process listeners read the events `receive` returns (they are built only when they do).
    pub fn listen(&mut self, listening: bool) {
        self.listening = listening;
    }

    /// A view left. Once no view is left, its cursor can resume for 200 more events.
    pub fn disconnect(&mut self) {
        self.views = self.views.saturating_sub(1);
        if self.views == 0 {
            self.disconnected_at = Some(self.sequence);
        }
    }

    /// A new epoch (`ApplicationFrameStream.restart`): no cursor of the old one resumes, and no view has connected in
    /// the new one. `clear_wire` also forgets what views were following of streamed messages.
    pub fn restart(&mut self, epoch: &str, clear_wire: bool) {
        self.epoch = epoch.to_owned();
        self.sequence = 0;
        self.replay = Replay::default();
        self.connected = false;
        self.disconnected_at = None;
        if clear_wire {
            self.wire.clear();
        }
    }

    /// The frame that tells open views to start again from a snapshot, `None` when no view is open.
    pub fn resync(&self, reason: &str) -> Option<String> {
        (self.views > 0).then(|| {
            let mut frame = self.frame("resync", None);
            frame["reason"] = json!(reason);
            to_js_json(&frame)
        })
    }

    /// An event only the host can know (a fact, a notice, a warning), as `ApplicationService.publish` takes it.
    pub fn publish_event(
        &mut self,
        event: Value,
        displays: &dyn ToolDisplays,
    ) -> Result<Received, Unported> {
        let mut out = Received::default();
        self.publish(event, None, &mut out, displays)?;
        Ok(out)
    }

    fn emit(&mut self, event: &Value, hint: Option<&Hint>, out: &mut Received) {
        if self.silent {
            return;
        }
        if self.views == 0
            && self
                .disconnected_at
                .is_some_and(|at| self.sequence - at >= 200)
        {
            self.connected = false;
            self.disconnected_at = None;
            self.replay = Replay::default();
        }
        let wired = self.wire.event(event, hint);
        let Some(wired) = wired else {
            return;
        };
        self.sequence += 1;
        if !self.connected && self.views == 0 {
            return;
        }
        let meta = FrameMeta::from_wired_event(self.sequence, &wired);
        let line = to_js_json(&self.frame("event", Some(("event", wired))));
        self.replay.push(self.sequence, line.clone());
        out.frames.push(line);
        out.frame_metas.push(meta);
    }

    // Keep completed rows terminal, including failed and stopped calls. Check raw progress
    // before tool_data can replace the final output asset or its source for reprojection.
    fn settled_tool(&self, event: &Value) -> bool {
        let status = str_at(event, "toolCallId")
            .and_then(|id| self.transcript.tools.get(id))
            .and_then(|tool| str_at(tool, "status"));
        matches!(status, Some("completed" | "failed"))
    }

    /// `ApplicationService.publish`: the lifecycle fact, the tool row and the stream, then the listeners.
    fn publish(
        &mut self,
        event: Value,
        hint: Option<&Hint>,
        out: &mut Received,
        displays: &dyn ToolDisplays,
    ) -> Result<(), Unported> {
        if matches!(
            str_at(&event, "type"),
            Some("tool.started" | "tool.progress")
        ) && self.settled_tool(&event)
        {
            return Ok(());
        }
        if self.silent {
            if matches!(
                str_at(&event, "type"),
                Some("tool.started" | "tool.progress" | "tool.completed")
            ) {
                self.transcript.accept_tool(&event, displays)?;
            }
            return Ok(());
        }
        // A delayed settlement must not stop a newer run in the snapshot, listeners or replay.
        if str_at(&event, "type") == Some("run.settled")
            && let Some(active) = self.state.run_id.as_deref()
            && str_at(&event, "runId") != Some(active)
        {
            return Ok(());
        }
        self.state.accept(&event);
        let event = if matches!(
            str_at(&event, "type"),
            Some("tool.started" | "tool.progress" | "tool.completed")
        ) {
            self.transcript.accept_tool(&event, displays)?
        } else {
            event
        };
        self.emit(&event, hint, out);
        // Without listeners only the events that shape the state the host mirrors are returned.
        if self.listening || crate::state::shapes_state(str_at(&event, "type").unwrap_or("")) {
            out.events.push(listener_event(event));
        }
        Ok(())
    }

    /// One session event, for a session where no tool draws itself.
    pub fn receive(&mut self, event: &Value) -> Result<Received, Unported> {
        self.receive_with(event, &NoDisplays)
    }

    /// One session event; `displays` answers for the tools that have their own `display()`.
    pub fn receive_with(
        &mut self,
        event: &Value,
        displays: &dyn ToolDisplays,
    ) -> Result<Received, Unported> {
        let mut out = Received::default();
        let now = self.now();
        let kind = str_at(event, "type").unwrap_or("");
        match kind {
            "message_start" | "message_update" | "message_end" => {
                for item in self.transcript.message(event, displays)? {
                    match item {
                        Out::Publish(event, hint) => {
                            self.publish(event, hint.as_ref(), &mut out, displays)?;
                        }
                        Out::Release(event, hint) => self.emit(&event, Some(&hint), &mut out),
                    }
                }
            }
            "tool_execution_start" | "tool_execution_update" | "tool_execution_end" => {
                if kind != "tool_execution_end" && self.settled_tool(event) {
                    return Ok(out);
                }
                let shown = self.transcript.tool(event, now, displays)?;
                self.publish(shown, None, &mut out, displays)?;
            }
            _ => {
                let fresh = uuid::Uuid::new_v4().to_string();
                let lifecycle = lifecycle_event(event, self.state.run_id.as_deref(), &fresh)
                    .or_else(|| self.status.next(event, &self.state.status, now));
                if let Some(lifecycle) = lifecycle {
                    self.publish(lifecycle, None, &mut out, displays)?;
                }
            }
        }
        if let Some(activity) = self
            .activities
            .project(event, now, &mut self.transcript.assets)?
        {
            self.publish(
                json!({ "type": "session.activity", "activity": activity }),
                None,
                &mut out,
                displays,
            )?;
        }
        Ok(out)
    }
}

/// `cloneApplicationEvent`: the copy a listener gets. A delta keeps its other fields first, then `delta`, `text`
/// and `content`, and each block its `text` last.
fn listener_event(event: Value) -> Value {
    let Value::Object(mut map) = event else {
        return event;
    };
    if map.get("type") != Some(&json!("message.delta")) {
        return Value::Object(map);
    }
    let mut ordered = serde_json::Map::new();
    let tail = ["delta", "text", "content"].map(|key| (key, map.shift_remove(key)));
    ordered.extend(map);
    for (key, value) in tail {
        let Some(mut value) = value else { continue };
        if let ("content", Value::Array(blocks)) = (key, &mut value) {
            for block in blocks.iter_mut() {
                if let Some(text) = block
                    .as_object_mut()
                    .and_then(|block| block.shift_remove("text"))
                {
                    block["text"] = text;
                }
            }
        }
        ordered.insert(key.to_owned(), value);
    }
    Value::Object(ordered)
}

const WINDOW_MESSAGES: usize = 50;
const WINDOW_TOOLS: usize = 50;
const MESSAGE_BYTES: usize = 100_000;
const WINDOW_BYTES: usize = 150_000;

fn json_len(value: &Value) -> usize {
    utf16_len(&to_js_json(value))
}

/// `transcriptWindow`: the newest messages within the window's count and size, with the tools that belong to them
/// and every tool at or after the first of them, bounded by count and serialized size.
fn window(transcript: &Transcript) -> (Vec<Value>, Vec<Value>) {
    // Walk newest first. Once a message no longer fits, no older one can enter the window.
    // Keep one even when it exceeds the budget, as required for the history cursor.
    let mut messages = Vec::new();
    let mut sizes = Vec::new();
    let mut bytes = 0;
    let mut complete = true;
    for message in transcript.messages().rev() {
        if messages.len() == WINDOW_MESSAGES {
            complete = false;
            break;
        }
        let size = json_len(message);
        if !messages.is_empty() && bytes + size > MESSAGE_BYTES {
            complete = false;
            break;
        }
        sizes.push(size);
        bytes += size;
        messages.push(message);
    }

    // The tool order is fixed while shrinking the message window. Normalize and measure
    // each candidate only once, even when a burst of tools forces many cursor advances.
    let mut prepared = HashMap::new();
    loop {
        let cut = messages
            .last()
            .and_then(|m| m["order"].as_f64())
            .unwrap_or(f64::NEG_INFINITY);
        let ids: HashSet<_> = messages.iter().filter_map(|m| str_at(m, "id")).collect();
        let calls: HashSet<_> = messages
            .iter()
            .filter_map(|m| str_at(m, "toolCallId"))
            .collect();
        let mut tools = Vec::new();
        let mut total = bytes;
        let mut overflow = false;
        for (index, tool) in transcript
            .tool_rows()
            .rev()
            .enumerate()
            .filter(|(_, tool)| {
                complete
                    || tool["order"].as_f64().unwrap_or(f64::INFINITY) >= cut
                    || str_at(tool, "messageId").is_some_and(|id| ids.contains(id))
                    || str_at(tool, "toolCallId").is_some_and(|id| calls.contains(id))
            })
        {
            if tools.len() == WINDOW_TOOLS {
                overflow = true;
                break;
            }
            let (_, size) = prepared.entry(index).or_insert_with(|| {
                let shown = crate::tools::public_tool(tool);
                let size = json_len(&shown);
                (shown, size)
            });
            total += *size;
            if total > WINDOW_BYTES {
                overflow = true;
                break;
            }
            tools.push(index);
        }
        if !overflow || messages.len() <= 1 {
            let selected = tools
                .into_iter()
                .rev()
                .filter_map(|i| prepared.remove(&i).map(|(tool, _)| tool))
                .collect();
            return (messages.into_iter().rev().cloned().collect(), selected);
        }
        messages.pop();
        bytes -= sizes.pop().unwrap_or_default();
        complete = false;
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::*;

    #[test]
    fn a_bounded_snapshot_and_older_pages_partition_long_history() {
        let mut projection = Projection::new("a", "epoch");
        for n in 0..120 {
            projection
                .hydrate(&[json!({"role":"user", "content":format!("prompt {n}"), "timestamp":n})])
                .unwrap();
            projection.receive(&json!({"type":"tool_execution_start","toolCallId":format!("tool{n}"),"toolName":"bash","args":{"command":"pwd"}})).unwrap();
        }
        let snapshot = projection.snapshot();
        assert_eq!(
            snapshot["messages"].as_array().unwrap().len(),
            WINDOW_MESSAGES
        );
        assert_eq!(snapshot["tools"][0]["toolCallId"], "tool70");
        let before = snapshot["messages"][0]["id"].as_str().unwrap();
        let page = projection.history(Some(before), None, Some(10)).unwrap();
        assert_eq!(page["messages"][0]["text"], "prompt 60");
        assert_eq!(page["tools"][9]["toolCallId"], "tool69");
        assert!(page["tools"][0].get("notRun").is_none());
        assert_eq!(page["hasMore"], true);
        assert!(projection.history(Some("unknown"), None, None).is_err());
    }

    #[test]
    fn excess_tools_keep_the_last_message_and_newest_tools() {
        let mut projection = Projection::new("a", "epoch");
        projection
            .hydrate(&[
                json!({"role":"user","content":"before"}),
                json!({"role":"user","content":"after"}),
            ])
            .unwrap();
        for n in 0..53 {
            projection.receive(&json!({"type":"tool_execution_start","toolCallId":format!("t{n}"),"toolName":"bash","args":{}})).unwrap();
        }
        let snapshot = projection.snapshot();
        assert_eq!(snapshot["messages"].as_array().unwrap().len(), 1);
        assert_eq!(snapshot["messages"][0]["text"], "after");
        assert_eq!(snapshot["tools"][0]["toolCallId"], "t3");
        assert_eq!(snapshot["tools"][49]["toolCallId"], "t52");
    }

    #[test]
    fn a_new_session_forgets_the_status_causes_of_the_last() {
        let mut projection = Projection::new("a", "epoch");
        projection
            .receive(&json!({"type": "compaction_start", "reason": "threshold"}))
            .unwrap();
        assert_eq!(projection.snapshot()["status"], "compacting");
        projection
            .sync_context("b", &[], &[], true, &NoDisplays)
            .unwrap();
        assert_eq!(projection.snapshot()["status"], "idle");
        // Another cause ending must not bring the old session's compaction back.
        projection
            .receive(
                &json!({"type": "auto_retry_start", "attempt": 1, "maxAttempts": 3,
                "errorMessage": "x", "delayMs": 10}),
            )
            .unwrap();
        projection
            .receive(&json!({"type": "auto_retry_end"}))
            .unwrap();
        assert_eq!(projection.snapshot()["status"], "idle");
    }
}
