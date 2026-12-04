//! The output limit the SDK is asked for, shared by every protocol.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::number;

/// Bedrock's Kimi K3.1 reply budget never exceeds this many tokens.
const KIMI_K3_MAX_TOKENS: f64 = 131_072.0;
/// The reply budget Kimi K3.1 gets when the caller names none.
const KIMI_DEFAULT_REPLY: f64 = 8192.0;
/// The Responses APIs reject a cap below this.
const RESPONSES_MIN_OUTPUT: f64 = 16.0;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OutputLimitFacts {
    pub api: String,
    pub max_tokens: f64,
    #[serde(default)]
    pub requested: Option<f64>,
    pub bedrock_kimi31: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputLimitPlan {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_output_tokens: Option<Value>,
}

/// Bedrock's reply budget for models that burn quota on output; the model's own limit for Anthropic and Bedrock when
/// none is requested; a floor of 16 for the Responses APIs; the request unchanged otherwise.
pub fn plan_output_limit(facts: &OutputLimitFacts) -> Result<OutputLimitPlan, String> {
    let limit = if facts.bedrock_kimi31 {
        Some(
            facts
                .requested
                .unwrap_or(KIMI_DEFAULT_REPLY)
                .min(facts.max_tokens)
                .min(KIMI_K3_MAX_TOKENS),
        )
    } else if facts.api == "anthropic-messages" || facts.api == "bedrock-converse-stream" {
        Some(facts.requested.unwrap_or(facts.max_tokens))
    } else if facts.api.ends_with("responses")
        && facts.requested.is_some_and(|r| r != 0.0 && !r.is_nan())
    {
        facts.requested.map(|r| r.max(RESPONSES_MIN_OUTPUT))
    } else {
        facts.requested
    };
    Ok(OutputLimitPlan {
        max_output_tokens: limit.map(number),
    })
}
