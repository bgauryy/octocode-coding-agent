//! Request-trace deltas of a session file (`codec-trace.ts`): an assistant message's `requestTrace` is stored against
//! the recent earlier trace it shares the longest prefix of layers with: `base` names that message, `keep` how many of
//! its layers this trace starts with, `layers` only the layers after them.

use crate::js_json::same_json;
use serde_json::{Map, Value, json};
use std::collections::HashMap;

/// How many of the newest traces in the file are tried as the base of the next one.
const BASE_CANDIDATES: usize = 8;

const LAYER_FIELDS: [&str; 8] = [
    "kind",
    "role",
    "index",
    "chars",
    "hash",
    "breakpoint",
    "ttl",
    "entryKey",
];

fn same_layer(left: &Value, right: &Value) -> bool {
    LAYER_FIELDS
        .iter()
        .all(|field| left.get(*field) == right.get(*field))
}

fn layers_of(trace: &Value) -> Option<&Vec<Value>> {
    trace.get("layers").and_then(Value::as_array)
}

fn shared_prefix(left: &[Value], right: &[Value]) -> usize {
    left.iter()
        .zip(right)
        .take_while(|(a, b)| same_layer(a, b))
        .count()
}

/// Whether `value` is a stored delta rather than a whole trace.
#[must_use]
pub fn is_trace_delta(value: &Value) -> bool {
    value.get("base").is_some_and(Value::is_string)
        && value.get("keep").is_some_and(Value::is_number)
        && value.get("layers").is_some_and(Value::is_array)
}

/// The whole traces of the newest assistant messages a file holds, by message id.
#[derive(Clone, Debug, Default)]
pub struct TraceIndex {
    recent: Vec<String>,
    by_entry: HashMap<String, Value>,
}

impl TraceIndex {
    /// Remembers the whole trace of a message the file now holds.
    pub fn add(&mut self, entry_id: &str, trace: &Value) {
        if layers_of(trace).is_none() {
            return;
        }
        self.by_entry.insert(entry_id.to_owned(), trace.clone());
        self.recent.push(entry_id.to_owned());
        if self.recent.len() > BASE_CANDIDATES {
            self.recent.remove(0);
        }
        self.by_entry.retain(|id, _| self.recent.contains(id));
    }

    /// The newest recent trace sharing the longest prefix with `layers`: its id and that prefix's length.
    fn best_base(&self, layers: &[Value]) -> Option<(&str, usize)> {
        let mut best: Option<(&str, usize)> = None;
        for id in self.recent.iter().rev() {
            let base = self
                .by_entry
                .get(id)
                .and_then(layers_of)
                .map_or(&[][..], Vec::as_slice);
            let keep = shared_prefix(base, layers);
            if keep > best.map_or(0, |(_, kept)| kept) {
                best = Some((id, keep));
            }
        }
        best
    }

    /// The stored delta of `trace`, or None when it is stored whole: no shared prefix, or a delta that would not read
    /// back as the same JSON (a field this format does not expect, or a layer differing in a field it does not compare).
    #[must_use]
    pub fn encode(&self, trace: &Value) -> Option<Value> {
        let object = trace.as_object()?;
        let layers = layers_of(trace)?;
        // Even one reserved field would overwrite the generated delta reference.
        if object.contains_key("base") || object.contains_key("keep") {
            return None;
        }
        let (id, keep) = self.best_base(layers)?;
        let base_layers = self.by_entry.get(id).and_then(layers_of)?;
        // Reading puts `layers` first, then the other fields in their order.
        if object.keys().next().map(String::as_str) != Some("layers") {
            return None;
        }
        let whole =
            |left: &[Value], right: &[Value]| left.iter().zip(right).all(|(a, b)| same_json(a, b));
        if !whole(&base_layers[..keep], &layers[..keep]) {
            return None;
        }
        let mut delta = Map::new();
        delta.insert("base".to_owned(), json!(id));
        delta.insert("keep".to_owned(), json!(keep));
        for (key, value) in object {
            if key != "layers" {
                delta.insert(key.clone(), value.clone());
            }
        }
        delta.insert("layers".to_owned(), Value::Array(layers[keep..].to_vec()));
        Some(Value::Object(delta))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reserved_metadata_never_overwrites_a_delta_reference() {
        let mut index = TraceIndex::default();
        let trace = json!({"layers": [{"kind": "user"}]});
        index.add("original", &trace);
        assert_eq!(
            index.encode(&trace),
            Some(json!({"base":"original", "keep":1,"layers":[]}))
        );
        for field in ["base", "keep"] {
            let mut extended = trace.clone();
            extended[field] = json!("metadata");
            assert_eq!(index.encode(&extended), None);
        }
    }
}
