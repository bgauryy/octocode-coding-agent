//! The application projection for the JavaScript hosts (`octocode-core-app`): session events in, the events
//! in-process listeners read and the frames views read out, as JSON text in the contract's key order.
//!
//! The host passes what only it can know: a session event is the host's own (`JSON.stringify`), and a tool that
//! draws itself is answered by a callback (`(toolName, input) => string | null`) that returns the display as JSON, or
//! `{"error": "<String(error)>"}` when the display threw, or nothing when the tool has none.

use crate::frame_info::{ProjectionFrame, frame_info};
use napi::bindgen_prelude::{FnArgs, Function, Unknown};
use napi::threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode};
use napi_derive::napi;
use octocode_core_app::assets::AssetStore;
use octocode_core_app::projection::{FrameMeta, Projection};
use octocode_core_app::tools::{NoDisplays, ToolDisplays};
use octocode_core_loop::delta_lane::{self, DeltaLane};
use serde_json::Value;
use serde_json::json;
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

/// What one session event produced.
#[napi(object)]
pub struct ProjectionStep {
    /// The frames a connected view reads, in order, each with what the host needs of it without parsing the line.
    pub frames: Vec<ProjectionFrame>,
    /// The events in-process listeners read, as JSON text, in order.
    pub events: Vec<String>,
    /// The run in progress after the step, nothing between runs.
    pub run_id: Option<String>,
}

/// `FnArgs` passes the two strings as two JavaScript arguments, not as one array.
type DisplayCallback<'a> = Function<'a, FnArgs<(String, String)>, Option<String>>;

/// A tool's own `display()` answered by the host's callback.
/// The output projector: `(owner, value JSON)` in, `{"text": ...}`, `{"error": ...}` or nothing out.
type ProjectCallback<'a> = Function<'a, FnArgs<(String, String)>, Option<String>>;

struct HostDisplays<'a, 'b> {
    display: &'a DisplayCallback<'b>,
    project: Option<&'a ProjectCallback<'b>>,
}

impl ToolDisplays for HostDisplays<'_, '_> {
    fn display(&self, tool_name: &str, input: &Value) -> Option<Result<Value, String>> {
        let answer = self
            .display
            .call(FnArgs::from((tool_name.to_owned(), input.to_string())))
            .map_err(|error| error.reason.clone())
            .transpose()?;
        let answer = match answer {
            Ok(answer) => answer,
            Err(error) => return Some(Err(error)),
        };
        let parsed: Value = match serde_json::from_str(&answer) {
            Ok(parsed) => parsed,
            Err(error) => {
                return Some(Err(format!(
                    "Error: the display answered invalid JSON: {error}"
                )));
            }
        };
        match parsed.get("error").and_then(Value::as_str) {
            Some(error) => Some(Err(error.to_owned())),
            None => Some(Ok(parsed)),
        }
    }

    fn project(&self, owner: &str, value: &Value) -> Option<Result<String, String>> {
        let project = self.project?;
        let answer = match project.call(FnArgs::from((owner.to_owned(), value.to_string()))) {
            Ok(answer) => answer?,
            Err(error) => return Some(Err(error.reason.clone())),
        };
        let parsed: Value = match serde_json::from_str(&answer) {
            Ok(parsed) => parsed,
            Err(error) => {
                return Some(Err(format!(
                    "Error: the projector answered invalid JSON: {error}"
                )));
            }
        };
        if let Some(error) = parsed.get("error").and_then(Value::as_str) {
            return Some(Err(error.to_owned()));
        }
        parsed
            .get("text")
            .and_then(Value::as_str)
            .map(|text| Ok(text.to_owned()))
    }
}

fn parse(text: &str, what: &str) -> napi::Result<Value> {
    serde_json::from_str(text)
        .map_err(|error| napi::Error::from_reason(format!("{what} is not JSON: {error}")))
}

/// A projection of one session. A refusal reads `unported: <what>`: the Rust port does not show that yet.
#[napi]
pub struct ApplicationProjection {
    inner: Arc<Mutex<Projection>>,
    /// The lane the loop feeds deltas into (`openLane`), shared with the runtime's registry.
    lane: Option<(String, Arc<LaneBuffer>)>,
}

