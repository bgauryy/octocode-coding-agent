//! Bedrock Converse thinking policy: what a simple reasoning level becomes (`plan_thinking`), and the model-specific
//! request fields and sampling rule of a request (`plan_request`). Facts in, plan out. The cache points are
//! `bedrock_cache.rs`. Which family a model belongs to (Claude, adaptive, Nova 2, `gpt-oss`) is a name-based rule
//! TypeScript owns; the facts carry the answers.

use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::anthropic_thinking::fit_budget;
use super::levels::{Budgets, LevelMap, Levels, budget_for};
use super::number;

/// Tokens always left for the answer when a thinking budget shares the response ceiling.
const ANSWER_TOKENS: f64 = 1024.0;
/// Room kept between the context and the window.
const CONTEXT_SAFETY_TOKENS: f64 = 4096.0;
/// The beta that lets a request bind replayed thinking blocks to the prompt and tools they were made with.
const THINKING_BINDING_BETA: &str = "thinking-binding-controls-2026-08-01";
const INTERLEAVED_THINKING_BETA: &str = "interleaved-thinking-2025-05-14";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestModel {
    pub id: String,
    pub reasoning: bool,
    #[serde(default)]
    pub thinking_level_map: Option<LevelMap>,
    /// Nova 2: reasoning is a `reasoningConfig`, and high reasoning takes no sampling fields.
    pub nova2: bool,
    /// An Anthropic Claude model.
    pub claude: bool,
    /// A Claude model that thinks adaptively, with an effort instead of a budget.
    pub adaptive: bool,
    /// The model accepts `thinking.block_binding`.
    pub block_binding: bool,
    /// The model takes `xhigh` effort natively.
    pub native_xhigh: bool,
    pub gpt_oss: bool,
    pub gpt: bool,
    /// The flat effort of a model that always sends `reasoning_effort` (Kimi, GLM), one value per level.
    #[serde(default)]
    pub effort_table: Option<LevelMap>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestOptions {
    #[serde(default)]
    pub reasoning: Option<String>,
    #[serde(default)]
    pub thinking_display: Option<String>,
    #[serde(default)]
    pub thinking_budgets: Option<Budgets>,
    #[serde(default)]
    pub interleaved_thinking: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestFacts {
    pub model: RequestModel,
    pub options: RequestOptions,
    /// The region the request is configured for, when one is.
    #[serde(default)]
    pub region: Option<String>,
}

fn levels(model: &RequestModel) -> Levels<'_> {
    Levels::new(model.reasoning, model.thinking_level_map.as_ref(), false)
}

/// gpt-oss and Nova 2 take only low, medium and high.
fn oss_effort(level: &str) -> Result<&'static str, String> {
    match level {
        "minimal" | "low" => Ok("low"),
        "medium" => Ok("medium"),
        "high" | "xhigh" | "max" => Ok("high"),
        other => Err(format!("unknown reasoning level: {other}")),
    }
}

/// The effort a Claude level maps to: `xhigh` where the model takes it, else the model's own value for the clamped
/// level, else the nearest of low, medium and high; none when the map leaves no level to think at.
fn claude_effort(model: &RequestModel, level: &str) -> Option<String> {
    if level == "xhigh" && model.native_xhigh {
        return Some("xhigh".to_owned());
    }
    let levels = levels(model);
    let effective = levels.effort_level(level)?;
    if let Some(mapped) = levels.effort_value(level) {
        return Some(mapped);
    }
    Some(
        match effective.as_str() {
            "minimal" | "low" => "low",
            "medium" => "medium",
            _ => "high",
        }
        .to_owned(),
    )
}

fn gov_cloud(facts: &RequestFacts) -> bool {
    let id = facts.model.id.to_lowercase();
    facts
        .region
        .as_deref()
        .is_some_and(|region| region.to_lowercase().starts_with("us-gov-"))
        || id.starts_with("us-gov.")
        || id.starts_with("arn:aws-us-gov:")
}

fn claude_fields(facts: &RequestFacts, level: &str) -> Result<Value, String> {
    let (model, options) = (&facts.model, &facts.options);
    // GovCloud Bedrock rejects the Claude `thinking.display` field and the block binding.
    let gov = gov_cloud(facts);
    let display = (!gov).then(|| {
        options
            .thinking_display
            .clone()
            .unwrap_or_else(|| "summarized".to_owned())
    });
    let binding = !gov && model.block_binding;
    let mut fields = Map::new();
    if model.adaptive {
        let mut thinking = Map::new();
        thinking.insert("type".into(), json!("adaptive"));
        if let Some(display) = display {
            thinking.insert("display".into(), json!(display));
        }
        if binding {
            thinking.insert(
                "block_binding".into(),
                json!({ "prefix_mismatch_behavior": "drop_block" }),
            );
        }
        fields.insert("thinking".into(), Value::Object(thinking));
        if let Some(effort) = claude_effort(model, level) {
            fields.insert("output_config".into(), json!({ "effort": effort }));
        }
        if binding {
            fields.insert("anthropic_beta".into(), json!([THINKING_BINDING_BETA]));
        }
    } else {
        let mut thinking = Map::new();
        thinking.insert("type".into(), json!("enabled"));
        thinking.insert(
            "budget_tokens".into(),
            number(budget_for(level, options.thinking_budgets.as_ref())?),
        );
        if let Some(display) = display {
            thinking.insert("display".into(), json!(display));
        }
        fields.insert("thinking".into(), Value::Object(thinking));
        if options.interleaved_thinking.unwrap_or(true) {
            fields.insert("anthropic_beta".into(), json!([INTERLEAVED_THINKING_BETA]));
        }
    }
    Ok(Value::Object(fields))
}

