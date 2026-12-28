//! Context decisions: the prompt room a window leaves (`context-room`), when automatic compaction starts and when a
//! request no longer fits at all (`compaction-trigger`, with the pacing that refuses compactions which keep refilling
//! the context), and where compaction stops summarizing and starts keeping entries (`compaction-cut`). TypeScript reads the session (token estimates, entry kinds, what each entry shows the
//! model) into facts and applies the answer.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::number;

/// The share of the window at which compaction starts at the latest, so a large reserve-free window still compacts early.
const COMPACTION_STOP_AT_WINDOW: f64 = 0.9;

/// A compaction this few turns after the previous one counts as a refill (a summary that freed room lasts longer)...
const THRASH_TURNS: f64 = 3.0;
/// ...and this many refills in a row stop automatic compaction: a single refill can be one big read, a streak is a loop.
const THRASH_STREAK: u32 = 3;
/// A compaction should leave the context at or below this share of the threshold, or the next one would follow at once.
const RECOVERY_BAND: f64 = 0.8;
/// The compact tool refuses a request this few turns after the previous compaction (an automatic one may still refill).
const COMPACT_TOOL_COOLDOWN_TURNS: f64 = 2.0;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RoomFacts {
    pub context_window: f64,
    pub reserve_tokens: f64,
    #[serde(default)]
    pub max_input_tokens: Option<f64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RoomPlan {
    pub tokens: Value,
}

/// Prompt room after reserving output in the combined window and applying any independent input ceiling.
fn input_room(context_window: f64, reserve_tokens: f64, max_input_tokens: Option<f64>) -> f64 {
    (context_window - reserve_tokens)
        .min(max_input_tokens.unwrap_or(f64::INFINITY))
        .max(0.0)
}

pub fn plan_room(facts: &RoomFacts) -> Result<RoomPlan, String> {
    Ok(RoomPlan {
        tokens: number(input_room(
            facts.context_window,
            facts.reserve_tokens,
            facts.max_input_tokens,
        )),
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TriggerFacts {
    pub enabled: bool,
    pub context_window: f64,
    pub reserve_tokens: f64,
    #[serde(default)]
    pub max_input_tokens: Option<f64>,
    #[serde(default)]
    pub trigger_tokens: Option<f64>,
    /// The model's own output limit, when known.
    #[serde(default)]
    pub max_output_tokens: Option<f64>,
    /// The answer room and output clamp margin a request must leave free to be worth sending.
    pub reply_room_tokens: f64,
    pub context_tokens: f64,
    /// The pacing state, when the caller asks for the pacing plan.
    #[serde(default)]
    pub pacing: Option<PacingFacts>,
}

/// The pacing state TypeScript keeps between turns, and the event that just happened, if any.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PacingFacts {
    /// Turns since the last compaction; absent before the first.
    #[serde(default)]
    pub turns_since_compaction: Option<f64>,
    /// Automatic compactions in a row that came within the refill window of the previous one.
    pub streak: u32,
    /// The last automatic compaction left the context above the recovery band.
    pub poor_recovery: bool,
    /// `contextTokens` measures the context now; an unmeasured context counts as recovered.
    pub measured: bool,
    #[serde(default)]
    pub event: Option<PacingEvent>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "kebab-case", deny_unknown_fields)]
pub enum PacingEvent {
    /// A compaction finished: `manual` is the user's own, `item` the harness's at a finished item.
    Compacted { manual: bool, item: bool },
    /// The first context after a compaction was measured, once recovery messages are in the request.
    RecoveryMeasured { automatic: bool },
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PacingPlan {
    /// `contextTokens` is within the recovery band of the threshold (or unmeasured, or the window unknown).
    pub recovered: bool,
    /// The state after the event.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub turns_since_compaction: Option<Value>,
    pub streak: u32,
    pub poor_recovery: bool,
    /// Refuse an automatic threshold compaction or early summary now.
    pub stop_threshold: bool,
    /// Refuse an overflow or agent-requested compaction now: the recovery band does not apply, as an overflow
    /// compaction is the only way to continue.
    pub stop_forced: bool,
    /// Why the compact tool refuses now, if it does.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub compact_tool: Option<&'static str>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TriggerPlan {
    /// Where automatic compaction first starts: 90% of the window, the room the reserve leaves, or `triggerTokens`,
    /// whichever is lowest. The one point the loop, footer, `/context`, monitor and tools read.
    pub threshold_tokens: Value,
    /// The most a request may hold and still leave the reply's floor free: past it, it does not fit at all.
    pub window_limit_tokens: Value,
    /// `contextTokens` is past the threshold (compaction is on and the window known).
    pub compact: bool,
    /// `contextTokens` is past the window limit (compaction is on and the window known).
    pub exceeds: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pacing: Option<PacingPlan>,
}

/// The state after `facts.event` and what it allows. A manual compaction starts the refill count over; one at a
/// finished item restarts the turn count (the cooldown) and leaves the streak as it was. An automatic one that left the
/// context above the recovery band refuses the next threshold compaction within the refill window.
fn plan_pacing(
    facts: &PacingFacts,
    threshold: f64,
    window: f64,
    context_tokens: f64,
) -> PacingPlan {
    // JSON numbers are never NaN, so a window of 0 or less is the unknown one.
    let recovered = window <= 0.0 || !facts.measured || context_tokens <= RECOVERY_BAND * threshold;
    let mut since = facts.turns_since_compaction;
    let mut streak = facts.streak;
    let mut poor = facts.poor_recovery;
    match facts.event {
        Some(PacingEvent::Compacted { manual, item }) => {
            poor = !manual && !item && !recovered;
            if !item {
                let refill = !manual && since.is_some_and(|turns| turns <= THRASH_TURNS);
                streak = if refill { streak + 1 } else { 0 };
            }
            since = Some(0.0);
        }
        Some(PacingEvent::RecoveryMeasured { automatic: true }) => poor = !recovered,
        Some(PacingEvent::RecoveryMeasured { automatic: false }) | None => {}
    }
    let within = since.is_some_and(|turns| turns <= THRASH_TURNS);
    let thrashed = within && streak >= THRASH_STREAK;
    let compact_tool = if thrashed {
        Some("thrash")
    } else if since.is_some_and(|turns| turns < COMPACT_TOOL_COOLDOWN_TURNS) {
        Some("cooldown")
    } else {
        None
    };
    PacingPlan {
        recovered,
        turns_since_compaction: since.map(number),
        streak,
        poor_recovery: poor,
        stop_threshold: thrashed || (within && poor),
        stop_forced: thrashed,
        compact_tool,
    }
}

/// Tokens a request must leave free: the reply room, never more than the reserve or the model's output limit.
fn reply_floor(facts: &TriggerFacts) -> f64 {
    let floor = facts.reserve_tokens.min(facts.reply_room_tokens);
    match facts.max_output_tokens {
        Some(max) if max.is_finite() && max > 0.0 => floor.min(max),
        _ => floor,
    }
}

pub fn plan_trigger(facts: &TriggerFacts) -> Result<TriggerPlan, String> {
    let window = facts.context_window;
    let threshold = input_room(window, facts.reserve_tokens, facts.max_input_tokens)
        .min((COMPACTION_STOP_AT_WINDOW * window).ceil())
        .min(facts.trigger_tokens.unwrap_or(f64::INFINITY));
    let limit = input_room(window, reply_floor(facts), facts.max_input_tokens);
    // A window of 0 or less is unknown: there is no threshold and nothing exceeds it.
    let known = facts.enabled && window > 0.0;
    Ok(TriggerPlan {
        threshold_tokens: number(threshold),
        window_limit_tokens: number(limit),
        compact: known && facts.context_tokens > threshold,
        exceeds: known && facts.context_tokens > limit,
        pacing: facts
            .pacing
            .as_ref()
            .map(|pacing| plan_pacing(pacing, threshold, window, facts.context_tokens)),
    })
}

/// What one projected session entry is, as the cut reads it.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CutEntry {
    pub id: String,
    /// A compaction entry: never a cut point or a turn start, and the backward walk stops at it.
    #[serde(default)]
    pub compaction: bool,
    /// Shows a message kept context may start at (user, assistant, bash, custom, summaries).
    #[serde(default)]
    pub cut_point: bool,
    /// Shows a message that starts a turn (any of those but an assistant's).
    #[serde(default)]
    pub turn_start: bool,
    #[serde(default)]
    pub has_user: bool,
    #[serde(default)]
    pub has_assistant: bool,
    /// Model-visible messages after context edits.
    #[serde(default)]
    pub messages: u32,
    /// Conversation tokens it adds to the recent budget (system messages excluded).
    #[serde(default)]
    pub recent_tokens: f64,
    /// Shows the model something of its own (not a context edit), before edits.
    #[serde(default)]
    pub visible: bool,
    /// A message entry holding an assistant message.
    #[serde(default)]
    pub assistant_entry: bool,
    /// A context edit with a replacement: the id it replaces.
    #[serde(default)]
    pub replaces: Option<String>,
    /// A context edit.
    #[serde(default)]
    pub context_edit: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CutFacts {
    /// The entries between the compaction's start and end; indices in the plan are into this list.
    pub entries: Vec<CutEntry>,
    pub keep_recent_tokens: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CutPlan {
    /// The first entry kept.
    pub first_kept_entry_index: usize,
    /// The entry that starts the turn the cut splits, or -1 when the cut is not mid-turn.
    pub turn_start_index: i64,
    pub is_split_turn: bool,
}

impl CutEntry {
    fn is_turn_start(&self) -> bool {
        !self.compaction && self.turn_start
    }

    fn is_omitted(&self) -> bool {
        self.visible && self.messages == 0
    }
}

/// Walk back from the newest entry, adding up recent tokens, and cut once `keepRecentTokens` is reached: at a user or
/// assistant message, never at a tool result.
pub fn plan_cut(facts: &CutFacts) -> Result<CutPlan, String> {
    let entries = &facts.entries;
    let end = entries.len();
    let cut_points: Vec<usize> = (0..end)
        .filter(|&i| !entries[i].compaction && entries[i].cut_point)
        .collect();
    let Some(&first_cut) = cut_points.first() else {
        return Ok(CutPlan {
            first_kept_entry_index: 0,
            turn_start_index: -1,
            is_split_turn: false,
        });
    };
    let last_cut = cut_points[cut_points.len() - 1];

    let mut accumulated = 0.0;
    let mut exceeded = false;
    let mut cut = first_cut;
    for i in (0..end).rev() {
        let tokens = entries[i].recent_tokens;
        if tokens == 0.0 {
            continue;
        }
        accumulated += tokens;
        if accumulated >= facts.keep_recent_tokens {
            exceeded = true;
            cut = cut_points
                .iter()
                .copied()
                .find(|&c| c >= i)
                .unwrap_or(last_cut);
            // The budget ran out inside the newest tool exchange and only notices follow it: keep from the call, so the
            // call and the result the model is about to read are not summarized away.
            let spoken = entries[cut..end]
                .iter()
                .any(|e| e.has_user || e.has_assistant);
            if cut > i
                && !spoken
                && let Some(call) = cut_points.iter().copied().rfind(|&c| c <= i)
            {
                cut = call;
            }
            break;
        }
    }

    // A recovery attempt and its omission edits are context-invisible after the last visible input: advance only for a
    // closed suffix holding an omitted assistant attempt.
    let suffix = &entries[(cut + 1).min(end)..end];
    let omitted: HashSet<&str> = suffix
        .iter()
        .filter(|e| e.is_omitted())
        .map(|e| e.id.as_str())
        .collect();
    let external_replacement = suffix.iter().any(|e| {
        e.context_edit
            && e.replaces
                .as_deref()
                .is_some_and(|target| !omitted.contains(target))
    });
    let recovery_suffix = exceeded
        && !external_replacement
        && suffix.iter().any(|e| e.assistant_entry && e.is_omitted())
        && suffix
            .iter()
            .all(|e| !e.compaction && (!e.visible || e.is_omitted()));
    // The unanswered prompt stays kept while older entries remain to summarize.
    let keeps_prompt = cut > first_cut && entries[cut].has_user;
    if recovery_suffix && !keeps_prompt {
        cut += 1;
    }

    // Judged before the boundary moves back over entries without messages: those start no turn, and a finished turn
    // before them is not split.
    let starts_turn = entries[cut].is_turn_start();
    while cut > 0 {
        let previous = &entries[cut - 1];
        if previous.compaction || previous.messages > 0 {
            break;
        }
        cut -= 1;
    }
    let turn_start = if starts_turn {
        -1
    } else {
        (0..=cut)
            .rev()
            .find(|&i| entries[i].is_turn_start())
            .map_or(-1, |i| i64::try_from(i).unwrap_or(i64::MAX))
    };
    Ok(CutPlan {
        first_kept_entry_index: cut,
        turn_start_index: turn_start,
        is_split_turn: !starts_turn && turn_start != -1,
    })
}
