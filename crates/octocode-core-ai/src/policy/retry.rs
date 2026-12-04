//! The retry decision for a failed model request: whether retry number `attempt` of a series runs, how long it waits
//! first, and how many attempts the series may make. TypeScript classifies the failure's text (`retry-classes.ts`),
//! asks the network whether the machine is offline, keeps the series' clock and sleeps; this decides.
//!
//! The rules: the configured attempts always run; a failure that clears by waiting (a rate limit, an overload, a dropped
//! transport) gets at least `RATE_LIMIT_MIN_RETRIES` within `RATE_LIMIT_WINDOW_MS` of the first failure, and a no-route
//! failure up to `OFFLINE_MAX_RETRIES` within `OFFLINE_WINDOW_MS`; a timeout is final once `TIMEOUT_RETRY_WINDOW_MS`
//! passed since the first request began. Backoff doubles from `baseDelayMs`, capped at `maxAgentDelayMs`, with up to half
//! again as jitter; it never undercuts the provider's `retry-after`, and a `retry-after` past the cap ends the series.
//! While the machine is offline the series waits `offlineIntervalMs` between attempts with no attempt cap, until
//! `offlineMaxMs` (0: no limit).

use serde::{Deserialize, Serialize};
use serde_json::Value;

use super::number;

/// A failure that clears by waiting gets at least this many retries: a token bucket refills meanwhile and an outage ends.
const RATE_LIMIT_MIN_RETRIES: f64 = 6.0;
/// Wall-clock time from the first failure during which a failure that clears by waiting may use retries beyond the
/// configured ones.
const RATE_LIMIT_WINDOW_MS: f64 = 180_000.0;
/// Spread added on top of a provider-requested delay, so sessions given the same `retry-after` do not return together.
const RETRY_AFTER_SPREAD_MS: f64 = 1000.0;
/// Wall-clock time from the first failure during which a no-route network failure keeps retrying.
const OFFLINE_WINDOW_MS: f64 = 600_000.0;
/// Longest wait between two retries of a no-route network failure, so a returning connection is noticed soon.
const OFFLINE_MAX_GAP_MS: f64 = 30_000.0;
/// Upper bound on retries of a no-route network failure; the window ends them first unless each attempt fails at once.
const OFFLINE_MAX_RETRIES: f64 = 40.0;
/// Wall-clock time from the first request's start after which a timeout is final: each further attempt costs the whole
/// idle or deadline window again.
const TIMEOUT_RETRY_WINDOW_MS: f64 = 600_000.0;
/// JavaScript's `Number.MAX_SAFE_INTEGER`.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// What the failure's text says, as `retry-classes.ts` reads it, and the wait its provider asked for.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FailureFacts {
    /// No route to the provider (`isOfflineText`).
    pub offline_text: bool,
    /// A rate limit, overload or dropped transport (`clearsWithWaiting`).
    pub clears_with_waiting: bool,
    /// A request, header or stream-idle timeout.
    pub timeout: bool,
    #[serde(default)]
    pub retry_after_ms: Option<f64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RetryFacts {
    /// The retry being considered, 1-indexed; the first request is not a retry.
    pub attempt: f64,
    pub max_retries: f64,
    pub base_delay_ms: f64,
    pub max_agent_delay_ms: f64,
    pub offline_interval_ms: f64,
    /// How long an outage may last before the request fails; 0 waits until the network returns.
    pub offline_max_ms: f64,
    pub failure: FailureFacts,
    /// Wall-clock time since the series' first failure (0 before it).
    pub elapsed_ms: f64,
    /// Wall-clock time since the series' first request began.
    pub since_request_start_ms: f64,
    /// Present while the machine is offline and the failure is one a lost network explains: how long the outage lasts.
    #[serde(default)]
    pub offline_ms: Option<f64>,
    /// Two uniform draws in [0, 1): the backoff spread and the spread over a provider's wait.
    pub random: [f64; 2],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum StopReason {
    /// The series spent its attempts or its window.
    Budget,
    /// The provider asked for a wait past `maxAgentDelayMs`.
    BeyondCap,
    /// The machine stayed offline past `offlineMaxMs`.
    OfflineLimit,
}

#[derive(Debug, Serialize)]
#[serde(tag = "action", rename_all = "camelCase")]
pub enum RetryPlan {
    #[serde(rename_all = "camelCase")]
    Retry {
        delay_ms: Value,
        /// The attempts the series may make; 0 while offline (no cap).
        max_attempts: Value,
        /// The wait is an offline one: the outage goes on.
        offline: bool,
    },
    Stop {
        reason: StopReason,
        /// The provider asked for a wait past the cap: said on the final error, whatever ended the series.
        #[serde(skip_serializing_if = "Option::is_none")]
        note: Option<String>,
    },
}

pub fn plan_retry(facts: &RetryFacts) -> Result<RetryPlan, String> {
    if let Some(offline_ms) = facts.offline_ms {
        let offline_ms = offline_ms.max(0.0);
        if !may_retry_offline(facts.offline_max_ms, offline_ms) {
            return Ok(stop(StopReason::OfflineLimit, beyond_cap(facts)));
        }
        let delay = if facts.offline_max_ms > 0.0 {
            facts
                .offline_interval_ms
                .min(facts.offline_max_ms - offline_ms)
        } else {
            facts.offline_interval_ms
        };
        return Ok(RetryPlan::Retry {
            delay_ms: number(delay),
            max_attempts: number(0.0),
            offline: true,
        });
    }
    if let Some(note) = beyond_cap(facts) {
        return Ok(stop(StopReason::BeyondCap, Some(note)));
    }
    if !may_retry(facts) {
        return Ok(stop(StopReason::Budget, None));
    }
    Ok(RetryPlan::Retry {
        delay_ms: number(delay_for(facts)),
        max_attempts: number(budget(facts.max_retries, &facts.failure)),
        offline: false,
    })
}

fn stop(reason: StopReason, note: Option<String>) -> RetryPlan {
    RetryPlan::Stop { reason, note }
}

fn may_retry_offline(max_ms: f64, offline_ms: f64) -> bool {
    max_ms <= 0.0 || offline_ms < max_ms
}

/// Retries allowed for this failure: the configured budget, raised for a failure that clears by waiting unless retries
/// are off.
fn budget(max_retries: f64, failure: &FailureFacts) -> f64 {
    if max_retries > 0.0 && failure.offline_text {
        return max_retries.max(OFFLINE_MAX_RETRIES);
    }
    if max_retries <= 0.0 || !failure.clears_with_waiting {
        return max_retries;
    }
    max_retries.max(RATE_LIMIT_MIN_RETRIES)
}

fn may_retry(facts: &RetryFacts) -> bool {
    if facts.attempt > budget(facts.max_retries, &facts.failure) {
        return false;
    }
    if facts.failure.timeout && facts.since_request_start_ms >= TIMEOUT_RETRY_WINDOW_MS {
        return false;
    }
    let window = if facts.failure.offline_text {
        OFFLINE_WINDOW_MS
    } else {
        RATE_LIMIT_WINDOW_MS
    };
    facts.attempt <= facts.max_retries || facts.elapsed_ms < window
}

/// The provider's `retry-after`, or 0 when it named none.
fn asked_ms(failure: &FailureFacts) -> f64 {
    match failure.retry_after_ms {
        Some(ms) if ms > 0.0 => ms,
        _ => 0.0,
    }
}

/// `baseDelayMs * 2^(attempt-1)`, capped.
fn backoff_ms(facts: &RetryFacts) -> f64 {
    let delay = facts.base_delay_ms * 2f64.powf((facts.attempt - 1.0).max(0.0));
    let safe = delay.is_finite() && delay.fract() == 0.0 && delay.abs() <= MAX_SAFE_INTEGER;
    let delay = if safe { delay } else { MAX_SAFE_INTEGER };
    delay.min(facts.max_agent_delay_ms)
}

/// JavaScript's `Math.round` (half up).
fn round(value: f64) -> f64 {
    (value + 0.5).floor()
}

fn delay_for(facts: &RetryFacts) -> f64 {
    let backoff = backoff_ms(facts);
    let spread = round(backoff + (backoff / 2.0) * facts.random[0]);
    if facts.failure.offline_text {
        // Retrying sooner than the gap costs nothing while offline: no request reaches a provider.
        return spread
            .min(OFFLINE_MAX_GAP_MS)
            .min((OFFLINE_WINDOW_MS - facts.elapsed_ms).max(0.0));
    }
    let asked = asked_ms(&facts.failure);
    let cap = facts.max_agent_delay_ms;
    if !facts.failure.clears_with_waiting {
        return spread.min(cap).max(asked);
    }
    let provider = if asked > 0.0 {
        asked + round(RETRY_AFTER_SPREAD_MS * facts.random[1])
    } else {
        0.0
    };
    let delay = spread.max(provider).min(cap).max(asked);
    if facts.attempt <= facts.max_retries {
        return delay;
    }
    let left = (RATE_LIMIT_WINDOW_MS - facts.elapsed_ms).max(0.0);
    delay.min(left).max(asked)
}

/// Why a retryable failure is final at once: its provider asked for a wait longer than `maxAgentDelayMs`.
fn beyond_cap(facts: &RetryFacts) -> Option<String> {
    let asked = asked_ms(&facts.failure);
    let cap = facts.max_agent_delay_ms.max(0.0);
    if asked <= cap {
        return None;
    }
    Some(format!(
        "The provider asked to wait {}s before a retry, longer than retry.maxAgentDelayMs ({}s), so it was not retried.",
        number((asked / 1000.0).ceil()),
        number((cap / 1000.0).ceil())
    ))
}
