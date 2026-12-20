//! Replays the parity corpus the TypeScript projection recorded
//! (`packages/coding-agent/test/fixtures/application-parity/corpus.json`, written by
//! `test/application-frame-parity.test.ts`). Each check compares bytes: the encoded value must be the frame text.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::assets::{AssetError, AssetStore};
use crate::identity::message_id;
use crate::normalize::{Assets, normalize_message};
use crate::projection::Projection;
use crate::redact::redact_value;
use octocode_core_session::js_json::to_js_json;
use serde_json::{Value, json};

fn corpus() -> serde_json::Map<String, Value> {
    let text =
        include_str!("../../../packages/coding-agent/test/fixtures/application-parity/corpus.json");
    match serde_json::from_str(text).unwrap() {
        Value::Object(map) => map,
        _ => panic!("the corpus is an object of scenarios"),
    }
}

fn frames(scenario: &Value, key: &str) -> Vec<Value> {
    scenario[key]
        .as_array()
        .unwrap()
        .iter()
        .map(|line| serde_json::from_str(line.as_str().unwrap()).unwrap())
        .collect()
}

/// The event of every frame of `type`, in order.
fn events_of(scenario: &Value, kind: &str) -> Vec<Value> {
    frames(scenario, "frames")
        .into_iter()
        .filter(|frame| frame["event"]["type"] == kind)
        .map(|frame| frame["event"].clone())
        .collect()
}

/// The scenarios checked here keep every value inline: an asset request fails the test.
struct NoAssets;
impl Assets for NoAssets {
    fn put(
        &mut self,
        _: &str,
        mime_type: &str,
        _: &str,
        _: Option<&str>,
        _: Option<&str>,
    ) -> Result<Value, AssetError> {
        panic!("unexpected {mime_type} asset")
    }
}

/// Scenarios whose finished messages need the asset store (images, previews past the bound), not ported yet.
const NEEDS_ASSETS: &[&str] = &[
    "a user image and a custom message",
    "text past the preview bound",
];

/// The recorded lines hold `<uuid>` where the run wrote a random id.
fn mask_uuids(line: &str) -> String {
    mask_times(&mask_ids(line))
}

