//! A provider's rate-limit cool-down: what one rate limit records (`cooldown-record`), what a request start does while
//! one is in force (`cooldown-wait`), and whether children that share a prompt prefix save by waiting for the first
//! one's cache entry (`stagger-pays`). TypeScript keeps the records, in this process and in the agent database that
//! shares them with other terminals, sleeps, and resolves a model's prices and cache support.

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::number;

/// The pause after a rate limit that names no wait: the first session retry's backoff.
const COOLDOWN_INITIAL_MS: f64 = 2_000.0;
/// The longest such pause: half a per-minute window.
const COOLDOWN_MAX_MS: f64 = 30_000.0;
/// A rate limit this long after the last cool-down ended starts the doubling over.
const COOLDOWN_FORGET_MS: f64 = 60_000.0;
/// The longest cool-down one rate limit records, also when the provider asked for longer: the record holds every
/// process on the machine.
const COOLDOWN_RETRY_AFTER_MAX_MS: f64 = 60_000.0;
/// Requests waiting for the same deadline spread their starts across at most one second.
const RELEASE_SPREAD_MS: f64 = 1_000.0;

#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Cooldown {
    pub until: f64,
    pub pause_ms: f64,
}

/// One rate-limited request: when it failed, when it went out, the wait the provider asked for, and the endpoint's cap
/// on a computed pause.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RateLimitFailure {
    pub now: f64,
    #[serde(default)]
    pub started_at: Option<f64>,
    #[serde(default)]
    pub retry_after_ms: Option<f64>,
    #[serde(default)]
    pub max_backoff_ms: Option<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RecordFacts {
    /// The cool-down last recorded for the provider, ended or not.
    #[serde(default)]
    pub previous: Option<Cooldown>,
    pub failure: RateLimitFailure,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CooldownPlan {
    pub until: Value,
    pub pause_ms: Value,
}

/// The cool-down after a failure. The provider's wait is kept, up to `COOLDOWN_RETRY_AFTER_MAX_MS`. Without one the
/// pause starts at `COOLDOWN_INITIAL_MS` and doubles, up to the endpoint's cap, only for a request that went out after
/// the previous pause ended: requests already out during it met the same throttle, so siblings failing together never
/// escalate it one after another. An end never moves earlier.
pub fn plan_record(facts: &RecordFacts) -> Result<CooldownPlan, String> {
    let failure = &facts.failure;
    let recent = facts
        .previous
        .filter(|previous| failure.now - previous.until <= COOLDOWN_FORGET_MS);
    let floor = recent.map_or(0.0, |r| r.until);
    if let Some(asked) = failure.retry_after_ms.filter(|ms| *ms > 0.0) {
        let asked = asked.min(COOLDOWN_RETRY_AFTER_MAX_MS);
        return Ok(CooldownPlan {
            until: number(floor.max(failure.now + asked)),
            pause_ms: number(recent.map_or(0.0, |r| r.pause_ms)),
        });
    }
    let pause_ms = match recent {
        Some(r) if r.pause_ms != 0.0 && !r.pause_ms.is_nan() => {
            let escalate = failure.started_at.is_some_and(|at| at >= r.until);
            if escalate {
                (r.pause_ms * 2.0).min(failure.max_backoff_ms.unwrap_or(COOLDOWN_MAX_MS))
            } else {
                r.pause_ms
            }
        }
        _ => COOLDOWN_INITIAL_MS,
    };
    Ok(CooldownPlan {
        until: number(floor.max(failure.now + pause_ms)),
        pause_ms: number(pause_ms),
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WaitFacts {
    /// What is left of the cool-down in force.
    pub remaining_ms: f64,
    /// The longest cool-down the caller waits out; 0 or less is no limit.
    #[serde(default)]
    pub max_wait_ms: f64,
    /// A uniform draw in `[0, 1)` for this wait's jitter.
    pub random: f64,
}

#[derive(Debug, Serialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum WaitPlan {
    /// No cool-down: start now.
    Go,
    /// What is left exceeds what the caller waits out.
    Refuse,
    /// Sleep `sleepMs` (what is left plus `jitterMs`), then look again: a peer may have extended it.
    #[serde(rename_all = "camelCase")]
    Wait { jitter_ms: Value, sleep_ms: Value },
}

/// One look at a cool-down by a request start. Each waiting request draws its own spread, so a shared deadline does not
/// release them all in the same millisecond.
pub fn plan_wait(facts: &WaitFacts) -> Result<WaitPlan, String> {
    let remaining = facts.remaining_ms;
    let limit = facts.max_wait_ms;
    if remaining <= 0.0 {
        return Ok(WaitPlan::Go);
    }
    if limit > 0.0 && remaining > limit {
        return Ok(WaitPlan::Refuse);
    }
    let room = if limit > 0.0 {
        limit - remaining
    } else {
        f64::INFINITY
    };
    let spread = RELEASE_SPREAD_MS.min(remaining / 2.0).min(room);
    let jitter = (facts.random * spread).round();
    Ok(WaitPlan::Wait {
        jitter_ms: number(jitter),
        sleep_ms: number(remaining + jitter),
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PaysFacts {
    #[serde(default)]
    pub input: f64,
    #[serde(default)]
    pub cache_read: f64,
    #[serde(default)]
    pub cache_write: f64,
    /// The request may hit a cache: its retention is not `none` and the provider has a cache.
    pub cacheable: bool,
}

#[derive(Debug, Serialize)]
pub struct PaysPlan {
    pub pays: bool,
}

/// Whether siblings that wait for the first child's cache entry pay less than siblings that each write it: a cache read
/// costs less than the request that writes the entry (its cache-write price, else its input price) and the request may
/// hit a cache. Unknown cache prices (both zero) get no wait.
pub fn plan_pays(facts: &PaysFacts) -> Result<PaysPlan, String> {
    let priced = facts.cache_read > 0.0 || facts.cache_write > 0.0;
    let writing = if facts.cache_write > 0.0 {
        facts.cache_write
    } else {
        facts.input
    };
    Ok(PaysPlan {
        pays: priced && facts.cache_read < writing && facts.cacheable,
    })
}
