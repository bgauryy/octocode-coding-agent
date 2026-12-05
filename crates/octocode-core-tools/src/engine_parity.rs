//! Replays `fixtures/edit-engine.json` (written by `test/octocode/file-engine-parity.test.ts` from the engine
//! TypeScript had) against the Rust engine: every result must be what TypeScript produced, unit for unit.

use crate::edit_engine::{
    Edit, apply_edits, apply_to_original, find_all_occurrences, normalize_to_lf, to_units,
};
use serde_json::{Value, json};
use std::fs;
use std::path::Path;

fn string(units: &[u16]) -> String {
    String::from_utf16(units).unwrap()
}

fn run(case: &Value) -> Value {
    let original = to_units(case["original"].as_str().unwrap());
    let path = case["path"].as_str().unwrap_or("f.ts");
    let edits: Vec<Edit> = case["edits"]
        .as_array()
        .unwrap()
        .iter()
        .map(|edit| Edit {
            old_text: to_units(edit["oldText"].as_str().unwrap()),
            new_text: to_units(edit["newText"].as_str().unwrap()),
            replace_all: edit["replaceAll"] == json!(true),
        })
        .collect();
    let normalized = normalize_to_lf(&original);
    let occurrences: Vec<Vec<usize>> = edits
        .iter()
        .map(|edit| find_all_occurrences(&normalized, &normalize_to_lf(&edit.old_text)))
        .collect();
    match apply_edits(&normalized, &edits, path) {
        Ok(applied) => json!({
            "occurrences": occurrences,
            "baseContent": string(&applied.base_content),
            "newContent": string(&applied.new_content),
            "replacements": applied.replacements.iter().map(|r| json!({
                "matchIndex": r.match_index,
                "matchLength": r.match_length,
                "newText": string(&r.new_text),
            })).collect::<Vec<_>>(),
            "written": string(&apply_to_original(&original, &applied.replacements)),
        }),
        Err(error) => json!({ "occurrences": occurrences, "error": error }),
    }
}

#[test]
fn the_rust_engine_produces_what_the_typescript_engine_did() {
    let fixture: Value = serde_json::from_str(
        &fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/edit-engine.json"),
        )
        .unwrap(),
    )
    .unwrap();
    let cases = fixture.as_array().unwrap();
    assert!(!cases.is_empty());
    let mut failures = Vec::new();
    for case in cases {
        let got = run(case);
        if got != case["result"] {
            failures.push(format!(
                "{}:\n  rust: {got}\n  ts:   {}",
                case["name"], case["result"]
            ));
        }
    }
    assert!(failures.is_empty(), "{}", failures.join("\n"));
}
