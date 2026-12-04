//! Gemini thinking policy: what a simple reasoning level becomes in the adapter's options (`plan_thinking`), and the
//! `thinkingConfig` a request carries (`plan_request`). Facts in, plan out. Which wire format a model uses (a level or a
//! budget) and its family's budgets are name-based rules TypeScript owns; the facts carry the answers.

use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::levels::{Budgets, LevelMap, Levels};
use super::number;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Model {
    pub provider: String,
    pub id: String,
    pub reasoning: bool,
    #[serde(default)]
    pub thinking_level_map: Option<LevelMap>,
    /// The model takes a discrete `thinkingLevel` instead of a `thinkingBudget`.
    pub uses_thinking_level: bool,
}

/// The default budget of each level for a Gemini 2.5 family.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FamilyBudgets {
    pub minimal: f64,
    pub low: f64,
    pub medium: f64,
    pub high: f64,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThinkingModel {
    #[serde(flatten)]
    pub model: Model,
    /// The budgets of the model's Gemini 2.5 family; absent for any other model.
    #[serde(default)]
    pub family_budgets: Option<FamilyBudgets>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ThinkingFacts {
    pub model: ThinkingModel,
    #[serde(default)]
    pub reasoning: Option<String>,
    #[serde(default)]
    pub thinking_budgets: Option<Budgets>,
}

/// JavaScript's `String(value)` of a thinking level map entry.
fn js_string(value: Option<&Value>) -> String {
    match value {
        None => "undefined".to_owned(),
        Some(Value::Null) => "null".to_owned(),
        Some(Value::String(text)) => text.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .map(|item| match item {
                Value::Null => String::new(),
                other => js_string(Some(other)),
            })
            .collect::<Vec<_>>()
            .join(","),
        Some(Value::Object(_)) => "[object Object]".to_owned(),
        Some(other) => other.to_string(),
    }
}

/// The standard Google level a Octocode level or the model's mapping for it names.
fn resolve_level(model: &Model, level: &str) -> Result<String, String> {
    let mapped = model.thinking_level_map.as_ref().and_then(|m| m.get(level));
    let resolved = match mapped {
        Some(Value::String(text)) => text.to_lowercase(),
        _ => level.to_owned(),
    };
    match resolved.as_str() {
        "minimal" | "low" | "medium" | "high" | "xhigh" => Ok(resolved),
        _ => Err(format!(
            "Unsupported Google thinking level mapping for {}/{}: {level} -> {}",
            model.provider,
            model.id,
            js_string(mapped)
        )),
    }
}

fn levels(model: &Model) -> Levels<'_> {
    Levels::new(model.reasoning, model.thinking_level_map.as_ref(), false)
}

/// The thinking options a simple reasoning level resolves to: `{enabled: false}` for none, a level for a level model, a
/// token budget otherwise.
pub fn plan_thinking(facts: &ThinkingFacts) -> Result<Value, String> {
    let model = &facts.model.model;
    let disabled = || Ok(json!({ "enabled": false }));
    let Some(requested) = facts.reasoning.as_deref().filter(|level| !level.is_empty()) else {
        return disabled();
    };
    let clamped = levels(model).clamp(requested);
    if clamped == "off" {
        return disabled();
    }
    let resolved = resolve_level(model, &clamped)?;
    if model.uses_thinking_level {
        return Ok(json!({ "enabled": true, "level": resolved.to_uppercase() }));
    }
    // Budget models top out at high; xhigh exists only on level models.
    let level = if resolved == "xhigh" {
        "high"
    } else {
        &resolved
    };
    let custom = facts.thinking_budgets.as_ref().map(Budgets::to_map);
    let budget = match custom.as_ref().and_then(|map| map.get(level)) {
        Some(value) => value.clone(),
        None => facts.model.family_budgets.as_ref().map_or(json!(-1), |b| {
            number(match level {
                "minimal" => b.minimal,
                "low" => b.low,
                "medium" => b.medium,
                _ => b.high,
            })
        }),
    };
    Ok(json!({ "enabled": true, "budgetTokens": budget }))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestThinking {
    pub enabled: bool,
    #[serde(default)]
    pub budget_tokens: Option<f64>,
    #[serde(default)]
    pub level: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestFacts {
    pub model: Model,
    #[serde(default)]
    pub thinking: Option<RequestThinking>,
}

/// JavaScript's `Number(text)`: NaN for anything that is not a numeric literal.
fn js_number(text: &str) -> f64 {
    let text = text.trim();
    if text.is_empty() {
        return 0.0;
    }
    for (prefix, radix) in [("0x", 16), ("0o", 8), ("0b", 2)] {
        if let Some(digits) = text.to_ascii_lowercase().strip_prefix(prefix) {
            #[allow(clippy::cast_precision_loss)]
            return u64::from_str_radix(digits, radix).map_or(f64::NAN, |n| n as f64);
        }
    }
    let numeric = text
        .bytes()
        .all(|b| b.is_ascii_digit() || matches!(b, b'.' | b'e' | b'E' | b'+' | b'-'));
    if numeric {
        text.parse().unwrap_or(f64::NAN)
    } else {
        f64::NAN
    }
}

/// The budget of a budget-model whose thinking is off: the model's own `off` value when it is a whole number of tokens,
/// zero otherwise; none when the model cannot turn thinking off.
fn disabled_budget(model: &Model) -> Option<f64> {
    let off = model.thinking_level_map.as_ref().and_then(|m| m.get("off"));
    let budget = match off {
        Some(Value::Null) => return None,
        None => f64::NAN,
        Some(Value::String(text)) => js_number(text),
        Some(Value::Number(n)) => n.as_f64().unwrap_or(f64::NAN),
        Some(Value::Bool(flag)) => f64::from(u8::from(*flag)),
        Some(_) => f64::NAN,
    };
    Some(
        if budget.is_finite() && budget.fract() == 0.0 && budget >= 0.0 {
            budget
        } else {
            0.0
        },
    )
}

/// Decides `thinkingConfig` (budget or level, enabled or disabled) from the adapter's thinking options: absent for a
/// model without reasoning or a request that sets no thinking.
pub fn plan_request(facts: &RequestFacts) -> Result<Value, String> {
    let model = &facts.model;
    let mut plan = Map::new();
    let Some(thinking) = facts.thinking.as_ref().filter(|_| model.reasoning) else {
        return Ok(Value::Object(plan));
    };
    let mut config = Map::new();
    if thinking.enabled {
        config.insert("includeThoughts".into(), json!(true));
        match (
            thinking.level.as_deref().filter(|l| !l.is_empty()),
            thinking.budget_tokens,
        ) {
            (Some(level), _) => {
                config.insert("thinkingLevel".into(), json!(level.to_lowercase()));
            }
            (None, Some(budget)) => {
                config.insert("thinkingBudget".into(), number(budget));
            }
            (None, None) => {}
        }
    } else if !model.uses_thinking_level {
        if let Some(budget) = disabled_budget(model) {
            config.insert("thinkingBudget".into(), number(budget));
        }
    } else {
        let fallback = levels(model).clamp("off");
        if fallback == "off" {
            config.insert("thinkingBudget".into(), json!(0));
        } else {
            config.insert(
                "thinkingLevel".into(),
                json!(resolve_level(model, &fallback)?),
            );
        }
    }
    plan.insert("thinkingConfig".into(), Value::Object(config));
    Ok(Value::Object(plan))
}
