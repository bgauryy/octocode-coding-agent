use super::plan;
use octocode_core_contracts::change_notice::{
    ChangeActor, ChangeEvent, ChangeKind, ChangeNoticeFacts, ChangeRelation, ChangeWaiting,
};
use std::collections::BTreeMap;

const MINUTE: u64 = 60_000;

fn held(path: &str, at_ms: u64, writer: Option<&str>) -> ChangeEvent {
    ChangeEvent {
        path: path.to_owned(),
        kind: ChangeKind::Changed,
        at_ms,
        relation: ChangeRelation::Held,
        held_path: path.to_owned(),
        item: None,
        writer: writer.map(str::to_owned),
        own_in_flight: false,
        own_targets: Vec::new(),
        own_unconfined: false,
        own_command: None,
        own_hook: false,
    }
}

fn related(path: &str, held_path: &str, relation: ChangeRelation) -> ChangeEvent {
    ChangeEvent {
        relation,
        held_path: held_path.to_owned(),
        ..held(path, 1_000, Some("peer"))
    }
}

fn facts(events: Vec<ChangeEvent>) -> ChangeNoticeFacts {
    ChangeNoticeFacts {
        now_ms: 10 * MINUTE,
        self_name: "me".to_owned(),
        debounce_ms: MINUTE,
        max_related: 2,
        events,
        last_notified: BTreeMap::new(),
        waiting: ChangeWaiting::default(),
    }
}

fn told(plan: &octocode_core_contracts::change_notice::ChangeNoticePlan) -> Vec<&str> {
    plan.notices.iter().map(|n| n.path.as_str()).collect()
}

#[test]
fn another_agent_s_change_is_told_with_its_name() {
    let out = plan(&facts(vec![held("a.ts", 1_000, Some("peer"))]));
    assert_eq!(told(&out), ["a.ts"]);
    assert_eq!(out.notices[0].actor, ChangeActor::Agent);
    assert_eq!(out.notices[0].agents, ["peer"]);
    assert_eq!(out.last_notified.get("a.ts"), Some(&(10 * MINUTE)));
}

#[test]
fn a_change_no_agent_recorded_is_outside() {
    let out = plan(&facts(vec![held("a.ts", 1_000, None)]));
    assert_eq!(out.notices[0].actor, ChangeActor::Outside);
    assert!(out.notices[0].agents.is_empty());
}

#[test]
fn an_outside_change_during_an_own_write_to_another_path_is_told() {
    let mut during = held("a.ts", 1_000, None);
    during.own_in_flight = true;
    during.own_targets = vec!["b.ts".to_owned(), "docs/".to_owned()];
    let out = plan(&facts(vec![during]));
    assert_eq!(told(&out), ["a.ts"]);
    assert_eq!(out.notices[0].actor, ChangeActor::Outside);
}

fn during_unconfined(path: &str) -> ChangeEvent {
    let mut event = held(path, 1_000, None);
    event.own_in_flight = true;
    event.own_unconfined = true;
    event.own_command = Some("npm install".to_owned());
    event
}

#[test]
fn a_writer_less_change_during_an_unconfined_own_write_is_told_with_the_command() {
    let out = plan(&facts(vec![during_unconfined("a.ts")]));
    assert_eq!(told(&out), ["a.ts"]);
    assert_eq!(out.notices[0].actor, ChangeActor::Outside);
    assert_eq!(out.notices[0].during.as_deref(), Some("npm install"));
}

#[test]
fn an_unconfined_run_does_not_hide_a_change_to_an_unrelated_held_path() {
    let mut targeted = during_unconfined("docs/x.md");
    targeted.own_targets = vec!["src/".to_owned()];
    let out = plan(&facts(vec![during_unconfined("a.ts"), targeted]));
    assert_eq!(told(&out), ["a.ts", "docs/x.md"]);
}

#[test]
fn the_session_s_own_hook_still_suppresses_writer_less_changes() {
    let mut during = held("a.ts", 1_000, None);
    during.own_in_flight = true;
    during.own_hook = true;
    assert!(plan(&facts(vec![during])).notices.is_empty());
}

#[test]
fn a_targeted_write_still_suppresses_its_target_during_an_unconfined_run() {
    let mut event = during_unconfined("a.ts");
    event.own_targets = vec!["a.ts".to_owned()];
    assert!(plan(&facts(vec![event])).notices.is_empty());
}

