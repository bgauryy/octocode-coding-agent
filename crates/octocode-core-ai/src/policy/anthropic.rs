//! Anthropic prompt-cache marker plan: which parts of a request carry a marker, with which lifetime, and whether a
//! 1-hour request goes out at the 5-minute tier. Facts in, plan out; nothing here touches a message.
//!
//! Layers, in prompt order: tools, the cached instruction blocks (base, session sections, workspace sections), then
//! history. A marker caches everything before it, and one request carries at most four.

use serde::{Deserialize, Serialize};

/// Most explicit markers one Anthropic request may carry.
const MAX_MARKERS: usize = 4;
/// The tool entry the adapter adds for deferred tools; it is never a real tool.
const DEFERRED_PLACEHOLDER: &str = "__octocode_deferred_placeholder__";
/// How many history turns carry a marker at most: the last, and the one that anchors the 20-block lookback.
const MAX_HISTORY_MARKS: usize = 2;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Retention {
    None,
    Short,
    Long,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Requested {
    pub history: Retention,
    pub instructions: Retention,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Role {
    System,
    User,
    Assistant,
    Tool,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct MessageFact {
    pub role: Role,
    /// A system message with no content: an effort update, never a turn a marker can sit on.
    pub empty: bool,
    /// Whether its last part can carry a marker.
    pub markable: bool,
}

impl MessageFact {
    fn is_empty_system(&self) -> bool {
        self.role == Role::System && self.empty
    }
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct SplitFact {
    pub cached: usize,
    pub volatile: bool,
    pub workspace: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CacheFacts {
    pub requested: Requested,
    pub non_anthropic_upstream: bool,
    pub supports_long_retention: bool,
    pub supports_tool_cache_control: bool,
    pub has_initial_system: bool,
    #[serde(default)]
    pub split: Option<SplitFact>,
    #[serde(default)]
    pub tool_boundary: Option<String>,
    pub tool_names: Vec<String>,
    pub messages: Vec<MessageFact>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub struct Control {
    #[serde(rename = "type")]
    kind: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    ttl: Option<&'static str>,
}

impl Control {
    const fn ephemeral(ttl: Option<&'static str>) -> Self {
        Self {
            kind: "ephemeral",
            ttl,
        }
    }

    fn is_long(self) -> bool {
        self.ttl == Some("1h")
    }
}

#[derive(Debug, Serialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Target {
    System { index: usize },
    Tool { name: String },
    Message { index: usize },
}

#[derive(Debug, Serialize)]
pub struct Mark {
    at: Target,
    control: Control,
}

#[derive(Debug, Serialize)]
pub struct SystemSplit {
    cached: usize,
    volatile: bool,
}

/// Every cache decision of one request. `system` says the leading prompt is cut into `cached` blocks and a volatile one
/// (absent when it stays one message); message indices count the messages after that cut. `downgraded` says a 1-hour
/// request is sent at the 5-minute tier; `long_only` says every marker is a 1-hour marker.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CachePlan {
    #[serde(skip_serializing_if = "Option::is_none")]
    system: Option<SystemSplit>,
    marks: Vec<Mark>,
    downgraded: bool,
    long_only: bool,
}

/// The marker control a layer gets for its retention, none when that layer is not cached.
fn control_for(facts: &CacheFacts, retention: Retention) -> Option<Control> {
    if facts.non_anthropic_upstream || retention == Retention::None {
        return None;
    }
    let long = retention == Retention::Long && facts.supports_long_retention;
    Some(Control::ephemeral(long.then_some("1h")))
}

/// Anthropic requires 1-hour entries before 5-minute ones, and instructions precede history, so 5-minute instructions
/// cap 1-hour history at 5 minutes rather than sending a request the API rejects.
fn layered_controls(facts: &CacheFacts) -> (Option<Control>, Option<Control>) {
    let instructions = control_for(facts, facts.requested.instructions);
    let history = control_for(facts, facts.requested.history);
    match (instructions, history) {
        (Some(i), Some(h)) if !i.is_long() && h.is_long() => {
            (instructions, Some(Control::ephemeral(None)))
        }
        _ => (instructions, history),
    }
}

pub(super) struct Layout {
    pub(super) instruction_blocks: usize,
    pub(super) workspace_block: bool,
    pub(super) instructions: bool,
    pub(super) history: bool,
    pub(super) history_turns: usize,
    pub(super) tools: usize,
    pub(super) tool_boundary: bool,
}

pub(super) struct MarkerPlan {
    pub(super) blocks: Vec<bool>,
    pub(super) tool: bool,
    pub(super) history: usize,
}

/// Which layers carry a marker, in priority order: the tools, the instruction blocks shared across workspaces, the
/// history (last turn, then the previous turn), and last the workspace block, which only takes a slot the others leave.
/// With a tools boundary covering the tools and several shared blocks, the first shared block's marker is dropped (the
/// last covers it), but a lone shared block always keeps its own.
pub(super) fn plan_markers(layout: &Layout) -> MarkerPlan {
    let workspace_index = layout
        .workspace_block
        .then(|| layout.instruction_blocks.checked_sub(1))
        .flatten();
    let shared = layout.instruction_blocks - usize::from(workspace_index.is_some());
    let tools_marked = layout.instructions && layout.tools > 0;
    let drop_base = tools_marked && layout.tool_boundary && shared > 1;
    let mut blocks: Vec<bool> = (0..layout.instruction_blocks)
        .map(|index| {
            layout.instructions && !(drop_base && index == 0) && Some(index) != workspace_index
        })
        .collect();
    let tool = tools_marked && (layout.tool_boundary || shared < 2);
    let used = blocks.iter().filter(|marked| **marked).count() + usize::from(tool);
    let mut room = MAX_MARKERS.saturating_sub(used);
    let history = if layout.history {
        MAX_HISTORY_MARKS.min(room).min(layout.history_turns)
    } else {
        0
    };
    room -= history;
    if let (true, Some(index), true) = (layout.instructions, workspace_index, room > 0) {
        blocks[index] = true;
    }
    MarkerPlan {
        blocks,
        tool,
        history,
    }
}

/// Messages after the leading system messages that are not the assistant's: the turns a history marker can sit on.
fn count_history_turns(messages: &[&MessageFact]) -> usize {
    messages
        .iter()
        .position(|message| message.role != Role::System)
        .map_or(0, |start| {
            messages[start..]
                .iter()
                .filter(|message| message.role != Role::Assistant)
                .count()
        })
}

/// An empty aborted reply disappears from the wire. The adapter must then put a retrying
/// user before the pending system updates. Cache through the tool result (or latest retry)
/// so both a normal continuation and a retry can reuse the same prefix. Ignore effort tags.
fn history_anchor(messages: &[MessageFact], first: usize, end: usize) -> Option<usize> {
    let tail = (first..end)
        .rev()
        .find(|&i| !messages[i].is_empty_system())?;
    if messages[tail].role == Role::System
        && let Some(body) = (first..tail)
            .rev()
            .find(|&i| messages[i].role != Role::System)
        && messages[body].markable
        && (first..=body)
            .rev()
            .find(|&i| messages[i].role != Role::User)
            .is_some_and(|i| messages[i].role == Role::Tool)
    {
        return Some(body);
    }
    messages[tail].markable.then_some(tail)
}

/// Decides where the cache markers of one request go and with which lifetime.
pub fn plan_cache(facts: &CacheFacts) -> Result<CachePlan, String> {
    let (instructions, history) = layered_controls(facts);
    let initial = facts.has_initial_system;
    let split = if instructions.is_some() && initial {
        facts.split.as_ref()
    } else {
        None
    };
    let names: Vec<&String> = facts
        .tool_names
        .iter()
        .filter(|n| *n != DEFERRED_PLACEHOLDER)
        .collect();
    let boundary = facts
        .tool_boundary
        .as_deref()
        .filter(|name| !name.is_empty());
    let shared_end = match boundary {
        Some(name) if instructions.is_some() && facts.supports_tool_cache_control => {
            names.iter().position(|n| n.as_str() == name).unwrap_or(0)
        }
        _ => 0,
    };
    let counted: Vec<&MessageFact> = facts
        .messages
        .iter()
        .filter(|m| !m.is_empty_system())
        .collect();
    let plan = plan_markers(&Layout {
        instruction_blocks: split
            .map_or(usize::from(instructions.is_some() && initial), |s| s.cached),
        workspace_block: split.is_some_and(|s| s.workspace),
        instructions: instructions.is_some(),
        history: history.is_some(),
        history_turns: count_history_turns(&counted),
        tools: if facts.supports_tool_cache_control {
            names.len()
        } else {
            0
        },
        tool_boundary: shared_end > 0,
    });
    let downgraded = !facts.supports_long_retention
        && ((facts.requested.instructions == Retention::Long
            && instructions.is_some()
            && (plan.tool || plan.blocks.iter().any(|b| *b)))
            || (facts.requested.history == Retention::Long
                && history.is_some()
                && plan.history > 0));

    let messages = &facts.messages;
    let first_is_system = messages.first().is_some_and(|m| m.role == Role::System);
    let system = match (instructions, split) {
        (Some(_), Some(s)) if first_is_system && initial => Some(SystemSplit {
            cached: s.cached,
            volatile: s.volatile,
        }),
        _ => None,
    };
    let mut marks = Vec::new();
    if let (Some(control), true) = (instructions, first_is_system && initial) {
        match &system {
            Some(s) => {
                for index in 0..s.cached {
                    if plan.blocks.get(index).copied().unwrap_or(false) {
                        marks.push(Mark {
                            at: Target::System { index },
                            control,
                        });
                    }
                }
            }
            None if plan.blocks.first().copied().unwrap_or(false) => marks.push(Mark {
                at: Target::System { index: 0 },
                control,
            }),
            None => {}
        }
    }
    if let (Some(control), true) = (instructions, plan.tool) {
        let end = if shared_end > 0 {
            shared_end - 1
        } else {
            names.len().saturating_sub(1)
        };
        if let Some(name) = names.get(end) {
            marks.push(Mark {
                at: Target::Tool {
                    name: (*name).clone(),
                },
                control,
            });
        }
    }
    // Message indices as the SDK sees them once the leading prompt is cut into blocks.
    let shift = system.as_ref().map_or(0, |s| {
        (s.cached + usize::from(s.volatile)).saturating_sub(1)
    });
    let at = |index: usize| if index > 0 { index + shift } else { index };
    if let (Some(control), true, Some(first)) = (
        history,
        plan.history > 0,
        messages.iter().position(|m| m.role != Role::System),
    ) && let Some(tail) = history_anchor(messages, first, messages.len())
    {
        let mut mark = |index| {
            marks.push(Mark {
                at: Target::Message { index: at(index) },
                control,
            })
        };
        mark(tail);
        if plan.history > 1 {
            // On a retry there is no assistant between the previous anchor and the new user.
            let end = if messages[tail].role == Role::User
                && messages[tail + 1..].iter().any(|m| !m.is_empty_system())
            {
                Some(tail)
            } else {
                (first..tail)
                    .rev()
                    .find(|&i| messages[i].role == Role::Assistant)
            };
            if let Some(previous) = end.and_then(|i| history_anchor(messages, first, i)) {
                mark(previous);
            }
        }
    }
    let long_only = !marks.is_empty() && marks.iter().all(|mark| mark.control.is_long());
    Ok(CachePlan {
        system,
        marks,
        downgraded,
        long_only,
    })
}
