//! The session line codec: how an entry is stored in a session file. In memory an entry is whole; on disk it leaves out
//! what an earlier line of the same file already holds (request-trace deltas, `{ "$ref": <hash32> }` snapshots of system
//! messages, bash output references), has credentials removed, and nests at most `MAX_JSON_DEPTH` levels. One codec
//! follows one file in order: `line` an entry, write it, then `observe` it. Lines are byte-identical to what the
//! TypeScript codec wrote before the writer moved here.

use hex::encode as hex_encode;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::HashMap;

use crate::bash_result::store_bash_result;
use crate::js_json::{to_js_json, utf16_len};
use crate::redact::{clone_deep_value, redact_entry};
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
            Value::Object(map) => {
                for (_, child) in map {
                    stack.push(child);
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
    clamp_raw_json(raw)
}

fn strict_owned(raw: String) -> String {
    if !json_exceeds_depth(&raw, MAX_JSON_DEPTH) {
        return raw;
    }
    clamp_raw_json(&raw)
}

fn clamp_raw_json(raw: &str) -> String {
    match parse_json(raw) {
        Some(value) => {
            let clamped = clamp_json_depth(&value, MAX_JSON_DEPTH);
            drop_deep_value_safely(value);
            to_js_json(&clamped)
        }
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

fn parse_json_iterative(text: &str) -> Option<Value> {
    enum Frame {
        Array {
            items: Vec<Value>,
            expect_value: bool,
        },
        Object {
            map: Map<String, Value>,
            pending_key: Option<String>,
            expect_key: bool,
        },
    }

    fn skip_ws(bytes: &[u8], mut at: usize) -> usize {
        while let Some(&b) = bytes.get(at) {
            if matches!(b, b' ' | b'\t' | b'\n' | b'\r') {
                at += 1;
            } else {
                break;
            }
        }
        at
    }

    fn scan_string_end(bytes: &[u8], start: usize) -> Option<usize> {
        let mut at = start + 1;
        while let Some(&b) = bytes.get(at) {
            match b {
                b'"' => return Some(at + 1),
                b'\\' => {
                    at += 1;
                    if *bytes.get(at)? == b'u' {
                        at = at.checked_add(5)?;
                        if at > bytes.len() {
                            return None;
                        }
                    } else {
                        at += 1;
                    }
                }
                0x00..=0x1f => return None,
                _ => at += 1,
            }
        }
        None
    }

    fn parse_string_token(text: &str, start: usize) -> Option<(String, usize)> {
        let end = scan_string_end(text.as_bytes(), start)?;
        let raw = &text[start..end];
        if !raw[1..raw.len() - 1].contains('\\') {
            return Some((raw[1..raw.len() - 1].to_owned(), end));
        }
        let s: String = serde_json::from_str(raw).ok()?;
        Some((s, end))
    }

    fn parse_scalar_token(text: &str, start: usize) -> Option<(Value, usize)> {
        let bytes = text.as_bytes();
        match *bytes.get(start)? {
            b'"' => {
                let (s, next) = parse_string_token(text, start)?;
                Some((Value::String(s), next))
            }
            b't' => bytes
                .get(start..start + 4)
                .filter(|s| *s == b"true")
                .map(|_| (Value::Bool(true), start + 4)),
            b'f' => bytes
                .get(start..start + 5)
                .filter(|s| *s == b"false")
                .map(|_| (Value::Bool(false), start + 5)),
            b'n' => bytes
                .get(start..start + 4)
                .filter(|s| *s == b"null")
                .map(|_| (Value::Null, start + 4)),
            b'-' | b'0'..=b'9' => {
                let mut end = start + 1;
                while let Some(&b) = bytes.get(end) {
                    if matches!(b, b'0'..=b'9' | b'.' | b'e' | b'E' | b'+' | b'-') {
                        end += 1;
                    } else {
                        break;
                    }
                }
                let num: serde_json::Number = serde_json::from_str(&text[start..end]).ok()?;
                Some((Value::Number(num), end))
            }
            _ => None,
        }
    }

    fn unwind_frames(frames: Vec<Frame>) {
        for frame in frames {
            match frame {
                Frame::Array { items, .. } => {
                    drop_deep_value_safely(Value::Array(items));
                }
                Frame::Object { map, .. } => {
                    drop_deep_value_safely(Value::Object(map));
                }
            }
        }
    }

    let bytes = text.as_bytes();
    let mut at = skip_ws(bytes, 0);
    let mut frames: Vec<Frame> = Vec::new();
    let mut current: Option<Value> = None;

    macro_rules! fail {
        () => {{
            if let Some(val) = current.take() {
                drop_deep_value_safely(val);
            }
            unwind_frames(frames);
            return None;
        }};
    }

    loop {
        if let Some(val) = current.take() {
            at = skip_ws(bytes, at);
            let Some(top) = frames.last_mut() else {
                if at != bytes.len() {
                    drop_deep_value_safely(val);
                    return None;
                }
                return Some(val);
            };
            match top {
                Frame::Array {
                    items,
                    expect_value,
                } => {
                    items.push(val);
                    *expect_value = false;
                    match bytes.get(at) {
                        Some(b',') => {
                            *expect_value = true;
                            at = skip_ws(bytes, at + 1);
                        }
                        Some(b']') => {
                            at += 1;
                            if let Some(Frame::Array { items, .. }) = frames.pop() {
                                current = Some(Value::Array(items));
                            }
                        }
                        _ => fail!(),
                    }
                }
                Frame::Object {
                    map,
                    pending_key,
                    expect_key,
                } => {
                    let Some(key) = pending_key.take() else {
                        drop_deep_value_safely(val);
                        fail!();
                    };
                    map.insert(key, val);
                    *expect_key = false;
                    match bytes.get(at) {
                        Some(b',') => {
                            *expect_key = true;
                            at = skip_ws(bytes, at + 1);
                        }
                        Some(b'}') => {
                            at += 1;
                            if let Some(Frame::Object { map, .. }) = frames.pop() {
                                current = Some(Value::Object(map));
                            }
                        }
                        _ => fail!(),
                    }
                }
            }
            continue;
        }

        at = skip_ws(bytes, at);
        if let Some(Frame::Object {
            map,
            pending_key,
            expect_key,
        }) = frames.last_mut()
            && pending_key.is_none()
        {
            if !*expect_key && bytes.get(at) == Some(&b'}') {
                let finished = std::mem::take(map);
                frames.pop();
                at += 1;
                current = Some(Value::Object(finished));
                continue;
            }
            if bytes.get(at) != Some(&b'"') {
                fail!();
            }
            let Some((key, next_at)) = parse_string_token(text, at) else {
                fail!();
            };
            at = skip_ws(bytes, next_at);
            if bytes.get(at) != Some(&b':') {
                fail!();
            }
            *pending_key = Some(key);
            at = skip_ws(bytes, at + 1);
        }

        if let Some(Frame::Array {
            items,
            expect_value,
        }) = frames.last_mut()
            && !*expect_value
            && bytes.get(at) == Some(&b']')
        {
            let finished = std::mem::take(items);
            frames.pop();
            at += 1;
            current = Some(Value::Array(finished));
            continue;
        }

        match bytes.get(at) {
            Some(b'[') => {
                frames.push(Frame::Array {
                    items: Vec::new(),
                    expect_value: false,
                });
                at += 1;
            }
            Some(b'{') => {
                frames.push(Frame::Object {
                    map: Map::new(),
                    pending_key: None,
                    expect_key: false,
                });
                at += 1;
            }
            Some(_) => {
                let Some((val, next_at)) = parse_scalar_token(text, at) else {
                    fail!();
                };
                at = next_at;
                current = Some(val);
            }
            None => fail!(),
        }
    }
}

/// Parses JSON of any nesting depth iteratively on the heap; None when it is not JSON. Lone surrogate escapes become U+FFFD.
#[must_use]
pub fn parse_json(text: &str) -> Option<Value> {
    let text = well_formed_escapes(text);
    if !json_exceeds_depth(&text, 64) {
        return serde_json::from_str(&text).ok();
    }
    parse_json_iterative(&text)
}

fn is_ref(value: &Value) -> bool {
    snapshot_ref_hash(value).is_some()
}

fn clone_map_deep(record: &Map<String, Value>, skip: &[&str]) -> Map<String, Value> {
    let mut out = Map::with_capacity(record.len());
    for (k, v) in record {
        let next = if skip.contains(&k.as_str()) {
            Value::Null
        } else {
            clone_deep_value(v)
        };
        out.insert(k.clone(), next);
    }
    out
}

/// Calls `part` on each storable part of a system message (prompt text, each section, each added tool).
fn map_system_message(message: &Value, part: &mut dyn FnMut(&Value) -> Value) -> Value {
    let Some(record) = message.as_object() else {
        return clone_deep_value(message);
    };
    let mut copy = clone_map_deep(record, &["content", "sections", "toolsAdded"]);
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
        return clone_deep_value(entry);
    };
    if is_system_message_entry(entry) {
        let mut copy = clone_map_deep(record, &["message"]);
        if let Some(message) = record.get("message") {
            copy.insert("message".to_owned(), map_system_message(message, part));
        }
        return Value::Object(copy);
    }
    if record.get("type").and_then(Value::as_str) == Some("compaction") {
        let mut copy = clone_map_deep(record, &["systemMessage", "systemBase"]);
        for key in ["systemMessage", "systemBase"] {
            if let Some(message) = record.get(key) {
                copy.insert(key.to_owned(), map_system_message(message, part));
            }
        }
        return Value::Object(copy);
    }
    clone_deep_value(entry)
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
    fn encode_snapshots(&self, entry: Value) -> Value {
        if !holds_snapshots(&entry) {
            return entry;
        }
        // The same part twice in one entry (a compaction's base and folded state) is written once, at its first place.
        let mut added: HashMap<String, String> = HashMap::new();
        let mapped = map_entry_snapshots(&entry, &mut |value| {
            if is_ref(value) {
                return clone_deep_value(value);
            }
            let raw = to_js_json(value);
            if utf16_len(&raw) < MIN_SNAPSHOT_CHARS {
                return clone_deep_value(value);
            }
            let json = strict_text(&raw);
            let hash = hash32(&json);
            if self.parts.get(&hash) == Some(&json) || added.get(&hash) == Some(&json) {
                return json!({ "$ref": hash });
            }
            added.insert(hash, json);
            clone_deep_value(value)
        });
        drop_deep_value_safely(entry);
        mapped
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
                            if let Some(old_trace) =
                                next.insert("requestTrace".to_owned(), delta)
                            {
                                drop_deep_value_safely(old_trace);
                            }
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
            if let (Some(next), Some(record)) = (replaced, stored.as_object_mut())
                && let Some(old_msg) = record.insert("message".to_owned(), Value::Object(next))
            {
                drop_deep_value_safely(old_msg);
            }
        }
        self.encode_snapshots(stored)
    }

    /// The line that stores `entry` (`encode`, serialized as strict JSON), without its newline.
    ///
    /// # Errors
    /// Never today; the result keeps the writer's signature for failures a later format may add.
    pub fn line(&self, entry: &Value) -> Result<String, String> {
        let encoded = self.encode(entry);
        let raw = to_js_json(&encoded);
        drop_deep_value_safely(encoded);
        Ok(strict_owned(raw))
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
            let mapped = map_entry_snapshots(entry, &mut |value| {
                if !is_ref(value) {
                    self.remember(value);
                }
                Value::Null
            });
            drop_deep_value_safely(mapped);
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
                        .and_then(|json| {
                            let parsed = parse_json(json)?;
                            if json_exceeds_depth(json, MAX_JSON_DEPTH) {
                                let clamped = clamp_json_depth(&parsed, MAX_JSON_DEPTH);
                                drop_deep_value_safely(parsed);
                                Some(clamped)
                            } else {
                                Some(parsed)
                            }
                        })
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

#[cfg(test)]
mod tests {
    use super::{MAX_JSON_DEPTH, drop_deep_value_safely, json_exceeds_depth, parse_json, strict_text};

    #[test]
    fn strict_text_and_safe_drop_handle_extreme_depth_on_default_stack() {
        let depth = 12_000;
        let mut raw = String::with_capacity(depth * 6 + 16);
        for _ in 0..depth {
            raw.push_str(r#"{"a":["#);
        }
        raw.push('1');
        for _ in 0..depth {
            raw.push_str("]}");
        }
        let clamped = strict_text(&raw);
        assert!(!json_exceeds_depth(&clamped, MAX_JSON_DEPTH));

        let mut invalid_trailing = raw;
        invalid_trailing.push_str(" trailing");
        assert!(parse_json(&invalid_trailing).is_none());

        let deep_array = format!("{}0{}", "[".repeat(depth), "]".repeat(depth));
        if let Some(parsed) = parse_json(&deep_array) {
            drop_deep_value_safely(parsed);
        } else {
            assert_eq!(deep_array, "parsed");
        }
    }
}
