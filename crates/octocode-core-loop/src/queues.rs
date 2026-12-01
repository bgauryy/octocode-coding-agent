//! Thread-safe steering and follow-up message queues (`QueueDrainMode::All` | `QueueDrainMode::One`)
//! matching `packages/agent/src/agent.ts`.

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
            })),
        }
    }

    pub fn push_steer(&self, content: String) {
        if let Ok(mut guard) = self.inner.lock() {
            guard.steering.push_back(content);
        }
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

fn drain_by_mode(queue: &mut VecDeque<String>, mode: QueueDrainMode) -> Vec<String> {
    match mode {
        QueueDrainMode::All => queue.drain(..).collect(),
        QueueDrainMode::One => queue.pop_front().into_iter().collect(),
    }
}
