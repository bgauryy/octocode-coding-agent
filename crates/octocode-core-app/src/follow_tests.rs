//! The fast path of a streamed text delta: what it shows and what it no longer rebuilds.
#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic)]

use crate::projection::Projection;
use crate::text::REBUILDS;
use serde_json::{Value, json};

fn stream(listening: bool, deltas: usize) -> (Vec<String>, Vec<Value>, usize) {
    let mut projection = Projection::with_clock("s", "e0", || 0);
    projection.listen(listening);
    projection.connect(None);
    let before = REBUILDS.with(std::cell::Cell::get);
    let (mut frames, mut events) = (Vec::new(), Vec::new());
    let mut text = String::new();
    for index in 0..deltas {
        let delta = format!("word{index} ");
        text.push_str(&delta);
        let event = json!({"type":"message_update","message":{"role":"assistant","timestamp":7,
            "content":[{"type":"thinking","thinking":"plan"},{"type":"text","text":text}]},
            "assistantMessageEvent":{"type":"text_delta","contentIndex":1,"delta":delta}});
        let out = projection.receive(&event).unwrap();
        frames.extend(out.frames);
        events.extend(out.events);
    }
    (frames, events, REBUILDS.with(std::cell::Cell::get) - before)
}

#[test]
fn listening_or_not_the_frames_are_the_same_bytes() {
    let (listening, events, _) = stream(true, 40);
    let (silent, quiet, _) = stream(false, 40);
    assert!(!listening.is_empty());
    assert_eq!(listening, silent);
    assert!(events.len() > quiet.len());
}

#[test]
fn a_delta_to_the_last_block_does_not_rebuild_the_message_text() {
    let (_, _, rebuilds) = stream(false, 200);
    // The first updates normalize whole; the appended ones extend the text they have.
    assert!(rebuilds <= 3, "{rebuilds} rebuilds for 200 deltas");
}

#[test]
fn the_extended_text_equals_the_rebuilt_text() {
    let mut projection = Projection::with_clock("s", "e0", || 0);
    projection.listen(true);
    let mut text = String::new();
    let mut last = Value::Null;
    for index in 0..30 {
        let delta = format!("é{index} ");
        text.push_str(&delta);
        let event = json!({"type":"message_update","message":{"role":"assistant","timestamp":7,
            "content":[{"type":"text","text":text}]},
            "assistantMessageEvent":{"type":"text_delta","contentIndex":0,"delta":delta}});
        for seen in projection.receive(&event).unwrap().events {
            if seen["type"] == "message.delta" {
                last = seen;
            }
        }
    }
    assert_eq!(last["text"], json!(text));
    assert_eq!(last["content"][0]["text"], json!(text));
}

fn tool_call_frames(slim: bool) -> usize {
    let mut projection = Projection::with_clock("s", "e0", || 0);
    projection.connect(None);
    let message = |args: &str| json!({"role":"assistant","timestamp":7,"content":[{"type":"toolCall","id":"c","name":"write","arguments":{"content":args}}]});
    projection
        .receive(&json!({"type":"message_start","message":message("")}))
        .unwrap();
    let mut frames = 0;
    let mut args = String::new();
    for _ in 0..40 {
        args.push_str(&"x".repeat(1000));
        let update = json!({"type":"toolcall_delta","contentIndex":0,"delta":"x".repeat(1000)});
        let event = if slim {
            json!({"type":"message_update","assistantMessageEvent":update})
        } else {
            json!({"type":"message_update","message":message(&args),"assistantMessageEvent":update})
        };
        frames += projection.receive(&event).unwrap().frames.len();
    }
    frames
}

