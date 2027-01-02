//! NDJSON line codec. A line that fails to decode is returned as a `DecodeError` naming the frame (and event) type,
//! so the caller can show a notice and request a resync instead of dropping it.

use std::fmt;

use serde_json::Value;

use super::client::ClientFrame;
use super::host::HostFrame;

/// A host line that could not be decoded.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecodeError {
    /// `type` of the frame (and `event.type` for an event, as `event:message.delta`) when the line was JSON.
    pub frame_type: Option<String>,
    pub message: String,
}

impl fmt::Display for DecodeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match &self.frame_type {
            Some(kind) => write!(f, "could not decode `{kind}` frame: {}", self.message),
            None => write!(f, "could not decode frame: {}", self.message),
        }
    }
}

impl std::error::Error for DecodeError {}

/// The frame type a JSON value names, with the event type for events.
fn frame_type_of(value: &Value) -> Option<String> {
    let kind = value.get("type")?.as_str()?;
    if kind == "event"
        && let Some(event) = value
            .get("event")
            .and_then(|event| event.get("type"))
            .and_then(Value::as_str)
    {
        return Some(format!("event:{event}"));
    }
    Some(kind.to_string())
}

/// Decodes one host line. Unknown frame and variant types decode to their `Unknown` variants; only malformed JSON
/// or a malformed known frame is an error.
pub fn decode_host_line(line: &str) -> Result<HostFrame, DecodeError> {
    let trimmed = line.trim();
    serde_json::from_str::<HostFrame>(trimmed).map_err(|error| {
        let frame_type = serde_json::from_str::<Value>(trimmed)
            .ok()
            .as_ref()
            .and_then(frame_type_of);
        DecodeError {
            frame_type,
            message: error.to_string(),
        }
    })
}

/// Encodes one client frame as a line (with the trailing newline).
pub fn encode_client_frame(frame: &ClientFrame) -> Result<String, serde_json::Error> {
    let mut line = serde_json::to_string(frame)?;
    line.push('\n');
    Ok(line)
}
