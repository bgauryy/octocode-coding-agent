//! Filesystem reads for the popup that must not hold the event loop: a read runs on a thread of its own and the caller
//! waits for it only briefly. A local disk answers within that wait, so the list is ready at once; a hung mount or a
//! huge folder leaves the popup without rows (or with the last answer) until the read lands, which wakes the loop.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Condvar, LazyLock, Mutex, MutexGuard, OnceLock, PoisonError};
use std::time::{Duration, Instant};

/// How long a caller waits for a read before it shows what it has.
pub const WAIT: Duration = Duration::from_millis(20);
/// An answer older than this is read again (the folder may have changed); the old one serves meanwhile.
const FRESH_FOR: Duration = Duration::from_secs(2);
/// Reads in flight at once: a mount that never answers holds its threads, never more than this many.
const MAX_RUNNING: usize = 8;
/// Answers kept.
const MAX_KEPT: usize = 64;

/// Counts every landed read: the popup re-ranks when it moves.
static LANDED: AtomicU64 = AtomicU64::new(0);
static WAKER: OnceLock<Box<dyn Fn() + Send + Sync>> = OnceLock::new();

/// Registers what wakes the event loop when a late read lands. Set once; later calls are ignored.
pub fn set_waker(waker: impl Fn() + Send + Sync + 'static) {
    let _ = WAKER.set(Box::new(waker));
}

/// Reads that have landed so far.
pub fn landed() -> u64 {
    LANDED.load(Ordering::Acquire)
}

/// A listing or a file ranking is ready. Invalidate the popup sync key before waking the loop.
pub(crate) fn notify_landed() {
    LANDED.fetch_add(1, Ordering::Release);
    if let Some(waker) = WAKER.get() {
        waker();
    }
}

enum Slot<T> {
    Running(Option<(T, Instant)>),
    Done(T, Instant),
}

struct State<T> {
    slots: HashMap<String, Slot<T>>,
}

/// Answers of reads by key, each read on its own thread.
pub struct Slow<T> {
    state: Mutex<State<T>>,
    landed: Condvar,
}

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(PoisonError::into_inner)
}

impl<T: Clone + Send + 'static> Slow<T> {
    pub fn new() -> Self {
        Self {
            state: Mutex::new(State {
                slots: HashMap::new(),
            }),
            landed: Condvar::new(),
        }
    }

    /// The answer for `key`, reading with `job` when there is none or it is stale. Waits at most `wait` for a read;
    /// returns the previous answer (or `None`) when it is not done by then.
    pub fn get_within(
        &'static self,
        key: &str,
        wait: Duration,
        job: impl FnOnce() -> T + Send + 'static,
    ) -> Option<T> {
        let mut state = lock(&self.state);
        match state.slots.get(key) {
            Some(Slot::Done(value, at)) if at.elapsed() < FRESH_FOR => return Some(value.clone()),
            _ => {}
        }
        let running = state
            .slots
            .values()
            .filter(|slot| matches!(slot, Slot::Running(_)))
            .count();
        let previous = match state.slots.remove(key) {
            Some(Slot::Done(value, at)) => Some((value, at)),
            Some(Slot::Running(previous)) => {
                // A read for this key is in flight: wait on it, do not start another.
                state
                    .slots
                    .insert(key.to_owned(), Slot::Running(previous.clone()));
                return self.wait_for(state, key, wait, previous.map(|(value, _)| value));
            }
            None => None,
        };
        if running >= MAX_RUNNING {
            let stale = previous.as_ref().map(|(value, _)| value.clone());
            if let Some((value, at)) = previous {
                state.slots.insert(key.to_owned(), Slot::Done(value, at));
            }
            return stale;
        }
        if state.slots.len() >= MAX_KEPT {
            state
                .slots
                .retain(|_, slot| matches!(slot, Slot::Running(_)));
        }
        let stale = previous.as_ref().map(|(value, _)| value.clone());
        state.slots.insert(key.to_owned(), Slot::Running(previous));
        let owned = key.to_owned();
        let spawned = std::thread::Builder::new()
            .name("octocode-listing".into())
            .spawn(move || {
                let value = job();
                let mut state = lock(&self.state);
                state.slots.insert(owned, Slot::Done(value, Instant::now()));
                drop(state);
                self.landed.notify_all();
                notify_landed();
            });
        if spawned.is_err() {
            state.slots.remove(key);
            return stale;
        }
        self.wait_for(state, key, wait, stale)
    }

    fn wait_for(
        &self,
        state: MutexGuard<'_, State<T>>,
        key: &str,
        wait: Duration,
        stale: Option<T>,
    ) -> Option<T> {
        let (state, _) = self
            .landed
            .wait_timeout_while(state, wait, |state| {
                matches!(state.slots.get(key), Some(Slot::Running(_)))
            })
            .unwrap_or_else(PoisonError::into_inner);
        match state.slots.get(key) {
            Some(Slot::Done(value, _)) => Some(value.clone()),
            _ => stale,
        }
    }
}

impl<T: Clone + Send + 'static> Default for Slow<T> {
    fn default() -> Self {
        Self::new()
    }
}

/// A process-wide `Slow`, made on first use.
pub type Shared<T> = LazyLock<Slow<T>>;

#[cfg(test)]
mod tests {
    use super::*;

    static CACHE: Shared<u32> = LazyLock::new(Slow::new);

    #[test]
    fn a_slow_read_does_not_hold_the_caller_and_lands_later() {
        let started = Instant::now();
        let first = CACHE.get_within("slow", Duration::from_millis(20), || {
            std::thread::sleep(Duration::from_millis(400));
            7
        });
        assert_eq!(first, None, "not done in time");
        assert!(
            started.elapsed() < Duration::from_millis(200),
            "the caller waited {:?}",
            started.elapsed()
        );
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut second = None;
        while second.is_none() {
            assert!(Instant::now() < deadline, "the read never landed");
            std::thread::sleep(Duration::from_millis(5));
            second = CACHE.get_within("slow", Duration::from_millis(20), || 0);
        }
        assert_eq!(second, Some(7), "the landed answer serves, no second read");
    }

    #[test]
    fn a_fast_read_answers_in_the_same_call() {
        static FAST: Shared<u32> = LazyLock::new(Slow::new);
        assert_eq!(FAST.get_within("fast", WAIT, || 3), Some(3));
    }

    #[test]
    fn reads_in_flight_stay_bounded() {
        static STUCK: Shared<u32> = LazyLock::new(Slow::new);
        for n in 0..(MAX_RUNNING + 4) {
            let _ = STUCK.get_within(&format!("k{n}"), Duration::from_millis(1), || {
                std::thread::sleep(Duration::from_millis(300));
                1
            });
        }
        let running = lock(&STUCK.state)
            .slots
            .values()
            .filter(|slot| matches!(slot, Slot::Running(_)))
            .count();
        assert!(running <= MAX_RUNNING, "{running} reads in flight");
    }
}
