//! How many queued messages the next drain of a steering or follow-up queue takes (`queue-drain`): every one in `all`
//! mode; in `one-at-a-time` mode the first, or, when the first was queued `together` with the ones after it, the leading
//! run of messages queued together. The runtime's own queues (`TurnQueues`) and the host's (`PendingMessageQueue` in
//! `packages/agent`) both drain by this count.

use octocode_core_contracts::messages::QueueDrainMode;
use serde::{Deserialize, Serialize};

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct QueueDrainFacts {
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
pub fn drain_count(mode: QueueDrainMode, together: &[bool]) -> usize {
    match mode {
        QueueDrainMode::All => together.len(),
        QueueDrainMode::One => match together.first() {
            None => 0,
            Some(false) => 1,
            Some(true) => together
                .iter()
                .position(|joined| !joined)
                .unwrap_or(together.len()),
        },
    }
}

pub fn plan_drain(facts: &QueueDrainFacts) -> Result<QueueDrainPlan, String> {
    Ok(QueueDrainPlan {
        count: drain_count(facts.mode, &facts.together),
    })
}
