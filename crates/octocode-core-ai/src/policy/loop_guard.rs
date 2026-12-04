//! The loop guard's decision (`loop-guard`): what a streak of identical calls with identical outcomes earns. TypeScript
//! identifies each call and outcome, keeps the streak and the recent calls, renders the notes and ends the run; this
//! decides, for a counted result, which note is due, whether a failing cycle or a failing streak ends the run, and, for a
//! call about to run, whether it is refused.
//!
//! The built-in counts come from the session logs: across 12.6 K tool calls the longest run of an identical call with an
//! identical result was 2, so a note at 3 had no false positive.

use serde::{Deserialize, Serialize};

/// Identical outcomes in a row that earn the first note.
const NOTE_AT: u32 = 3;
/// Identical outcomes in a row that earn the stronger note, and again every `REPEAT_EVERY` after it.
const STOP_AT: u32 = 5;
const REPEAT_EVERY: u32 = 3;
/// Identical outcomes in a row after which the same call is refused and the run ends.
const HALT_AT: u32 = 8;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Counts {
    pub note_at: u32,
    pub stop_at: u32,
    pub halt_at: u32,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Call {
    pub key: String,
    pub failed: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", tag = "phase", deny_unknown_fields)]
pub enum LoopFacts {
    /// A counted result: the streak it makes (`count`), whether it failed, the gate already checked its call, and the
    /// recent calls (newest last) with their outcomes.
    #[serde(rename = "result")]
    Result {
        count: u32,
        failed: bool,
        #[serde(default)]
        checked: bool,
        #[serde(default)]
        history: Vec<Call>,
        #[serde(default)]
        counts: Option<Counts>,
    },
    /// A call about to run that repeats the streak's call.
    #[serde(rename = "call")]
    Call {
        count: u32,
        #[serde(default)]
        counts: Option<Counts>,
    },
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum Notice {
    Note,
    Stop,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopPlan {
    /// The count past which the run ends.
    pub halt_at: u32,
    /// The note a result earns, if one is due.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub notice: Option<Notice>,
    /// The period of a cycle of different calls that kept failing the same way: it ends the run.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cycle: Option<usize>,
    /// The run ends: a failing result past `haltAt` whose call the gate never saw, or a call that would repeat it.
    pub halt: bool,
}

fn counts(given: Option<&Counts>) -> (u32, u32, u32) {
    given.map_or((NOTE_AT, STOP_AT, HALT_AT), |c| {
        (c.note_at, c.stop_at, c.halt_at)
    })
}

/// The period (2 or 3) of a cycle of different failing calls repeated over the last `calls` entries of `history`.
fn failing_cycle(history: &[Call], calls: usize) -> Option<usize> {
    if calls == 0 || history.len() < calls {
        return None;
    }
    let window = &history[history.len() - calls..];
    if !window.iter().all(|c| c.failed) {
        return None;
    }
    [2usize, 3].into_iter().find(|&period| {
        let mut first: Vec<&str> = window.iter().take(period).map(|c| c.key.as_str()).collect();
        first.sort_unstable();
        first.dedup();
        first.len() >= 2
            && window
                .iter()
                .enumerate()
                .all(|(i, c)| i < period || window.get(i - period).is_some_and(|p| p.key == c.key))
    })
}

pub fn plan_loop(facts: &LoopFacts) -> Result<LoopPlan, String> {
    match facts {
        LoopFacts::Result {
            count,
            failed,
            checked,
            history,
            counts: given,
        } => {
            let (note_at, stop_at, halt_at) = counts(given.as_ref());
            let cycle = failing_cycle(history, halt_at as usize);
            let halt = cycle.is_none() && !checked && *count > halt_at && *failed;
            let notice = if cycle.is_some() || halt {
                None
            } else if *count == note_at {
                Some(Notice::Note)
            } else if *count >= stop_at && (count - stop_at) % REPEAT_EVERY == 0 {
                Some(Notice::Stop)
            } else {
                None
            };
            Ok(LoopPlan {
                halt_at,
                notice,
                cycle,
                halt,
            })
        }
        LoopFacts::Call {
            count,
            counts: given,
        } => {
            let (_, _, halt_at) = counts(given.as_ref());
            Ok(LoopPlan {
                halt_at,
                notice: None,
                cycle: None,
                halt: *count >= halt_at,
            })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn result(count: u32, failed: bool, history: &[(&str, bool)]) -> LoopPlan {
        plan_loop(&LoopFacts::Result {
            count,
            failed,
            checked: false,
            history: history
                .iter()
                .map(|(key, failed)| Call {
                    key: (*key).to_owned(),
                    failed: *failed,
                })
                .collect(),
            counts: None,
        })
        .expect("plan")
    }

    #[test]
    fn notes_at_three_then_at_five_and_every_three_after() {
        let notes: Vec<_> = (1..=12)
            .filter_map(|count| result(count, false, &[]).notice.map(|n| (count, n)))
            .collect();
        assert_eq!(
            notes,
            [
                (3, Notice::Note),
                (5, Notice::Stop),
                (8, Notice::Stop),
                (11, Notice::Stop)
            ]
        );
    }

    #[test]
    fn a_failing_streak_past_eight_ends_the_run_and_a_call_at_eight_is_refused() {
        assert!(!result(8, true, &[]).halt);
        assert!(result(9, true, &[]).halt);
        assert!(!result(9, false, &[]).halt);
        let call = |count| {
            plan_loop(&LoopFacts::Call {
                count,
                counts: None,
            })
            .expect("plan")
            .halt
        };
        assert!(!call(7));
        assert!(call(8));
    }

    #[test]
    fn a_cycle_of_different_failing_calls_ends_the_run() {
        let two: Vec<_> = (0..8)
            .map(|i| (if i % 2 == 0 { "a" } else { "b" }, true))
            .collect();
        assert_eq!(result(1, true, &two).cycle, Some(2));
        let three: Vec<_> = (0..8).map(|i| (["a", "b", "c"][i % 3], true)).collect();
        assert_eq!(result(1, true, &three).cycle, Some(3));
        let mut passing = two.clone();
        passing[7].1 = false;
        assert_eq!(result(1, false, &passing).cycle, None);
        let same: Vec<_> = (0..8).map(|_| ("a", true)).collect();
        assert_eq!(result(8, true, &same).cycle, None);
    }
}
