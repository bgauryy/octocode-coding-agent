//! The delta lane: where the text and thinking deltas of a streamed message go when the host has no listener that
//! reads them one by one. The host's application projection holds the lane; the loop appends each delta to it and the
//! host's listeners hear of the message from its `message_start` and `message_end`. A lane applies what it holds
//! (`flush`) before any other event of the run reaches the host, so the events keep their order.

use std::collections::HashMap;
use std::sync::{Arc, Mutex, OnceLock};

pub trait DeltaLane: Send + Sync {
    /// Takes the `text_delta` or `thinking_delta` (`kind`) of content block `index` of the streamed message.
    /// `false`: the lane cannot show it (the message it follows is gone); the delta is then not shown at all and the
    /// message's end carries the whole text.
    fn append(&self, kind: &str, index: usize, delta: &str) -> bool;

    /// Applies what the lane holds. Called before every other event of the run is sent to the host, and when the
    /// stream ends.
    fn flush(&self);
}

fn registry() -> &'static Mutex<HashMap<String, Arc<dyn DeltaLane>>> {
    static LANES: OnceLock<Mutex<HashMap<String, Arc<dyn DeltaLane>>>> = OnceLock::new();
    LANES.get_or_init(Mutex::default)
}

/// Makes `lane` the one a run names `id` (`HostTurns.delta_lane`); a lane registered under the same id is replaced.
pub fn register(id: &str, lane: Arc<dyn DeltaLane>) {
    if let Ok(mut lanes) = registry().lock() {
        lanes.insert(id.to_owned(), lane);
    }
}

/// Forgets the lane named `id`.
pub fn unregister(id: &str) {
    if let Ok(mut lanes) = registry().lock() {
        lanes.remove(id);
    }
}

pub(crate) fn resolve(id: &str) -> Option<Arc<dyn DeltaLane>> {
    registry().lock().ok()?.get(id).cloned()
}
