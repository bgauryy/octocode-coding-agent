//! OpenAI Chat Completions thinking policy: which fields a reasoning request carries for each thinking format (the
//! switch over `thinkingFormat`), the effort, the thinking budget and the chat template values. Facts in, plan out.

use serde::Deserialize;
use serde_json::{Map, Value, json};

use super::levels::{
    Budgets, Entry, LevelFacts, LevelMap, Levels, budget_for, budget_reduction,
    clamp_budget_to_answer_room, entry, unsupported,
};
use super::number;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReasoningModel {
    pub max_tokens: f64,
    #[serde(default)]
    pub host_reasoning_off_effort: Option<String>,
    #[serde(default)]
    pub bedrock_effort_levels: Option<LevelMap>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReasoningCompat {
    pub supports_reasoning_effort: bool,
    pub thinking_format: String,
    #[serde(default)]
    pub thinking_token_budget_field: Option<String>,
    #[serde(default)]
    pub chat_template: Option<Map<String, Value>>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReasoningOptions {
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub max_tokens: Option<f64>,
    #[serde(default)]
    pub thinking_budgets: Option<Budgets>,
}

/// The reasoning facts. `levels` is the model's thinking levels: stated by a reasoning plan of its own, and absent when
/// the facts ride in a request, which states them once for its sampling too.
#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ReasoningFacts {
    #[serde(default)]
    pub levels: Option<LevelFacts>,
    pub model: ReasoningModel,
    pub compat: ReasoningCompat,
    pub options: ReasoningOptions,
}

/// JavaScript truthiness of an optional JSON value.
fn truthy(value: Option<&Value>) -> bool {
    match value {
        None | Some(Value::Null) => false,
        Some(Value::Bool(flag)) => *flag,
        Some(Value::Number(n)) => n.as_f64().is_some_and(|f| f != 0.0 && !f.is_nan()),
        Some(Value::String(text)) => !text.is_empty(),
        Some(_) => true,
    }
}

/// The values of a chat template: scalars as they are, `$var` entries as the request's enabled flag, budget or effort.
/// Returns the values and how many entries the template had (an entry whose value is absent still counts, as the
/// object it came from has the key).
fn template_values(
    template: &Map<String, Value>,
    enabled: bool,
    budget: Option<f64>,
    requested: Option<&str>,
) -> (Map<String, Value>, usize) {
    let mut values = Map::new();
    let mut entries = 0;
    for (key, value) in template {
        let object = matches!(value, Value::Object(_) | Value::Array(_));
        if !object {
            values.insert(key.clone(), value.clone());
            entries += 1;
            continue;
        }
        if !enabled && truthy(value.get("omitWhenOff")) {
            continue;
        }
        entries += 1;
        let picked = match value.get("$var").and_then(Value::as_str) {
            Some("thinking.enabled") => Some(json!(enabled)),
            Some("thinking.budget") => budget.map(number),
            _ => requested.map(|effort| json!(effort)),
        };
        if let Some(picked) = picked {
            values.insert(key.clone(), picked);
        }
    }
    (values, entries)
}

/// The thinking-format switch: which fields a reasoning request carries, for the model's `thinkingFormat`.
pub fn reasoning(
    levels: Levels<'_>,
    map: Option<&LevelMap>,
    facts: &ReasoningFacts,
) -> Result<Value, String> {
    let (model, compat, options) = (&facts.model, &facts.compat, &facts.options);
    let level = options
        .reasoning_effort
        .as_deref()
        .filter(|l| !l.is_empty());
    let enabled = level.is_some();
    let requested: Option<String> = if let Some(table) = &model.bedrock_effort_levels {
        Some(
            table
                .get(level.unwrap_or("off"))
                .and_then(Value::as_str)
                .unwrap_or("low")
                .to_owned(),
        )
    } else if let Some(level) = level {
        levels
            .effort_value(level)
            .or_else(|| levels.effort_level(level))
    } else if unsupported(map, "off") {
        None
    } else {
        match entry(map, "off") {
            Entry::Value(text) => Some(text.to_owned()),
            _ => model.host_reasoning_off_effort.clone(),
        }
    };
    let off_allowed = !unsupported(map, "off");
    let mut sent = compat
        .supports_reasoning_effort
        .then(|| requested.clone())
        .flatten();
    let mut set = Map::new();
    match compat.thinking_format.as_str() {
        "zai" => {
            if !enabled {
                sent = None;
            }
            set.insert(
                "thinking".into(),
                if enabled {
                    json!({ "type": "enabled", "clear_thinking": false })
                } else {
                    json!({ "type": "disabled" })
                },
            );
        }
        "deepseek" => {
            if enabled || off_allowed {
                set.insert(
                    "thinking".into(),
                    json!({ "type": if enabled { "enabled" } else { "disabled" } }),
                );
            }
        }
        "qwen" => {
            set.insert("enable_thinking".into(), json!(enabled));
        }
        "qwen-chat-template" => {
            set.insert(
                "chat_template_kwargs".into(),
                json!({ "enable_thinking": enabled, "preserve_thinking": true }),
            );
            sent = None;
        }
        "openrouter" => {
            if enabled || off_allowed {
                set.insert(
                    "reasoning".into(),
                    json!({ "effort": requested.as_deref().unwrap_or("none") }),
                );
            }
            sent = None;
        }
        "ant-ling" => {
            if let Some(level) = level
                && let Entry::Value(mapped) = entry(map, level)
            {
                set.insert("reasoning".into(), json!({ "effort": mapped }));
            }
            sent = None;
        }
        "together" => {
            set.insert("reasoning".into(), json!({ "enabled": enabled }));
        }
        "string-thinking" => {
            if enabled || off_allowed {
                set.insert(
                    "thinking".into(),
                    json!(requested.as_deref().unwrap_or("none")),
                );
            }
            sent = None;
        }
        _ => {}
    }
    let answer_room = options.max_tokens.unwrap_or(model.max_tokens);
    let budget = match level {
        Some(level) => Some(clamp_budget_to_answer_room(
            budget_for(level, options.thinking_budgets.as_ref())?,
            answer_room,
        )),
        None => None,
    };
    let budget_field = compat
        .thinking_token_budget_field
        .as_deref()
        .filter(|f| !f.is_empty());
    if let (Some(field), Some(budget)) = (budget_field, budget)
        && budget > 0.0
    {
        set.insert(field.into(), number(budget));
    }
    let template_field = match compat.thinking_format.as_str() {
        "baseten" => Some("chat_template_args"),
        "chat-template" => Some("chat_template_kwargs"),
        _ => None,
    };
    if let Some(field) = template_field {
        let empty = Map::new();
        let template = compat.chat_template.as_ref().unwrap_or(&empty);
        let (values, entries) = template_values(template, enabled, budget, requested.as_deref());
        if entries > 0 {
            set.insert(field.into(), Value::Object(values));
        }
    }
    let mut plan = Map::new();
    if let Some(effort) = sent {
        plan.insert("effort".into(), json!(effort));
    }
    plan.insert("set".into(), Value::Object(set));
    if let (Some(level), Some(_)) = (level, budget_field) {
        let custom = options.thinking_budgets.as_ref();
        let wanted = budget_for(level, custom)?;
        let requested_budget = clamp_budget_to_answer_room(wanted, model.max_tokens);
        let sent_budget = clamp_budget_to_answer_room(wanted, answer_room);
        if let Some((requested, sent)) = budget_reduction(requested_budget, sent_budget) {
            plan.insert(
                "budgetReduction".into(),
                json!({ "requested": number(requested), "sent": number(sent) }),
            );
        }
    }
    Ok(Value::Object(plan))
}

pub fn plan_reasoning(facts: &ReasoningFacts) -> Result<Value, String> {
    let levels = facts
        .levels
        .as_ref()
        .ok_or("a reasoning plan needs the model's thinking levels")?;
    reasoning(
        Levels::from(levels),
        levels.thinking_level_map.as_ref(),
        facts,
    )
}