/// The deltas the runtime applied to a projection while the host was not looking: what they made waits here until the
/// host drains it (before it handles any other event, so the order holds) or is told to by the ready callback.
#[derive(Default)]
struct Pending {
    frames: Vec<String>,
    frame_metas: Vec<FrameMeta>,
    events: Vec<Value>,
    failure: Option<String>,
    /// The host was told there is something to drain and has not drained since.
    announced: bool,
    // A native callback retains its JS closure (and the session that owns this projection).
    // Closing the lane must drop that root even when the host keeps the final frames for draining.
    ready: Option<ThreadsafeFunction<(), Unknown<'static>, (), napi::Status, false, true>>,
}

struct LaneBuffer {
    projection: Arc<Mutex<Projection>>,
    pending: Mutex<Pending>,
}

impl LaneBuffer {
    fn pending(&self) -> MutexGuard<'_, Pending> {
        self.pending.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

impl Pending {
    fn announce(&mut self) {
        if !self.announced
            && let Some(ready) = &self.ready
        {
            self.announced = true;
            ready.call((), ThreadsafeFunctionCallMode::NonBlocking);
        }
    }
}

impl DeltaLane for LaneBuffer {
    fn append(&self, kind: &str, index: usize, delta: &str) -> bool {
        let event = json!({
            "type": "message_update",
            "assistantMessageEvent": { "type": kind, "contentIndex": index, "delta": delta },
        });
        let result = self
            .projection
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .receive_with(&event, &NoDisplays);
        let mut pending = self.pending();
        match result {
            Ok(out) => {
                pending.frames.extend(out.frames);
                pending.frame_metas.extend(out.frame_metas);
                pending.events.extend(out.events);
            }
            // Kept for the host's next drain, which throws it: a delta the projection refuses must not vanish.
            Err(error) => {
                pending
                    .failure
                    .get_or_insert_with(|| format!("unported: {}", error.0));
            }
        }
        pending.announce();
        true
    }

    fn flush(&self) {
        let mut pending = self.pending();
        if !pending.frames.is_empty() || !pending.events.is_empty() || pending.failure.is_some() {
            pending.announce();
        }
    }
}

fn unported(error: octocode_core_app::normalize::Unported) -> napi::Error {
    napi::Error::from_reason(format!("unported: {}", error.0))
}

/// What a step made, as the addon returns it. Uses `FrameMeta` collected before serialization to skip JSON re-parsing.
fn step(out: octocode_core_app::projection::Received, run_id: Option<&str>) -> ProjectionStep {
    let mut metas = out.frame_metas.into_iter();
    let frames = out
        .frames
        .into_iter()
        .map(|line| match metas.next() {
            Some(meta) => ProjectionFrame {
                line,
                kind: meta.kind.to_owned(),
                #[allow(clippy::cast_precision_loss)]
                sequence: meta.sequence as f64,
                message_id: meta.message_id,
                block: meta.block,
                delta: meta.delta,
                has_full: meta.has_full,
            },
            None => frame_info(line),
        })
        .collect();
    ProjectionStep {
        run_id: run_id.map(str::to_owned),
        frames,
        events: out
            .events
            .iter()
            .map(octocode_core_session::js_json::to_js_json)
            .collect(),
    }
}

impl ApplicationProjection {
    fn projection(&self) -> MutexGuard<'_, Projection> {
        self.inner.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

#[napi]
impl ApplicationProjection {
    /// Opens the delta lane `id`: a run that names it (`HostTurns.deltaLane`) applies the text and thinking deltas of
    /// the messages that ask for it to this projection inside the addon. `ready` is called, without arguments, when
    /// the lane made something to read; `drainLane` reads it. Replaces a lane this projection opened before.
    #[napi(ts_args_type = "id: string, ready: () => void")]
    pub fn open_lane(
        &mut self,
        id: String,
        ready: Function<(), Unknown<'static>>,
    ) -> napi::Result<()> {
        self.close_lane();
        let ready = ready
            .build_threadsafe_function::<()>()
            .callee_handled::<false>()
            .weak::<true>()
            .build()?;
        let buffer = Arc::new(LaneBuffer {
            projection: Arc::clone(&self.inner),
            pending: Mutex::new(Pending {
                ready: Some(ready),
                ..Pending::default()
            }),
        });
        delta_lane::register(&id, buffer.clone());
        self.lane = Some((id, buffer));
        Ok(())
    }

