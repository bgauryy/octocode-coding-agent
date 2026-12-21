//! Session file writing exposed to Node: the line codec (what a session line holds), appends with deferred syncs, and
//! what a failed append left behind. The TypeScript session manager keeps the session's state and calls these.

use napi_derive::napi;
use octocode_core_session::append::{self, OwnTail, SyncMode};
use octocode_core_session::codec::{
    MAX_JSON_DEPTH, SessionCodec, clamp_json_depth, drop_deep_value_safely, json_exceeds_depth,
    parse_json,
};
use octocode_core_session::js_json::to_js_json;
use octocode_core_session::redact::{redact_all_strings, redact_entry, set_secret_values};
use serde_json::Value;
use std::path::Path;

fn err(message: impl Into<String>) -> napi::Error {
    napi::Error::from_reason(message.into())
}

/// The codec of one session file: encodes entries as the file stores them, against what it already holds.
#[napi]
pub struct NapiSessionCodec {
    inner: SessionCodec,
    last: Option<Value>,
}

#[napi]
impl NapiSessionCodec {
    #[napi(constructor)]
    #[must_use]
    pub fn new() -> Self {
        Self {
            inner: SessionCodec::new(),
            last: None,
        }
    }

    /// The line that stores the entry (JSON text), without its newline. Nothing is remembered until `observe`.
    #[napi]
    pub fn line(&mut self, entry: String) -> napi::Result<String> {
        let over_max = json_exceeds_depth(&entry, MAX_JSON_DEPTH);
        let record = parse_json(&entry).ok_or_else(|| err("session entry is not valid JSON"))?;
        let line_res = self.inner.line(&record);
        let kept = if over_max {
            let clamped = clamp_json_depth(&record, MAX_JSON_DEPTH);
            drop_deep_value_safely(record);
            clamped
        } else {
            record
        };
        let line = match line_res {
            Ok(line) => line,
            Err(error) => {
                drop_deep_value_safely(kept);
                return Err(err(error));
            }
        };
        if let Some(previous) = self.last.replace(kept) {
            drop_deep_value_safely(previous);
        }
        Ok(line)
    }

    /// Remembers the entry the last `line` call encoded, now that its line is written. False when there is none.
    #[napi]
    pub fn observe_last(&mut self) -> bool {
        match self.last.take() {
            Some(record) => {
                self.inner.observe(&record);
                drop_deep_value_safely(record);
                true
            }
            None => false,
        }
    }

    /// Remembers a whole entry (JSON text) the file holds, so later lines can refer to it.
    #[napi]
    pub fn observe(&mut self, entry: String) -> napi::Result<()> {
        let over_max = json_exceeds_depth(&entry, MAX_JSON_DEPTH);
        let record = parse_json(&entry).ok_or_else(|| err("session entry is not valid JSON"))?;
        if over_max {
            let clamped = clamp_json_depth(&record, MAX_JSON_DEPTH);
            drop_deep_value_safely(record);
            self.inner.observe(&clamped);
            drop_deep_value_safely(clamped);
        } else {
            self.inner.observe(&record);
            drop_deep_value_safely(record);
        }
        Ok(())
    }
}

impl Default for NapiSessionCodec {
    fn default() -> Self {
        Self::new()
    }
}

/// Replaces the credential values session lines are redacted of (everything else is by pattern).
#[napi]
pub fn set_session_secret_values(values: Vec<String>) {
    set_secret_values(values);
}

/// The entry (JSON text) with credentials removed, as session lines are redacted: for a reader that shows an entry
/// from memory (an export) with the same rules the file writer applies.
#[napi]
pub fn redact_session_entry(entry: String) -> napi::Result<String> {
    let record = parse_json(&entry).ok_or_else(|| err("session entry is not valid JSON"))?;
    let redacted = redact_entry(&record);
    drop_deep_value_safely(record);
    let out = to_js_json(&redacted);
    drop_deep_value_safely(redacted);
    Ok(out)
}

/// The JSON text with credentials removed from every string it holds, nothing exempt: for evidence shown to a client
/// (a snapshot, an event), where `redact_session_entry` keeps traces, signatures and images as written.
#[napi]
pub fn redact_json_value(json: String) -> napi::Result<String> {
    let value = parse_json(&json).ok_or_else(|| err("value is not valid JSON"))?;
    let redacted = redact_all_strings(&value);
    drop_deep_value_safely(value);
    let out = to_js_json(&redacted);
    drop_deep_value_safely(redacted);
    Ok(out)
}

/// `redact_json_value` for a value that crosses as an object, not as text: the same rules, no JSON text between.
#[napi]
pub fn redact_value(value: Value) -> napi::Result<Value> {
    let out = redact_all_strings(&value);
    drop_deep_value_safely(value);
    Ok(out)
}

/// `redact_session_entry` for an entry that crosses as an object, not as text.
#[napi]
pub fn redact_entry_value(entry: Value) -> napi::Result<Value> {
    let out = redact_entry(&entry);
    drop_deep_value_safely(entry);
    Ok(out)
}

