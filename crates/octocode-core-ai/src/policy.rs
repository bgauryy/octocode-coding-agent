//! Model policy: the decisions an adapter makes before it builds a request, whether a failed request is retried
//! (`retry`), and the context decisions of a session (`context-room`, `compaction-trigger`, `compaction-cut`), as pure
//! functions from facts to a plan.
//! TypeScript extracts the facts (`policy-facts.ts` of the Anthropic adapter, `responses-facts.ts` and
//! `completions-facts.ts` of the OpenAI adapters in `packages/ai`) and applies the plan; the
//! functions here decide, for Anthropic, OpenAI Responses, OpenAI Chat Completions, Bedrock Converse and Gemini. Both sides are JSON, and
//! `fixtures/plans/` pins them: each fixture line is one set of facts and the plan the decision must return for it.

pub mod anthropic;
pub mod anthropic_thinking;
pub mod bash_plan;
pub mod bedrock;
pub mod bedrock_cache;
pub mod completions_reasoning;
pub mod context;
pub mod cooldown;
pub mod gate_steps;
pub mod google;
pub mod levels;
pub mod loop_guard;
pub mod openai_completions;
pub mod openai_responses;
pub mod output_limit;
pub mod queue_drain;
pub mod request_budget;
pub mod retry;
pub mod tool_abort;

use serde::Serialize;
use serde::de::DeserializeOwned;

/// Decides the plan of `kind` from `facts_json` and returns it as JSON. Unknown kinds and facts that do not match the
/// kind's shape are errors, never a default plan.
pub fn plan(kind: &str, facts_json: &str) -> Result<String, String> {
    match kind {
        "anthropic-cache" => run(facts_json, anthropic::plan_cache),
        "anthropic-thinking" => run(facts_json, anthropic_thinking::plan_thinking),
        "anthropic-request" => run(facts_json, anthropic_thinking::plan_request),
        "output-limit" => run(facts_json, output_limit::plan_output_limit),
        "responses-request" => run(facts_json, openai_responses::plan_request),
        "responses-limits" => run(facts_json, openai_responses::plan_limits),
        "completions-marks" => run(facts_json, openai_completions::plan_marks),
        "completions-reasoning" => run(facts_json, completions_reasoning::plan_reasoning),
        "completions-request" => run(facts_json, openai_completions::plan_request),
        "bedrock-cache" => run(facts_json, bedrock_cache::plan_cache),
        "bedrock-request" => run(facts_json, bedrock::plan_request),
        "bedrock-thinking" => run(facts_json, bedrock::plan_thinking),
        "google-thinking" => run(facts_json, google::plan_thinking),
        "google-request" => run(facts_json, google::plan_request),
        "retry" => run(facts_json, retry::plan_retry),
        "request-budget" => run(facts_json, request_budget::plan_budget),
        "loop-guard" => run(facts_json, loop_guard::plan_loop),
        "gate-steps" => run(facts_json, gate_steps::plan_steps),
        "queue-drain" => run(facts_json, queue_drain::plan_drain),
        "cooldown-record" => run(facts_json, cooldown::plan_record),
        "cooldown-wait" => run(facts_json, cooldown::plan_wait),
        "stagger-pays" => run(facts_json, cooldown::plan_pays),
        "thinking-level" => run(facts_json, levels::plan_level),
        "context-room" => run(facts_json, context::plan_room),
        "compaction-trigger" => run(facts_json, context::plan_trigger),
        "compaction-cut" => run(facts_json, context::plan_cut),
        "bash-plan" => run(facts_json, bash_plan::plan_bash),
        "tool-abort" => run(facts_json, tool_abort::plan_abort),
        other => Err(format!("unknown model plan kind: {other}")),
    }
}

fn run<F, P>(
    facts_json: &str,
    decide: impl FnOnce(&F) -> Result<P, String>,
) -> Result<String, String>
where
    F: DeserializeOwned,
    P: Serialize,
{
    let facts: F =
        serde_json::from_str(facts_json).map_err(|e| format!("invalid plan facts: {e}"))?;
    let plan = decide(&facts)?;
    serde_json::to_string(&plan).map_err(|e| e.to_string())
}

/// A JavaScript number as JSON: an integer when it is one, so a plan compares equal to what `JSON.stringify` writes.
#[allow(clippy::cast_possible_truncation)]
pub(crate) fn number(value: f64) -> serde_json::Value {
    if value.is_finite() && value.fract() == 0.0 && value.abs() < 9.0e15 {
        serde_json::Value::from(value as i64)
    } else {
        serde_json::Value::from(value)
    }
}

/// JavaScript's `<` on two strings: by UTF-16 code unit, not by byte.
pub(crate) fn js_less(a: &str, b: &str) -> bool {
    a.encode_utf16().lt(b.encode_utf16())
}

#[cfg(test)]
mod fixtures;
