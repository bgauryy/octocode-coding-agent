//! OpenAI Chat Completions policy: the cache marker plan and its control, the prompt cache key and retention, which
//! max-tokens field is sent, the thinking fields of each thinking format with the budget, and sampling. Facts in,
//! plan out. Which wire message carries a tail marker is resolved by the adapter on the serialized list; the plan only
//! says how many conversation breakpoints go on.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Number, Value, json};

use super::anthropic::{Layout, Retention, plan_markers};
use super::completions_reasoning::{ReasoningFacts, reasoning};
use super::levels::{LevelFacts, Levels, SamplingFacts, resolve_sampling};

/// The longest prompt cache key the API takes, in code points.
const PROMPT_CACHE_KEY_MAX: usize = 64;
/// The lifetime of a long marker on an Anthropic-format host.
const LONG_MARKER_TTL: &str = "1h";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Control {
    #[serde(rename = "type")]
    pub kind: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub ttl: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WireCounts {
    pub system_present: bool,
    pub history_turns: usize,
    pub tool_names: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SplitFacts {
    pub cached: usize,
    pub volatile: bool,
    pub workspace: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Controls {
    #[serde(default)]
    pub history: Option<Control>,
    #[serde(default)]
    pub instructions: Option<Control>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct MarksFacts {
    pub wire: WireCounts,
    pub controls: Controls,
    #[serde(default)]
    pub split: Option<SplitFacts>,
    #[serde(default)]
    pub tool_boundary: Option<String>,
}

/// Which layers carry a marker with which control. `controls.instructions` covers the leading prompt and the tool
/// prefix, `controls.history` the conversation; either may be absent to skip that layer.
fn marks(
    wire: &WireCounts,
    controls: &Controls,
    split: Option<&SplitFacts>,
    tool_boundary: Option<&str>,
) -> Value {
    let boundary = tool_boundary.filter(|name| !name.is_empty());
    let shared_end = match (&controls.instructions, boundary) {
        (Some(_), Some(name)) => wire.tool_names.iter().position(|n| n == name).unwrap_or(0),
        _ => 0,
    };
    let plan = plan_markers(&Layout {
        instruction_blocks: split.map_or(usize::from(wire.system_present), |s| s.cached),
        workspace_block: split.is_some_and(|s| s.workspace),
        instructions: controls.instructions.is_some(),
        history: controls.history.is_some(),
        history_turns: wire.history_turns,
        tools: wire.tool_names.len(),
        tool_boundary: shared_end > 0,
    });
    let mut out = Map::new();
    if let Some(control) = &controls.instructions {
        let mut system = Map::new();
        system.insert("control".into(), json!(control));
        if let Some(split) = split {
            system.insert(
                "split".into(),
                json!({ "cached": split.cached, "volatile": split.volatile }),
            );
        }
        system.insert("marked".into(), json!(plan.blocks));
        out.insert("system".into(), Value::Object(system));
        if plan.tool && !wire.tool_names.is_empty() {
            let at = if shared_end > 0 {
                shared_end - 1
            } else {
                wire.tool_names.len() - 1
            };
            out.insert("tool".into(), json!({ "name": wire.tool_names[at] }));
        }
    }
    if let (Some(control), true) = (&controls.history, plan.history > 0) {
        out.insert(
            "history".into(),
            json!({ "control": control, "marks": plan.history }),
        );
    }
    Value::Object(out)
}

pub fn plan_marks(facts: &MarksFacts) -> Result<Value, String> {
    Ok(marks(
        &facts.wire,
        &facts.controls,
        facts.split.as_ref(),
        facts.tool_boundary.as_deref(),
    ))
}

// ---- request ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KeyRule {
    Cached,
    Long,
    Never,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Requested {
    pub history: Retention,
    pub instructions: Retention,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheFacts {
    pub requested: Requested,
    pub anthropic_markers: bool,
    pub supports_long_retention: bool,
    pub key_rule: KeyRule,
    #[serde(default)]
    pub extended_retention: Option<String>,
    pub explicit_prompt_cache_mode: bool,
    pub key_when_cached: bool,
    pub model_declares_long_retention: bool,
    #[serde(default)]
    pub prompt_cache_key: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompatFacts {
    pub supports_store: bool,
    pub supports_usage_in_streaming: bool,
    pub max_tokens_field: String,
    #[serde(default)]
    pub vllm_priority: Option<Number>,
    pub zai_tool_stream: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RequestFacts {
    pub levels: LevelFacts,
    pub cache: CacheFacts,
    pub wire: WireCounts,
    #[serde(default)]
    pub split: Option<SplitFacts>,
    #[serde(default)]
    pub tool_boundary: Option<String>,
    pub compat: CompatFacts,
    pub sampling: SamplingFacts,
    #[serde(default)]
    pub reasoning: Option<ReasoningFacts>,
}

/// The marker control a layer gets for its retention: none when the host takes no markers or the layer is not cached.
fn control(cache: &CacheFacts, retention: Retention) -> Option<Control> {
    if !cache.anthropic_markers || retention == Retention::None {
        return None;
    }
    let long = retention == Retention::Long && cache.supports_long_retention;
    Some(Control {
        kind: "ephemeral".into(),
        ttl: long.then(|| LONG_MARKER_TTL.to_owned()),
    })
}

/// Decides the markers, the prompt cache key and retention, the max-tokens field, the thinking fields and sampling.
pub fn plan_request(facts: &RequestFacts) -> Result<Value, String> {
    let cache = &facts.cache;
    let history = cache.requested.history;
    let instructions = cache.requested.instructions;
    let controls = Controls {
        history: control(
            cache,
            if instructions == Retention::Short && history == Retention::Long {
                Retention::Short
            } else {
                history
            },
        ),
        instructions: control(cache, instructions),
    };
    let levels = Levels::from(&facts.levels);
    let mut plan = Map::new();
    plan.insert(
        "marks".into(),
        marks(
            &facts.wire,
            &controls,
            facts.split.as_ref(),
            facts.tool_boundary.as_deref(),
        ),
    );
    let keyed = history != Retention::None
        && (cache.key_rule == KeyRule::Cached
            || (cache.key_rule == KeyRule::Long && history == Retention::Long));
    if let (true, Some(key)) = (keyed, &cache.prompt_cache_key) {
        let clamped: String = key.chars().take(PROMPT_CACHE_KEY_MAX).collect();
        plan.insert("promptCacheKey".into(), json!(clamped));
    }
    if let (true, Some(extended)) = (
        history == Retention::Long
            && cache.supports_long_retention
            && !cache.explicit_prompt_cache_mode
            && (cache.key_when_cached || cache.model_declares_long_retention),
        &cache.extended_retention,
    ) {
        plan.insert("promptCacheRetention".into(), json!(extended));
    }
    plan.insert("store".into(), json!(facts.compat.supports_store));
    plan.insert(
        "dropStreamOptions".into(),
        json!(!facts.compat.supports_usage_in_streaming),
    );
    plan.insert(
        "maxTokensField".into(),
        json!(if facts.compat.max_tokens_field == "max_tokens" {
            "max_tokens"
        } else {
            "max_completion_tokens"
        }),
    );
    if let Some(priority) = &facts.compat.vllm_priority {
        plan.insert("priority".into(), Value::Number(priority.clone()));
    }
    plan.insert(
        "toolStream".into(),
        json!(facts.compat.zai_tool_stream && !facts.wire.tool_names.is_empty()),
    );
    if let Some(own) = &facts.reasoning {
        plan.insert(
            "reasoning".into(),
            reasoning(levels, facts.levels.thinking_level_map.as_ref(), own)?,
        );
    }
    if let Some(sampling) = resolve_sampling(levels, &facts.sampling) {
        plan.insert("sampling".into(), Value::Object(sampling));
    }
    Ok(Value::Object(plan))
}
