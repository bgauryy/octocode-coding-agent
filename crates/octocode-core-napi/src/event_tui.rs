//! A prioritized, coalescing event queue exposed through `napi-rs`.

use napi_derive::napi;
use std::collections::VecDeque;
use std::sync::Mutex;

const DEFAULT_MAX_PER_LANE: usize = 1024;

fn to_u32(value: usize) -> u32 {
    u32::try_from(value).unwrap_or(u32::MAX)
}

/// An event drained from the queue.
#[napi(object)]
pub struct QueuedEvent {
    pub lane: String,
    pub key: Option<String>,
    pub payload_json: String,
}

struct Entry {
    key: Option<String>,
    payload_json: String,
}

struct QueueState {
    max_per_lane: usize,
    lanes: [VecDeque<Entry>; 3],
}

const LANE_NAMES: [&str; 3] = ["q1", "q2", "q3"];

fn lane_index(lane: &str) -> napi::Result<usize> {
    LANE_NAMES
        .iter()
        .position(|name| *name == lane)
        .ok_or_else(|| napi::Error::from_reason(format!("unknown lane: {lane}")))
}

fn drain_into(out: &mut Vec<QueuedEvent>, index: usize, queue: &mut VecDeque<Entry>) {
    let lane = LANE_NAMES.get(index).copied().unwrap_or("q3");
    out.extend(queue.drain(..).map(|entry| QueuedEvent {
        lane: lane.to_owned(),
        key: entry.key,
        payload_json: entry.payload_json,
    }));
}

/// Three-lane priority queue (`q1` urgent, `q2` turn-scoped, `q3` background).
#[napi]
pub struct EventQueueHandle {
    state: Mutex<QueueState>,
}

#[napi]
impl EventQueueHandle {
    #[napi(constructor)]
    #[must_use]
    pub fn new(max_per_lane: Option<u32>) -> Self {
        let max = max_per_lane.map_or(DEFAULT_MAX_PER_LANE, |value| value as usize);
        Self {
            state: Mutex::new(QueueState {
                max_per_lane: max,
                lanes: [VecDeque::new(), VecDeque::new(), VecDeque::new()],
            }),
        }
    }

    fn locked(&self) -> napi::Result<std::sync::MutexGuard<'_, QueueState>> {
        self.state
            .lock()
            .map_err(|_| napi::Error::from_reason("event queue poisoned"))
    }

    /// Enqueue an event; returns false when the lane is full. A matching `coalesce_key`
    /// replaces the existing payload in place.
    #[napi]
    pub fn enqueue(
        &self,
        lane: String,
        payload_json: String,
        coalesce_key: Option<String>,
    ) -> napi::Result<bool> {
        let index = lane_index(&lane)?;
        let mut state = self.locked()?;
        let max = state.max_per_lane;
        let Some(queue) = state.lanes.get_mut(index) else {
            return Err(napi::Error::from_reason("lane out of range"));
        };
        if let Some(key) = &coalesce_key
            && let Some(existing) = queue.iter_mut().find(|e| e.key.as_ref() == Some(key))
        {
            existing.payload_json = payload_json;
            return Ok(true);
        }
        if queue.len() >= max {
            return Ok(false);
        }
        queue.push_back(Entry {
            key: coalesce_key,
            payload_json,
        });
        Ok(true)
    }

    /// Drain one lane in FIFO order.
    #[napi]
    pub fn drain_lane(&self, lane: String) -> napi::Result<Vec<QueuedEvent>> {
        let index = lane_index(&lane)?;
        let mut state = self.locked()?;
        let mut out = Vec::new();
        if let Some(queue) = state.lanes.get_mut(index) {
            drain_into(&mut out, index, queue);
        }
        Ok(out)
    }

    /// Drain `q1`, then `q2`, then `q3`.
    #[napi]
    pub fn drain_priority(&self) -> napi::Result<Vec<QueuedEvent>> {
        let mut state = self.locked()?;
        let mut out = Vec::new();
        for (index, queue) in state.lanes.iter_mut().enumerate() {
            drain_into(&mut out, index, queue);
        }
        Ok(out)
    }

    /// Total queued events across lanes.
    #[napi]
    pub fn is_empty(&self) -> napi::Result<bool> {
        Ok(self.len()? == 0)
    }

    #[napi]
    pub fn len(&self) -> napi::Result<u32> {
        let state = self.locked()?;
        Ok(to_u32(state.lanes.iter().map(VecDeque::len).sum()))
    }
}
