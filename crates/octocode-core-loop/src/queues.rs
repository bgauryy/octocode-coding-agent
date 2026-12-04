//! Thread-safe steering and follow-up message queues; how much one drain takes is the `queue-drain` decision
//! (`octocode_core_ai::policy::queue_drain`), which the host's queues in `packages/agent` use as well.

use octocode_core_contracts::host::ToolChoice;
use octocode_core_contracts::messages::QueueDrainMode;
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

/// Shared concurrent queue pair allowing the Node TUI or SDK to inject `Steer`
/// (mid-turn tool interruption) and `FollowUp` (post-turn continuation) messages
/// while `AgentSessionLoop` is running.
#[derive(Clone, Debug, Default)]
pub struct TurnQueues {
    inner: Arc<Mutex<QueueState>>,
}

#[derive(Debug, Default)]
struct QueueState {
    steering: VecDeque<String>,
    follow_up: VecDeque<String>,
    steering_mode: QueueDrainMode,
    follow_up_mode: QueueDrainMode,
    /// Set by a steer that ends the run's tool use (the host's final request): it stays for the rest of the run.
    tool_choice: Option<ToolChoice>,
}

impl TurnQueues {
    #[must_use]
    pub fn new(steering_mode: QueueDrainMode, follow_up_mode: QueueDrainMode) -> Self {
        Self {
            inner: Arc::new(Mutex::new(QueueState {
                steering: VecDeque::new(),
                follow_up: VecDeque::new(),
                steering_mode,
                follow_up_mode,
                tool_choice: None,
            })),
        }
    }

    pub fn push_steer(&self, content: String) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.steering.push_back(content);
        }
    }

    /// A steering message that is also the run's last word: this and every later request declares `tool_choice`.
    pub fn push_steer_with_choice(&self, content: String, tool_choice: Option<ToolChoice>) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.steering.push_back(content);
            if tool_choice.is_some() {
                guard.tool_choice = tool_choice;
            }
        }
    }

    /// The tool choice a steer set for the run's requests, if one did.
    #[must_use]
    pub fn tool_choice(&self) -> Option<ToolChoice> {
        self.inner.lock().ok().and_then(|guard| guard.tool_choice)
    }

    pub fn push_follow_up(&self, content: String) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.follow_up.push_back(content);
        }
    }

    #[must_use]
    pub fn has_steering(&self) -> bool {
        self.inner
            .lock()
            .is_ok_and(|guard| !guard.steering.is_empty())
    }

    #[must_use]
    pub fn drain_steering(&self) -> Vec<String> {
        let Ok(mut guard) = self.inner.lock() else {
            return Vec::new();
        };
        let mode = guard.steering_mode;
        drain_by_mode(&mut guard.steering, mode)
    }

    #[must_use]
    pub fn drain_follow_up(&self) -> Vec<String> {
        let Ok(mut guard) = self.inner.lock() else {
            return Vec::new();
        };
        let mode = guard.follow_up_mode;
        drain_by_mode(&mut guard.follow_up, mode)
    }
}

/// Takes what the `queue-drain` decision says from the front; nothing here is queued `together`.
fn drain_by_mode(queue: &mut VecDeque<String>, mode: QueueDrainMode) -> Vec<String> {
    let count = octocode_core_ai::policy::queue_drain::drain_count(mode, &vec![false; queue.len()]);
    queue.drain(..count).collect()
}