/// The recorded lines hold 0 where a clock reading was (`at`, `startedAt`, `until`).
fn mask_times(line: &str) -> String {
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

fn mask_ids(line: &str) -> String {
    let bytes = line.as_bytes();
    let shape = [8, 4, 4, 4, 12];
    let mut out = String::new();
    let mut at = 0;
    while at < line.len() {
        let mut end = at;
        let mut whole = true;
        for (part, len) in shape.iter().enumerate() {
            if part > 0 {
                whole &= bytes.get(end) == Some(&b'-');
                end += 1;
            }
            let hex = bytes.get(end..end + len);
            whole &=
                hex.is_some_and(|hex| hex.iter().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f')));
            end += len;
        }
        if whole {
            out.push_str("<uuid>");
            at = end;
        } else {
            let step = line[at..].chars().next().map_or(1, char::len_utf8);
            out.push_str(&line[at..at + step]);
            at += step;
        }
    }
    out
}

fn lines(scenario: &Value, key: &str) -> Vec<String> {
    scenario
        .get(key)
        .and_then(Value::as_array)
        .map_or_else(Vec::new, |items| {
            items
                .iter()
                .map(|line| line.as_str().unwrap().to_owned())
                .collect()
        })
}

/// Plays a scenario as the TypeScript test does: one view from the start, a second from a cursor at `resumeAt`.
fn play(scenario: &Value) -> (Vec<String>, Vec<String>, Vec<String>, Vec<String>) {
    play_as(scenario, false)
}

/// What the host sends (`slim-feed.ts`): a text or thinking delta alone when the message extends its block by exactly
/// that delta, every other event whole.
#[derive(Default)]
struct Feed {
    held: bool,
    lengths: Vec<Option<usize>>,
}

impl Feed {
    fn next(&mut self, event: &Value) -> Value {
        let kind = event["type"].as_str().unwrap_or("");
        if !matches!(kind, "message_start" | "message_update" | "message_end") {
            return event.clone();
        }
        let update = &event["assistantMessageEvent"];
        let text_of = |block: &Value| {
            let key = if block["type"] == "thinking" {
                "thinking"
            } else {
                "text"
            };
            block[key].as_str().map(|text| text.encode_utf16().count())
        };
        let delta = (kind == "message_update"
            && matches!(
                update["type"].as_str(),
                Some("text_delta" | "thinking_delta")
            ))
        .then(|| {
            Some((
                usize::try_from(update["contentIndex"].as_u64()?).ok()?,
                update["delta"].as_str()?.encode_utf16().count(),
            ))
        })
        .flatten();
        let now = delta.and_then(|(index, _)| text_of(&event["message"]["content"][index]));
        if let (Some((index, length)), Some(now)) = (delta, now)
            && self.held
            && self.lengths.get(index).copied().flatten() == now.checked_sub(length)
        {
            self.lengths[index] = Some(now);
            return json!({ "type": "message_update", "assistantMessageEvent": {
                "type": update["type"], "contentIndex": update["contentIndex"], "delta": update["delta"],
            } });
        }
        self.held = event["message"]["role"] == "assistant" && kind != "message_end";
        self.lengths = if self.held {
            event["message"]["content"]
                .as_array()
                .map_or_else(Vec::new, |blocks| blocks.iter().map(text_of).collect())
        } else {
            Vec::new()
        };
        if let (Some((index, _)), Some(_)) = (delta, now)
            && self.held
            && let Some(slot) = self.lengths.get_mut(index)
        {
            *slot = None;
        }
        if kind == "message_update"
            && matches!(
                update["type"].as_str(),
                Some("text_start" | "thinking_start")
            )
            && self.held
            && let Some(index) = update["contentIndex"]
                .as_u64()
                .and_then(|i| usize::try_from(i).ok())
            && let Some(slot) = self.lengths.get_mut(index)
        {
            *slot = Some(0);
        }
        event.clone()
    }
}

/// `play`, with the host sending text and thinking deltas slim when `slimmed`.
fn play_as(
    scenario: &Value,
    slimmed: bool,
) -> (Vec<String>, Vec<String>, Vec<String>, Vec<String>) {
    let mut projection =
        Projection::with_clock("parity", "epoch-0", || 0).with_assets(AssetStore::on_disk());
    let history = scenario
        .get("history")
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default();
    projection.hydrate_with(&history, &TestRenderers).unwrap();
    let mut frames = projection.connect(None);
    let (mut events, mut resumed, mut joined) = (Vec::new(), Vec::new(), Vec::new());
    let mut joining = false;
    let join_at = scenario.get("joinAt").and_then(Value::as_u64);
    let mut feed = Feed::default();
    let mut resuming = false;
    let resume_at = scenario.get("resumeAt").and_then(Value::as_u64);
    for (index, event) in scenario["input"].as_array().unwrap().iter().enumerate() {
        if resume_at == Some(index as u64) {
            let last: Value = serde_json::from_str(frames.last().unwrap()).unwrap();
            resumed = projection.connect(Some(&last["cursor"]));
            resuming = true;
        }
        if join_at == Some(index as u64) {
            joined = projection.connect(None);
            joining = true;
        }
        let sent = if slimmed {
            feed.next(event)
        } else {
            event.clone()
        };
        let out = projection.receive_with(&sent, &TestRenderers).unwrap();
        if joining {
            joined.extend(out.frames.iter().cloned());
        }
        events.extend(out.events.iter().map(to_js_json));
        if resuming {
            resumed.extend(out.frames.iter().cloned());
        }
        frames.extend(out.frames);
    }
    (frames, events, resumed, joined)
}

#[test]
fn every_scenario_replays_to_the_recorded_frames_and_listener_events() {
    let mut played = 0;
    for (name, scenario) in corpus() {
        let (frames, events, resumed, joined) = play(&scenario);
        let mask = |lines: Vec<String>| {
            lines
                .iter()
                .map(|line| mask_uuids(line))
                .collect::<Vec<_>>()
        };
        let (frames, events, resumed, joined) =
            (mask(frames), mask(events), mask(resumed), mask(joined));
        let recorded = lines(&scenario, "frames");
        for (index, (frame, expected)) in frames.iter().zip(&recorded).enumerate() {
            assert_eq!(frame, expected, "{name}: frame {index}");
        }
        assert_eq!(frames.len(), recorded.len(), "{name}: frames");
        let expected = lines(&scenario, "events");
        for (index, (event, recorded)) in events.iter().zip(&expected).enumerate() {
            if event != recorded {
                let at = event
                    .bytes()
                    .zip(recorded.bytes())
                    .take_while(|(a, b)| a == b)
                    .count();
                let from = at.saturating_sub(120);
                panic!(
                    "{name}: listener event {index} differs at byte {at}:\n  ours {}\n  ts   {}",
                    &event[from..(at + 200).min(event.len())],
                    &recorded[from..(at + 200).min(recorded.len())]
                );
            }
        }
        assert_eq!(events.len(), expected.len(), "{name}: listener events");
        assert_eq!(resumed, lines(&scenario, "resumed"), "{name}: resumed view");
        assert_eq!(joined, lines(&scenario, "joined"), "{name}: joined view");
        played += 1;
    }
    assert_eq!(played, corpus().len());
    assert!(played >= 15);
}

/// A slim update changes what crosses the host port, never what a view or listener reads.
#[test]
fn slim_deltas_replay_to_the_same_frames_events_and_views() {
    let mut slimmed = 0;
    for (name, scenario) in corpus() {
        let whole = play_as(&scenario, false);
        let thin = play_as(&scenario, true);
        let mut feed = Feed::default();
        let count = scenario["input"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|event| feed.next(event) != **event)
            .count();
        slimmed += count;
        let mask = |lines: &[String]| {
            lines
                .iter()
                .map(|line| mask_uuids(line))
                .collect::<Vec<_>>()
        };
        let (a, b) = (mask(&thin.0), mask(&whole.0));
        for (index, (x, y)) in a.iter().zip(&b).enumerate() {
            assert_eq!(x, y, "{name}: frame {index}");
        }
        assert_eq!(a.len(), b.len(), "{name}: frames");
        assert_eq!(mask(&thin.1), mask(&whole.1), "{name}: listener events");
        assert_eq!(mask(&thin.2), mask(&whole.2), "{name}: resumed view");
        assert_eq!(mask(&thin.3), mask(&whole.3), "{name}: joined view");
    }
    assert!(slimmed > 100, "the corpus has {slimmed} slim deltas");
}

#[test]
fn the_first_message_a_transcript_names_gets_the_recorded_id() {
    for (name, scenario) in corpus() {
        if scenario.get("history").is_some() {
            continue;
        }
        let input = scenario["input"].as_array().unwrap();
        let Some(first) = input.iter().find(|event| event.get("message").is_some()) else {
            continue;
        };
        let Some(started) = events_of(&scenario, "message.started").into_iter().next() else {
            continue;
        };
        assert_eq!(
            message_id(&first["message"], 0),
            started["message"]["id"],
            "{name}"
        );
    }
}

/// Records what it is asked to keep and answers with the descriptor the frame recorded, so the rest is checked.
struct Recorded(Vec<Value>, Vec<String>);
impl Assets for Recorded {
    fn put(
        &mut self,
        data: &str,
        _: &str,
        _: &str,
        _: Option<&str>,
        _: Option<&str>,
    ) -> Result<Value, AssetError> {
        self.1.push(data.to_owned());
        Ok(self.0.remove(0))
    }
}

#[test]
fn a_text_past_the_preview_bound_shows_its_ends_and_keeps_the_whole_as_an_asset() {
    let corpus = corpus();
    let scenario = &corpus["text past the preview bound"];
    let end = scenario["input"]
        .as_array()
        .unwrap()
        .iter()
        .rfind(|event| event["type"] == "message_end")
        .unwrap();
    let recorded = events_of(scenario, "message.completed").pop().unwrap()["message"].clone();
    let mut expected = recorded.clone();
    expected.as_object_mut().unwrap().remove("order");
    let mut assets = Recorded(vec![recorded["content"][0]["full"].clone()], Vec::new());
    let id = recorded["id"].as_str().unwrap();
    let message = redact_value(&normalize_message(&end["message"], id, &mut assets).unwrap());
    assert_eq!(to_js_json(&message), to_js_json(&expected));
    assert_eq!(
        assets.1,
        vec![
            end["message"]["content"][0]["text"]
                .as_str()
                .unwrap()
                .to_owned()
        ]
    );
}

#[test]
fn every_finished_message_normalizes_to_its_recorded_frame() {
    let mut checked = 0;
    for (name, scenario) in corpus() {
        if NEEDS_ASSETS.contains(&name.as_str()) {
            continue;
        }
        let ends: Vec<&Value> = scenario["input"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|event| event["type"] == "message_end")
            .collect();
        let completed = events_of(&scenario, "message.completed");
        assert_eq!(ends.len(), completed.len(), "{name}");
        for (end, recorded) in ends.into_iter().zip(completed) {
            let mut expected = recorded["message"].clone();
            // The transcript places a message (`order`); normalizing does not.
            expected.as_object_mut().unwrap().remove("order");
            let id = expected["id"].as_str().unwrap();
            // Views read the message as the frame path leaves it: redacted.
            let message =
                redact_value(&normalize_message(&end["message"], id, &mut NoAssets).unwrap());
            assert_eq!(to_js_json(&message), to_js_json(&expected), "{name}");
            checked += 1;
        }
    }
    assert!(checked >= 8, "{checked} messages checked");
}

/// The renderers the recorder's session offers (`TOOL_RENDERERS` in `application-frame-parity.test.ts`).
struct TestRenderers;

impl crate::tools::ToolDisplays for TestRenderers {
    fn display(&self, tool_name: &str, input: &Value) -> Option<Result<Value, String>> {
        match tool_name {
            "custom_view" => {
                let result = input.get("result");
                let blocks = result.map_or_else(
                    || json!([]),
                    |result| {
                        let text = result["content"][0]["text"].as_str().unwrap_or("");
                        json!([{ "type": "text", "text": format!("lines: {}", text.split('\n').count()) }])
                    },
                );
                let mut display = serde_json::Map::new();
                display.insert("title".to_owned(), json!(format!("Custom {tool_name}")));
                display.insert(
                    "summary".to_owned(),
                    json!(input["args"]["path"].as_str().unwrap_or("undefined")),
                );
                display.insert("blocks".to_owned(), blocks);
                if input["status"] == json!("completed") {
                    display.insert("outcome".to_owned(), json!({ "text": "done" }));
                }
                Some(Ok(Value::Object(display)))
            }
            "broken_view" => Some(Err("Error: cannot read this result\nsecond line".to_owned())),
            _ => None,
        }
    }
}

/// Facts the host publishes show in the snapshot, in `applicationSnapshot`'s key order; receipts keep the newest 20.
#[test]
fn host_facts_and_receipts_show_in_the_snapshot_as_the_typescript_state_keeps_them() {
    let mut projection = Projection::with_clock("s", "e", || 0);
    let publish = |projection: &mut Projection, event: Value| {
        projection.publish_event(event, &TestRenderers).unwrap();
    };
    publish(
        &mut projection,
        json!({"type":"session.model","model":{"id":"m"}}),
    );
    publish(
        &mut projection,
        json!({"type":"session.usage","usage":{"input":1}}),
    );
    publish(
        &mut projection,
        json!({"type":"session.phase","phase":{"name":"w"},"jobStartedAt":5}),
    );
    publish(
        &mut projection,
        json!({"type":"session.awaiting","awaiting":{"id":"a"}}),
    );
    for index in 0..25 {
        publish(
            &mut projection,
            json!({"type":"command.receipt","receipt":{"id":format!("c{index}"),"status":"accepted"}}),
        );
    }
    let long = "é".repeat(1500);
    publish(
        &mut projection,
        json!({"type":"command.receipt","receipt":{"id":"c24","status":"failed","message":long}}),
    );
    let snapshot = projection.snapshot();
    let keys: Vec<&str> = snapshot
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        keys,
        [
            "sessionId",
            "model",
            "usage",
            "messages",
            "tools",
            "activities",
            "hasMoreActivities",
            "errors",
            "status",
            "awaiting",
            "phase",
            "jobStartedAt",
            "streaming",
            "steering",
            "followUp",
            "receipts",
            "capabilities"
        ]
    );
    let receipts = snapshot["receipts"].as_array().unwrap();
    assert_eq!(receipts.len(), 20);
    assert_eq!(receipts[0]["id"], "c5");
    assert_eq!(
        receipts[19]["status"], "failed",
        "a later receipt replaces its place"
    );
    assert_eq!(
        receipts[19]["message"].as_str().unwrap().chars().count(),
        1000
    );
    publish(&mut projection, json!({"type":"session.model"}));
    assert!(projection.snapshot().get("model").is_none());
}

/// A notice about a topic (a quiet model request) carries it in its data, and the same words with another topic are
/// not a repeat.
#[test]
fn a_notice_topic_travels_in_the_activity_data() {
    let mut projection = Projection::with_clock("s", "e", || 1000);
    projection.listen(true);
    let data = |out: crate::projection::Received| {
        let event = out.events.first().expect("one event").to_string();
        serde_json::from_str::<serde_json::Value>(&event).unwrap()["activity"]["data"].clone()
    };
    let stall = projection
        .notice("quiet", "warning", Some("model_stall"), &TestRenderers)
        .unwrap();
    assert_eq!(
        data(stall),
        serde_json::json!({ "level": "warning", "topic": "model_stall" })
    );
    let plain = projection
        .notice("quiet", "warning", None, &TestRenderers)
        .unwrap();
    assert_eq!(data(plain), serde_json::json!({ "level": "warning" }));
}

/// Notices repeat at most every ten seconds, warnings replace themselves, and a user command's card ends with its
/// result (`ApplicationActivities.notice`, `warningsChanged`, `shellStarted`, `shellEnded`).
#[test]
fn host_activities_dedupe_replace_and_end_as_the_typescript_activities_do() {
    static NOW: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1000);
    let now = &NOW;
    let mut projection =
        Projection::with_clock("s", "e", || NOW.load(std::sync::atomic::Ordering::SeqCst));
    projection.listen(true);
    let frames = |out: crate::projection::Received| out.events.len();
    assert_eq!(
        frames(
            projection
                .notice("hi", "info", None, &TestRenderers)
                .unwrap()
        ),
        1
    );
    assert_eq!(
        frames(
            projection
                .notice("hi", "info", None, &TestRenderers)
                .unwrap()
        ),
        0
    );
    assert_eq!(
        frames(
            projection
                .notice("hi", "error", None, &TestRenderers)
                .unwrap()
        ),
        1
    );
    now.store(11_001, std::sync::atomic::Ordering::SeqCst);
    assert_eq!(
        frames(
            projection
                .notice("hi", "info", None, &TestRenderers)
                .unwrap()
        ),
        1
    );
    projection.warnings_changed(1, &TestRenderers).unwrap();
    projection.warnings_changed(2, &TestRenderers).unwrap();
    projection
        .shell_started("x1", "ls", true, true, &TestRenderers)
        .unwrap();
    let ended = projection
        .shell_ended("x1", Some((Some(3), false)), &TestRenderers)
        .unwrap();
    assert_eq!(ended.events.len(), 1);
    assert!(
        projection
            .shell_ended("x1", None, &TestRenderers)
            .unwrap()
            .events
            .is_empty()
    );
    let page = projection.snapshot();
    let kinds: Vec<(&str, &str)> = page["activities"]
        .as_array()
        .unwrap()
        .iter()
        .map(|a| {
            (
                a["id"].as_str().unwrap_or(""),
                a["kind"].as_str().unwrap_or(""),
            )
        })
        .collect();
    assert_eq!(kinds.iter().filter(|(id, _)| *id == "warnings").count(), 1);
    assert_eq!(
        kinds.iter().filter(|(_, kind)| *kind == "notice").count(),
        3
    );
    let shell = page["activities"]
        .as_array()
        .unwrap()
        .iter()
        .find(|a| a["id"] == "bash:x1")
        .unwrap();
    assert_eq!(shell["data"]["exitCode"], 3);
    assert_eq!(shell["data"]["ended"], true);
    assert_eq!(shell["data"]["excludeFromContext"], true);
    projection.clear_activities();
    assert!(
        projection.snapshot()["activities"]
            .as_array()
            .unwrap()
            .is_empty()
    );
}

