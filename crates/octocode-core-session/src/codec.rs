//! The session line codec: how an entry is stored in a session file. In memory an entry is whole; on disk it leaves out
//! what an earlier line of the same file already holds (request-trace deltas, `{ "$ref": <hash32> }` snapshots of system
//! messages, bash output references), has credentials removed, and nests at most `MAX_JSON_DEPTH` levels. One codec
//! follows one file in order: `line` an entry, write it, then `observe` it. Lines are byte-identical to what the
//! TypeScript codec wrote before the writer moved here.

use hex::encode as hex_encode;
use serde::Deserialize;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

use crate::bash_result::store_bash_result;
use crate::js_json::{to_js_json, utf16_len};
use crate::redact::redact_entry;
use crate::trace_index::{TraceIndex, is_trace_delta};

/// Maximum JSON object/array nesting depth (`MAX_JSON_DEPTH` in `json-line.ts`).
pub const MAX_JSON_DEPTH: usize = 256;

const MIN_SNAPSHOT_CHARS: usize = 512;

fn hash32(json_text: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(json_text.as_bytes());
    let full = hex_encode(hasher.finalize());
    full.chars().take(32).collect()
}

fn snapshot_ref_hash(value: &Value) -> Option<&str> {
    let obj = value.as_object()?;
    if obj.len() != 1 {
        return None;
    }
    obj.get("$ref")?.as_str()
}

/// Fast byte-level scan checking whether `line` nests objects/arrays deeper than `max_depth`,
/// skipping string literals whole (`deeperThan` in `json-line.ts`).
#[must_use]
pub fn json_exceeds_depth(line: &str, max_depth: usize) -> bool {
    let bytes = line.as_bytes();
    if bytes.len() <= max_depth.saturating_mul(2) {
        return false;
    }
    let mut depth = 0_usize;
    let mut in_string = false;
    let mut escaped = false;
    for &b in bytes {
        if in_string {
            if escaped {
                escaped = false;
            } else if b == b'\\' {
                escaped = true;
            } else if b == b'"' {
                in_string = false;
            }
            continue;
        }
        match b {
            b'"' => in_string = true,
            b'{' | b'[' => {
                depth = depth.saturating_add(1);
                if depth > max_depth {
                    return true;
                }
            }
            b'}' | b']' => {
                depth = depth.saturating_sub(1);
            }
            _ => {}
        }
    }
    false
}

fn serialize_value_iterative(root: &Value) -> String {
    to_js_json(root)
}

/// Clamp `value` to at most `max_depth` object/array levels (`strictValue` in `json-line.ts`).
/// Any container deeper than `max_depth` is stored as its serialized JSON string without recursing.
#[must_use]
pub fn clamp_json_depth(value: &Value, max_depth: usize) -> Value {
    fn clamp_at(val: &Value, depth: usize, max_depth: usize) -> Value {
        match val {
            Value::Null | Value::Bool(_) | Value::Number(_) | Value::String(_) => val.clone(),
            Value::Array(items) => {
                if depth > max_depth {
                    return Value::String(serialize_value_iterative(val));
                }
                Value::Array(
                    items
                        .iter()
                        .map(|item| clamp_at(item, depth.saturating_add(1), max_depth))
                        .collect(),
                )
            }
            Value::Object(map) => {
                if depth > max_depth {
                    return Value::String(serialize_value_iterative(val));
                }
                let mut out = Map::with_capacity(map.len());
                for (k, v) in map {
                    out.insert(k.clone(), clamp_at(v, depth.saturating_add(1), max_depth));
                }
                Value::Object(out)
            }
        }
    }
    clamp_at(value, 1, max_depth)
}

/// Drop an arbitrarily deep `Value` iteratively so Rust's recursive `Drop` never overflows the stack.
pub fn drop_deep_value_safely(mut root: Value) {
    let mut stack = vec![std::mem::replace(&mut root, Value::Null)];
    while let Some(node) = stack.pop() {
        match node {
            Value::Array(mut items) => {
                stack.append(&mut items);
            }
            Value::Object(mut map) => {
                let keys: Vec<String> = map.keys().cloned().collect();
                for k in keys {
                    if let Some(child) = map.remove(&k) {
                        stack.push(child);
                    }
                }
            }
            _ => {}
        }
    }
}

/// `raw` (the JSON text of a value) as a line stores it: the same text unless it nests too deep, then its value cut to
/// `MAX_JSON_DEPTH` levels.
fn strict_text(raw: &str) -> String {
    if !json_exceeds_depth(raw, MAX_JSON_DEPTH) {
        return raw.to_owned();
    }
    match parse_json(raw) {
        Some(value) => to_js_json(&clamp_json_depth(&value, MAX_JSON_DEPTH)),
        None => raw.to_owned(),
    }
}

fn hex4(bytes: &[u8]) -> Option<u32> {
    let digits = std::str::from_utf8(bytes.get(..4)?).ok()?;
    u32::from_str_radix(digits, 16).ok()
}

