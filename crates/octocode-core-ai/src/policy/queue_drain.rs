//! How many queued messages the next drain of a steering or follow-up queue takes (`queue-drain`): every one in `all`
//! mode; in `one-at-a-time` mode the first, or, when the first was queued `together` with the ones after it, the leading
//! run of messages queued together. The runtime's own queues (`TurnQueues`) and the host's (`PendingMessageQueue` in
//! `packages/agent`) both drain by this count.

use octocode_core_contracts::messages::QueueDrainMode;
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum QueueDrainFacts {
    Compact(CompactFacts),
    Flags(FlagFacts),
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CompactFacts {
    pub mode: QueueDrainMode,
    pub length: usize,
    pub leading_together: usize,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FlagFacts {
    pub mode: QueueDrainMode,
    /// For each queued message, in order, whether it was queued to drain with the next one.
    pub together: Vec<bool>,
}

#[derive(Debug, Serialize)]
pub struct QueueDrainPlan {
    pub count: usize,
}

/// The number of messages, from the front, the next drain takes.
#[must_use]
pub fn drain_count(mode: QueueDrainMode, length: usize, leading_together: usize) -> usize {
    match mode {
        QueueDrainMode::All => length,
        QueueDrainMode::One => leading_together.max(1).min(length),
    }
}

pub fn plan_drain(facts: &QueueDrainFacts) -> Result<QueueDrainPlan, String> {
    let (mode, length, leading_together) = match facts {
        QueueDrainFacts::Compact(facts) => (facts.mode, facts.length, facts.leading_together),
        QueueDrainFacts::Flags(facts) => (
            facts.mode,
            facts.together.len(),
            facts.together.iter().take_while(|flag| **flag).count(),
        ),
    };
    if leading_together > length {
        return Err("leadingTogether exceeds queue length".into());
    }
    Ok(QueueDrainPlan {
        count: drain_count(mode, length, leading_together),
    })
}