/// A message shown again by content keeps its id; equal content under another message shares it, different content
/// under one role, timestamp and tool call does not; an explicit id wins.
#[test]
fn normalize_names_a_message_by_its_content() {
    let mut projection = Projection::with_clock("s", "e", || 0);
    let call = |text: &str| {
        json!({"role":"toolResult","toolCallId":"t","toolName":"bash","timestamp":5,
               "content":[{"type":"text","text":text}],"isError":false})
    };
    let first = projection
        .normalize(&call("a"), None, &TestRenderers)
        .unwrap();
    assert_eq!(
        projection
            .normalize(&call("a"), None, &TestRenderers)
            .unwrap()["id"],
        first["id"]
    );
    let other = projection
        .normalize(&call("b"), None, &TestRenderers)
        .unwrap();
    assert_ne!(other["id"], first["id"]);
    assert_eq!(
        projection
            .normalize(&call("b"), Some("mine"), &TestRenderers)
            .unwrap()["id"],
        "mine"
    );
    projection
        .receive_with(
            &json!({"type":"message_end","message":call("c")}),
            &TestRenderers,
        )
        .unwrap();
    let shown = projection.snapshot()["messages"][0]["id"].clone();
    assert_eq!(
        projection
            .normalize(&call("c"), None, &TestRenderers)
            .unwrap()["id"],
        shown
    );
}

