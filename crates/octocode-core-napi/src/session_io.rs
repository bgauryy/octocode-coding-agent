//! Session file writing exposed to Node: the line codec (what a session line holds), appends with deferred syncs, and
//! what a failed append left behind. The TypeScript session manager keeps the session's state and calls these.

use napi_derive::napi;
use octocode_core_session::append::{self, OwnTail, SyncMode};
use octocode_core_session::codec::{SessionCodec, json_exceeds_depth, parse_json};
use octocode_core_session::js_json::to_js_json;
use octocode_core_session::redact::{redact_all_strings, redact_entry, set_secret_values};
use serde_json::Value;
use std::path::Path;

fn err(message: impl Into<String>) -> napi::Error {
    napi::Error::from_reason(message.into())
}

/// Nesting at which an entry is handled on a thread with a stack of its own: parsing, encoding and dropping a value
/// recurse, and an entry may nest as deep as a tool's output did.
const DEEP_ENTRY: usize = 64;
const DEEP_STACK_BYTES: usize = 512 * 1024 * 1024;

fn on_deep_stack<T: Send>(
    deep: bool,
    work: impl FnOnce() -> Result<T, String> + Send,
) -> Result<T, String> {
    if !deep {
        return work();
    }
    std::thread::scope(|scope| {
        let handle = std::thread::Builder::new()
            .stack_size(DEEP_STACK_BYTES)
            .spawn_scoped(scope, work)
            .map_err(|error| format!("cannot start the deep entry thread: {error}"))?;
        handle
            .join()
            .map_err(|_| "the deep entry thread panicked".to_owned())?
    })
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
        let deep = json_exceeds_depth(&entry, DEEP_ENTRY);
        let codec = &self.inner;
        let (line, kept) = on_deep_stack(deep, || {
            let record =
                parse_json(&entry).ok_or_else(|| "session entry is not valid JSON".to_owned())?;
            let line = codec.line(&record)?;
            Ok::<_, String>((line, (!deep).then_some(record)))
        })
        .map_err(err)?;
        self.last = kept;
        Ok(line)
    }

    /// Remembers the entry the last `line` call encoded, now that its line is written. False when there is none.
    #[napi]
    pub fn observe_last(&mut self) -> bool {
        match self.last.take() {
            Some(record) => {
                self.inner.observe(&record);
                true
            }
            None => false,
        }
    }

    /// Remembers a whole entry (JSON text) the file holds, so later lines can refer to it.
    #[napi]
    pub fn observe(&mut self, entry: String) -> napi::Result<()> {
        let deep = json_exceeds_depth(&entry, DEEP_ENTRY);
        let codec = &mut self.inner;
        on_deep_stack(deep, || {
            let record =
                parse_json(&entry).ok_or_else(|| "session entry is not valid JSON".to_owned())?;
            codec.observe(&record);
            Ok::<(), String>(())
        })
        .map_err(err)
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
    let deep = json_exceeds_depth(&entry, DEEP_ENTRY);
    on_deep_stack(deep, || {
        let record =
            parse_json(&entry).ok_or_else(|| "session entry is not valid JSON".to_owned())?;
        serde_json::to_string(&redact_entry(&record)).map_err(|error| error.to_string())
    })
    .map_err(err)
}

/// The JSON text with credentials removed from every string it holds, nothing exempt: for evidence shown to a client
/// (a snapshot, an event), where `redact_session_entry` keeps traces, signatures and images as written.
#[napi]
pub fn redact_json_value(json: String) -> napi::Result<String> {
    let deep = json_exceeds_depth(&json, DEEP_ENTRY);
    on_deep_stack(deep, || {
        let value = parse_json(&json).ok_or_else(|| "value is not valid JSON".to_owned())?;
        Ok(to_js_json(&redact_all_strings(&value)))
    })
    .map_err(err)
}

/// Whether `value` nests deeper than `limit` levels, found without recursion.
fn value_exceeds_depth(value: &Value, limit: usize) -> bool {
    let mut level = vec![value];
    for _ in 0..limit {
        let next: Vec<&Value> = level
            .iter()
            .flat_map(|value| match value {
                Value::Array(items) => items.iter().collect::<Vec<_>>(),
                Value::Object(map) => map.values().collect(),
                _ => Vec::new(),
            })
            .collect();
        if next.is_empty() {
            return false;
        }
        level = next;
    }
    true
}

/// `redact_json_value` for a value that crosses as an object, not as text: the same rules, no JSON text between.
#[napi]
pub fn redact_value(value: Value) -> napi::Result<Value> {
    let deep = value_exceeds_depth(&value, DEEP_ENTRY);
    on_deep_stack(deep, move || Ok(redact_all_strings(&value))).map_err(err)
}

/// `redact_session_entry` for an entry that crosses as an object, not as text.
#[napi]
pub fn redact_entry_value(entry: Value) -> napi::Result<Value> {
    let deep = value_exceeds_depth(&entry, DEEP_ENTRY);
    on_deep_stack(deep, move || Ok(redact_entry(&entry))).map_err(err)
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
