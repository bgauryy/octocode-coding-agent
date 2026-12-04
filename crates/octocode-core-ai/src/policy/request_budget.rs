//! A run's request budget (`request-budget`): the soft limit in force, the hard limit past which a run stops, and
//! whether a run that has made `requests` replies is due its note or its stop. One request is one assistant reply; a
//! user's grant (`granted`) moves both limits on. TypeScript counts the requests and carries out the note, the dialog
//! and the stop.

use serde::{Deserialize, Serialize};

/// The soft limit of a run with a user present when none is configured: past 1.5 times it they are asked.
const ATTENDED_MAX_REQUESTS: f64 = 150.0;
/// The soft limit of a run nobody watches when none is configured.
const UNATTENDED_MAX_REQUESTS: f64 = 300.0;
/// The hard limit's multiple of the soft limit, for the main session and every subagent alike.
const HARD_LIMIT_FACTOR: f64 = 1.5;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct BudgetFacts {
    /// A soft limit already decided (a subagent's budget); else it follows from `configured` and `attended`.
    #[serde(default)]
    pub soft: Option<f64>,
    /// `limits.run.maxRequests`; 0 is no limit.
    #[serde(default)]
    pub configured: Option<f64>,
    #[serde(default)]
    pub attended: bool,
    #[serde(default)]
    pub requests: f64,
    #[serde(default)]
    pub granted: f64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BudgetPlan {
    /// The soft limit in force; 0 is no limit.
    pub soft: serde_json::Value,
    /// The hard limit before any grant.
    pub hard: serde_json::Value,
    /// `requests` reached the soft limit plus the grant.
    pub note: bool,
    /// `requests` reached the hard limit plus the grant.
    pub stop: bool,
}

pub fn plan_budget(facts: &BudgetFacts) -> Result<BudgetPlan, String> {
    let soft = facts.soft.unwrap_or_else(|| {
        facts.configured.unwrap_or(if facts.attended {
            ATTENDED_MAX_REQUESTS
        } else {
            UNATTENDED_MAX_REQUESTS
        })
    });
    let hard = (soft * HARD_LIMIT_FACTOR).ceil();
    let on = soft > 0.0;
    Ok(BudgetPlan {
        soft: super::number(soft),
        hard: super::number(hard),
        note: on && facts.requests >= soft + facts.granted,
        stop: on && facts.requests >= hard + facts.granted,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn plan(json: &str) -> BudgetPlan {
        plan_budget(&serde_json::from_str(json).expect("facts")).expect("plan")
    }

    #[test]
    fn the_default_soft_limit_depends_on_whether_a_user_is_present() {
        assert_eq!(plan(r#"{"attended":true}"#).soft, 150);
        assert_eq!(plan(r#"{"attended":false}"#).soft, 300);
        assert_eq!(plan(r#"{"configured":40,"attended":true}"#).soft, 40);
        assert_eq!(plan(r#"{"configured":0}"#).soft, 0);
    }

    #[test]
    fn the_hard_limit_is_one_and_a_half_times_the_soft_rounded_up() {
        let hard: Vec<_> = [1, 2, 3, 10, 40, 160]
            .iter()
            .map(|soft| plan(&format!(r#"{{"soft":{soft}}}"#)).hard)
            .collect();
        assert_eq!(hard, [2, 3, 5, 15, 60, 240]);
    }

    #[test]
    fn a_run_is_noted_at_the_soft_limit_and_stopped_at_the_hard_one_both_moved_by_a_grant() {
        let at = |requests: u32, granted: u32| {
            let p = plan(&format!(
                r#"{{"configured":10,"requests":{requests},"granted":{granted}}}"#
            ));
            (p.note, p.stop)
        };
        assert_eq!(at(9, 0), (false, false));
        assert_eq!(at(10, 0), (true, false));
        assert_eq!(at(15, 0), (true, true));
        assert_eq!(at(15, 10), (false, false));
        assert_eq!(at(25, 10), (true, true));
        let off = plan(r#"{"configured":0,"requests":1000}"#);
        assert!(!off.note && !off.stop);
    }
}