/// A projector that turns every `agent` result into one line.
struct Projector;

impl crate::tools::ToolDisplays for Projector {
    fn display(&self, _tool: &str, _input: &Value) -> Option<Result<Value, String>> {
        None
    }

    fn project(&self, owner: &str, _value: &Value) -> Option<Result<String, String>> {
        (owner == "agent").then(|| Ok("projected report".to_owned()))
    }
}

/// The output projector shows a claimed result as its projection with the whole result one asset away, shows nothing
/// of it while no projector is registered, and `reproject` rebuilds what was shown before it was registered.
#[test]
fn the_output_projector_replaces_a_results_content_and_reproject_rebuilds() {
    let mut projection = Projection::with_clock("s", "e", || 0);
    let result = json!({"role":"toolResult","toolCallId":"t1","toolName":"agent","timestamp":3,
        "content":[{"type":"text","text":"raw output"}],"isError":false});
    projection
        .receive_with(&json!({"type":"message_end","message":result}), &Projector)
        .unwrap();
    let plain = projection.snapshot()["messages"][0].clone();
    assert!(plain.get("full").is_none(), "no projector registered yet");
    projection.set_projecting(true);
    projection.reproject(&Projector).unwrap();
    let projected = projection.snapshot()["messages"][0].clone();
    assert_eq!(projected["id"], plain["id"]);
    assert_eq!(projected["order"], plain["order"]);
    assert_eq!(projected["text"], "projected report");
    let full = projected["full"]["id"].as_str().unwrap();
    let payload = projection.asset_payload(full).unwrap();
    assert!(payload["data"].as_str().unwrap().contains("raw output"));
    projection.set_projecting(false);
    projection.reproject(&Projector).unwrap();
    assert!(projection.snapshot()["messages"][0].get("full").is_none());
    let other = json!({"role":"toolResult","toolCallId":"t2","toolName":"bash","timestamp":4,
        "content":[{"type":"text","text":"ls"}],"isError":false});
    projection.set_projecting(true);
    assert!(
        projection
            .normalize(&other, None, &Projector)
            .unwrap()
            .get("full")
            .is_none()
    );
}

