//! The thinking-level rules every protocol shares: which levels a model supports, the level a request for one is sent
//! as, the provider value its `thinkingLevelMap` gives it, the thinking budget of a level, and the sampling fields a
//! level selects. Facts in, values out.

use serde::Deserialize;
use serde_json::{Map, Value};

/// Levels in order, lowest first; `off` is not a level to think at.
const LEVELS: [&str; 7] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
/// Tokens always left for the answer when a thinking budget shares the response ceiling.
const MIN_ANSWER_TOKENS: f64 = 1024.0;

pub type LevelMap = Map<String, Value>;

/// What a model's `thinkingLevelMap` says about one level.
pub enum Entry<'a> {
    /// The map is silent: the level is supported as asked.
    Absent,
    /// The model does not support the level.
    Unsupported,
    Value(&'a str),
    /// Any other value: supported, with no provider value to send.
    Other,
}

pub fn entry<'a>(map: Option<&'a LevelMap>, level: &str) -> Entry<'a> {
    match map.and_then(|m| m.get(level)) {
        None => Entry::Absent,
        Some(Value::Null) => Entry::Unsupported,
        Some(Value::String(text)) => Entry::Value(text),
        Some(_) => Entry::Other,
    }
}

pub fn unsupported(map: Option<&LevelMap>, level: &str) -> bool {
    matches!(entry(map, level), Entry::Unsupported)
}

/// What the level rules read of a model: whether it reasons, its map, and whether its thinking control takes no level.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LevelFacts {
    #[serde(default)]
    pub reasoning: bool,
    #[serde(default)]
    pub thinking_level_map: Option<LevelMap>,
    /// The model takes no level (a Chat Completions format without one, and no per-level sampling).
    #[serde(default)]
    pub no_levels: bool,
}

#[derive(Clone, Copy)]
pub struct Levels<'a> {
    reasoning: bool,
    map: Option<&'a LevelMap>,
    no_levels: bool,
}

impl<'a> From<&'a LevelFacts> for Levels<'a> {
    fn from(facts: &'a LevelFacts) -> Self {
        Self::new(
            facts.reasoning,
            facts.thinking_level_map.as_ref(),
            facts.no_levels,
        )
    }
}

impl<'a> Levels<'a> {
    pub const fn new(reasoning: bool, map: Option<&'a LevelMap>, no_levels: bool) -> Self {
        Self {
            reasoning,
            map,
            no_levels,
        }
    }

    /// The levels a model can be asked for: only `off` unless it reasons; none when its control takes no level; `xhigh`
    /// and `max` only when the map names them.
    fn supported(self) -> Vec<&'static str> {
        if !self.reasoning {
            return vec!["off"];
        }
        if self.no_levels {
            return Vec::new();
        }
        LEVELS
            .into_iter()
            .filter(|level| match entry(self.map, level) {
                Entry::Unsupported => false,
                Entry::Absent => *level != "xhigh" && *level != "max",
                _ => true,
            })
            .collect()
    }

    /// The level a request for `level` is sent as: itself when supported, else the nearest lower supported level, else
    /// the lowest supported one that is not `off`.
    pub fn clamp(self, level: &str) -> String {
        let available = self.supported();
        if available.contains(&level) {
            return level.to_owned();
        }
        let Some(requested) = LEVELS.iter().position(|l| *l == level) else {
            return available.first().copied().unwrap_or("off").to_owned();
        };
        let floor = usize::from(level != "off");
        for index in (floor..requested).rev() {
            if available.contains(&LEVELS[index]) {
                return LEVELS[index].to_owned();
            }
        }
        available
            .iter()
            .find(|l| **l != "off")
            .or_else(|| available.first())
            .copied()
            .unwrap_or("off")
            .to_owned()
    }

    /// The level a request to think at `level` is sent as; none when the map leaves no level to think at.
    pub fn effort_level(self, level: &str) -> Option<String> {
        if !unsupported(self.map, level) {
            return Some(level.to_owned());
        }
        let clamped = self.clamp(level);
        (clamped != "off").then_some(clamped)
    }

    /// The provider value the map gives the clamped level; none where the map is silent.
    pub fn effort_value(self, level: &str) -> Option<String> {
        let effective = self.effort_level(level)?;
        match entry(self.map, &effective) {
            Entry::Value(text) => Some(text.to_owned()),
            _ => None,
        }
    }
}

