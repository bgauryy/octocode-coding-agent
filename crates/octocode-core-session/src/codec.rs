//! Rust `SessionCodec` matching `packages/coding-agent/src/core/session-manager/codec.ts`:
//! secret redaction on encode + SHA-256 `{ "$ref": <hash32> }` snapshot deduplication +
//! strict max JSON nesting depth (`MAX_JSON_DEPTH = 256`).

use hex::encode as hex_encode;
use octocode_core_policy::scrubber::scrub_json_value;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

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

/// Iteratively serialize a `Value` subtree without recursive stack frames so arbitrarily deep
/// in-memory `Value` trees can be flattened at `MAX_JSON_DEPTH` without stack-overflowing.
fn serialize_value_iterative(root: &Value) -> String {
    enum Step<'a> {
        Val(&'a Value),
        Raw(&'static str),
        Key(&'a str),
    }

    let mut out = String::new();
    let mut stack = vec![Step::Val(root)];
    while let Some(step) = stack.pop() {
        match step {
            Step::Raw(s) => out.push_str(s),
            Step::Key(k) => {
                if let Ok(encoded) = serde_json::to_string(k) {
                    out.push_str(&encoded);
                } else {
                    out.push_str("\"\"");
                }
                out.push(':');
            }
            Step::Val(val) => match val {
                Value::Null => out.push_str("null"),
                Value::Bool(b) => out.push_str(if *b { "true" } else { "false" }),
                Value::Number(n) => out.push_str(&n.to_string()),
                Value::String(s) => {
                    if let Ok(encoded) = serde_json::to_string(s) {
                        out.push_str(&encoded);
                    } else {
                        out.push_str("\"\"");
                    }
                }
                Value::Array(items) => {
                    if items.is_empty() {
                        out.push_str("[]");
                        continue;
                    }
                    stack.push(Step::Raw("]"));
                    for (idx, item) in items.iter().enumerate().rev() {
                        stack.push(Step::Val(item));
                        if idx > 0 {
                            stack.push(Step::Raw(","));
                        }
                    }
                    out.push('[');
                }
                Value::Object(map) => {
                    if map.is_empty() {
                        out.push_str("{}");
                        continue;
                    }
                    stack.push(Step::Raw("}"));
                    let entries: Vec<(&String, &Value)> = map.iter().collect();
                    for (idx, (k, v)) in entries.into_iter().enumerate().rev() {
                        stack.push(Step::Val(v));
                        stack.push(Step::Key(k));
                        if idx > 0 {
                            stack.push(Step::Raw(","));
                        }
                    }
                    out.push('{');
                }
            },
        }
    }
    out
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

/// Stateful per-file codec tracking `{ "$ref": <hash32> }` snapshots and scrubbing credentials.
#[derive(Clone, Debug, Default)]
pub struct SessionCodec {
    snapshots: BTreeMap<String, Value>,
}

impl SessionCodec {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    fn encode_part_staged(&self, staged: &mut BTreeMap<String, Value>, value: &Value) -> Value {
        if snapshot_ref_hash(value).is_some() {
            return value.clone();
        }
        let clamped = clamp_json_depth(value, MAX_JSON_DEPTH);
        let Ok(serialized) = serde_json::to_string(&clamped) else {
            return clamped;
        };
        if serialized.len() < MIN_SNAPSHOT_CHARS {
            return clamped;
        }
        let key = hash32(&serialized);
        if self.snapshots.contains_key(&key) || staged.contains_key(&key) {
            return json!({ "$ref": key });
        }
        staged.insert(key, clamped.clone());
        clamped
    }

    fn decode_part(&mut self, value: &Value) -> Value {
        if let Some(key) = snapshot_ref_hash(value) {
            return self
                .snapshots
                .get(key)
                .cloned()
                .unwrap_or_else(|| value.clone());
        }
        if let Ok(serialized) = serde_json::to_string(value)
            && serialized.len() >= MIN_SNAPSHOT_CHARS
        {
            self.snapshots.insert(hash32(&serialized), value.clone());
        }
        value.clone()
    }

    fn transform_system_message_encode(
        &self,
        staged: &mut BTreeMap<String, Value>,
        msg: &Value,
    ) -> Value {
        let Some(obj) = msg.as_object() else {
            return msg.clone();
        };
        let mut copy: Map<String, Value> = obj.clone();
        if let Some(content) = obj.get("content") {
            copy.insert(
                "content".to_owned(),
                self.encode_part_staged(staged, content),
            );
        }
        if let Some(sections) = obj.get("sections").and_then(Value::as_object) {
            let mut next_sec = Map::with_capacity(sections.len());
            for (k, v) in sections {
                next_sec.insert(k.clone(), self.encode_part_staged(staged, v));
            }
            copy.insert("sections".to_owned(), Value::Object(next_sec));
        }
        if let Some(tools) = obj.get("toolsAdded").and_then(Value::as_array) {
            let next_tools: Vec<Value> = tools
                .iter()
                .map(|t| self.encode_part_staged(staged, t))
                .collect();
            copy.insert("toolsAdded".to_owned(), Value::Array(next_tools));
        }
        Value::Object(copy)
    }

    fn transform_system_message_decode(&mut self, msg: &Value) -> Value {
        let Some(obj) = msg.as_object() else {
            return msg.clone();
        };
        let mut copy: Map<String, Value> = obj.clone();
        if let Some(content) = obj.get("content") {
            copy.insert("content".to_owned(), self.decode_part(content));
        }
        if let Some(sections) = obj.get("sections").and_then(Value::as_object) {
            let mut next_sec = Map::with_capacity(sections.len());
            for (k, v) in sections {
                next_sec.insert(k.clone(), self.decode_part(v));
            }
            copy.insert("sections".to_owned(), Value::Object(next_sec));
        }
        if let Some(tools) = obj.get("toolsAdded").and_then(Value::as_array) {
            let next_tools: Vec<Value> = tools.iter().map(|t| self.decode_part(t)).collect();
            copy.insert("toolsAdded".to_owned(), Value::Array(next_tools));
        }
        Value::Object(copy)
    }

    fn stage_encoded_record(&self, record: &Value) -> (Value, BTreeMap<String, Value>) {
        let clamped = clamp_json_depth(record, MAX_JSON_DEPTH);
        let scrubbed = scrub_json_value(&clamped);
        let mut staged = BTreeMap::new();
        let Some(obj) = scrubbed.as_object() else {
            return (scrubbed, staged);
        };
        let kind = obj.get("type").and_then(Value::as_str);
        if kind == Some("message")
            && let Some(msg) = obj.get("message")
            && msg.get("role").and_then(Value::as_str) == Some("system")
        {
            let mut out = obj.clone();
            out.insert(
                "message".to_owned(),
                self.transform_system_message_encode(&mut staged, msg),
            );
            return (Value::Object(out), staged);
        }
        if kind == Some("compaction") {
            let mut out = obj.clone();
            if let Some(sys) = obj.get("systemMessage") {
                out.insert(
                    "systemMessage".to_owned(),
                    self.transform_system_message_encode(&mut staged, sys),
                );
            }
            if let Some(base) = obj.get("systemBase") {
                out.insert(
                    "systemBase".to_owned(),
                    self.transform_system_message_encode(&mut staged, base),
                );
            }
            return (Value::Object(out), staged);
        }
        (scrubbed, staged)
    }

    /// Encode a JSONL record into its final serialized line, committing staged `$ref` snapshots
    /// to `self.snapshots` ONLY after `serde_json::to_string` succeeds.
    pub fn encode_record_line(&mut self, record: &Value) -> Result<(Value, String), String> {
        let (encoded, staged) = self.stage_encoded_record(record);
        let line = serde_json::to_string(&encoded)
            .map_err(|err| format!("Failed serializing session line: {err}"))?;
        if json_exceeds_depth(&line, MAX_JSON_DEPTH) {
            return Err(format!(
                "Encoded session line exceeded MAX_JSON_DEPTH ({MAX_JSON_DEPTH})"
            ));
        }
        self.snapshots.extend(staged);
        Ok((encoded, line))
    }

    /// Encode a JSONL record for disk storage (scrubbing secrets + deduplicating system snapshots),
    /// committing staged snapshots only when serialization succeeds.
    pub fn encode_record(&mut self, record: &Value) -> Value {
        match self.encode_record_line(record) {
            Ok((encoded, _)) => encoded,
            Err(_) => {
                let (encoded, _) = self.stage_encoded_record(record);
                encoded
            }
        }
    }

    /// Decode a JSONL record read from disk (restoring `$ref` snapshots and remembering whole parts).
    pub fn decode_record(&mut self, record: &Value) -> Value {
        let Some(obj) = record.as_object() else {
            return record.clone();
        };
        let kind = obj.get("type").and_then(Value::as_str);
        if kind == Some("message")
            && let Some(msg) = obj.get("message")
            && msg.get("role").and_then(Value::as_str) == Some("system")
        {
            let mut out = obj.clone();
            out.insert(
                "message".to_owned(),
                self.transform_system_message_decode(msg),
            );
            return Value::Object(out);
        }
        if kind == Some("compaction") {
            let mut out = obj.clone();
            if let Some(sys) = obj.get("systemMessage") {
                out.insert(
                    "systemMessage".to_owned(),
                    self.transform_system_message_decode(sys),
                );
            }
            if let Some(base) = obj.get("systemBase") {
                out.insert(
                    "systemBase".to_owned(),
                    self.transform_system_message_decode(base),
                );
            }
            return Value::Object(out);
        }
        record.clone()
    }
}
