//! The id a transcript gives a message it has not seen: `ApplicationTranscript.normalize`.

use octocode_core_session::js_json::to_js_json;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

/// The first 24 hex digits of the SHA-256 of `[role, timestamp, toolCallId, ordinal]` as JSON, where `ordinal` counts
/// the messages the transcript named before this one. A missing field is `null`, as `JSON.stringify` writes `undefined`
/// in an array.
#[must_use]
pub fn message_id(source: &Value, ordinal: u64) -> String {
    let field = |key: &str| source.get(key).cloned().unwrap_or(Value::Null);
    let identity = json!([
        field("role"),
        field("timestamp"),
        field("toolCallId"),
        ordinal
    ]);
    let digest = Sha256::digest(to_js_json(&identity).as_bytes());
    let mut id = hex::encode(digest);
    id.truncate(24);
    id
}
