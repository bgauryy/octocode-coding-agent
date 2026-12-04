//! Shared prompt-cache `PrefixStagger` so waves of 64–100 parallel agents warm each cache prefix once.

use crate::cancellation::Cancellation;
use std::collections::BTreeMap;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tokio::sync::Notify;

struct FlightState {
    warm_until: Option<Instant>,
    in_flight: bool,
    notify: Arc<Notify>,
}

/// Coordinates parallel subagents sharing a prompt-cache key so the first
/// leader populates the provider cache before siblings fire their first turn.
#[derive(Clone, Default)]
pub struct PrefixStagger {
    inner: Arc<Mutex<BTreeMap<String, FlightState>>>,
}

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
            && let Ok(mut map) = self.stagger.inner.lock()
            && let Some(entry) = map.get_mut(key)
        {
            entry.in_flight = false;
            entry.warm_until = Some(Instant::now() + self.ttl);
            entry.notify.notify_waiters();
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
            && let Ok(mut map) = self.stagger.inner.lock()
            && let Some(entry) = map.get_mut(key)
        {
            entry.in_flight = false;
            entry.notify.notify_waiters();
        }
    }
}

impl PrefixStagger {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Acquire permission to send the first request for `cache_key`.
    /// When `cache_key` is `None`, returns immediately without holding siblings.
    /// A follower waits at most `max_wait` for the leader (`None`: until it warms or drops); when
    /// the wait ends it goes ahead without holding the key, so a stalled leader never holds it.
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
            let wait_notify = {
                let Ok(mut map) = self.inner.lock() else {
                    return Ok(StaggerPermit {
                        key: None,
                        ttl,
                        stagger: self.clone(),
                        released: true,
                    });
                };
                let now = Instant::now();
                let entry = map
                    .entry(key_str.to_owned())
                    .or_insert_with(|| FlightState {
                        warm_until: None,
                        in_flight: false,
                        notify: Arc::new(Notify::new()),
                    });
                if entry.warm_until.is_some_and(|until| until > now) {
                    return Ok(StaggerPermit {
                        key: None,
                        ttl,
                        stagger: self.clone(),
                        released: true,
                    });
                }
                if !entry.in_flight {
                    entry.in_flight = true;
                    None
                } else {
                    Some(Arc::clone(&entry.notify))
                }
            };

            let Some(notify) = wait_notify else {
                return Ok(StaggerPermit {
                    key: Some(key_str.to_owned()),
                    ttl,
                    stagger: self.clone(),
                    released: false,
                });
            };

            let remaining = deadline.map_or(Duration::MAX, |at| {
                at.saturating_duration_since(Instant::now())
            });
            tokio::select! {
                biased;
                () = cancel.cancelled() => return Err("Cancelled while waiting on prefix stagger"),
                () = notify.notified() => {}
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
}