#[test]
fn a_slim_tool_call_delta_counts_toward_the_calls_growth_and_shows_nothing() {
    // The message crossed whole for the first deltas, as it does for a host that follows the same policy.
    let mut projection = Projection::with_clock("s", "e0", || 0);
    projection.connect(None);
    let start = json!({"type":"message_start","message":{"role":"assistant","timestamp":7,"content":[{"type":"toolCall","id":"c","name":"write","arguments":{}}]}});
    projection.receive(&start).unwrap();
    let slim = json!({"type":"message_update","assistantMessageEvent":{"type":"toolcall_delta","contentIndex":0,"delta":"{\"a\""}});
    let out = projection.receive(&slim).unwrap();
    assert!(out.frames.is_empty() && out.events.is_empty());
    // The later whole update still follows: the slim one left the projection as it was.
    let whole = json!({"type":"message_update","message":{"role":"assistant","timestamp":7,"content":[{"type":"toolCall","id":"c","name":"write","arguments":{"a":1}}]},
        "assistantMessageEvent":{"type":"toolcall_end","contentIndex":0}});
    assert!(projection.receive(&whole).is_ok());
}

#[test]
fn a_tool_call_stream_shows_less_than_every_delta_and_a_slim_one_shows_nothing() {
    // A whole stream shows each delta up to 8 KiB, then every eighth of growth: far fewer than 40 frames.
    assert!(tool_call_frames(false) < 40);
    assert_eq!(tool_call_frames(true), 0);
}

#[test]
fn narration_channel_thinking_blocks_project_and_stream_as_text() {
    let mut projection = Projection::with_clock("s", "e0", || 0);
    projection.listen(true);
    projection.connect(None);

    // Base64 of "\x08\x04\x12\x18\x0a\x10\x08$\x18\x028\x01B\x08thinking\x12\x04abcd"
    let thinking_sig = "CAQSGCoQCCQYAjgBQgh0aGlua2luZxIEYWJjZA==";
    // Base64 of "\x08\x04\x12\x19\x0a\x11\x08$\x18\x028\x01B\x09narration\x12\x04efgh"
    let narration_sig = "CAQSGQoRCCQYAjgBQgluYXJyYXRpb24SBGVmZ2g=";

    let start = json!({
        "type": "message_start",
        "message": {
            "role": "assistant",
            "timestamp": 7,
            "content": [{ "type": "thinking", "thinking": "Internal plan", "thinkingSignature": thinking_sig }]
        }
    });
    projection.receive(&start).unwrap();

    // Open second thinking block (narration channel before signature arrives).
    let open_narration = json!({
        "type": "message_update",
        "message": {
            "role": "assistant",
            "timestamp": 7,
            "content": [
                { "type": "thinking", "thinking": "Internal plan", "thinkingSignature": thinking_sig },
                { "type": "thinking", "thinking": "" }
            ]
        },
        "assistantMessageEvent": { "type": "thinking_start", "contentIndex": 1 }
    });
    projection.receive(&open_narration).unwrap();

    let delta_event = json!({
        "type": "message_update",
        "message": {
            "role": "assistant",
            "timestamp": 7,
            "content": [
                { "type": "thinking", "thinking": "Internal plan", "thinkingSignature": thinking_sig },
                { "type": "thinking", "thinking": "User-facing answer." }
            ]
        },
        "assistantMessageEvent": { "type": "thinking_delta", "contentIndex": 1, "delta": "User-facing answer." }
    });
    let out = projection.receive(&delta_event).unwrap();
    let delta = out
        .events
        .iter()
        .find(|e| e["type"] == "message.delta")
        .unwrap();
    assert_eq!(delta["delta"], json!("User-facing answer."));
    assert_eq!(delta["content"][0]["type"], json!("thinking"));
    assert_eq!(delta["content"][1]["type"], json!("text"));
    assert_eq!(delta["content"][1]["text"], json!("User-facing answer."));

    let settled = json!({
        "type": "message_end",
        "message": {
            "role": "assistant",
            "timestamp": 7,
            "stopReason": "stop",
            "content": [
                { "type": "thinking", "thinking": "Internal plan", "thinkingSignature": thinking_sig },
                { "type": "thinking", "thinking": "User-facing answer.", "thinkingSignature": narration_sig }
            ]
        }
    });
    let end_out = projection.receive(&settled).unwrap();
    let completed = end_out
        .events
        .iter()
        .find(|e| e["type"] == "message.completed")
        .unwrap();
    assert_eq!(
        completed["message"]["content"][0]["type"],
        json!("thinking")
    );
    assert_eq!(completed["message"]["content"][1]["type"], json!("text"));
    assert_eq!(
        completed["message"]["content"][1]["text"],
        json!("User-facing answer.")
    );
}
