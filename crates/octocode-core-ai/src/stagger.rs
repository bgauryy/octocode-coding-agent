//! Shared prompt-cache `PrefixStagger` so waves of 64–100 parallel agents warm each cache prefix once.

use crate::cancellation::Cancellation;
use std::collections::BTreeMap;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Notify;
use tokio::sync::futures::OwnedNotified;

/// The share of a cache entry's lifetime a sibling may rely on.
const WARM_MARGIN: f64 = 0.9;

struct FlightState {
    warm_until: Option<Instant>,
    in_flight: bool,
    notify: Arc<Notify>,
}

impl FlightState {
    /// Nobody leads, waits on or can skip the wait for this key at `now`: dropping it changes no outcome.
    fn idle(&self, now: Instant) -> bool {
        !self.in_flight
            && self.warm_until.is_none_or(|until| until <= now)
            && Arc::strong_count(&self.notify) == 1
    }
}

/// Keys below this count are never swept.
const SWEEP_FLOOR: usize = 16;

#[derive(Default)]
struct Flights {
    keys: BTreeMap<String, FlightState>,
    /// The key count at which the next sweep runs: twice the count left by the last one, so sweeping costs O(1)
    /// amortized per new key and the map never holds more than about twice its live keys.
    sweep_at: usize,
}

impl Flights {
    fn sweep_if_due(&mut self, now: Instant) {
        if self.keys.len() < self.sweep_at.max(SWEEP_FLOOR) {
            return;
        }
        self.keys.retain(|_, entry| !entry.idle(now));
        self.sweep_at = self.keys.len().saturating_mul(2);
    }

    /// Ends the leader's hold on `key` and wakes its followers; `warm_until` is set when the cache was written.
    fn release(&mut self, key: &str, warm_until: Option<Instant>) {
        let Some(entry) = self.keys.get_mut(key) else {
            return;
        };
        entry.in_flight = false;
        entry.warm_until = warm_until;
        entry.notify.notify_waiters();
        if entry.idle(Instant::now()) {
            self.keys.remove(key);
        }
    }
}

/// Coordinates parallel subagents sharing a prompt-cache key so the first
/// leader populates the provider cache before siblings fire their first turn.
/// Expired keys nobody waits on are reclaimed as new keys arrive.
#[derive(Clone, Default)]
pub struct PrefixStagger {
    inner: Arc<Mutex<Flights>>,
    #[cfg(test)]
    before_wait: Arc<Mutex<Option<BeforeWait>>>,
}

/// A test hook run once, between a follower's check and its wait.
#[cfg(test)]
type BeforeWait = Box<dyn FnOnce() + Send>;

pub struct StaggerPermit {
    key: Option<String>,
    ttl: Duration,
    stagger: PrefixStagger,
    released: bool,
}

impl StaggerPermit {
    /// Signal that the leader received its first response bytes and warmed the cache.
    pub fn mark_warm(&mut self) {
        if self.released {
            return;
        }
        self.released = true;
        if let Some(key) = &self.key
            && let Ok(mut flights) = self.stagger.inner.lock()
        {
            // The entry's last tenth is not trusted: a sibling that starts then would still miss.
            flights.release(key, Some(Instant::now() + self.ttl.mul_f64(WARM_MARGIN)));
        }
    }
}

impl Drop for StaggerPermit {
    fn drop(&mut self) {
        if self.released {
            return;
        }
        self.released = true;
        if let Some(key) = &self.key
            && let Ok(mut flights) = self.stagger.inner.lock()
        {
            flights.release(key, None);
        }
    }
}

impl PrefixStagger {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    #[cfg(test)]
    fn set_before_wait(&self, hook: impl FnOnce() + Send + 'static) {
        if let Ok(mut slot) = self.before_wait.lock() {
            *slot = Some(Box::new(hook));
        }
    }

    #[cfg(test)]
    fn tracked_keys(&self) -> usize {
        self.inner.lock().map_or(0, |flights| flights.keys.len())
    }

    /// Acquire permission to send the first request for `cache_key`.
    /// When `cache_key` is `None`, returns immediately without holding siblings.
    /// A follower waits at most `max_wait` for the leader (`None`: until it warms or drops); when
    /// the wait ends it goes ahead without holding the key, so a stalled leader never holds it.
    /// A follower registers for the leader's wake-up before it unlocks, so a release between its check and its wait
    /// still wakes it.
    pub async fn acquire(
        &self,
        cache_key: Option<&str>,
        ttl: Duration,
        max_wait: Option<Duration>,
        cancel: &Cancellation,
    ) -> Result<StaggerPermit, &'static str> {
        let Some(key_str) = cache_key.filter(|k| !k.is_empty()) else {
            return Ok(StaggerPermit {
                key: None,
                ttl,
                stagger: self.clone(),
                released: true,
            });
        };