/// The `additionalModelRequestFields` of the request: the model's own reasoning controls; none for a model that takes
/// none or a request that sets no reasoning.
fn request_fields(facts: &RequestFacts) -> Result<Option<Value>, String> {
    let (model, options) = (&facts.model, &facts.options);
    let reasoning = options
        .reasoning
        .as_deref()
        .filter(|level| !level.is_empty());
    if let Some(table) = &model.effort_table {
        let effort = match table.get(reasoning.unwrap_or("off")) {
            None | Some(Value::Null) => json!("low"),
            Some(value) => value.clone(),
        };
        return Ok(Some(json!({ "reasoning_effort": effort })));
    }
    let Some(level) = reasoning.filter(|_| model.reasoning) else {
        return Ok(None);
    };
    if model.nova2 {
        return Ok(Some(json!({
            "reasoningConfig": { "type": "enabled", "maxReasoningEffort": oss_effort(level)? }
        })));
    }
    if model.claude {
        return claude_fields(facts, level).map(Some);
    }
    if model.gpt_oss {
        return Ok(Some(json!({ "reasoning_effort": oss_effort(level)? })));
    }
    if model.gpt {
        let levels = levels(model);
        let effort = levels
            .effort_value(level)
            .or_else(|| {
                levels.effort_level(level).map(|effective| {
                    if effective == "minimal" {
                        "low".to_owned()
                    } else {
                        effective
                    }
                })
            })
            .filter(|effort| !effort.is_empty());
        return Ok(Some(match effort {
            Some(effort) => json!({ "reasoning": { "effort": effort } }),
            None => json!({}),
        }));
    }
    if model
        .thinking_level_map
        .as_ref()
        .is_some_and(|map| map.values().all(Value::is_null))
    {
        return Err(format!(
            "Bedrock Converse has no configurable reasoning effort for {}. Leave effort automatic for this route.",
            model.id
        ));
    }
    Ok(None)
}

/// The request-level decisions of one Bedrock call: the model's reasoning fields, and whether Nova 2 at high reasoning
/// drops `temperature` and `top_p`.
pub fn plan_request(facts: &RequestFacts) -> Result<Value, String> {
    let mut plan = Map::new();
    if let Some(fields) = request_fields(facts)? {
        plan.insert("additionalModelRequestFields".into(), fields);
    }
    let high = matches!(
        facts.options.reasoning.as_deref(),
        Some("high" | "xhigh" | "max")
    );
    plan.insert("dropSampling".into(), json!(facts.model.nova2 && high));
    Ok(Value::Object(plan))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThinkingModel {
    pub reasoning: bool,
    pub claude: bool,
    pub adaptive: bool,
    pub max_tokens: f64,
    pub context_window: f64,
    #[serde(default)]
    pub thinking_level_map: Option<LevelMap>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThinkingFacts {
    pub model: ThinkingModel,
    #[serde(default)]
    pub reasoning: Option<String>,
    #[serde(default)]
    pub thinking_budgets: Option<Budgets>,
    #[serde(default)]
    pub base_max_tokens: Option<f64>,
    /// The estimated context size; present only when the budget path needs it.
    #[serde(default)]
    pub context_tokens: Option<f64>,
}

/// Decides the reasoning level, budgets and output limit of a simple request.
pub fn plan_thinking(facts: &ThinkingFacts) -> Result<Value, String> {
    let model = &facts.model;
    let mut plan = Map::new();
    let Some(level) = facts.reasoning.as_deref().filter(|level| !level.is_empty()) else {
        return Ok(Value::Object(plan));
    };
    if !model.claude {
        let clamped =
            Levels::new(model.reasoning, model.thinking_level_map.as_ref(), false).clamp(level);
        if clamped != "off" {
            plan.insert("reasoning".into(), json!(clamped));
        }
        return Ok(Value::Object(plan));
    }
    if model.adaptive {
        plan.insert("reasoning".into(), json!(level));
        if let Some(budgets) = &facts.thinking_budgets {
            plan.insert("thinkingBudgets".into(), Value::Object(budgets.to_map()));
        }
        return Ok(Value::Object(plan));
    }
    let requested_budget = budget_for(level, facts.thinking_budgets.as_ref())?;
    let mut budget = requested_budget;
    let adjusted = match facts.base_max_tokens {
        None => model.max_tokens,
        Some(base) => (base + budget).min(model.max_tokens),
    };
    if adjusted <= budget {
        budget = budget.min((adjusted - ANSWER_TOKENS).max(0.0));
    }
    let output_limit = adjusted.min(model.max_tokens).max(1.0);
    let max_tokens = if model.context_window <= 0.0 {
        output_limit
    } else {
        let context = facts
            .context_tokens
            .ok_or("contextTokens is required for a budget thinking plan")?;
        output_limit.min((model.context_window - context - CONTEXT_SAFETY_TOKENS).max(1.0))
    };
    let sent = fit_budget(budget, max_tokens);
    let requested = fit_budget(requested_budget, model.max_tokens);
    plan.insert("maxTokens".into(), number(max_tokens));
    if sent != 0.0 {
        plan.insert("reasoning".into(), json!(level));
    }
    if sent < requested {
        plan.insert(
            "thinkingBudgetReduction".into(),
            json!({ "requested": number(requested), "sent": number(sent) }),
        );
    }
    let mut budgets = facts
        .thinking_budgets
        .as_ref()
        .map_or_else(Map::new, Budgets::to_map);
    let clamped = if level == "xhigh" || level == "max" {
        "high"
    } else {
        level
    };
    budgets.insert(clamped.into(), number(sent));
    plan.insert("thinkingBudgets".into(), Value::Object(budgets));
    Ok(Value::Object(plan))
}
