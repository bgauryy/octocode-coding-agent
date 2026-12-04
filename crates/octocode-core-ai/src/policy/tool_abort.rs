//! What an abort does to a running tool call (`tool-abort`): the tool keeps its grace period (its declared
//! `abortGraceMs`, else [`DEFAULT_GRACE_MS`]) to settle and keep its own result; a tool still running when the grace is
//! over is abandoned and the call reports [`ABANDONED_TEXT`]. The runtime's tool batch (`host_turns`) and the host's
//! `executePreparedToolCall` in `packages/agent` both decide by this plan.

use serde::{Deserialize, Serialize};

/// How long a tool may keep running after an abort when it declares no grace of its own.
pub const DEFAULT_GRACE_MS: u64 = 50;

/// An abandoned tool may still finish its work: retrying it blindly could repeat a side effect.
pub const ABANDONED_TEXT: &str = "Operation aborted. The tool did not stop when asked and may still be running, so its effects (a write, a command) may still happen; check the current state before retrying it.";

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ToolAbortFacts {
    /// The grace the tool declares, if any.
    pub abort_grace_ms: Option<u64>,
    /// How long after the abort the tool settled; absent while it has not.
    pub settled_after_ms: Option<u64>,
}

#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolAbortPlan {
    pub grace_ms: u64,
    pub abandoned: bool,
    /// The call's result text when it is abandoned.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub text: Option<&'static str>,
}

/// The grace a tool gets after an abort.
#[must_use]
pub fn grace_ms(declared: Option<u64>) -> u64 {
    declared.unwrap_or(DEFAULT_GRACE_MS)
}

/// The grace, and whether a tool that settled `settled_after_ms` after the abort (or not yet) is abandoned: one that
/// settles by the end of its grace keeps its own result.
#[must_use]
pub fn decide(facts: &ToolAbortFacts) -> ToolAbortPlan {
    let grace_ms = grace_ms(facts.abort_grace_ms);
    let abandoned = facts
        .settled_after_ms
        .is_none_or(|settled| settled > grace_ms);
    ToolAbortPlan {
        grace_ms,
        abandoned,
        text: abandoned.then_some(ABANDONED_TEXT),
    }
}

pub fn plan_abort(facts: &ToolAbortFacts) -> Result<ToolAbortPlan, String> {
    Ok(decide(facts))
}