/// The reduction record for a request whose budget shrank from `requested` to `sent`.
pub fn budget_reduction(requested: f64, sent: f64) -> Option<(f64, f64)> {
    (sent < requested).then_some((requested, sent))
}

/// Caps a thinking budget so that at least 1024 tokens remain under a shared response ceiling.
pub fn clamp_budget_to_answer_room(budget: f64, ceiling: f64) -> f64 {
    budget.min((ceiling - MIN_ANSWER_TOKENS).max(0.0))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Budgets {
    #[serde(default)]
    minimal: Option<f64>,
    #[serde(default)]
    low: Option<f64>,
    #[serde(default)]
    medium: Option<f64>,
    #[serde(default)]
    high: Option<f64>,
}

impl Budgets {
    /// The budgets the caller named, as a JSON object.
    pub fn to_map(&self) -> Map<String, Value> {
        let mut map = Map::new();
        for (name, value) in [
            ("minimal", self.minimal),
            ("low", self.low),
            ("medium", self.medium),
            ("high", self.high),
        ] {
            if let Some(value) = value {
                map.insert(name.into(), super::number(value));
            }
        }
        map
    }
}

/// The thinking budget for a level: the caller's, else the default; `xhigh` and `max` take `high`'s.
pub fn budget_for(level: &str, custom: Option<&Budgets>) -> Result<f64, String> {
    let pick = |own: Option<f64>, default: f64| own.unwrap_or(default);
    let custom = |select: fn(&Budgets) -> Option<f64>| custom.and_then(select);
    match level {
        "minimal" => Ok(pick(custom(|b| b.minimal), 1024.0)),
        "low" => Ok(pick(custom(|b| b.low), 2048.0)),
        "medium" => Ok(pick(custom(|b| b.medium), 8192.0)),
        "high" | "xhigh" | "max" => Ok(pick(custom(|b| b.high), 16384.0)),
        other => Err(format!("unknown reasoning level: {other}")),
    }
}

/// The sampling inputs of a request: the model's defaults, its per-level overrides, the request's own.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SamplingFacts {
    pub level: String,
    #[serde(default)]
    pub model: Option<Map<String, Value>>,
    #[serde(default)]
    pub by_level: Option<Map<String, Value>>,
    #[serde(default)]
    pub request: Option<Map<String, Value>>,
}

/// The sampling fields a request writes over its body: the model's defaults, then the override of the clamped level,
/// then the request's own keys; none when none of the three exists.
pub fn resolve_sampling(levels: Levels<'_>, facts: &SamplingFacts) -> Option<Map<String, Value>> {
    let effective = levels.clamp(&facts.level);
    let by_level = facts
        .by_level
        .as_ref()
        .and_then(|table| table.get(&effective))
        .and_then(Value::as_object);
    if facts.model.is_none() && by_level.is_none() && facts.request.is_none() {
        return None;
    }
    let mut merged = Map::new();
    for layer in [facts.model.as_ref(), by_level, facts.request.as_ref()]
        .into_iter()
        .flatten()
    {
        for (key, value) in layer {
            merged.insert(key.clone(), value.clone());
        }
    }
    Some(merged)
}

/// The facts of a thinking-level request: the model's level facts and the level asked for.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LevelRequestFacts {
    #[serde(default)]
    pub reasoning: bool,
    #[serde(default)]
    pub thinking_level_map: Option<LevelMap>,
    #[serde(default)]
    pub no_levels: bool,
    pub level: String,
}

/// What a model makes of a requested level (`thinking-level`): the levels it supports, the level the request is sent
/// as, and the level an effort field carries (none when its map leaves no level to think at).
#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LevelPlan {
    pub supported: Vec<&'static str>,
    pub level: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub effort: Option<String>,
}

pub fn plan_level(facts: &LevelRequestFacts) -> Result<LevelPlan, String> {
    let levels = Levels::new(
        facts.reasoning,
        facts.thinking_level_map.as_ref(),
        facts.no_levels,
    );
    Ok(LevelPlan {
        supported: levels.supported(),
        level: levels.clamp(&facts.level),
        effort: levels.effort_level(&facts.level),
    })
}