/// A streamed message keeps one id from its start to its end, and two identical consecutive user messages are two
/// messages with two ids (the host names what it knows; content only names what it has never seen).
#[test]
fn a_streamed_message_keeps_one_id_and_identical_user_messages_get_two() {
    let mut projection = Projection::with_clock("s", "e", || 0);
    let assistant = |text: &str, stop: &str| json!({"role":"assistant","stopReason":stop,"timestamp":1,"content":[{"type":"text","text":text}]});
    let mut ids = Vec::new();
    let events = [
        json!({"type":"message_start","message":assistant("","stop")}),
        json!({"type":"message_update","message":assistant("hel","stop"),
               "assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"hel"}}),
        json!({"type":"message_end","message":assistant("hello","stop")}),
    ];
    for event in &events {
        projection.receive_with(event, &TestRenderers).unwrap();
        ids.push(projection.snapshot()["messages"][0]["id"].clone());
    }
    assert!(ids.iter().all(|id| *id == ids[0]));
    assert_eq!(
        projection.snapshot()["messages"].as_array().unwrap().len(),
        1
    );
    let user = json!({"role":"user","content":"same","timestamp":9});
    for _ in 0..2 {
        for kind in ["message_start", "message_end"] {
            projection
                .receive_with(&json!({"type":kind,"message":user}), &TestRenderers)
                .unwrap();
        }
    }
    let snapshot = projection.snapshot();
    let users: Vec<&Value> = snapshot["messages"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|message| message["role"] == "user")
        .collect();
    assert_eq!(users.len(), 2);
    assert_ne!(users[0]["id"], users[1]["id"]);
}

fn user(text: &str, at: u64) -> Value {
    json!({"role":"user","content":text,"timestamp":at})
}

fn entry(id: &str, message: &Value) -> Value {
    json!({"type":"message","id":id,"timestamp":"2026-01-01T00:00:00.000Z","message":message})
}

/// A context that only grew shows just the new messages; an edited one rebuilds under a new epoch with a `resync`
/// frame and a `session.reset` event; a new session before any observer only drops what the last one published.
#[test]
fn sync_context_adopts_growth_and_rebuilds_for_anything_else() {
    let mut projection = Projection::with_clock("s", "e0", || 0);
    projection.listen(true);
    let (a, b) = (user("a", 1), user("b", 2));
    let first = projection
        .sync_context(
            "s",
            std::slice::from_ref(&a),
            &[entry("1", &a)],
            true,
            &TestRenderers,
        )
        .unwrap();
    assert!(first.frames.is_empty(), "no view is open yet");
    projection.connect(None);
    let grown = projection
        .sync_context(
            "s",
            &[a.clone(), b.clone()],
            &[entry("1", &a), entry("2", &b)],
            true,
            &TestRenderers,
        )
        .unwrap();
    assert_eq!(grown.frames.len(), 1, "the new message, once");
    assert!(
        !grown
            .frames
            .iter()
            .any(|f| f.contains("resync") || f.contains("session.reset"))
    );
    // The same context again is a refresh, not a change.
    let same = projection
        .sync_context(
            "s",
            &[a.clone(), b.clone()],
            &[entry("1", &a), entry("2", &b)],
            true,
            &TestRenderers,
        )
        .unwrap();
    assert!(same.frames.is_empty());
    // An edit: the context lost a message.
    let rebuilt = projection
        .sync_context(
            "s",
            std::slice::from_ref(&b),
            &[entry("2", &b)],
            true,
            &TestRenderers,
        )
        .unwrap();
    assert!(
        rebuilt.frames[0].contains("\"type\":\"resync\"")
            && rebuilt.frames[0].contains("session-changed")
    );
    assert!(
        rebuilt.frames[1].contains("session.reset") && rebuilt.frames[1].contains("\"sequence\":1")
    );
    assert_eq!(
        projection.snapshot()["messages"].as_array().unwrap().len(),
        1
    );
    // Another session, before any observer follows: dropped silently.
    let quiet = projection
        .sync_context("other", &[], &[], false, &TestRenderers)
        .unwrap();
    assert!(quiet.frames.is_empty());
    assert_eq!(projection.snapshot()["sessionId"], "other");
}

/// A reply a retry set aside stays in the transcript as the failure it was (marked retried), before the first message
/// younger than its entry; other omitted messages stay out.
#[test]
fn a_context_edit_keeps_the_failed_attempt_in_the_transcript() {
    let failed = json!({"role":"assistant","stopReason":"error","errorMessage":"boom","timestamp":5,
        "content":[{"type":"toolCall","id":"c1","name":"bash","arguments":{}}]});
    let result = json!({"role":"toolResult","toolCallId":"c1","toolName":"bash","timestamp":6,
        "content":[{"type":"text","text":"x"}],"isError":true});
    let dropped = json!({"role":"user","content":"gone","timestamp":7});
    let branch = [
        entry("f", &failed),
        entry("r", &result),
        entry("d", &dropped),
        json!({"type":"context_edit","id":"e1","targetId":"f","replacement":null}),
        json!({"type":"context_edit","id":"e2","targetId":"r","replacement":null}),
        json!({"type":"context_edit","id":"e3","targetId":"d","replacement":null}),
    ];
    let kept = [user("before", 1), user("after", 8)];
    let shown = crate::context::shown(&kept, &branch);
    let roles: Vec<&str> = shown.iter().map(|m| m["role"].as_str().unwrap()).collect();
    assert_eq!(roles, ["user", "assistant", "toolResult", "user"]);
    assert_eq!(shown[1]["retried"], true);
    assert!(shown.iter().all(|m| m["content"] != "gone"));
    let cancelled = [
        branch[0].clone(),
        branch[3].clone(),
        json!({"type":"custom","id":"c","customType":"octocode-retry-cancelled","data":"f"}),
    ];
    let shown = crate::context::shown(&kept, &cancelled);
    assert!(
        shown[1].get("retried").is_none(),
        "a cancelled retry leaves the failure as it was"
    );
}

/// A branch that lost entries is a change even when the context it left is equal to the one before.
#[test]
fn a_shrunk_branch_rebuilds_even_when_the_messages_are_equal() {
    let mut projection = Projection::with_clock("s", "e0", || 0);
    projection.listen(true);
    let a = user("a", 1);
    projection
        .sync_context("s", &[], &[entry("1", &a)], true, &TestRenderers)
        .unwrap();
    let rebuilt = projection
        .sync_context("s", &[], &[], true, &TestRenderers)
        .unwrap();
    assert!(
        rebuilt
            .events
            .iter()
            .any(|event| event["type"] == "session.reset")
    );
}

/// The frames kept for a reconnecting view stay within 256 KB of encoded text however long a text streams.
#[test]
fn the_replay_window_stays_within_256_kb_while_text_streams() {
    let mut projection = Projection::with_clock("s", "e0", || 0);
    projection.listen(true);
    let first = projection.connect(None);
    let cursor = serde_json::from_str::<Value>(&first[0]).unwrap()["cursor"].clone();
    let mut text = String::new();
    for index in 0..60 {
        let delta = format!("{index}").repeat(1) + &"x".repeat(5000);
        text.push_str(&delta);
        let event = json!({"type":"message_update","message":{"role":"assistant","timestamp":101,
            "content":[{"type":"text","text":text}]},
            "assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":delta}});
        projection.receive_with(&event, &TestRenderers).unwrap();
    }
    let resumed = projection.connect(Some(&cursor));
    // 60 deltas of 5 KB passed the window: the first cursor is expired, so the view gets a snapshot.
    assert!(
        resumed[0].contains("\"type\":\"snapshot\""),
        "{}",
        resumed[0]
    );
    // A cursor near the end resumes with the retained frames only, within the window.
    let late = serde_json::from_str::<Value>(resumed.last().unwrap()).unwrap()["cursor"].clone();
    for _ in 0..60 {
        text.push_str(&"y".repeat(5000));
        let event = json!({"type":"message_update","message":{"role":"assistant","timestamp":101,
            "content":[{"type":"text","text":text}]},
            "assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":"y".repeat(5000)}});
        projection.receive_with(&event, &TestRenderers).unwrap();
    }
    let kept = projection.connect(Some(&late));
    let total: usize = kept.iter().map(String::len).sum();
    assert!(total <= 262_144 + 4_096, "{total}");
}
