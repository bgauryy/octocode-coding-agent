//! The prompt-cache ledger of one agent and the one rule that turns its facts into a state.
//!
//! The runtime sees every model reply, so it records after each one what the provider reported. `cache_state` is the
//! only place the rule lives: the host saves the facts when a run settles and asks the rule again later (through the
//! addon), so a finished agent's state is the same rule applied to saved facts.

use octocode_core_contracts::messages::TokenUsage;
use octocode_core_contracts::rpc::{CacheFacts, CacheState, CacheStateKind, ColdCause, PrefixMove};
use std::time::{SystemTime, UNIX_EPOCH};

/// A cache counts as warm only for this share of its lifetime: the provider's clock starts before the reply arrives,
/// so the last tenth is not relied on.
const WARM_PERCENT: u64 = 90;

/// Milliseconds since the epoch.
#[must_use]
pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |elapsed| {
            u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
        })
}

/// The state of a prompt cache at `now_ms`, from the facts of the last request.
///
/// - `unknown`: no reply ever reported cache activity, or the lifetime is not known.
/// - `cold`: a change after the last request moved the prefix (model, cache key, compaction), the last reply read and
///   wrote no cache tokens, or `now_ms` is at or past the last request plus 90% of the lifetime.
/// - `warm`: otherwise, until that time.
#[must_use]
pub fn cache_state(facts: &CacheFacts, now_ms: u64) -> CacheState {
    let cached_prefix_tokens = facts.prompt_tokens;
    let known = facts.requests > 0 && facts.reported_cache;
    let Some(lifetime_ms) = facts.lifetime_ms.filter(|_| known) else {
        return CacheState {
            state: CacheStateKind::Unknown,
            warm_until_ms: None,
            remaining_ms: None,
            cached_prefix_tokens,
            cold_cause: None,
        };
    };
    let cold = |cause| CacheState {
        state: CacheStateKind::Cold,
        warm_until_ms: None,
        remaining_ms: None,
        cached_prefix_tokens,
        cold_cause: Some(cause),
    };
    if let Some(moved) = facts.prefix_moved {
        return cold(match moved {
            PrefixMove::Model => ColdCause::ModelChanged,
            PrefixMove::Key => ColdCause::KeyChanged,
            PrefixMove::Compaction => ColdCause::Compacted,
        });
    }
    if facts
        .cache_read_tokens
        .saturating_add(facts.cache_write_tokens)
        == 0
    {
        return cold(ColdCause::NoCacheActivity);
    }
    let window =
        u64::try_from(u128::from(lifetime_ms) * u128::from(WARM_PERCENT) / 100).unwrap_or(u64::MAX);
    let warm_until = facts.request_at_ms.saturating_add(window);
    if now_ms >= warm_until {
        return cold(ColdCause::Expired);
    }
    CacheState {
        state: CacheStateKind::Warm,
        warm_until_ms: Some(warm_until),
        remaining_ms: Some(warm_until - now_ms),
        cached_prefix_tokens,
        cold_cause: None,
    }
}

/// What one run records: the model, cache key and entry lifetime its requests use, and the facts of its replies.
#[derive(Clone, Debug)]
pub struct CacheLedger {
    provider: String,
    model: String,
    cache_key: Option<String>,
    lifetime_ms: Option<u64>,
    facts: CacheFacts,
}

impl CacheLedger {
    /// A ledger for requests to `provider`/`model` with `cache_key`, writing history entries that live `lifetime_ms`.
    #[must_use]
    pub fn new(
        provider: &str,
        model: &str,
        cache_key: Option<&str>,
        lifetime_ms: Option<u64>,
    ) -> Self {
        Self {
            provider: provider.to_owned(),
            model: model.to_owned(),
            cache_key: cache_key.map(str::to_owned),
            lifetime_ms,
            facts: CacheFacts {
                provider: provider.to_owned(),
                model: model.to_owned(),
                cache_key: cache_key.map(str::to_owned),
                lifetime_ms,
                ..CacheFacts::default()
            },
        }
    }

    /// Continues the entry an earlier run of the same agent left. The prefix it cached no longer matches when this
    /// run's next request goes to another model or uses another cache key; a compaction the earlier run recorded stays.
    pub fn continue_from(&mut self, prior: CacheFacts) {
        if prior.requests == 0 {
            return;
        }
        let moved = if prior.provider != self.provider || prior.model != self.model {
            Some(PrefixMove::Model)
        } else if prior.cache_key != self.cache_key {
            Some(PrefixMove::Key)
        } else {
            prior.prefix_moved
        };
        self.facts = CacheFacts {
            prefix_moved: moved,
            ..prior
        };
    }

    /// The history was compacted after the last request: the next request no longer shares its prefix.
    pub fn note_compaction(&mut self) {
        if self.facts.requests > 0 {
            self.facts.prefix_moved = Some(PrefixMove::Compaction);
        }
    }