    /// Closes the lane this projection opened; deltas it still holds stay readable with `drainLane`.
    #[napi]
    pub fn close_lane(&mut self) {
        if let Some((id, lane)) = &self.lane {
            delta_lane::unregister(id);
            lane.pending().ready = None;
        }
    }

    /// What the lane made since the last drain, as a step; throws what the projection refused.
    #[napi]
    pub fn drain_lane(&self) -> napi::Result<ProjectionStep> {
        let Some((_, lane)) = &self.lane else {
            return Ok(ProjectionStep {
                frames: Vec::new(),
                events: Vec::new(),
                run_id: None,
            });
        };
        let (frames, frame_metas, events, failure) = {
            let mut pending = lane.pending();
            pending.announced = false;
            (
                std::mem::take(&mut pending.frames),
                std::mem::take(&mut pending.frame_metas),
                std::mem::take(&mut pending.events),
                pending.failure.take(),
            )
        };
        if let Some(failure) = failure {
            return Err(napi::Error::from_reason(failure));
        }
        let out = octocode_core_app::projection::Received {
            frames,
            frame_metas,
            events,
        };
        Ok(step(out, self.projection().run_id()))
    }

    /// `onDisk`: keep display assets in files of a private temporary folder instead of memory.
    #[napi(constructor)]
    #[must_use]
    pub fn new(session_id: String, epoch: String, on_disk: bool) -> Self {
        let assets = if on_disk {
            AssetStore::on_disk()
        } else {
            AssetStore::in_memory()
        };
        Self {
            inner: Arc::new(Mutex::new(
                Projection::new(&session_id, &epoch).with_assets(assets),
            )),
            lane: None,
        }
    }

    /// Sets the host clock (`Date.now()`) used for subsequent frames and activities.
    #[napi]
    pub fn set_now(&mut self, now_ms: Option<f64>) {
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        self.projection()
            .set_now(now_ms.map(|ms| ms.max(0.0) as u64));
    }

    /// The session's saved messages (a JSON array), shown as ended before any view connects.
    #[napi]
    pub fn hydrate(
        &mut self,
        messages: String,
        display: Option<DisplayCallback<'_>>,
        project: Option<ProjectCallback<'_>>,
    ) -> napi::Result<()> {
        let messages = parse(&messages, "messages")?;
        let list = messages.as_array().map_or(&[][..], Vec::as_slice);
        let result = match &display {
            Some(callback) => self.projection().hydrate_with(
                list,
                &HostDisplays {
                    display: callback,
                    project: project.as_ref(),
                },
            ),
            None => self.projection().hydrate_with(list, &NoDisplays),
        };
        result.map_err(|error| napi::Error::from_reason(format!("unported: {}", error.0)))
    }

    /// One session event (JSON text).
    #[napi]
    pub fn receive(
        &mut self,
        event: String,
        display: Option<DisplayCallback<'_>>,
        project: Option<ProjectCallback<'_>>,
    ) -> napi::Result<ProjectionStep> {
        let event = parse(&event, "event")?;
        let result = match &display {
            Some(callback) => self.projection().receive_with(
                &event,
                &HostDisplays {
                    display: callback,
                    project: project.as_ref(),
                },
            ),
            None => self.projection().receive_with(&event, &NoDisplays),
        };
        let out =
            result.map_err(|error| napi::Error::from_reason(format!("unported: {}", error.0)))?;
        Ok(step(out, self.projection().run_id()))
    }

    /// An event only the host can know (a fact, a notice, a warning), as JSON text.
    #[napi]
    pub fn publish(&mut self, event: String) -> napi::Result<ProjectionStep> {
        let event = parse(&event, "event")?;
        let out = self
            .projection()
            .publish_event(event, &NoDisplays)
            .map_err(unported)?;
        Ok(step(out, self.projection().run_id()))
    }

    /// A notice the session's UI showed (`topic`: what it is about, when a client keys on it); an identical one within
    /// ten seconds makes no event.
    #[napi]
    pub fn notice(
        &mut self,
        text: String,
        level: String,
        topic: Option<String>,
    ) -> napi::Result<ProjectionStep> {
        let out = self
            .projection()
            .notice(&text, &level, topic.as_deref(), &NoDisplays)
            .map_err(unported)?;
        Ok(step(out, self.projection().run_id()))
    }

