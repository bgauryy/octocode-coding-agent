//! Appending a delta to a streaming message costs the delta, not the message.

use std::time::Instant;

use serde_json::json;

use super::*;
use crate::protocol::Asset;

fn streaming_message(thinking_chars: usize) -> Message {
    let thought = "t".repeat(thinking_chars);
    serde_json::from_value(json!({
        "id": "m", "role": "assistant", "complete": false, "order": 0,
        "text": format!("{thought}\n"),
        "content": [
            { "id": "think", "type": "thinking", "text": thought },
            { "id": "body", "type": "text", "text": "" }
        ]
    }))
    .expect("message")
}

fn full() -> Asset {
    Asset {
        id: "full".to_string(),
        mime_type: "text/plain".to_string(),
        size: 0,
        revision: None,
        name: None,
    }
}

fn block_text(message: &Message, index: usize) -> &str {
    match &message.content.as_ref().expect("content")[index] {
        ContentBlock::Text(block) => &block.text,
        ContentBlock::Thinking(block) => &block.text,
        other => panic!("unexpected block {other:?}"),
    }
}

/// Streams `count` deltas into the text block, as the host sends them, and returns the time it took.
fn stream(message: &mut Message, count: usize) -> f64 {
    let started = Instant::now();
    for step in 0..count {
        let delta = if step % 7 == 0 { "é🦀" } else { "ab" };
        let length = js_length(block_text(message, 1));
        let append = BlockAppend {
            index: 1,
            length,
            full: Some(full()),
        };
        append_block(message, &append, delta).expect("delta extends its block");
    }
    started.elapsed().as_secs_f64()
}

#[test]
fn twenty_thousand_deltas_cost_a_delta_each() {
    let mut small = streaming_message(10);
    let mut large = streaming_message(3_000);
    // Warm both past the preview cut, where the block stays a bounded head and tail.
    stream(&mut small, 3_000);
    stream(&mut large, 3_000);

    let few = stream(&mut small, 2_000);
    let many = stream(&mut large, 20_000);
    // Ten times the deltas, on a message with 300 times the text: linear work is about 10x; per-delta work that grew
    // with the message or the stream would be far past 40x.
    assert!(
        many < few * 40.0 + 0.05,
        "20k deltas {many:.4}s against 2k deltas {few:.4}s"
    );

    for message in [&small, &large] {
        assert_eq!(
            message.text,
            message_text(message.content.as_ref().unwrap())
        );
        assert!(js_length(block_text(message, 1)) <= PREVIEW_UNITS);
    }
}

#[test]
fn a_rejected_delta_leaves_the_message_untouched() {
    let mut message = streaming_message(10);
    let before = message.clone();
    let wrong_length = BlockAppend {
        index: 1,
        length: 5,
        full: None,
    };
    assert!(append_block(&mut message, &wrong_length, "x").is_none());
    let redacted_index = BlockAppend {
        index: 9,
        length: 0,
        full: None,
    };
    assert!(append_block(&mut message, &redacted_index, "x").is_none());
    assert_eq!(message, before);
}

#[test]
fn an_appended_message_text_equals_the_joined_blocks() {
    let mut message = streaming_message(10);
    for step in 0..50 {
        let length = js_length(block_text(&message, 1));
        let append = BlockAppend {
            index: 1,
            length,
            full: None,
        };
        append_block(&mut message, &append, &format!("line {step}\n")).expect("append");
        assert_eq!(
            message.text,
            message_text(message.content.as_ref().unwrap())
        );
    }
}
