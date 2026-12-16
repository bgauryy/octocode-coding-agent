//! The plan fixtures TypeScript writes (`packages/ai/test/provider-split/*-plan-fixtures.test.ts`): each line holds the
//! facts of one case and the plan the decision must return, or the error message it must fail with. Every line must give
//! the identical plan as JSON.

use std::path::PathBuf;

use serde_json::Value;

use super::plan;

/// What a fixture line expects: a plan, or the message of the error the decision fails with.
type Expected = Result<Value, String>;

fn fixture_lines(dir: &str, kind: &str) -> Vec<(String, Value, Expected)> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("fixtures/plans")
        .join(dir)
        .join(format!("{kind}.ndjson"));
    let text =
        std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()));
    text.lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| {
            let row: Value =
                serde_json::from_str(line).unwrap_or_else(|e| panic!("bad fixture line: {e}"));
            let case = row["case"].as_str().unwrap_or_default().to_owned();
            let expected = match row["error"].as_str() {
                Some(message) => Err(message.to_owned()),
                None => Ok(row["plan"].clone()),
            };
            (case, row["input"].clone(), expected)
        })
        .collect()
}

fn check(kind: &str, at_least: usize) {
    check_in("anthropic", kind, at_least);
}

fn check_in(dir: &str, kind: &str, at_least: usize) {
    let rows = fixture_lines(dir, kind);
    assert!(
        rows.len() >= at_least,
        "{kind}: only {} fixture lines",
        rows.len()
    );
    let mut failures = Vec::new();
    for (case, input, expected) in &rows {
        match (plan(kind, &input.to_string()), expected) {
            (Ok(text), Ok(expected)) => {
                let actual: Value = serde_json::from_str(&text).unwrap_or(Value::Null);
                if &actual != expected {
                    failures.push(format!("{case}\n  want {expected}\n  got  {actual}"));
                }
            }
            (Err(error), Err(message)) if &error == message => {}
            (Err(error), Err(message)) => {
                failures.push(format!(
                    "{case}\n  want error {message}\n  got  error {error}"
                ));
            }
            (Err(error), Ok(_)) => failures.push(format!("{case}\n  error {error}")),
            (Ok(text), Err(message)) => {
                failures.push(format!("{case}\n  want error {message}\n  got  {text}"));
            }
        }
    }
    assert!(
        failures.is_empty(),
        "{kind}: {} of {} cases differ, first:\n{}",
        failures.len(),
        rows.len(),
        failures
            .iter()
            .take(5)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
    );
}

#[test]
fn cache_plans_match_the_fixtures() {
    check("anthropic-cache", 100);
}

#[test]
fn thinking_plans_match_the_fixtures() {
    check("anthropic-thinking", 1000);
}

#[test]
fn request_plans_match_the_fixtures() {
    check("anthropic-request", 1000);
}

#[test]
fn output_limits_match_the_fixtures() {
    check("output-limit", 200);
}

#[test]
fn responses_request_plans_match_the_fixtures() {
    check_in("openai", "responses-request", 1500);
}

#[test]
fn responses_limits_match_the_fixtures() {
    check_in("openai", "responses-limits", 800);
}

#[test]
fn completions_marks_match_the_fixtures() {
    check_in("openai", "completions-marks", 1200);
}

#[test]
fn completions_reasoning_plans_match_the_fixtures() {
    check_in("openai", "completions-reasoning", 2000);
}

#[test]
fn completions_request_plans_match_the_fixtures() {
    check_in("openai", "completions-request", 1200);
}

#[test]
fn bedrock_cache_plans_match_the_fixtures() {
    check_in("bedrock", "bedrock-cache", 400);
}

#[test]
fn bedrock_request_plans_match_the_fixtures() {
    check_in("bedrock", "bedrock-request", 1000);
}

#[test]
fn bedrock_thinking_plans_match_the_fixtures() {
    check_in("bedrock", "bedrock-thinking", 1000);
}

#[test]
fn google_thinking_plans_match_the_fixtures() {
    check_in("google", "google-thinking", 1000);
}

#[test]
fn google_request_plans_match_the_fixtures() {
    check_in("google", "google-request", 600);
}

#[test]
fn context_room_matches_the_fixtures() {
    check_in("context", "context-room", 70);
}

#[test]
fn compaction_triggers_match_the_fixtures() {
    check_in("context", "compaction-trigger", 2800);
}

#[test]
fn compaction_cuts_match_the_fixtures() {
    check_in("context", "compaction-cut", 2000);
}

#[test]
fn thinking_levels_match_the_fixtures() {
    check_in("thinking-level", "thinking-level", 300);
}

#[test]
fn gate_steps_match_the_fixtures() {
    check_in("gate", "gate-steps", 2);
}

#[test]
fn queue_drains_match_the_fixtures() {
    check_in("queue", "queue-drain", 254);
    check_in("queue-compact", "queue-drain", 254);
}

#[test]
fn cooldowns_match_the_fixtures() {
    check_in("cooldown", "cooldown-record", 3000);
    check_in("cooldown", "cooldown-wait", 240);
    check_in("cooldown", "stagger-pays", 2593);
}

#[test]
fn tool_aborts_match_the_fixtures() {
    check_in("tool-abort", "tool-abort", 91);
}

#[test]
fn bash_plans_match_the_fixtures() {
    check_in("bash-plan", "bash-plan", 2100);
}

#[test]
fn retry_plans_match_the_fixtures() {
    check_in("retry", "retry", 6000);
}

#[test]
fn facts_that_do_not_fit_the_kind_are_refused() {
    assert!(plan("retry", "{}").is_err());
    assert!(plan("retry", r#"{"unknown":1}"#).is_err());
    assert!(plan("anthropic-cache", "{}").is_err());
    assert!(plan("anthropic-cache", r#"{"unknown":1}"#).is_err());
    assert!(plan("no-such-kind", "{}").is_err());
    assert!(plan("responses-request", "{}").is_err());
    assert!(plan("completions-request", r#"{"unknown":1}"#).is_err());
    for kind in [
        "bedrock-cache",
        "bedrock-request",
        "bedrock-thinking",
        "google-thinking",
        "google-request",
    ] {
        assert!(plan(kind, "{}").is_err(), "{kind} accepted empty facts");
        assert!(
            plan(kind, r#"{"unknown":1}"#).is_err(),
            "{kind} accepted unknown facts"
        );
    }
    // A reasoning plan of its own needs the model's thinking levels; without them it is refused, not guessed.
    let reasoning = r#"{"model":{"maxTokens":4096},"compat":{"supportsReasoningEffort":true,"thinkingFormat":"openai"},"options":{}}"#;
    assert!(plan("completions-reasoning", reasoning).is_err());
    // A budget plan needs the context size; without it the plan is refused, not guessed.
    let facts = r#"{"model":{"reasoning":true,"maxTokens":64000,"contextWindow":200000},"reasoning":"high"}"#;
    assert!(plan("anthropic-thinking", facts).is_err());
}