    /// The warnings list moved to `revision`.
    #[napi]
    pub fn warnings_changed(&mut self, revision: f64) -> napi::Result<ProjectionStep> {
        #[allow(clippy::cast_possible_truncation, clippy::cast_sign_loss)]
        let out = self
            .projection()
            .warnings_changed(revision.max(0.0) as u64, &NoDisplays)
            .map_err(unported)?;
        Ok(step(out, self.projection().run_id()))
    }

    /// A user command starts under execution id `id`; `announce` publishes its first output activity.
    #[napi]
    pub fn shell_started(
        &mut self,
        id: String,
        command: String,
        exclude_from_context: bool,
        announce: bool,
    ) -> napi::Result<ProjectionStep> {
        let out = self
            .projection()
            .shell_started(&id, &command, exclude_from_context, announce, &NoDisplays)
            .map_err(unported)?;
        Ok(step(out, self.projection().run_id()))
    }

    /// User command `id` ended; `has_result` says it produced a result (`exit_code` absent when it has no code).
    #[napi]
    pub fn shell_ended(
        &mut self,
        id: String,
        has_result: bool,
        exit_code: Option<i32>,
        cancelled: bool,
    ) -> napi::Result<ProjectionStep> {
        let result = has_result.then_some((exit_code.map(i64::from), cancelled));
        let out = self
            .projection()
            .shell_ended(&id, result, &NoDisplays)
            .map_err(unported)?;
        Ok(step(out, self.projection().run_id()))
    }

    /// Catches the projection up with the session: its context `messages` and `branch` (JSON text arrays). A context
    /// that only grew shows the new messages; anything else rebuilds under a new epoch with a `resync` frame and a
    /// `session.reset` event. `following` is false before the first observer. The host publishes the facts after it.
    #[napi]
    pub fn sync_context(
        &mut self,
        session_id: String,
        messages: String,
        branch: String,
        following: bool,
        display: Option<DisplayCallback>,
        project: Option<ProjectCallback>,
    ) -> napi::Result<ProjectionStep> {
        let messages = parse(&messages, "messages")?;
        let branch = parse(&branch, "branch")?;
        let messages = messages.as_array().map_or(&[][..], Vec::as_slice);
        let branch = branch.as_array().map_or(&[][..], Vec::as_slice);
        let result = match &display {
            Some(callback) => self.projection().sync_context(
                &session_id,
                messages,
                branch,
                following,
                &HostDisplays {
                    display: callback,
                    project: project.as_ref(),
                },
            ),
            None => self.projection().sync_context(
                &session_id,
                messages,
                branch,
                following,
                &NoDisplays,
            ),
        };
        let out = result.map_err(unported)?;
        Ok(step(out, self.projection().run_id()))
    }

    /// A session message as the application shows it (JSON text), as `ApplicationService.normalizeMessage`: named
    /// `id`, else as the same content was named before (a message the transcript showed keeps its id), else new.
    #[napi]
    pub fn normalize(
        &mut self,
        message: String,
        id: Option<String>,
        display: Option<DisplayCallback>,
        project: Option<ProjectCallback>,
    ) -> napi::Result<String> {
        let message = parse(&message, "message")?;
        let result = match &display {
            Some(callback) => self.projection().normalize(
                &message,
                id.as_deref(),
                &HostDisplays {
                    display: callback,
                    project: project.as_ref(),
                },
            ),
            None => self
                .projection()
                .normalize(&message, id.as_deref(), &NoDisplays),
        };
        result
            .map(|normalized| octocode_core_session::js_json::to_js_json(&normalized))
            .map_err(unported)
    }

    /// An output projector was registered (`true`) or removed: results are shown through it from now on.
    #[napi]
    pub fn set_projecting(&mut self, projecting: bool) {
        self.projection().set_projecting(projecting);
    }

    /// Shows every message and tool again with the projector as it is now; the caller restarts the epoch and resyncs.
    #[napi]
    pub fn reproject(
        &mut self,
        display: Option<DisplayCallback>,
        project: Option<ProjectCallback>,
    ) -> napi::Result<()> {
        match &display {
            Some(callback) => self.projection().reproject(&HostDisplays {
                display: callback,
                project: project.as_ref(),
            }),
            None => self.projection().reproject(&NoDisplays),
        }
        .map_err(unported)
    }

