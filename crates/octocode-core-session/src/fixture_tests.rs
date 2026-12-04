//! Lines the TypeScript codec wrote for every entry type (`fixtures/session-lines.json`, written by the TypeScript
//! writer before it moved here) must be reproduced byte for byte.

use crate::codec::{SessionCodec, parse_json};
use crate::redact::set_secret_values;
use serde_json::Value;

#[test]
fn encodes_every_entry_type_as_the_typescript_codec_did() {
    let fixture: Value =
        serde_json::from_str(include_str!("../fixtures/session-lines.json")).unwrap();
    let secrets = fixture["registeredSecrets"].as_array().unwrap();
    set_secret_values(
        secrets
            .iter()
            .map(|value| value.as_str().unwrap().to_owned())
            .collect(),
    );
    let dir = tempfile::tempdir().unwrap();
    let saved = dir.path().join("full.txt");
    std::fs::write(&saved, fixture["savedOutput"]["text"].as_str().unwrap()).unwrap();
    let placeholder = fixture["savedOutput"]["placeholder"].as_str().unwrap();
    let path = saved.to_str().unwrap();

    let mut codec = SessionCodec::new();
    let entries = fixture["entries"].as_array().unwrap();
    let lines = fixture["lines"].as_array().unwrap();
    assert_eq!(entries.len(), lines.len());
    for (index, (entry, expected)) in entries.iter().zip(lines).enumerate() {
        let text = entry.as_str().unwrap().replace(
            &serde_json::to_string(placeholder).unwrap()[1..],
            &serde_json::to_string(path).unwrap()[1..],
        );
        let record = parse_json(&text).unwrap();
        let line = codec.encode_record_line(&record).unwrap();
        let want = expected.as_str().unwrap().replace(
            &serde_json::to_string(placeholder).unwrap()[1..],
            &serde_json::to_string(path).unwrap()[1..],
        );
        assert_eq!(line, want, "entry {index}");
    }
    set_secret_values(Vec::new());
}

#[test]
fn a_lone_surrogate_escape_becomes_the_replacement_character_and_a_pair_stays() {
    let value = parse_json(r#"{"a":"x\ud800y","b":"\ud83d\ude00","c":"\\ud800"}"#).unwrap();
    assert_eq!(value["a"], "x\u{fffd}y");
    assert_eq!(value["b"], "😀");
    assert_eq!(value["c"], "\\ud800");
}
