//! OpenAI Responses policy: the reasoning effort and summary, `include`, the prompt cache key, retention and options,
//! the explicit instruction breakpoints with their lifetime, the effort update item, sampling, and which of the caller's
//! limits the model accepts. Facts in, plan out.
//!
//! The cache lifetimes mirror `CACHE_PROFILES` in `packages/ai/src/utils/cache-profile-data.ts`: explicit mode takes
//! 30m and 12h, the request-level `24h` retention belongs to the key profile, and Azure's instruction breakpoints keep
//! 30m.

use serde::{Deserialize, Deserializer};
use serde_json::{Map, Number, Value, json};

use super::anthropic::Retention;
use super::levels::{
    Entry, LevelFacts, LevelMap, Levels, SamplingFacts, entry, resolve_sampling, unsupported,
};

/// The longest prompt cache key the API takes, in code points.
const PROMPT_CACHE_KEY_MAX: usize = 64;

/// A field that may be `null` on the wire and still count as present.
fn present<'de, D: Deserializer<'de>>(deserializer: D) -> Result<Option<Value>, D::Error> {
    Value::deserialize(deserializer).map(Some)
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelFacts {
    pub azure: bool,
    #[serde(default)]
    pub reasoning: Option<bool>,
    pub accepts_reasoning_off: bool,
    pub always_include_encrypted_reasoning: bool,
    #[serde(default)]
    pub bedrock_effort_levels: Option<LevelMap>,
    pub supports_developer_role: bool,
    pub supports_strict_mode: bool,
    pub supports_temperature: bool,
    pub supports_mid_convo_effort: bool,
    pub supports_explicit_prompt_cache_mode: bool,
    pub supports_instruction_breakpoints: bool,
    pub supports_long_cache_retention: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OptionFacts {
    pub sign_in: bool,
    #[serde(default)]
    pub reasoning_effort: Option<String>,
    #[serde(default)]
    pub reasoning_summary: Option<String>,
    #[serde(default, deserialize_with = "present")]
    pub service_tier: Option<Value>,
    #[serde(default)]
    pub temperature: Option<Number>,
    pub history_retention: Retention,
    #[serde(default)]
    pub instruction_retention: Option<Retention>,
    #[serde(default)]
    pub prompt_cache_key: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SplitFacts {
    pub cached: usize,
    pub volatile: bool,
    /// The last cached block holds the workspace's own sections.
    #[serde(default)]
    pub workspace: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BodyFacts {
    pub initial_system: bool,
    #[serde(default)]
    pub split: Option<SplitFacts>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RequestFacts {
    pub levels: LevelFacts,
    pub model: ModelFacts,
    pub options: OptionFacts,
    pub sampling: SamplingFacts,
    #[serde(default)]
    pub body: Option<BodyFacts>,
}

/// The request-level cache fields and the lifetime of the instruction breakpoints.
#[derive(Default)]
struct CacheFields {
    key: Option<String>,
    retention: Option<&'static str>,
    options: Option<Map<String, Value>>,
    instruction_ttl: Option<&'static str>,
}

fn clamp_key(key: &str) -> String {
    key.chars().take(PROMPT_CACHE_KEY_MAX).collect()
}

/// The lifetime a retention gets in explicit mode: 12h for long where the model takes it, else 30m.
fn explicit_ttl(retention: Retention, long: bool) -> &'static str {
    if retention == Retention::Long && long {
        "12h"
    } else {
        "30m"
    }
}

/// Cache fields for one request. Sign in with ChatGPT takes the key only. Explicit-mode models: `none` selects explicit
/// mode with no breakpoints; instructions carry their own lifetime, and the request lifetime stays 30m unless the
/// breakpoints take no lifetime of their own (Azure), where it is the only one. Other models take a request-level
/// retention: `24h` goes out when either layer is long, on the key profile only.
fn cache_fields(model: &ModelFacts, options: &OptionFacts) -> CacheFields {
    let history = options.history_retention;
    let mut fields = CacheFields {
        key: if history == Retention::None {
            None
        } else {
            options.prompt_cache_key.as_deref().map(clamp_key)
        },
        ..CacheFields::default()
    };
    if options.sign_in {
        return fields;
    }
    let instructions = options.instruction_retention;
    let long_tier = model.supports_long_cache_retention;
    if !model.supports_explicit_prompt_cache_mode {
        let long = history == Retention::Long
            || (history != Retention::None && instructions == Some(Retention::Long));
        if long && long_tier && !model.supports_instruction_breakpoints {
            fields.retention = Some("24h");
        }
        return fields;
    }
    if history == Retention::None {
        fields.options = Some(
            json!({ "mode": "explicit" })
                .as_object()
                .cloned()
                .unwrap_or_default(),
        );
        if let Some(retention) = instructions.filter(|r| *r != Retention::None) {
            fields.instruction_ttl = Some(explicit_ttl(retention, long_tier));
        }
        return fields;
    }
    let carries_ttl = !model.azure;
    if !carries_ttl && explicit_ttl(history, long_tier) == "12h" {
        fields.options = Some(
            json!({ "ttl": "12h" })
                .as_object()
                .cloned()
                .unwrap_or_default(),
        );
    }
    // Instructions that follow a long history carry the long tier themselves.
    let tier = instructions.or((carries_ttl && history == Retention::Long).then_some(history));
    if let Some(tier) = tier.filter(|t| *t != Retention::None) {
        fields.instruction_ttl = Some(explicit_ttl(tier, long_tier));
    }
    fields
}

/// The lifetime of the 30m instruction breakpoints of an Azure model outside explicit mode, or none.
fn azure_instruction_ttl(model: &ModelFacts, options: &OptionFacts) -> Option<&'static str> {
    if model.supports_explicit_prompt_cache_mode || !model.supports_instruction_breakpoints {
        return None;
    }
    options
        .instruction_retention
        .filter(|r| *r != Retention::None)
        .map(|_| "30m")
}

fn non_empty(text: Option<&str>) -> Option<&str> {
    text.filter(|t| !t.is_empty())
}

/// The effort sent as a configuration update item instead of `reasoning.effort`: only for models that take it, never
/// for Sign in with ChatGPT.
fn effort_update(model: &ModelFacts, options: &OptionFacts, levels: &LevelFacts) -> Option<String> {
    let effort = non_empty(options.reasoning_effort.as_deref())?;
    if !model.supports_mid_convo_effort || options.sign_in {
        return None;
    }
    match entry(levels.thinking_level_map.as_ref(), effort) {
        Entry::Value(mapped) => Some(mapped.to_owned()),
        _ => Some(effort.to_owned()),
    }
}

/// Decides reasoning effort, summary and `include`, the cache fields, the instruction breakpoints, the effort update
/// and sampling.
pub fn plan_request(facts: &RequestFacts) -> Result<Value, String> {
    let (model, options) = (&facts.model, &facts.options);
    let levels = Levels::from(&facts.levels);
    let map = facts.levels.thinking_level_map.as_ref();
    let reasons = model.reasoning == Some(true);
    let effort = non_empty(options.reasoning_effort.as_deref());
    let summary = non_empty(options.reasoning_summary.as_deref());
    let requested = effort.or(summary.map(|_| "medium"));
    let cache = cache_fields(model, options);
    let update = effort_update(model, options, &facts.levels);

    let mut provider = Map::new();
    provider.insert("store".into(), json!(false));
    if let Some(reasoning) = model.reasoning {
        provider.insert("forceReasoning".into(), json!(reasoning));
    }
    provider.insert(
        "systemMessageMode".into(),
        json!(if reasons && model.supports_developer_role {
            "developer"
        } else {
            "system"
        }),
    );
    provider.insert("strictJsonSchema".into(), json!(model.supports_strict_mode));
    let mapped = requested.and_then(|r| {
        levels
            .effort_value(r)
            .or_else(|| levels.effort_level(r))
            .filter(|m| !m.is_empty())
    });
    if let Some(table) = &model.bedrock_effort_levels {
        let level = requested.unwrap_or("off");
        let value = table.get(level).and_then(Value::as_str).unwrap_or("low");
        provider.insert("reasoningEffort".into(), json!(value));
    } else if reasons {
        if let Some(mapped) = mapped {
            provider.insert(
                "reasoningEffort".into(),
                json!(if update.is_none() {
                    mapped.as_str()
                } else {
                    "medium"
                }),
            );
            provider.insert("reasoningSummary".into(), json!(summary.unwrap_or("auto")));
        } else if model.accepts_reasoning_off && !unsupported(map, "off") {
            let off = match entry(map, "off") {
                Entry::Value(text) => text,
                _ => "none",
            };
            provider.insert("reasoningEffort".into(), json!(off));
        }
    }
    if let Some(key) = &cache.key {
        provider.insert("promptCacheKey".into(), json!(key));
    }
    if let Some(retention) = cache.retention {
        provider.insert("promptCacheRetention".into(), json!(retention));
    }
    if let Some(cache_options) = &cache.options {
        provider.insert(
            "promptCacheOptions".into(),
            Value::Object(cache_options.clone()),
        );
    }
    if let Some(tier) = &options.service_tier {
        provider.insert("serviceTier".into(), tier.clone());
    }
    if reasons && (requested.is_some() || model.always_include_encrypted_reasoning) {
        provider.insert("include".into(), json!(["reasoning.encrypted_content"]));
    }

    let mut body = Map::new();
    body.insert("dropSamplingAndLimit".into(), json!(options.sign_in));
    if let (Some(temperature), true, false) = (
        &options.temperature,
        model.supports_temperature,
        options.sign_in,
    ) {
        body.insert("temperature".into(), Value::Number(temperature.clone()));
    }
    if let Some(context) = &facts.body {
        let ttl = cache.instruction_ttl.or_else(|| {
            model
                .azure
                .then(|| azure_instruction_ttl(model, options))
                .flatten()
        });
        if model.azure && cache.instruction_ttl == Some("12h") {
            let mut merged = cache.options.clone().unwrap_or_default();
            merged.insert("ttl".into(), json!("12h"));
            body.insert("promptCacheOptions".into(), Value::Object(merged));
        }
        if let (Some(ttl), true) = (ttl, context.initial_system) {
            let mut instructions = Map::new();
            instructions.insert("ttl".into(), json!(ttl));
            instructions.insert("ttlOnBreakpoint".into(), json!(!model.azure));
            if let Some(split) = &context.split {
                // The workspace block differs between workspaces: it follows the shared blocks without a breakpoint.
                let mut blocks = Map::new();
                blocks.insert("cached".into(), json!(split.cached));
                blocks.insert("volatile".into(), json!(split.volatile));
                if split.workspace {
                    blocks.insert("workspace".into(), json!(true));
                }
                instructions.insert("blocks".into(), Value::Object(blocks));
            }
            body.insert("instructions".into(), Value::Object(instructions));
        }
    }
    if let Some(sampling) = resolve_sampling(levels, &facts.sampling) {
        body.insert("sampling".into(), Value::Object(sampling));
    }

    let mut plan = Map::new();
    plan.insert("provider".into(), Value::Object(provider));
    if let Some(update) = update {
        plan.insert("effortUpdate".into(), json!(update));
    }
    plan.insert("body".into(), Value::Object(body));
    Ok(Value::Object(plan))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LimitsFacts {
    pub supports_max_output_tokens: bool,
    pub supports_temperature: bool,
    #[serde(default)]
    pub max_tokens: Option<Number>,
    #[serde(default)]
    pub temperature: Option<Number>,
}

/// Which of the caller's `maxTokens` and `temperature` the model accepts.
pub fn plan_limits(facts: &LimitsFacts) -> Result<Value, String> {
    let mut plan = Map::new();
    if let (Some(tokens), true) = (&facts.max_tokens, facts.supports_max_output_tokens) {
        plan.insert("maxTokens".into(), Value::Number(tokens.clone()));
    }
    if let (Some(temperature), true) = (&facts.temperature, facts.supports_temperature) {
        plan.insert("temperature".into(), Value::Number(temperature.clone()));
    }
    Ok(Value::Object(plan))
}
