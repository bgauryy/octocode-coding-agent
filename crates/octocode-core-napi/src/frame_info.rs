//! What the host needs to know of an encoded application frame without parsing it: its kind and cursor, and for a
//! plain text append the pieces a window of deltas is joined from (`service/delta-window.ts`).

use napi_derive::napi;
use serde::Deserialize;
use serde::de::IgnoredAny;
use std::borrow::Cow;

/// One frame a projection step made.
#[napi(object)]
pub struct ProjectionFrame {
    /// The encoded frame, as it is written to a view.
    pub line: String,
    /// `snapshot`, `resumed`, `resync`, `event`, or `delta`: a `message.delta` a later one may join. It names the
    /// message; with `block` and `delta` it only appends to one block, without them it carries the whole text.
    pub kind: String,
    /// The frame's cursor sequence; 0 when the line could not be read (the host then parses the line itself).
    pub sequence: f64,
    pub message_id: Option<String>,
    pub block: Option<u32>,
    pub delta: Option<String>,
    /// An append whose block also carries the asset of the whole text (`block.full`): the last of a run names it.
    pub has_full: bool,
}

#[derive(Deserialize)]
struct Cursor {
    sequence: u64,
}

#[derive(Deserialize)]
struct Block {
    index: u32,
    full: Option<IgnoredAny>,
}

#[derive(Deserialize)]
struct Event<'a> {
    #[serde(borrow, rename = "type")]
    kind: Cow<'a, str>,
    #[serde(borrow, rename = "messageId")]
    message_id: Option<Cow<'a, str>>,
    #[serde(borrow)]
    delta: Option<Cow<'a, str>>,
    block: Option<Block>,
    text: Option<IgnoredAny>,
    content: Option<IgnoredAny>,
    full: Option<IgnoredAny>,
}

#[derive(Deserialize)]
struct Probe<'a> {
    #[serde(borrow, rename = "type")]
    kind: Cow<'a, str>,
    cursor: Cursor,
    #[serde(rename = "fromSequence")]
    from_sequence: Option<u64>,
    #[serde(borrow)]
    event: Option<Event<'a>>,
}

/// The frame with its meta. A line that does not read is passed on as a plain `event` for the host to parse and refuse.
#[must_use]
pub fn frame_info(line: String) -> ProjectionFrame {
    let plain = |line: String, kind: &str, sequence: u64| ProjectionFrame {
        line,
        kind: kind.to_owned(),
        #[allow(clippy::cast_precision_loss)]
        sequence: sequence as f64,
        message_id: None,
        block: None,
        delta: None,
        has_full: false,
    };
    let Ok(probe) = serde_json::from_str::<Probe>(&line) else {
        return plain(line, "event", 0);
    };
    let sequence = probe.cursor.sequence;
    let delta = match (&probe.event, probe.from_sequence) {
        (Some(event), None) if event.kind == "message.delta" => {
            let appends = event.text.is_none() && event.content.is_none() && event.full.is_none();
            match (&event.block, &event.message_id, &event.delta) {
                (Some(block), Some(id), Some(delta)) if appends => Some((
                    id.clone().into_owned(),
                    Some((
                        block.index,
                        delta.clone().into_owned(),
                        block.full.is_some(),
                    )),
                )),
                // No block: the frame carries the message's whole text, so a later one replaces it.
                (None, Some(id), _) => Some((id.clone().into_owned(), None)),
                _ => None,
            }
        }
        _ => None,
    };
    let kind = probe.kind.clone().into_owned();
    match delta {
        Some((message_id, append)) => {
            let mut frame = plain(line, "delta", sequence);
            frame.message_id = Some(message_id);
            if let Some((block, delta, has_full)) = append {
                frame.block = Some(block);
                frame.delta = Some(delta);
                frame.has_full = has_full;
            }
            frame
        }
        None => plain(line, &kind, sequence),
    }
}

#[cfg(test)]
mod tests {
    use super::frame_info;

    fn delta_line(extra: &str) -> String {
        format!(
            r#"{{"protocolVersion":1,"cursor":{{"sessionId":"s","epoch":"e","sequence":7}},"at":1,"type":"event","event":{{"type":"message.delta","messageId":"m","delta":"a\"b","block":{{"index":2,"length":4{extra}}}}}}}"#
        )
    }

    #[test]
    fn a_plain_append_carries_its_pieces() {
        let frame = frame_info(delta_line(""));
        assert_eq!(frame.kind, "delta");
        assert_eq!(frame.sequence, 7.0);
        assert_eq!(frame.message_id.as_deref(), Some("m"));
        assert_eq!(frame.block, Some(2));
        assert_eq!(frame.delta.as_deref(), Some("a\"b"));
    }

    #[test]
    fn an_append_that_names_the_whole_text_asset_says_so() {
        let frame = frame_info(delta_line(r#","full":{"id":"x"}"#));
        assert_eq!(frame.kind, "delta");
        assert!(frame.has_full);
        assert_eq!(frame.delta.as_deref(), Some("a\"b"));
    }

    #[test]
    fn other_frames_keep_their_kind_and_an_unreadable_line_is_left_to_the_host() {
        let resync = r#"{"protocolVersion":1,"cursor":{"sessionId":"s","epoch":"e","sequence":3},"at":1,"type":"resync","reason":"overflow"}"#;
        let frame = frame_info(resync.to_owned());
        assert_eq!((frame.kind.as_str(), frame.sequence), ("resync", 3.0));
        assert_eq!(frame_info("not json".to_owned()).kind, "event");
    }
}