/// `text` with each lone-surrogate `\uXXXX` escape (which `JSON.stringify` writes for binary or cut text) replaced by
/// U+FFFD, as the stored line has it. Surrogate pairs and escaped backslashes are left alone.
fn well_formed_escapes(text: &str) -> std::borrow::Cow<'_, str> {
    if !text.contains("\\ud") && !text.contains("\\uD") {
        return std::borrow::Cow::Borrowed(text);
    }
    let bytes = text.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut at = 0;
    while at < bytes.len() {
        if bytes[at] != b'\\' {
            out.push(bytes[at]);
            at += 1;
            continue;
        }
        if bytes.get(at + 1) == Some(&b'u')
            && let Some(unit) = hex4(&bytes[at + 2..])
            && (0xd800..=0xdfff).contains(&unit)
        {
            let pair = unit < 0xdc00
                && bytes.get(at + 6) == Some(&b'\\')
                && bytes.get(at + 7) == Some(&b'u')
                && hex4(&bytes[at + 8..]).is_some_and(|low| (0xdc00..=0xdfff).contains(&low));
            if pair {
                out.extend_from_slice(&bytes[at..at + 12]);
                at += 12;
            } else {
                out.extend_from_slice("\u{fffd}".as_bytes());
                at += 6;
            }
            continue;
        }
        out.extend_from_slice(&bytes[at..(at + 2).min(bytes.len())]);
        at += 2;
    }
    std::borrow::Cow::Owned(String::from_utf8_lossy(&out).into_owned())
}

/// Parses JSON of any nesting depth; None when it is not JSON. Lone surrogate escapes become U+FFFD.
#[must_use]
pub fn parse_json(text: &str) -> Option<Value> {
    let text = well_formed_escapes(text);
    let mut deserializer = serde_json::Deserializer::from_str(&text);
    deserializer.disable_recursion_limit();
    let value = Value::deserialize(&mut deserializer).ok()?;
    deserializer.end().ok()?;
    Some(value)
}

fn is_ref(value: &Value) -> bool {
    snapshot_ref_hash(value).is_some()
}

/// Calls `part` on each storable part of a system message (prompt text, each section, each added tool).
fn map_system_message(message: &Value, part: &mut dyn FnMut(&Value) -> Value) -> Value {
    let Some(record) = message.as_object() else {
        return message.clone();
    };
    let mut copy = record.clone();
    if let Some(content) = record.get("content") {
        copy.insert("content".to_owned(), part(content));
    }
    if let Some(sections) = record.get("sections").and_then(Value::as_object) {
        let mapped: Map<String, Value> = sections
            .iter()
            .map(|(name, value)| (name.clone(), part(value)))
            .collect();
        copy.insert("sections".to_owned(), Value::Object(mapped));
    }
    if let Some(tools) = record.get("toolsAdded").and_then(Value::as_array) {
        copy.insert(
            "toolsAdded".to_owned(),
            Value::Array(tools.iter().map(&mut *part).collect()),
        );
    }
    Value::Object(copy)
}

fn is_system_message_entry(entry: &Value) -> bool {
    entry.get("type").and_then(Value::as_str) == Some("message")
        && entry
            .get("message")
            .and_then(|message| message.get("role"))
            .and_then(Value::as_str)
            == Some("system")
}

fn holds_snapshots(entry: &Value) -> bool {
    if entry.get("type").and_then(Value::as_str) == Some("compaction") {
        return entry.get("systemMessage").is_some() || entry.get("systemBase").is_some();
    }
    is_system_message_entry(entry)
}

/// The system messages an entry stores: a system message entry, or a compaction's folded and base states.
fn map_entry_snapshots(entry: &Value, part: &mut dyn FnMut(&Value) -> Value) -> Value {
    let Some(record) = entry.as_object() else {
        return entry.clone();
    };
    if is_system_message_entry(entry) {
        let mut copy = record.clone();
        if let Some(message) = record.get("message") {
            copy.insert("message".to_owned(), map_system_message(message, part));
        }
        return Value::Object(copy);
    }
    if record.get("type").and_then(Value::as_str) == Some("compaction") {
        let mut copy = record.clone();
        for key in ["systemMessage", "systemBase"] {
            if let Some(message) = record.get(key) {
                copy.insert(key.to_owned(), map_system_message(message, part));
            }
        }
        return Value::Object(copy);
    }
    entry.clone()
}

fn message_of(entry: &Value) -> Option<&Map<String, Value>> {
    if entry.get("type").and_then(Value::as_str) != Some("message") {
        return None;
    }
    entry.get("message")?.as_object()
}

/// Per-file codec: the traces and system-message parts the file already holds.
#[derive(Clone, Debug, Default)]
pub struct SessionCodec {
    /// The distinct snapshot parts the file holds, by hash, as the JSON written for them.
    parts: HashMap<String, String>,
    traces: TraceIndex,
}