    /// Sets the lifecycle facts an event (JSON text) carries without publishing it.
    #[napi]
    pub fn accept(&mut self, event: String) -> napi::Result<()> {
        let event = parse(&event, "event")?;
        self.projection().accept(&event);
        Ok(())
    }

    /// Starts the projection over; a `session_id` says a new session (facts and receipts go too).
    #[napi]
    pub fn reset(&mut self, session_id: Option<String>) {
        self.projection().reset(session_id.as_deref());
    }

    /// Forgets the activities (a new session).
    #[napi]
    pub fn clear_activities(&mut self) {
        self.projection().clear_activities();
    }

    /// One page of history (JSON text: messages, tools, then activities); a refused cursor throws the text TypeScript
    /// throws. `limit` is clamped to 1..100, 50 when absent.
    #[napi]
    pub fn history(
        &self,
        before: Option<String>,
        activity_before: Option<String>,
        limit: Option<u32>,
    ) -> napi::Result<String> {
        self.projection()
            .history(
                before.as_deref(),
                activity_before.as_deref(),
                limit.map(u64::from),
            )
            .map(|page| octocode_core_session::js_json::to_js_json(&page))
            .map_err(napi::Error::from_reason)
    }

    /// The descriptor (JSON text) of display asset `id`, nothing for an id this projection did not mint.
    #[napi]
    #[must_use]
    pub fn asset(&self, id: String) -> Option<String> {
        self.projection()
            .asset(&id)
            .map(|asset| octocode_core_session::js_json::to_js_json(&asset))
    }

    /// The payload (JSON text: `asset`, `encoding`, `data`) of display asset `id`.
    #[napi]
    pub fn asset_payload(&mut self, id: String) -> Option<String> {
        self.projection()
            .asset_payload(&id)
            .map(|payload| octocode_core_session::js_json::to_js_json(&payload))
    }

    /// An image the user attached, as base64; returns the asset descriptor (JSON text).
    #[napi]
    pub fn upload_asset(
        &mut self,
        mime_type: String,
        data: String,
        name: Option<String>,
    ) -> napi::Result<String> {
        self.projection()
            .upload_asset(&mime_type, &data, name.as_deref())
            .map(|asset| octocode_core_session::js_json::to_js_json(&asset))
            .map_err(napi::Error::from_reason)
    }

    /// Whether in-process listeners read the events a step returns; none, and the events are not built.
    #[napi]
    pub fn listen(&mut self, listening: bool) {
        self.projection().listen(listening);
    }

    /// A view left.
    #[napi]
    pub fn disconnect(&mut self) {
        self.projection().disconnect();
    }

    /// A new epoch: no earlier cursor resumes.
    #[napi]
    pub fn restart(&mut self, epoch: String, clear_wire: bool) {
        self.projection().restart(&epoch, clear_wire);
    }

    /// The frame telling open views to start again from a snapshot, nothing when no view is open.
    #[napi]
    #[must_use]
    pub fn resync(&self, reason: String) -> Option<String> {
        self.projection().resync(&reason)
    }

    /// A view connects: the frames it starts with, after the cursor (JSON text) it resumes from, else a snapshot.
    #[napi]
    pub fn connect(&mut self, cursor: Option<String>) -> napi::Result<Vec<String>> {
        let cursor = cursor.map(|text| parse(&text, "cursor")).transpose()?;
        Ok(self.projection().connect(cursor.as_ref()))
    }

    /// The snapshot a view starts from, as JSON text.
    #[napi]
    #[must_use]
    pub fn snapshot(&self) -> String {
        octocode_core_session::js_json::to_js_json(&self.projection().snapshot())
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]
    use super::ApplicationProjection;
    use serde_json::Value;

    fn projection_event(event: Value) -> String {
        event.to_string()
    }

    fn corpus() -> Value {
        serde_json::from_str(include_str!(
            "../../../packages/coding-agent/test/fixtures/application-parity/corpus.json"
        ))
        .unwrap()
    }