/// The outcome of an append: `ok`, else the message, error code and the file's size afterwards.
#[napi(object)]
pub struct AppendResultJs {
    pub ok: bool,
    pub error: Option<String>,
    pub code: Option<String>,
    pub after: Option<i64>,
}

fn outcome(result: std::result::Result<(), append::AppendFailure>) -> AppendResultJs {
    match result {
        Ok(()) => AppendResultJs {
            ok: true,
            error: None,
            code: None,
            after: None,
        },
        Err(failure) => AppendResultJs {
            ok: false,
            error: Some(failure.message),
            code: Some(failure.code),
            after: failure.after.and_then(|size| i64::try_from(size).ok()),
        },
    }
}

/// Creates a session file that must not exist yet with `text` as its content, owner-readable only, and syncs it.
#[napi]
#[must_use]
pub fn create_session_file(path: String, text: String) -> AppendResultJs {
    outcome(append::create_new(Path::new(&path), &text))
}

/// Appends `text` to a session file. `mode`: `deferred` (synced once appends pause), `flush` or `plain`.
#[napi]
pub fn append_session_text(
    path: String,
    text: String,
    mode: String,
) -> napi::Result<AppendResultJs> {
    let mode = match mode.as_str() {
        "deferred" => SyncMode::Deferred,
        "flush" => SyncMode::Flush,
        "plain" => SyncMode::Plain,
        other => return Err(err(format!("unknown append mode {other}"))),
    };
    Ok(outcome(append::append(Path::new(&path), &text, mode)))
}

/// What `[from, after)` of a session file holds after a failed append of `line`: `foreign`, `fragment`, `landed` or
/// `unterminated` (the whole line landed, its newline did not).
#[napi]
pub fn own_session_tail(path: String, from: i64, after: i64, line: String) -> napi::Result<String> {
    let from = u64::try_from(from).map_err(|_| err("from must be non-negative"))?;
    let after = u64::try_from(after).map_err(|_| err("after must be non-negative"))?;
    let tail = append::own_tail(Path::new(&path), from, after, &line)
        .map_err(|error| err(error.to_string()))?;
    Ok(match tail {
        OwnTail::Foreign => "foreign",
        OwnTail::Fragment => "fragment",
        OwnTail::Landed => "landed",
        OwnTail::Unterminated => "unterminated",
    }
    .to_owned())
}

/// Asks for a session file to be synced once appends to it pause.
#[napi]
pub fn schedule_session_sync(path: String) {
    append::schedule_sync(Path::new(&path));
}

/// Whether the last deferred sync of a session file failed.
#[napi]
#[must_use]
pub fn session_sync_failed(path: String) -> bool {
    append::sync_failed(Path::new(&path))
}

/// A synchronous flush of a session file succeeded.
#[napi]
pub fn session_sync_recovered(path: String) {
    append::sync_recovered(Path::new(&path));
}

/// Syncs every session file with appends not yet synced, on the calling thread (the process is exiting).
#[napi]
pub fn sync_pending_sessions() {
    append::sync_pending();
}

#[cfg(test)]
mod tests {
    use super::NapiSessionCodec;
    use octocode_core_session::codec::{MAX_JSON_DEPTH, json_exceeds_depth};

    fn nested_json(depth: usize) -> String {
        let mut s = String::with_capacity(depth * 6 + 8);
        for _ in 0..depth {
            s.push_str(r#"{"n":"#);
        }
        s.push('1');
        for _ in 0..depth {
            s.push('}');
        }
        s
    }

    #[test]
    fn observe_last_retains_entries_across_deep_65_to_256_and_clamped_depths() {
        for depth in [100_usize, 250, 320] {
            let mut codec = NapiSessionCodec::new();
            let big_prompt = "System instructions for session snapshot deduplication. ".repeat(20);
            let nested = nested_json(depth);
            let first = format!(
                r#"{{"type":"message","id":"s1","parentId":null,"timestamp":"2026-12-01T00:00:00.000Z","extra":{nested},"message":{{"role":"system","content":"{big_prompt}"}}}}"#
            );
            let second = format!(
                r#"{{"type":"message","id":"s2","parentId":"s1","timestamp":"2026-12-01T00:00:01.000Z","message":{{"role":"system","content":"{big_prompt}"}}}}"#
            );
            let Ok(first_line) = codec.line(first) else {
                assert_eq!(depth, 0, "first line failed");
                return;
            };
            assert!(!json_exceeds_depth(&first_line, MAX_JSON_DEPTH));
            assert!(
                codec.observe_last(),
                "observe_last dropped entry at depth {depth}"
            );
            assert!(!codec.observe_last(), "observe_last must consume self.last");

            let Ok(second_line) = codec.line(second) else {
                assert_eq!(depth, 0, "second line failed");
                return;
            };
            assert!(
                second_line.contains("\"$ref\""),
                "snapshot was not remembered after observe_last at depth {depth}: {second_line}"
            );
        }
    }
}