#[test]
fn own_edits_never_notify() {
    let mut in_flight = held("b.ts", 1_000, None);
    in_flight.own_in_flight = true;
    in_flight.own_targets = vec!["b.ts".to_owned()];
    let mut in_folder = held("docs/x.md", 1_000, None);
    in_folder.own_in_flight = true;
    in_folder.own_targets = vec!["docs/".to_owned()];
    let out = plan(&facts(vec![
        held("a.ts", 1_000, Some("me")),
        in_flight,
        in_folder,
    ]));
    assert!(out.notices.is_empty());
    assert!(out.deferred.is_empty());
    assert!(out.last_notified.is_empty());
}

#[test]
fn another_agent_s_recorded_edit_during_an_own_tool_is_still_told() {
    let mut theirs = held("a.ts", 1_000, Some("peer"));
    theirs.own_in_flight = true;
    assert_eq!(told(&plan(&facts(vec![theirs]))), ["a.ts"]);
}

#[test]
fn quiet_while_waiting_on_that_holder_or_path() {
    let mut input = facts(vec![
        held("a.ts", 1_000, Some("holder")),
        held("docs/x.md", 1_000, None),
        held("c.ts", 1_000, Some("peer")),
    ]);
    input.waiting = ChangeWaiting {
        agents: vec!["holder".to_owned()],
        paths: vec!["docs/".to_owned()],
    };
    assert_eq!(told(&plan(&input)), ["c.ts"]);
}

#[test]
fn debounce_defers_a_second_change_inside_the_window_then_tells_it() {
    let mut input = facts(vec![held("a.ts", 1_000, Some("peer"))]);
    input
        .last_notified
        .insert("a.ts".to_owned(), input.now_ms - 20_000);
    let out = plan(&input);
    assert!(out.notices.is_empty());
    assert_eq!(out.deferred.len(), 1);
    assert_eq!(out.due_ms, Some(input.now_ms + 40_000));

    let mut later = facts(out.deferred.clone());
    later.now_ms = out.due_ms.unwrap_or_default();
    later.last_notified = out.last_notified;
    assert_eq!(told(&plan(&later)), ["a.ts"]);
}

#[test]
fn one_flush_coalesces_one_notice_per_path_with_every_writer() {
    let mut removed = held("a.ts", 2_000, Some("second"));
    removed.kind = ChangeKind::Removed;
    let out = plan(&facts(vec![
        held("a.ts", 1_000, Some("first")),
        removed,
        held("a.ts", 1_500, None),
    ]));
    assert_eq!(told(&out), ["a.ts"]);
    assert_eq!(out.notices[0].kind, ChangeKind::Removed);
    assert_eq!(out.notices[0].agents, ["second", "first"]);
    assert_eq!(out.notices[0].at_ms, 2_000);
}

#[test]
fn related_changes_are_capped_and_never_repeat_a_held_notice() {
    let out = plan(&facts(vec![
        held("src/a.ts", 1_000, Some("peer")),
        related("src/a.ts", "src/b.ts", ChangeRelation::Parent),
        related("src/c.ts", "src/b.ts", ChangeRelation::Parent),
        related("src/d.ts", "src/b.ts", ChangeRelation::Import),
        related("src/e.ts", "src/b.ts", ChangeRelation::Parent),
    ]));
    assert_eq!(told(&out), ["src/a.ts"]);
    let named: Vec<&str> = out.related.iter().map(|n| n.path.as_str()).collect();
    assert_eq!(
        named,
        ["src/d.ts", "src/c.ts"],
        "imports rank before folder siblings"
    );
    assert_eq!(out.more_related, 1);
}

#[test]
fn related_changes_share_the_per_file_debounce() {
    let mut input = facts(vec![related(
        "src/c.ts",
        "src/b.ts",
        ChangeRelation::Parent,
    )]);
    input
        .last_notified
        .insert("src/c.ts".to_owned(), input.now_ms - 1_000);
    let out = plan(&input);
    assert!(out.related.is_empty());
    assert_eq!(out.deferred.len(), 1);
}

#[test]
fn state_older_than_the_window_is_pruned() {
    let mut input = facts(vec![]);
    input
        .last_notified
        .insert("old.ts".to_owned(), input.now_ms - 2 * MINUTE);
    input
        .last_notified
        .insert("recent.ts".to_owned(), input.now_ms - 1_000);
    let out = plan(&input);
    assert_eq!(out.last_notified.keys().collect::<Vec<_>>(), ["recent.ts"]);
}