    fn strings(value: &Value) -> Vec<String> {
        value
            .as_array()
            .unwrap()
            .iter()
            .map(|line| line.as_str().unwrap().to_owned())
            .collect()
    }

    /// The recorded lines hold `0` where a clock reading was; the projection here reads the real clock.
    fn without_times(line: &str) -> String {
        let mut out = line.to_owned();
        for key in ["at", "startedAt", "until"] {
            let marker = format!("\"{key}\":");
            let mut masked = String::new();
            let mut rest = out.as_str();
            while let Some(at) = rest.find(&marker) {
                let (head, tail) = rest.split_at(at + marker.len());
                masked.push_str(head);
                masked.push('0');
                rest = tail.trim_start_matches(|c: char| c.is_ascii_digit());
            }
            masked.push_str(rest);
            out = masked;
        }
        out
    }

    /// The recorded lines hold `<uuid>` where a random id was.
    fn without_uuids(line: &str) -> String {
        let mut out = String::new();
        let mut rest = line;
        while !rest.is_empty() {
            let is_uuid = rest.len() >= 36
                && rest.is_char_boundary(36)
                && [8, 13, 18, 23]
                    .iter()
                    .all(|at| rest.as_bytes()[*at] == b'-')
                && rest[..36].bytes().enumerate().all(|(at, byte)| {
                    [8, 13, 18, 23].contains(&at) || matches!(byte, b'0'..=b'9' | b'a'..=b'f')
                });
            if is_uuid {
                out.push_str("<uuid>");
                rest = &rest[36..];
            } else {
                let step = rest.chars().next().map_or(1, char::len_utf8);
                out.push_str(&rest[..step]);
                rest = &rest[step..];
            }
        }
        out
    }

    /// Scenarios the host plays with a view connected first and no tool that draws itself.
    #[test]
    fn the_addon_class_replays_the_corpus_it_can_without_host_callbacks() {
        let corpus = corpus();
        let mut played = 0;
        for name in [
            "text stream",
            "thinking then text, provider two events ahead",
            "tool call stream",
            "credential split across deltas",
            "a run with a tool call, its progress and result",
        ] {
            let scenario = &corpus[name];
            let mut projection =
                ApplicationProjection::new("parity".to_owned(), "epoch-0".to_owned(), true);
            let mut frames = projection.connect(None).unwrap();
            for event in scenario["input"].as_array().unwrap() {
                let step = projection.receive(event.to_string(), None, None).unwrap();
                frames.extend(step.frames.into_iter().map(|frame| frame.line));
            }
            let expected = strings(&scenario["frames"]);
            let shown: Vec<String> = frames.iter().map(|line| without_times(line)).collect();
            assert_eq!(shown.len(), expected.len(), "{name}: frames");
            for (index, (got, want)) in shown.iter().zip(&expected).enumerate() {
                assert_eq!(&without_uuids(got), want, "{name}: frame {index}");
            }
            played += 1;
        }
        assert_eq!(played, 5);
    }

    #[test]
    fn an_event_the_port_cannot_show_is_refused_as_unported() {
        let mut projection = ApplicationProjection::new("s".to_owned(), "e".to_owned(), false);
        let event = r#"{"type":"entry_appended","entry":{"id":"x","type":"nope"}}"#;
        assert!(projection.receive(event.to_owned(), None, None).is_ok());
        assert!(projection.receive("{".to_owned(), None, None).is_err());
    }

    #[test]
    fn a_host_event_is_sequenced_a_resync_reaches_open_views_and_a_new_epoch_resumes_nothing() {
        let mut projection = ApplicationProjection::new("s".to_owned(), "e".to_owned(), false);
        assert!(projection.resync("overflow".to_owned()).is_none());
        let first = projection.connect(None).unwrap();
        assert!(first[0].contains("\"type\":\"snapshot\""));
        let notice = r#"{"type":"session.activity","activity":{"id":"a","kind":"notice","at":0,"level":"info","title":"hi"}}"#;
        let step = projection.publish(notice.to_owned()).unwrap();
        assert_eq!(step.frames.len(), 1);
        assert!(step.frames[0].line.contains("\"sequence\":1"));
        let cursor = r#"{"sessionId":"s","epoch":"e","sequence":1}"#;
        let resumed = projection.connect(Some(cursor.to_owned())).unwrap();
        assert!(resumed[0].contains("\"type\":\"resumed\""));
        let resync = projection.resync("overflow".to_owned()).unwrap();
        assert!(
            resync.contains("\"type\":\"resync\"") && resync.contains("\"reason\":\"overflow\"")
        );
        projection.restart("e2".to_owned(), true);
        let again = projection.connect(Some(cursor.to_owned())).unwrap();
        assert!(
            again[0].contains("\"type\":\"snapshot\"") && again[0].contains("\"epoch\":\"e2\"")
        );
        projection.disconnect();
        projection.disconnect();
        projection.disconnect();
        assert!(projection.resync("overflow".to_owned()).is_none());
    }

