//! In-process team coordinator: atomic path locks and a per-agent mailbox.

use napi_derive::napi;
use std::collections::{HashMap, VecDeque};
use std::sync::{Mutex, MutexGuard};

/// A held path lock.
#[napi(object)]
pub struct PathLockInfo {
    pub path: String,
    pub owner: String,
    pub reason: String,
}

/// Outcome of `lockPaths`.
#[napi(object)]
pub struct LockResult {
    pub acquired: bool,
    pub conflicts: Vec<PathLockInfo>,
}

/// A queued mailbox message.
#[napi(object)]
pub struct TeamMessage {
    pub id: u32,
    pub from: String,
    pub to: String,
    pub payload_json: String,
}

struct Lock {
    owner: String,
    reason: String,
}

#[derive(Default)]
struct TeamState {
    locks: HashMap<String, Lock>,
    mailboxes: HashMap<String, VecDeque<TeamMessage>>,
    next_id: u32,
}

fn normalize(path: &str) -> String {
    if path.len() > 1 {
        path.trim_end_matches('/').to_owned()
    } else {
        path.to_owned()
    }
}

fn overlaps(a: &str, b: &str) -> bool {
    fn is_prefix(dir: &str, other: &str) -> bool {
        other
            .strip_prefix(dir)
            .is_some_and(|rest| dir == "/" || rest.starts_with('/'))
    }
    a == b || is_prefix(a, b) || is_prefix(b, a)
}

/// Atomic file locks plus mailbox IPC shared by in-process agents.
#[napi]
pub struct TeamCoordinatorHandle {
    state: Mutex<TeamState>,
}

impl Default for TeamCoordinatorHandle {
    fn default() -> Self {
        Self::new()
    }
}

#[napi]
impl TeamCoordinatorHandle {
    #[napi(constructor)]
    #[must_use]
    pub fn new() -> Self {
        Self {
            state: Mutex::new(TeamState::default()),
        }
    }

    fn state(&self) -> napi::Result<MutexGuard<'_, TeamState>> {
        self.state
            .lock()
            .map_err(|_| napi::Error::from_reason("team coordinator state poisoned"))
    }

    /// Lock every path for `agent_id` or none; reports conflicting holders.
    #[napi]
    pub fn lock_paths(
        &self,
        agent_id: String,
        paths: Vec<String>,
        reason: String,
    ) -> napi::Result<LockResult> {
        let mut state = self.state()?;
        let wanted: Vec<String> = paths.iter().map(|p| normalize(p)).collect();
        let mut conflicts: Vec<PathLockInfo> = Vec::new();
        for want in &wanted {
            for (held, lock) in &state.locks {
                if lock.owner != agent_id
                    && overlaps(want, held)
                    && !conflicts.iter().any(|c| &c.path == held)
                {
                    conflicts.push(PathLockInfo {
                        path: held.clone(),
                        owner: lock.owner.clone(),
                        reason: lock.reason.clone(),
                    });
                }
            }
        }
        if !conflicts.is_empty() {
            conflicts.sort_by(|a, b| a.path.cmp(&b.path));
            return Ok(LockResult {
                acquired: false,
                conflicts,
            });
        }
        for want in wanted {
            state.locks.insert(
                want,
                Lock {
                    owner: agent_id.clone(),
                    reason: reason.clone(),
                },
            );
        }
        Ok(LockResult {
            acquired: true,
            conflicts: Vec::new(),
        })
    }

    /// Release named paths (or all when `paths` is `None`) held by `agent_id`.
    #[napi]
    pub fn unlock_paths(&self, agent_id: String, paths: Option<Vec<String>>) -> napi::Result<u32> {
        let mut state = self.state()?;
        let before = state.locks.len();
        match paths {
            Some(list) => {
                for path in list {
                    let key = normalize(&path);
                    if state.locks.get(&key).is_some_and(|l| l.owner == agent_id) {
                        state.locks.remove(&key);
                    }
                }
            }
            None => state.locks.retain(|_, l| l.owner != agent_id),
        }
        Ok(u32::try_from(before - state.locks.len()).unwrap_or(u32::MAX))
    }

    /// All held locks, sorted by path.
    #[napi]
    pub fn list_locks(&self) -> napi::Result<Vec<PathLockInfo>> {
        let state = self.state()?;
        let mut out: Vec<PathLockInfo> = state
            .locks
            .iter()
            .map(|(path, l)| PathLockInfo {
                path: path.clone(),
                owner: l.owner.clone(),
                reason: l.reason.clone(),
            })
            .collect();
        out.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(out)
    }

    /// Enqueue a message for `to`; returns its monotonic id (starting at 1).
    #[napi]
    pub fn send_message(
        &self,
        from: String,
        to: String,
        payload_json: String,
    ) -> napi::Result<u32> {
        let mut state = self.state()?;
        state.next_id = state
            .next_id
            .checked_add(1)
            .ok_or_else(|| napi::Error::from_reason("message id space exhausted"))?;
        let id = state.next_id;
        state
            .mailboxes
            .entry(to.clone())
            .or_default()
            .push_back(TeamMessage {
                id,
                from,
                to,
                payload_json,
            });
        Ok(id)
    }

    /// Remove and return all pending messages for `agent_id`, oldest first.
    #[napi]
    pub fn drain_messages(&self, agent_id: String) -> napi::Result<Vec<TeamMessage>> {
        let mut state = self.state()?;
        Ok(state
            .mailboxes
            .remove(&agent_id)
            .map(Vec::from)
            .unwrap_or_default())
    }
}
