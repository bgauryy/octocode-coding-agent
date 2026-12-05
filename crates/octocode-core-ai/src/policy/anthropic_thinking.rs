//! Anthropic thinking policy: what a simple reasoning level becomes (`plan_thinking`), and the thinking parameters,
//! body rewrite and sampling a request carries (`plan_request`). Facts in, plan out.

use serde::Deserialize;
use serde_json::{Map, Number, Value, json};

use super::levels::{Budgets, Entry, LevelMap, Levels, budget_for, entry, unsupported};
use super::{js_less, number};

/// Tokens always left for the answer when the thinking budget shares `max_tokens`.
const ANSWER_TOKENS: f64 = 1024.0;
/// Anthropic's smallest accepted `budget_tokens`.
const MIN_THINKING_BUDGET: f64 = 1024.0;
/// Room kept between the context and the window.
const CONTEXT_SAFETY_TOKENS: f64 = 4096.0;
/// Version from which the API rejects `temperature` next to thinking-capable models.
const TEMPERATURE_REMOVED_FROM: &str = "2026-10-21";
const DEFAULT_VERSION: &str = "2023-06-01";

/// The levels a model can be asked for, and the level a request for one is sent as (`levels.rs`); an Anthropic model
/// always has levels.
fn clamp_level(reasoning: bool, map: Option<&LevelMap>, level: &str) -> String {
    Levels::new(reasoning, map, false).clamp(level)
}

/// The level a request to think at `level` is sent as; none when the map leaves no level to think at.
fn effort_level(reasoning: bool, map: Option<&LevelMap>, level: &str) -> Option<String> {
    Levels::new(reasoning, map, false).effort_level(level)
}