    #[test]
    fn a_slim_delta_extends_the_message_the_host_last_sent_whole() {
        let message = |text: &str| serde_json::json!({"role":"assistant","stopReason":"stop","timestamp":1,"content":[{"type":"text","text":text}]});
        let mut projection = ApplicationProjection::new("s".to_owned(), "e".to_owned(), false);
        projection.connect(None).unwrap();
        let whole = |event: Value| projection_event(event);
        let mut frames = Vec::new();
        let mut send = |projection: &mut ApplicationProjection, event: Value| {
            frames.extend(
                projection
                    .receive(whole(event), None, None)
                    .unwrap()
                    .frames
                    .into_iter()
                    .map(|frame| frame.line),
            );
        };
        send(
            &mut projection,
            serde_json::json!({"type":"message_start","message":message("")}),
        );
        send(
            &mut projection,
            serde_json::json!({"type":"message_update","message":message(""),"assistantMessageEvent":{"type":"text_start","contentIndex":0}}),
        );
        let slim = serde_json::json!({"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"hello"}});
        send(&mut projection, slim);
        let last: Value = serde_json::from_str(frames.last().unwrap()).unwrap();
        assert_eq!(last["type"], "event");
        assert!(projection.snapshot().contains("hello"));
        // Without a message the host sent whole, a slim update is refused.
        let mut fresh = ApplicationProjection::new("s".to_owned(), "e".to_owned(), false);
        let error = fresh
            .receive(
                r#"{"type":"message_update","assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"x"}}"#.to_owned(),
                None,
                None,
            )
            .err()
            .unwrap();
        assert!(error.reason.starts_with("unported: slim update"));
    }

    #[test]
    fn an_uploaded_image_reads_back_and_a_refused_one_says_why_as_typescript_does() {
        let mut projection = ApplicationProjection::new("s".to_owned(), "e".to_owned(), true);
        let png = "iVBORw0KGgo=".to_owned();
        let asset: Value = serde_json::from_str(
            &projection
                .upload_asset(
                    "image/png".to_owned(),
                    png.clone(),
                    Some("a.png".to_owned()),
                )
                .unwrap(),
        )
        .unwrap();
        let id = asset["id"].as_str().unwrap().to_owned();
        assert_eq!(asset["mimeType"], "image/png");
        assert_eq!(
            projection
                .asset(id.clone())
                .map(|text| serde_json::from_str::<Value>(&text).unwrap()),
            Some(asset)
        );
        let payload: Value = serde_json::from_str(&projection.asset_payload(id).unwrap()).unwrap();
        assert_eq!(
            (payload["encoding"].as_str(), payload["data"].as_str()),
            (Some("base64"), Some(png.as_str()))
        );
        assert!(projection.asset("missing".to_owned()).is_none());
        let refused = |projection: &mut ApplicationProjection, mime: &str, data: &str| {
            projection
                .upload_asset(mime.to_owned(), data.to_owned(), None)
                .unwrap_err()
                .reason
        };
        assert_eq!(
            refused(&mut projection, "text/plain", "AAAA"),
            "Upload a PNG, JPEG, GIF, or WebP image"
        );
        assert_eq!(
            refused(&mut projection, "image/png", ""),
            "Image must contain data and be at most 20 MiB"
        );
        assert_eq!(
            refused(&mut projection, "image/png", "A*AA"),
            "Image data must be valid base64"
        );
        assert_eq!(
            refused(&mut projection, "image/png", "AAB="),
            "Image data is invalid or exceeds 20 MiB"
        );
    }
}