        let deadline = max_wait.map(|wait| Instant::now() + wait);
        loop {
            if cancel.is_cancelled() {
                return Err("Cancelled while waiting on prefix stagger");
            }
            let mut notified = match self.check(key_str, ttl) {
                Check::Go(permit) => return Ok(permit),
                Check::Wait(notified) => notified,
            };
            #[cfg(test)]
            if let Some(hook) = self
                .before_wait
                .lock()
                .ok()
                .and_then(|mut slot| slot.take())
            {
                hook();
            }

            let remaining = deadline.map_or(Duration::MAX, |at| {
                at.saturating_duration_since(Instant::now())
            });
            tokio::select! {
                biased;
                () = cancel.cancelled() => return Err("Cancelled while waiting on prefix stagger"),
                () = &mut notified => {}
                () = tokio::time::sleep(remaining), if deadline.is_some() => {
                    return Ok(StaggerPermit {
                        key: None,
                        ttl,
                        stagger: self.clone(),
                        released: true,
                    });
                }
            }
        }
    }

    /// Under the lock: lead `key`, skip a warm one, or register as its follower. A follower's wake-up is enabled
    /// before the lock is released, and the `Arc` it holds keeps the key from being swept while it waits.
    fn check(&self, key: &str, ttl: Duration) -> Check {
        let go = |key: Option<&str>| {
            Check::Go(StaggerPermit {
                key: key.map(str::to_owned),
                ttl,
                stagger: self.clone(),
                released: key.is_none(),
            })
        };
        let Ok(mut flights) = self.inner.lock() else {
            return go(None);
        };
        let now = Instant::now();
        if !flights.keys.contains_key(key) {
            flights.sweep_if_due(now);
        }
        let entry = flights
            .keys
            .entry(key.to_owned())
            .or_insert_with(|| FlightState {
                warm_until: None,
                in_flight: false,
                notify: Arc::new(Notify::new()),
            });
        if entry.warm_until.is_some_and(|until| until > now) {
            return go(None);
        }
        if !entry.in_flight {
            entry.in_flight = true;
            return go(Some(key));
        }
        let mut notified = Box::pin(Arc::clone(&entry.notify).notified_owned());
        notified.as_mut().enable();
        Check::Wait(notified)
    }
}

enum Check {
    Go(StaggerPermit),
    Wait(Pin<Box<OwnedNotified>>),
}

#[cfg(test)]
mod tests {
    use super::PrefixStagger;
    use crate::cancellation::Cancellation;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::time::Duration;

    #[tokio::test]
    async fn prefix_stagger_does_not_trust_the_last_tenth_of_the_ttl() {
        let stagger = PrefixStagger::new();
        let cancel = Cancellation::new();
        let ttl = Duration::from_millis(400);
        let mut leader = stagger
            .acquire(Some("prefix-M"), ttl, None, &cancel)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        leader.mark_warm();
        let early = stagger
            .acquire(Some("prefix-M"), ttl, None, &cancel)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        assert!(early.key.is_none(), "a warm key is skipped");
        // Past 90% of the ttl, before the ttl itself: the key leads again.
        tokio::time::sleep(Duration::from_millis(380)).await;
        let late = stagger
            .acquire(Some("prefix-M"), ttl, None, &cancel)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        assert!(late.key.is_some(), "the last tenth of the ttl is not warm");
    }

    #[tokio::test]
    async fn prefix_stagger_holds_siblings_until_leader_warms() {
        let stagger = PrefixStagger::new();
        let cancel = Cancellation::new();
        let mut leader = stagger
            .acquire(Some("prefix-A"), Duration::from_secs(60), None, &cancel)
            .await
            .unwrap_or_else(|e| panic!("{e}"));

        let released = Arc::new(AtomicUsize::new(0));
        let mut handles = Vec::new();
        for _ in 0..16 {
            let st = stagger.clone();
            let c = cancel.clone();
            let count = Arc::clone(&released);
            handles.push(tokio::spawn(async move {
                let _p = st
                    .acquire(Some("prefix-A"), Duration::from_secs(60), None, &c)
                    .await
                    .unwrap_or_else(|e| panic!("{e}"));
                count.fetch_add(1, Ordering::SeqCst);
            }));
        }
        tokio::task::yield_now().await;
        assert_eq!(released.load(Ordering::SeqCst), 0);

        leader.mark_warm();
        for h in handles {
            let _ = h.await;
        }
        assert_eq!(released.load(Ordering::SeqCst), 16);
    }

    #[tokio::test]
    async fn prefix_stagger_follower_gives_up_after_max_wait_on_a_stalled_leader() {
        let stagger = PrefixStagger::new();
        let cancel = Cancellation::new();
        let ttl = Duration::from_secs(60);
        // The leader holds the key and never warms it.
        let _leader = stagger
            .acquire(Some("prefix-B"), ttl, None, &cancel)
            .await
            .unwrap_or_else(|e| panic!("{e}"));

        let started = std::time::Instant::now();
        let follower = stagger
            .acquire(
                Some("prefix-B"),
                ttl,
                Some(Duration::from_millis(60)),
                &cancel,
            )
            .await;
        assert!(
            follower.is_ok(),
            "a follower past its wait limit goes ahead"
        );
        let waited = started.elapsed();
        assert!(waited >= Duration::from_millis(60), "waited {waited:?}");
        assert!(waited < Duration::from_secs(5), "waited {waited:?}");

        // Going ahead does not take the key: the leader still holds it for the next follower.
        let second = tokio::time::timeout(
            Duration::from_millis(30),
            stagger.acquire(Some("prefix-B"), ttl, None, &cancel),
        )
        .await;
        assert!(
            second.is_err(),
            "an unlimited follower still waits for the leader"
        );
    }

