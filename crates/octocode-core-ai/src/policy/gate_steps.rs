//! The order in which a tool call is judged (`gate-steps`): the steps a call that came in by `entry` runs, first to
//! last, whether each records its refusal (`audited`), and what runs again on a command a step rewrote (`recheck`). The
//! first step that decides wins; a step that does not decide lets the next one run. TypeScript holds each step's body
//! (`permission/tool-gates.ts`, `permission/gate.ts`) and runs them in this order (`permission/judge.ts`).
//!
//! 1. `loop`: the loop guard; past its limit the next identical call is refused and the run ends. Model calls only.
//! 2. `plan-mode`: planning blocks what changes anything.
//! 3. `git-state`: a subagent in the shared tree leaves git state alone; the main session is asked before it discards
//!    uncommitted work while a peer session shares the checkout.
//! 4. `reservation`: another agent's reserved paths.
//! 5. `metadata`: a browser call that opens a cloud metadata address, on every entry.
//! 6. `pre-tool-use`: the user's PreToolUse hooks, which spawn processes, so only calls 1-5 let through; a hook's
//!    `ask` is handed on, and a command it rewrote runs the `recheck` steps.
//! 7. `plan-recheck`: planning again, on the call a hook may have changed (not audited: the next step audits its own).
//! 8. `permission`: the permission gate; it audits its own refusals and asks last, so the user is never asked about a
//!    call a hook would deny.
//!
//! A model's own call (`tool`) runs every step; an `mcp_tool` hook's call (`hook`) runs 5, 7 and 8. A rewritten call
//! runs the invariants (steps 2-5) again, and for a model's call the loop guard too.

use serde::{Deserialize, Serialize};

/// How a call reaches the gate: the model's own `tool_call`, or an `mcp_tool` hook's call.
#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub enum Entry {
    Tool,
    Hook,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct GateStepsFacts {
    pub entry: Entry,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Step {
    pub name: &'static str,
    pub audited: bool,
}

#[derive(Debug, Serialize)]
pub struct GateStepsPlan {
    pub steps: Vec<Step>,
    /// What runs again, in order, on a call a step rewrote: `invariants` (steps 2-5) and `loop`.
    pub recheck: Vec<&'static str>,
}

/// Each step: its name, whether it records its refusal, and whether a hook's call runs it.
const STEPS: [(&str, bool, bool); 8] = [
    ("loop", true, false),
    ("plan-mode", true, false),
    ("git-state", true, false),
    ("reservation", true, false),
    ("metadata", true, true),
    ("pre-tool-use", true, false),
    ("plan-recheck", false, true),
    ("permission", false, true),
];

pub fn plan_steps(facts: &GateStepsFacts) -> Result<GateStepsPlan, String> {
    let steps = STEPS
        .iter()
        .filter(|(_, _, hook)| facts.entry == Entry::Tool || *hook)
        .map(|&(name, audited, _)| Step { name, audited })
        .collect();
    let recheck = match facts.entry {
        Entry::Tool => vec!["invariants", "loop"],
        Entry::Hook => vec!["invariants"],
    };
    Ok(GateStepsPlan { steps, recheck })
}
