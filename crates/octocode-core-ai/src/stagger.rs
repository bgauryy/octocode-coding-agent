//! Shared prompt-cache `PrefixStagger` and 429 `ProviderCooldownGate` so waves
//! of 64–100 parallel agents warm each cache prefix once and wake without
//! thundering-herd retries.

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

/// Shared provider 429 cooldown tracker with deterministic/jittered wakeup spread.
#[derive(Clone, Default)]
pub struct ProviderCooldownGate {
    until_by_provider: Arc<Mutex<BTreeMap<String, Instant>>>,
    seq: Arc<std::sync::atomic::AtomicU64>,
}

impl ProviderCooldownGate {
    #[must_use]
    pub fn new() -> Self {
        Self::default()
    }

    /// Record a rate-limit cooldown for `provider` of duration `cooldown`.
    pub fn note_rate_limit(&self, provider: &str, cooldown: Duration) {
        if provider.is_empty() || cooldown.is_zero() {
            return;
        }
        if let Ok(mut map) = self.until_by_provider.lock() {
            let target = Instant::now() + cooldown;
            let entry = map.entry(provider.to_owned()).or_insert(target);
            if target > *entry {
                *entry = target;
            }
        }
    }

    #[must_use]
    pub fn remaining(&self, provider: &str) -> Duration {
        let Ok(map) = self.until_by_provider.lock() else {
            return Duration::ZERO;
        };
        let Some(&until) = map.get(provider) else {
            return Duration::ZERO;
        };
        until.saturating_duration_since(Instant::now())
    }

    /// Wait out any active cooldown on `provider`, adding up to `max_jitter_ms`
    /// spread when waking from an active throttle so parallel callers stagger cleanly.
    pub async fn wait_ready(
        &self,
        provider: &str,
        max_jitter_ms: u64,
        cancel: &Cancellation,
    ) -> Result<(), &'static str> {
        let mut saw_cooldown = false;
        loop {
            if cancel.is_cancelled() {
                return Err("Cancelled while waiting out a provider rate limit");
            }
            let rem = self.remaining(provider);
            if rem.is_zero() {
                break;
            }
            saw_cooldown = true;
            tokio::select! {
                biased;
                () = cancel.cancelled() => return Err("Cancelled while waiting out a provider rate limit"),
                () = tokio::time::sleep(rem) => {}
            }
        }
        if saw_cooldown && max_jitter_ms > 0 {
            let slot = self
                .seq
                .fetch_add(1, std::sync::atomic::Ordering::Relaxed)
                .wrapping_mul(6364136223846793005)
                .wrapping_add(1442695040888963407);
            let jitter_ms = (slot >> 32) % (max_jitter_ms.saturating_add(1));
            if jitter_ms > 0 {
                tokio::select! {
                    biased;
                    () = cancel.cancelled() => return Err("Cancelled while waiting out a provider rate limit"),
                    () = tokio::time::sleep(Duration::from_millis(jitter_ms)) => {}
                }
            }
        }
        Ok(())
    }
}
