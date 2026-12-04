//! Bedrock Converse prompt-cache plan: which messages of the SDK list carry a cache point, with which lifetime, the
//! point that ends the tool list, and whether a 1-hour request goes out at the 5-minute tier. Facts in, plan out;
//! nothing here touches a message. The facts say what the model supports (a name-based rule TypeScript owns); the
//! plan counts the blocks the leading prompt is cut into, and TypeScript cuts the text.

use serde::{Deserialize, Serialize};

use super::anthropic::{Layout, MarkerPlan, Requested, Retention, Role, SplitFact, plan_markers};

/// Most explicit cache points a request to Claude or Nova on Bedrock may carry.
const MAX_MARKERS: usize = 4;
/// Nova caches at most this many tokens; a prefix past it carries no point.
const NOVA_MAX_CACHED_TOKENS: usize = 20_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Profile {
    /// Claude: tools, instructions and history take points, with a 1-hour tier.
    Claude,
    /// Nova: instructions and history only, the 5-minute tier only.
    Nova,
    /// A model outside the explicit-caching table: no point is sent.
    Other,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheFacts {
    pub requested: Requested,
    pub profile: Profile,
    /// The model takes cache points at all.
    pub supports_caching: bool,
    /// The model takes 1-hour cache points.
    pub supports_long_ttl: bool,
    /// The model id is an application inference profile, which names no model.
    pub application_profile: bool,
    /// The initial system message cut into blocks; absent when it stays one block.
    #[serde(default)]
    pub split: Option<SplitFact>,
    #[serde(default)]
    pub tool_boundary: Option<String>,
    pub tool_names: Vec<String>,
    /// Roles of the SDK messages before the prompt is cut, empty system messages already removed.
    pub roles: Vec<Role>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
struct Point {
    #[serde(rename = "type")]
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    ttl: Option<&'static str>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
enum Target {
    System { index: usize },
    Message { index: usize },
}

#[derive(Debug, Serialize)]
struct Mark {
    at: Target,
    #[serde(skip_serializing_if = "Option::is_none")]
    point: Option<Point>,
}

#[derive(Debug, Serialize)]
struct SplitPlan {
    cached: usize,
    volatile: bool,
}

#[derive(Debug, Serialize)]
struct SystemPlan {
    index: usize,
    split: SplitPlan,
}

#[derive(Debug, Serialize)]
struct ToolPoint {
    point: Point,
    #[serde(skip_serializing_if = "Option::is_none")]
    after: Option<String>,
}

/// Every cache decision of one Bedrock request. Message indices count the SDK message list after the leading prompt is
/// cut into blocks, so block `i` of a split prompt sits at `system.index + i`. A mark without `point` clears the
/// message's provider options. `tool` is the point that ends the tool list, placed after the tool named `after` (the
/// end of the list when absent). `downgraded` says a 1-hour request is sent at the 5-minute tier.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CachePlan {
    #[serde(skip_serializing_if = "Option::is_none")]
    system: Option<SystemPlan>,
    marks: Vec<Mark>,
    #[serde(skip_serializing_if = "Option::is_none")]
    tool: Option<ToolPoint>,
    max_markers: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    max_cached_tokens: Option<usize>,
    downgraded: bool,
    unrecognized_profile: bool,
}

/// History turns: the messages after the leading system messages that are not the assistant's.
fn history_turns(roles: &[Role]) -> usize {
    roles
        .iter()
        .position(|role| *role != Role::System)
        .map_or(0, |start| {
            roles[start..]
                .iter()
                .filter(|role| **role != Role::Assistant)
                .count()
        })
}

/// Decides where the cache points of one Bedrock request go and with which lifetime.
pub fn plan_cache(facts: &CacheFacts) -> Result<CachePlan, String> {
    let requested = &facts.requested;
    let long_ttl = |retention: Retention| retention == Retention::Long && facts.supports_long_ttl;
    // Bedrock requires 1-hour points before 5-minute ones, and instructions precede history: 5-minute instructions cap
    // 1-hour history at 5 minutes.
    let short_instructions =
        requested.instructions != Retention::None && !long_ttl(requested.instructions);
    let history = if short_instructions && long_ttl(requested.history) {
        Retention::Short
    } else {
        requested.history
    };
    let point = |retention: Retention| {
        (retention != Retention::None && facts.supports_caching).then(|| Point {
            kind: "default",
            ttl: long_ttl(retention).then_some("1h"),
        })
    };
    let names = &facts.tool_names;
    let instruction_point = point(requested.instructions);
    let history_point = point(history);
    let tools_take_points = facts.profile == Profile::Claude;
    let tool_points = !names.is_empty() && tools_take_points && instruction_point.is_some();
    // The end of the tools every role declares alike: its point lets an agent of one role read the tool prefix another
    // role wrote, and takes the base block's slot when the prompt is split.
    let shared_end = match facts
        .tool_boundary
        .as_deref()
        .filter(|name| !name.is_empty())
    {
        Some(name) if tool_points => names.iter().position(|n| n == name).unwrap_or(0),
        _ => 0,
    };
    let roles = &facts.roles;
    let system_index = roles.iter().position(|role| *role == Role::System);
    let split = facts.split.as_ref();
    let instruction_blocks = split.map_or(usize::from(system_index.is_some()), |s| s.cached);
    let plan = if facts.profile == Profile::Other {
        MarkerPlan {
            blocks: vec![false; instruction_blocks],
            tool: false,
            history: 0,
        }
    } else {
        plan_markers(&Layout {
            instruction_blocks,
            workspace_block: split.is_some_and(|s| s.workspace),
            instructions: instruction_point.is_some(),
            history: history_point.is_some(),
            history_turns: history_turns(roles),
            tools: if tools_take_points { names.len() } else { 0 },
            tool_boundary: shared_end > 0,
        })
    };
    let mut marks = Vec::new();
    let mut mark = |at: Target, value: Option<Point>| marks.push(Mark { at, point: value });
    let block_point = |index: usize| {
        plan.blocks
            .get(index)
            .copied()
            .unwrap_or(false)
            .then(|| instruction_point.clone())
            .flatten()
    };
    match (system_index, split) {
        (Some(system), Some(split)) => {
            for index in 0..split.cached {
                mark(
                    Target::System {
                        index: system + index,
                    },
                    block_point(index),
                );
            }
        }
        (Some(system), None) => mark(Target::System { index: system }, block_point(0)),
        _ => {}
    }
    // Message indices as the SDK sees them once the leading prompt is cut into blocks.
    let shift = match (system_index, split) {
        (Some(_), Some(s)) => (s.cached + usize::from(s.volatile)).saturating_sub(1),
        _ => 0,
    };
    let at = |index: usize| match system_index {
        Some(system) if index > system => index + shift,
        _ => index,
    };
    if let Some(last) = roles.len().checked_sub(1)
        && matches!(roles[last], Role::User | Role::Tool)
    {
        mark(
            Target::Message { index: at(last) },
            if plan.history > 0 {
                point(history)
            } else {
                None
            },
        );
        let previous = roles
            .iter()
            .rposition(|role| *role == Role::Assistant)
            .and_then(|assistant| assistant.checked_sub(1));
        if let Some(previous) = previous
            && matches!(roles[previous], Role::User | Role::Tool)
            && plan.history > 1
        {
            mark(
                Target::Message {
                    index: at(previous),
                },
                point(history),
            );
        }
    }
    let tool = (plan.tool && tool_points)
        .then(|| instruction_point.clone())
        .flatten()
        .map(|point| ToolPoint {
            point,
            after: (shared_end > 0)
                .then(|| names[shared_end - 1].clone())
                .filter(|name| !name.is_empty()),
        });
    let long_requested = (requested.instructions == Retention::Long
        && (tool_points || plan.blocks.iter().any(|marked| *marked)))
        || (requested.history == Retention::Long && plan.history > 0);
    Ok(CachePlan {
        system: match (system_index, split) {
            (Some(index), Some(split)) => Some(SystemPlan {
                index,
                split: SplitPlan {
                    cached: split.cached,
                    volatile: split.volatile,
                },
            }),
            _ => None,
        },
        marks,
        tool,
        max_markers: if facts.profile == Profile::Other {
            0
        } else {
            MAX_MARKERS
        },
        max_cached_tokens: (facts.profile == Profile::Nova).then_some(NOVA_MAX_CACHED_TOKENS),
        downgraded: facts.profile == Profile::Claude
            && long_requested
            && facts.supports_caching
            && !facts.supports_long_ttl,
        unrecognized_profile: (requested.history != Retention::None
            || requested.instructions != Retention::None)
            && facts.application_profile
            && !facts.supports_caching,
    })
}
