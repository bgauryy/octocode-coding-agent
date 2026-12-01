//! Rust `SessionCodec` matching `packages/coding-agent/src/core/session-manager/codec.ts`:
//! secret redaction on encode + SHA-256 `{ "$ref": <hash32> }` snapshot deduplication.

use hex::encode as hex_encode;
use octocode_core_policy::scrubber::scrub_json_value;
use serde_json::{Map, Value, json};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;
use std::collections::btree_map::Entry;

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

    fn encode_part(&mut self, value: &Value) -> Value {
        if snapshot_ref_hash(value).is_some() {
            return value.clone();
        }
        let Ok(serialized) = serde_json::to_string(value) else {
            return value.clone();
        };
        if serialized.len() < MIN_SNAPSHOT_CHARS {
            return value.clone();
        }
        let key = hash32(&serialized);
        match self.snapshots.entry(key) {
            Entry::Occupied(occ) => json!({ "$ref": occ.key() }),
            Entry::Vacant(vac) => {
                vac.insert(value.clone());
                value.clone()
            }
        }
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

    fn transform_system_message(&mut self, msg: &Value, encode: bool) -> Value {
        let Some(obj) = msg.as_object() else {
            return msg.clone();
        };
        let mut copy: Map<String, Value> = obj.clone();
        if let Some(content) = obj.get("content") {
            let next = if encode {
                self.encode_part(content)
            } else {
                self.decode_part(content)
            };
            copy.insert("content".to_owned(), next);
        }
        if let Some(sections) = obj.get("sections").and_then(Value::as_object) {
            let mut next_sec = Map::with_capacity(sections.len());
            for (k, v) in sections {
                let next = if encode {
                    self.encode_part(v)
                } else {
                    self.decode_part(v)
                };
                next_sec.insert(k.clone(), next);
            }
            copy.insert("sections".to_owned(), Value::Object(next_sec));
        }
        if let Some(tools) = obj.get("toolsAdded").and_then(Value::as_array) {
            let next_tools: Vec<Value> = tools
                .iter()
                .map(|t| {
                    if encode {
                        self.encode_part(t)
                    } else {
                        self.decode_part(t)
                    }
                })
                .collect();
            copy.insert("toolsAdded".to_owned(), Value::Array(next_tools));
        }
        Value::Object(copy)
    }

    /// Encode a JSONL record for disk storage (scrubbing secrets + deduplicating system snapshots).
    pub fn encode_record(&mut self, record: &Value) -> Value {
        let scrubbed = scrub_json_value(record);
        let Some(obj) = scrubbed.as_object() else {
            return scrubbed;
        };
        let kind = obj.get("type").and_then(Value::as_str);
        if kind == Some("message")
            && let Some(msg) = obj.get("message")
            && msg.get("role").and_then(Value::as_str) == Some("system")
        {
            let mut out = obj.clone();
            out.insert(
                "message".to_owned(),
                self.transform_system_message(msg, true),
            );
            return Value::Object(out);
        }
        if kind == Some("compaction") {
            let mut out = obj.clone();
            if let Some(sys) = obj.get("systemMessage") {
                out.insert(
                    "systemMessage".to_owned(),
                    self.transform_system_message(sys, true),
                );
            }
            if let Some(base) = obj.get("systemBase") {
                out.insert(
                    "systemBase".to_owned(),
                    self.transform_system_message(base, true),
                );
            }
            return Value::Object(out);
        }
        scrubbed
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
                self.transform_system_message(msg, false),
            );
            return Value::Object(out);
        }
        if kind == Some("compaction") {
            let mut out = obj.clone();
            if let Some(sys) = obj.get("systemMessage") {
                out.insert(
                    "systemMessage".to_owned(),
                    self.transform_system_message(sys, false),
                );
            }
            if let Some(base) = obj.get("systemBase") {
                out.insert(
                    "systemBase".to_owned(),
                    self.transform_system_message(base, false),
                );
            }
            return Value::Object(out);
        }
        record.clone()
    }
}