    /// Runs `release` right after the follower read the leader's state and unlocked, before it waits: the window
    /// where a release that the follower did not register for would be lost.
    fn release_in_the_wait_window(
        stagger: &PrefixStagger,
        leader: super::StaggerPermit,
        release: fn(super::StaggerPermit),
    ) {
        let leader = std::sync::Mutex::new(Some(leader));
        stagger.set_before_wait(move || {
            if let Some(permit) = leader.lock().ok().and_then(|mut held| held.take()) {
                release(permit);
            }
        });
    }

    #[tokio::test]
    async fn prefix_stagger_follower_wakes_when_the_leader_warms_before_it_waits() {
        let stagger = PrefixStagger::new();
        let cancel = Cancellation::new();
        let ttl = Duration::from_secs(60);
        let leader = stagger
            .acquire(Some("prefix-D"), ttl, None, &cancel)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        release_in_the_wait_window(&stagger, leader, |mut permit| permit.mark_warm());
        let follower = tokio::time::timeout(
            Duration::from_secs(2),
            stagger.acquire(Some("prefix-D"), ttl, None, &cancel),
        )
        .await;
        assert!(
            matches!(follower, Ok(Ok(_))),
            "the follower missed the leader's wake-up"
        );
    }

    #[tokio::test]
    async fn prefix_stagger_follower_wakes_when_the_leader_drops_before_it_waits() {
        let stagger = PrefixStagger::new();
        let cancel = Cancellation::new();
        let ttl = Duration::from_secs(60);
        let leader = stagger
            .acquire(Some("prefix-E"), ttl, None, &cancel)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        release_in_the_wait_window(&stagger, leader, drop);
        let follower = tokio::time::timeout(
            Duration::from_secs(2),
            stagger.acquire(Some("prefix-E"), ttl, None, &cancel),
        )
        .await;
        assert!(
            matches!(follower, Ok(Ok(_))),
            "the follower missed the leader's drop"
        );
    }

    #[tokio::test]
    async fn prefix_stagger_reclaims_expired_idle_keys_and_keeps_busy_ones() {
        let stagger = PrefixStagger::new();
        let cancel = Cancellation::new();
        let busy = stagger
            .acquire(Some("busy"), Duration::from_secs(60), None, &cancel)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        for i in 0..100 {
            let mut permit = stagger
                .acquire(
                    Some(&format!("short-{i}")),
                    Duration::from_millis(1),
                    None,
                    &cancel,
                )
                .await
                .unwrap_or_else(|e| panic!("{e}"));
            permit.mark_warm();
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
        for i in 0..100 {
            let mut permit = stagger
                .acquire(
                    Some(&format!("long-{i}")),
                    Duration::from_secs(60),
                    None,
                    &cancel,
                )
                .await
                .unwrap_or_else(|e| panic!("{e}"));
            permit.mark_warm();
        }
        let tracked = stagger.tracked_keys();
        assert!(
            tracked < 201,
            "expired keys were never reclaimed: {tracked}"
        );
        assert!(tracked > 100, "warm keys were reclaimed: {tracked}");

        // The key a leader holds survives every sweep: a new follower still waits for it.
        let waiting = tokio::time::timeout(
            Duration::from_millis(30),
            stagger.acquire(Some("busy"), Duration::from_secs(60), None, &cancel),
        )
        .await;
        assert!(waiting.is_err(), "the busy key lost its leader");
        drop(busy);
    }

    #[tokio::test]
    async fn prefix_stagger_follower_with_a_wait_limit_still_waits_for_a_warming_leader() {
        let stagger = PrefixStagger::new();
        let cancel = Cancellation::new();
        let ttl = Duration::from_secs(60);
        let mut leader = stagger
            .acquire(Some("prefix-C"), ttl, None, &cancel)
            .await
            .unwrap_or_else(|e| panic!("{e}"));
        let st = stagger.clone();
        let c = cancel.clone();
        let follower = tokio::spawn(async move {
            st.acquire(Some("prefix-C"), ttl, Some(Duration::from_secs(30)), &c)
                .await
                .map(|_| ())
        });
        tokio::time::sleep(Duration::from_millis(30)).await;
        assert!(!follower.is_finished());
        leader.mark_warm();
        let done = tokio::time::timeout(Duration::from_secs(5), follower).await;
        assert!(matches!(done, Ok(Ok(Ok(())))));
    }
}
