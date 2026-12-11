//! Secret redaction of what views read: `redactValue` (`packages/coding-agent/src/core/session-manager/codec.ts`), every string of a value
//! through `redact_secrets`, the shape and keys unchanged.

use octocode_core_session::redact::redact_secrets;
use serde_json::Value;

/// `value` with credentials removed from every string it holds.
#[must_use]
pub fn redact_value(value: &Value) -> Value {
    match value {
        Value::String(text) => Value::String(redact_secrets(text)),
        Value::Array(items) => Value::Array(items.iter().map(redact_value).collect()),
        Value::Object(map) => Value::Object(
            map.iter()
                .map(|(key, item)| (key.clone(), redact_value(item)))
                .collect(),
        ),
        other => other.clone(),
    }
}

#[cfg(test)]
mod tests {
    #![allow(clippy::unwrap_used)]
    use super::redact_value;
    use serde_json::{Value, json};

    /// The pairs `packages/common/test/fixtures/secret-redaction.json` records from the TypeScript `redactSecrets`:
    /// a frame's strings, wherever they sit in the value, come out as recorded, and keys and shape stay.
    #[test]
    fn every_string_of_a_frame_is_redacted_as_the_recorded_pairs() {
        let rows: Vec<Value> = serde_json::from_str(include_str!(
            "../../../packages/common/test/fixtures/secret-redaction.json"
        ))
        .unwrap();
        assert!(rows.len() > 10);
        for row in &rows {
            let (input, expected) = (row["input"].as_str().unwrap(), row["expected"].clone());
            let frame = json!({ "type": "event", "event": { "message": { "content": [{ "text": input }] }, "n": 1, input: 2 } });
            let safe = redact_value(&frame);
            assert_eq!(safe["event"]["message"]["content"][0]["text"], expected);
            assert_eq!(safe["event"]["n"], 1);
            assert_eq!(safe["event"][input], 2, "keys are not redacted");
        }
    }

    #[test]
    fn a_registered_credential_is_redacted_wherever_it_appears() {
        let value = "regvalue-Zq81xKpL0w93";
        octocode_core_session::redact::set_secret_values(vec![value.to_owned()]);
        let safe = redact_value(&json!({ "a": [format!("echo {value} end")] }));
        assert_eq!(safe["a"][0], "echo [redacted] end");
        octocode_core_session::redact::set_secret_values(Vec::new());
    }
}