/// The `effort` a level maps to: the model's own value for the clamped level, else the nearest of low, medium, high.
fn map_effort(reasoning: bool, map: Option<&LevelMap>, level: &str) -> Option<String> {
    let effective = effort_level(reasoning, map, level)?;
    if let Entry::Value(mapped) = entry(map, &effective) {
        return Some(mapped.to_owned());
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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThinkingModel {
    pub reasoning: bool,
    pub max_tokens: f64,
    pub context_window: f64,
    #[serde(default)]
    pub thinking_level_map: Option<LevelMap>,
    #[serde(default)]
    pub off_thinking_type: Option<String>,
    #[serde(default)]
    pub force_adaptive_thinking: Option<bool>,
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
    #[serde(default)]
    pub context_tokens: Option<f64>,
}

/// Halves a thinking budget until it fits under `max_tokens` with room for the answer. `budget_tokens` is rendered into
/// the prompt, so every change invalidates the cached messages; halving changes it only a few times. Zero means
/// "answer without thinking".
pub(super) fn fit_budget(budget: f64, max_tokens: f64) -> f64 {
    let room = max_tokens - ANSWER_TOKENS;
    let mut fitted = budget;
    while fitted > room && fitted >= MIN_THINKING_BUDGET * 2.0 {
        fitted = (fitted / 2.0).floor();
    }
    if fitted <= room && fitted >= MIN_THINKING_BUDGET {
        fitted
    } else {
        0.0
    }
}

/// The output limit and thinking budget a budget-style plan sends, and the budget it asked for once fitted to the model.
pub(super) struct BudgetFit {
    pub max_tokens: f64,
    pub sent: f64,
    pub requested: f64,
}

/// The model's response ceiling and context window.
#[derive(Clone, Copy)]
pub(super) struct ModelLimits {
    pub max_tokens: f64,
    pub context_window: f64,
}

/// Fits the requested budget under the response ceiling and the context window. Shared by the Anthropic and Bedrock
/// plans so the budget in the cached prefix is computed once.
pub(super) fn fit_request(
    requested_budget: f64,
    limits: ModelLimits,
    base_max_tokens: Option<f64>,
    context_tokens: Option<f64>,
) -> Result<BudgetFit, String> {
    let model = limits;
    let mut budget = requested_budget;
    let adjusted = match base_max_tokens {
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
        let context =
            context_tokens.ok_or("contextTokens is required for a budget thinking plan")?;
        let available = model.context_window - context - CONTEXT_SAFETY_TOKENS;
        output_limit.min(available.max(1.0))
    };
    Ok(BudgetFit {
        max_tokens,
        sent: fit_budget(budget, max_tokens),
        requested: fit_budget(requested_budget, model.max_tokens),
    })
}

/// Decides thinking enabled, effort, budget and output limit for a simple request.
pub fn plan_thinking(facts: &ThinkingFacts) -> Result<Value, String> {
    let model = &facts.model;
    let map = model.thinking_level_map.as_ref();
    let Some(level) = facts.reasoning.as_deref().filter(|l| !l.is_empty()) else {
        let between_tools = model.off_thinking_type.as_deref() == Some("between_tools");
        let lowest = if model.reasoning && unsupported(map, "off") && !between_tools {
            clamp_level(model.reasoning, map, "minimal")
        } else {
            "off".to_owned()
        };
        let least = (lowest != "off")
            .then(|| map_effort(model.reasoning, map, &lowest))
            .flatten();
        let mut plan = Map::new();
        plan.insert("thinkingEnabled".into(), json!(false));
        if let Some(effort) = least {
            plan.insert("effort".into(), json!(effort));
        }
        return Ok(Value::Object(plan));
    };
    if model.force_adaptive_thinking == Some(true) {
        let mut plan = Map::new();
        plan.insert("thinkingEnabled".into(), json!(true));
        if let Some(effort) = map_effort(model.reasoning, map, level) {
            plan.insert("effort".into(), json!(effort));
        }
        return Ok(Value::Object(plan));
    }
    let limits = ModelLimits {
        max_tokens: model.max_tokens,
        context_window: model.context_window,
    };
    let requested_budget = budget_for(level, facts.thinking_budgets.as_ref())?;
    let fit = fit_request(
        requested_budget,
        limits,
        facts.base_max_tokens,
        facts.context_tokens,
    )?;
    let (max_tokens, sent, requested) = (fit.max_tokens, fit.sent, fit.requested);
    let mut plan = Map::new();
    plan.insert("maxTokens".into(), number(max_tokens));
    plan.insert("thinkingEnabled".into(), json!(sent != 0.0));
    if sent != 0.0 {
        plan.insert("thinkingBudgetTokens".into(), number(sent));
    }
    if sent < requested {
        plan.insert(
            "thinkingBudgetReduction".into(),
            json!({ "requested": number(requested), "sent": number(sent) }),
        );
    }
    Ok(Value::Object(plan))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestModel {
    pub reasoning: bool,
    #[serde(default)]
    pub thinking_level_map: Option<LevelMap>,
    #[serde(default)]
    pub off_thinking_type: Option<String>,
    #[serde(default)]
    pub force_adaptive_thinking: Option<bool>,
    #[serde(default)]
    pub supports_mid_convo_effort: Option<bool>,
    #[serde(default)]
    pub default_effort: Option<String>,
    pub supports_temperature: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestOptions {
    #[serde(default)]
    pub thinking_enabled: Option<bool>,
    #[serde(default)]
    pub thinking_display: Option<String>,
    #[serde(default)]
    pub thinking_budget_tokens: Option<Number>,
    #[serde(default)]
    pub effort: Option<String>,
    #[serde(default)]
    pub temperature: Option<Number>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestFacts {
    pub model: RequestModel,
    pub options: RequestOptions,
    pub version_headers: Vec<Option<String>>,
}

/// Decides the thinking parameters (SDK provider options and the body rewrite) and whether `temperature` is sent.
pub fn plan_request(facts: &RequestFacts) -> Result<Value, String> {
    let (model, options) = (&facts.model, &facts.options);
    let map = model.thinking_level_map.as_ref();
    let off = options.thinking_enabled == Some(false);
    let between_tools =
        model.reasoning && off && model.off_thinking_type.as_deref() == Some("between_tools");
    let disabled = model.reasoning && off && !unsupported(map, "off") && !between_tools;
    let thinks = !between_tools
        && model.reasoning
        && (options.thinking_enabled == Some(true) || (off && unsupported(map, "off")));
    let managed = model.supports_mid_convo_effort == Some(true) && !disabled && !between_tools;
    let display = options.thinking_display.as_deref().unwrap_or("summarized");
    let budget = options.thinking_budget_tokens.as_ref();
    let adaptive = managed || (thinks && model.force_adaptive_thinking == Some(true));

    // The SDK's thinking schema predates between_tools; the body rewrite writes the real value.
    let provider_thinking = if disabled {
        Some(json!({ "type": "disabled" }))
    } else if between_tools {
        Some(json!({ "type": "adaptive" }))
    } else if adaptive {
        let mut thinking = json!({ "type": "adaptive", "display": display });
        if managed {
            thinking["blockBinding"] = json!({ "prefixMismatchBehavior": "drop_block" });
        }
        Some(thinking)
    } else if thinks {
        let tokens = budget
            .and_then(Number::as_f64)
            .filter(|t| *t != 0.0 && !t.is_nan())
            .map_or_else(|| number(1024.0), number);
        Some(json!({ "type": "enabled", "budgetTokens": tokens }))
    } else {
        None
    };
    let requested_effort = options.effort.as_deref().filter(|e| !e.is_empty());
    let effort = match requested_effort {
        Some(e) if between_tools && e != "xhigh" && e != "max" => Some(e.to_owned()),
        _ if managed => Some(
            model
                .default_effort
                .clone()
                .unwrap_or_else(|| "high".to_owned()),
        ),
        Some(e) if thinks => Some(e.to_owned()),
        _ => None,
    };
    // SDK model catalog defaults must not override explicit compatibility policy.
    let body_thinking = match &provider_thinking {
        None => json!("delete"),
        Some(thinking) if thinking["type"] == "enabled" => json!({
            "type": "enabled",
            "budget_tokens": budget.map_or_else(|| json!(1024), |n| Value::Number(n.clone())),
            "display": display,
        }),
        Some(_) if disabled => json!({ "type": "disabled" }),
        Some(_) if between_tools => json!({ "type": "between_tools" }),
        Some(_) => json!("keep"),
    };
    // The last header wins; a null value removes the header, which sends `temperature` like an empty version.
    let version = facts
        .version_headers
        .last()
        .map_or(Some(DEFAULT_VERSION), Option::as_deref);
    let send_temperature = !thinks
        && !managed
        && model.supports_temperature
        && version.is_none_or(|v| v.is_empty() || js_less(v, TEMPERATURE_REMOVED_FROM));

    let mut plan = Map::new();
    if let Some(thinking) = provider_thinking {
        plan.insert("providerThinking".into(), thinking);
    }
    if let Some(effort) = effort {
        plan.insert("effort".into(), json!(effort));
    }
    plan.insert("bodyThinking".into(), body_thinking);
    // Mid-conversation effort: the model manages thinking, so message mapping adds an effort update after each reply.
    plan.insert("managed".into(), json!(managed));
    if let (true, Some(temperature)) = (send_temperature, options.temperature.as_ref()) {
        plan.insert("temperature".into(), Value::Number(temperature.clone()));
    }
    Ok(Value::Object(plan))
}