impl SessionCodec {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Holds a part written in full. A file written before the strict form refers to it by the hash of the raw JSON.
    fn remember(&mut self, value: &Value) {
        let raw = to_js_json(value);
        if utf16_len(&raw) < MIN_SNAPSHOT_CHARS {
            return;
        }
        let json = strict_text(&raw);
        self.parts.insert(hash32(&json), json.clone());
        if raw != json {
            self.parts.insert(hash32(&raw), json);
        }
    }

    /// The stored form of a system message entry: each part this file already holds becomes a reference to it.
    fn encode_snapshots(&self, entry: &Value) -> Value {
        if !holds_snapshots(entry) {
            return entry.clone();
        }
        // The same part twice in one entry (a compaction's base and folded state) is written once, at its first place.
        let mut added: HashMap<String, String> = HashMap::new();
        map_entry_snapshots(entry, &mut |value| {
            if is_ref(value) {
                return value.clone();
            }
            let raw = to_js_json(value);
            if utf16_len(&raw) < MIN_SNAPSHOT_CHARS {
                return value.clone();
            }
            let json = strict_text(&raw);
            let hash = hash32(&json);
            if self.parts.get(&hash) == Some(&json) || added.get(&hash) == Some(&json) {
                return json!({ "$ref": hash });
            }
            added.insert(hash, json);
            value.clone()
        })
    }

    /// The stored form of `entry` against the lines observed so far. Nothing is remembered until `observe`.
    #[must_use]
    pub fn encode(&self, entry: &Value) -> Value {
        let mut stored = redact_entry(entry);
        if let Some(message) = message_of(&stored) {
            let role = message.get("role").and_then(Value::as_str);
            let replaced = match role {
                Some("assistant") if message.get("requestTrace").is_some_and(Value::is_object) => {
                    message
                        .get("requestTrace")
                        .and_then(|trace| self.traces.encode(trace))
                        .map(|delta| {
                            let mut next = message.clone();
                            next.insert("requestTrace".to_owned(), delta);
                            next
                        })
                }
                Some("toolResult")
                    if message.get("toolName").and_then(Value::as_str) == Some("bash") =>
                {
                    store_bash_result(&Value::Object(message.clone()))
                        .as_object()
                        .cloned()
                }
                _ => None,
            };
            if let (Some(next), Some(record)) = (replaced, stored.as_object_mut()) {
                record.insert("message".to_owned(), Value::Object(next));
            }
        }
        self.encode_snapshots(&stored)
    }

    /// The line that stores `entry` (`encode`, serialized as strict JSON), without its newline.
    ///
    /// # Errors
    /// Never today; the result keeps the writer's signature for failures a later format may add.
    pub fn line(&self, entry: &Value) -> Result<String, String> {
        Ok(strict_text(&to_js_json(&self.encode(entry))))
    }

    /// Remembers a whole entry the file now holds, so later lines can refer to it.
    pub fn observe(&mut self, entry: &Value) {
        if let (Some(id), Some(message)) =
            (entry.get("id").and_then(Value::as_str), message_of(entry))
            && message.get("role").and_then(Value::as_str) == Some("assistant")
            && let Some(trace) = message.get("requestTrace")
            && trace.is_object()
            && !is_trace_delta(trace)
        {
            self.traces.add(id, trace);
        }
        if holds_snapshots(entry) {
            map_entry_snapshots(entry, &mut |value| {
                if !is_ref(value) {
                    self.remember(value);
                }
                value.clone()
            });
        }
    }

    /// Encodes `record` into its final line and observes it, as a writer that writes the line at once does.
    ///
    /// # Errors
    /// See [`SessionCodec::line`].
    pub fn encode_record_line(&mut self, record: &Value) -> Result<String, String> {
        let line = self.line(record)?;
        self.observe(record);
        Ok(line)
    }

    /// The stored entry of `record`, observed as written.
    pub fn encode_record(&mut self, record: &Value) -> Value {
        let stored = self.encode(record);
        self.observe(record);
        stored
    }

    /// The whole entry a stored line holds, remembered for the lines after it. Anything else passes through.
    pub fn decode_record(&mut self, record: &Value) -> Value {
        if !record.is_object() {
            return record.clone();
        }
        let entry = if holds_snapshots(record) {
            map_entry_snapshots(record, &mut |value| {
                if let Some(hash) = snapshot_ref_hash(value) {
                    return self
                        .parts
                        .get(hash)
                        .and_then(|json| parse_json(json))
                        .unwrap_or_else(|| value.clone());
                }
                self.remember(value);
                value.clone()
            })
        } else {
            record.clone()
        };
        if let (Some(id), Some(message)) =
            (entry.get("id").and_then(Value::as_str), message_of(&entry))
            && let Some(trace) = message.get("requestTrace")
            && trace.is_object()
            && !is_trace_delta(trace)
            && message.get("role").and_then(Value::as_str) == Some("assistant")
        {
            self.traces.add(id, trace);
        }
        entry
    }
}