    /// Records one finished reply: the request was made at `request_at_ms` and the provider reported `usage`. A request
    /// cancelled before the provider answered reports none and says nothing about the cache: the facts stay.
    pub fn record_reply(&mut self, request_at_ms: u64, usage: TokenUsage) {
        if usage == TokenUsage::default() {
            return;
        }
        let prior = &self.facts;
        self.facts = CacheFacts {
            provider: self.provider.clone(),
            model: self.model.clone(),
            cache_key: self.cache_key.clone(),
            lifetime_ms: self.lifetime_ms,
            request_at_ms,
            prompt_tokens: usage
                .input
                .saturating_add(usage.cache_read)
                .saturating_add(usage.cache_write),
            cache_read_tokens: usage.cache_read,
            cache_write_tokens: usage.cache_write,
            requests: prior.requests.saturating_add(1),
            reported_cache: prior.reported_cache
                || usage.cache_read.saturating_add(usage.cache_write) > 0,
            prefix_moved: None,
        };
    }

    /// The facts as they stand.
    #[must_use]
    pub fn facts(&self) -> CacheFacts {
        self.facts.clone()
    }

    /// The facts to save when the run settles: `None` when no reply was ever recorded for this agent.
    #[must_use]
    pub fn settled_facts(&self) -> Option<CacheFacts> {
        (self.facts.requests > 0).then(|| self.facts.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MINUTE: u64 = 60_000;
    const LIFETIME: u64 = 5 * MINUTE;
    const T0: u64 = 1_000_000;

    fn usage(input: u64, read: u64, write: u64) -> TokenUsage {
        TokenUsage {
            input,
            output: 10,
            cache_read: read,
            cache_write: write,
            total_tokens: input + read + write + 10,
        }
    }

    fn ledger() -> CacheLedger {
        CacheLedger::new("anthropic", "sonnet", Some("key"), Some(LIFETIME))
    }

    #[test]
    fn a_request_cancelled_before_the_provider_answered_leaves_the_facts_alone() {
        let mut l = ledger();
        l.record_reply(T0, TokenUsage::default());
        assert!(l.settled_facts().is_none());
        l.record_reply(T0, usage(0, 0, 40_000));
        let before = l.facts();
        l.record_reply(T0 + LIFETIME, TokenUsage::default());
        assert_eq!(l.facts(), before);
    }

    #[test]
    fn warm_until_ninety_percent_of_the_lifetime_after_the_last_request() {
        let mut l = ledger();
        l.record_reply(T0, usage(0, 0, 40_000));
        let facts = l.facts();
        let at = |now| cache_state(&facts, now);
        // 90% of five minutes is 270 s.
        let warm = at(T0 + 60_000);
        assert_eq!(warm.state, CacheStateKind::Warm);
        assert_eq!(warm.warm_until_ms, Some(T0 + 270_000));
        assert_eq!(warm.remaining_ms, Some(210_000));
        assert_eq!(warm.cached_prefix_tokens, 40_000);
        assert_eq!(at(T0 + 269_999).state, CacheStateKind::Warm);
        // The boundary itself is cold.
        let edge = at(T0 + 270_000);
        assert_eq!(edge.state, CacheStateKind::Cold);
        assert_eq!(edge.cold_cause, Some(ColdCause::Expired));
        assert_eq!(edge.warm_until_ms, None);
        assert_eq!(at(T0 + LIFETIME).state, CacheStateKind::Cold);
    }

    #[test]
    fn a_read_only_reply_keeps_the_cache_warm_as_a_write_does() {
        let mut l = ledger();
        l.record_reply(T0, usage(500, 39_500, 0));
        assert_eq!(cache_state(&l.facts(), T0 + 1).state, CacheStateKind::Warm);
    }

    #[test]
    fn unknown_when_no_reply_ever_reported_cache_activity() {
        let mut l = ledger();
        assert_eq!(cache_state(&l.facts(), T0).state, CacheStateKind::Unknown);
        l.record_reply(T0, usage(40_000, 0, 0));
        l.record_reply(T0 + 1_000, usage(41_000, 0, 0));
        let state = cache_state(&l.facts(), T0 + 2_000);
        assert_eq!(state.state, CacheStateKind::Unknown);
        assert_eq!(state.warm_until_ms, None);
        assert_eq!(state.cached_prefix_tokens, 41_000);
    }

    #[test]
    fn unknown_when_the_lifetime_is_not_known() {
        let mut l = CacheLedger::new("p", "m", None, None);
        l.record_reply(T0, usage(0, 0, 10_000));
        assert_eq!(cache_state(&l.facts(), T0).state, CacheStateKind::Unknown);
    }

    #[test]
    fn cold_when_the_last_reply_read_and_wrote_nothing_after_an_earlier_one_did() {
        let mut l = ledger();
        l.record_reply(T0, usage(0, 0, 40_000));
        l.record_reply(T0 + 1_000, usage(41_000, 0, 0));
        let state = cache_state(&l.facts(), T0 + 2_000);
        assert_eq!(state.state, CacheStateKind::Cold);
        assert_eq!(state.cold_cause, Some(ColdCause::NoCacheActivity));
    }

    #[test]
    fn compaction_after_the_last_request_makes_it_cold_until_the_next_reply() {
        let mut l = ledger();
        l.record_reply(T0, usage(0, 0, 40_000));
        l.note_compaction();
        let state = cache_state(&l.facts(), T0 + 1_000);
        assert_eq!(state.state, CacheStateKind::Cold);
        assert_eq!(state.cold_cause, Some(ColdCause::Compacted));
        assert_eq!(state.cached_prefix_tokens, 40_000);
        // The request that follows writes a new entry.
        l.record_reply(T0 + 5_000, usage(0, 0, 9_000));
        assert_eq!(
            cache_state(&l.facts(), T0 + 6_000).state,
            CacheStateKind::Warm
        );
    }

    #[test]
    fn compaction_before_any_reply_changes_nothing() {
        let mut l = ledger();
        l.note_compaction();
        assert_eq!(l.facts().prefix_moved, None);
        assert_eq!(l.settled_facts(), None);
    }

    #[test]
    fn a_resumed_run_on_another_model_or_key_starts_cold_and_continues_the_same_entry() {
        let mut first = ledger();
        first.record_reply(T0, usage(0, 0, 40_000));
        first.record_reply(T0 + 1_000, usage(0, 40_000, 500));
        let saved = first.settled_facts().expect("facts");
        assert_eq!(saved.requests, 2);

        let mut same = ledger();
        same.continue_from(saved.clone());
        assert_eq!(
            cache_state(&same.facts(), T0 + 2_000).state,
            CacheStateKind::Warm
        );
        same.record_reply(T0 + 3_000, usage(0, 40_500, 100));
        assert_eq!(same.facts().requests, 3);
        assert_eq!(same.facts().request_at_ms, T0 + 3_000);

        let mut other_model = CacheLedger::new("anthropic", "opus", Some("key"), Some(LIFETIME));
        other_model.continue_from(saved.clone());
        let state = cache_state(&other_model.facts(), T0 + 2_000);
        assert_eq!(state.state, CacheStateKind::Cold);
        assert_eq!(state.cold_cause, Some(ColdCause::ModelChanged));

        let mut other_key = CacheLedger::new("anthropic", "sonnet", Some("other"), Some(LIFETIME));
        other_key.continue_from(saved);
        assert_eq!(
            cache_state(&other_key.facts(), T0 + 2_000).cold_cause,
            Some(ColdCause::KeyChanged)
        );
        // Its first reply writes an entry under the new model: warm again, and the entry keeps counting requests.
        other_model.record_reply(T0 + 4_000, usage(0, 0, 41_000));
        assert_eq!(
            cache_state(&other_model.facts(), T0 + 5_000).state,
            CacheStateKind::Warm
        );
        assert_eq!(other_model.facts().requests, 3);
        assert_eq!(other_model.facts().model, "opus");
    }

    #[test]
    fn a_saved_compaction_survives_a_resume_that_changes_nothing_else() {
        let mut first = ledger();
        first.record_reply(T0, usage(0, 0, 40_000));
        first.note_compaction();
        let mut resumed = ledger();
        resumed.continue_from(first.settled_facts().expect("facts"));
        assert_eq!(
            cache_state(&resumed.facts(), T0 + 1).cold_cause,
            Some(ColdCause::Compacted)
        );
    }

    #[test]
    fn a_ledger_with_a_prior_that_has_no_replies_stays_empty() {
        let mut l = ledger();
        l.continue_from(CacheFacts::default());
        assert_eq!(l.settled_facts(), None);
    }

    #[test]
    fn facts_round_trip_through_json_with_the_wire_names() {
        let mut l = ledger();
        l.record_reply(T0, usage(10, 20, 30));
        l.note_compaction();
        let facts = l.facts();
        let json = serde_json::to_value(&facts).expect("json");
        assert_eq!(json["requestAtMs"], T0);
        assert_eq!(json["promptTokens"], 60);
        assert_eq!(json["cacheReadTokens"], 20);
        assert_eq!(json["cacheWriteTokens"], 30);
        assert_eq!(json["lifetimeMs"], LIFETIME);
        assert_eq!(json["prefixMoved"], "compaction");
        let back: CacheFacts = serde_json::from_value(json).expect("facts");
        assert_eq!(back, facts);
    }

    #[test]
    fn a_huge_lifetime_does_not_overflow() {
        let mut l = CacheLedger::new("p", "m", None, Some(u64::MAX));
        l.record_reply(T0, usage(0, 0, 1));
        assert_eq!(cache_state(&l.facts(), T0 + 1).state, CacheStateKind::Warm);
    }
}
