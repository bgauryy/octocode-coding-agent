use super::*;
use octocode_core_contracts::task_callbacks::{Ack, TaskCallback};

fn queue() -> TaskCallbacks {
    let prompt = |text: &str| TaskCallback {
        prompt: text.into(),
        completed: None,
    };
    TaskCallbacks {
        before: vec![prompt("Read"), prompt("Prepare")],
        after: vec![prompt("Check"), prompt("Report")],
    }
}
fn step(
    state: State,
    next_state: State,
    callbacks: TaskCallbacks,
    phase: Option<(Phase, usize)>,
) -> Plan {
    plan(Facts {
        state,
        next_state,
        callbacks,
        configure: None,
        ack: phase.map(|(phase, index)| Ack {
            phase,
            index,
            result: "Evidence".into(),
            by: "lead".into(),
            at: 1,
        }),
    })
    .unwrap()
}

#[test]
fn prompts_are_ordered_and_done_waits_for_before_work() {
    let blocked = step(State::Todo, State::Done, queue(), None);
    assert_eq!(blocked.refusal.as_deref(), Some("before_pending"));
    let start = step(State::Todo, State::Ongoing, queue(), None);
    assert_eq!(start.next.unwrap().index, 0);
    let refused = step(
        State::Ongoing,
        State::Ongoing,
        start.callbacks.clone(),
        Some((Phase::Before, 1)),
    );
    assert_eq!(refused.refusal.as_deref(), Some("out_of_order"));
    assert_eq!(refused.callbacks, start.callbacks);
    let one = step(
        State::Ongoing,
        State::Ongoing,
        start.callbacks,
        Some((Phase::Before, 0)),
    );
    let two = step(
        State::Ongoing,
        State::Ongoing,
        one.callbacks,
        Some((Phase::Before, 1)),
    );
    assert!(two.next.is_none());
    let done = step(State::Ongoing, State::Done, two.callbacks, None);
    assert_eq!(done.next.unwrap().phase, Phase::After);
    let check = step(
        State::Done,
        State::Done,
        done.callbacks,
        Some((Phase::After, 0)),
    );
    let report = step(
        State::Done,
        State::Done,
        check.callbacks,
        Some((Phase::After, 1)),
    );
    assert!(report.next.is_none());
    assert!(report.refusal.is_none());
    let reopened = step(State::Done, State::Todo, report.callbacks, None);
    assert_eq!(reopened.next.unwrap().phase, Phase::Before);
    assert!(
        reopened
            .callbacks
            .before
            .iter()
            .all(|p| p.completed.is_none())
    );
    assert!(
        reopened
            .callbacks
            .after
            .iter()
            .all(|p| p.completed.is_none())
    );
}

#[test]
fn dropped_tasks_do_not_run_and_cannot_acknowledge_callbacks() {
    let stopped = step(State::Ongoing, State::Dropped, queue(), None);
    assert!(stopped.next.is_none());
    let refused = step(
        State::Dropped,
        State::Dropped,
        stopped.callbacks,
        Some((Phase::Before, 0)),
    );
    assert_eq!(refused.refusal.as_deref(), Some("not_running"));
}

#[test]
fn typescript_callback_fixtures_produce_the_expected_plans() {
    let facts = include_str!("../../../octocode-core-contracts/fixtures/coordination/facts.ndjson");
    let plans = include_str!("../../../octocode-core-contracts/fixtures/coordination/plans.ndjson");
    for (facts, expected) in facts.lines().zip(plans.lines()) {
        let actual = plan(serde_json::from_str(facts).unwrap()).unwrap();
        assert_eq!(
            serde_json::to_value(actual).unwrap(),
            serde_json::from_str::<serde_json::Value>(expected).unwrap()
        );
    }
}
