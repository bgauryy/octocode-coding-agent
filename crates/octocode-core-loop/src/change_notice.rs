//! The change-notice rule: which changes to a session's held paths it is told, once and quietly.
//!
//! A change the session wrote itself is dropped (the edit log names it, or nobody else did while one of its writes that
//! targets the path, or its own hook, ran; one during a command with unknown targets is told, marked with it), and so is one by an agent or under a path the session waits on (its
//! wait reports it). Every change to one path in a flush becomes one notice. A path told less than the debounce window
//! ago waits: its changes come back in `deferred` with `due_ms`, so the last change of a burst is still told. Changes to
//! held paths are notices; changes in a folder or an import of a held file are related, at most `max_related` named.

use octocode_core_contracts::change_notice::{
    ChangeActor, ChangeEvent, ChangeNotice, ChangeNoticeFacts, ChangeNoticePlan, ChangeRelation,
};
use std::collections::BTreeMap;

/// Whether `path` is `prefix` or lies under it (`/`-separated; an empty prefix covers everything).
fn under(path: &str, prefix: &str) -> bool {
    let prefix = prefix.trim_end_matches('/');
    prefix.is_empty()
        || path == prefix
        || path
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.starts_with('/'))
}

/// Rank of a relation: a held path outranks an import, an import a folder sibling.
const fn rank(relation: ChangeRelation) -> u8 {
    match relation {
        ChangeRelation::Held => 0,
        ChangeRelation::Import => 1,
        ChangeRelation::Parent => 2,
    }
}

/// The session's own change: the edit log names it, or nobody else did while one of its running writes targets the
/// path, or while its own `PathChanged` hook ran (the loop guard). A change during an unconfined command is not dropped:
/// it is told with that command (`during`).
fn is_own(facts: &ChangeNoticeFacts, event: &ChangeEvent) -> bool {
    match event.writer.as_deref() {
        Some(writer) => writer == facts.self_name,
        None => {
            event.own_in_flight
                && (event.own_hook
                    || event
                        .own_targets
                        .iter()
                        .any(|target| under(&event.path, target)))
        }
    }
}

/// The unconfined command a writer-less change happened during, if any.
fn during(event: &ChangeEvent) -> Option<String> {
    (event.writer.is_none() && event.own_in_flight && event.own_unconfined).then(|| {
        event
            .own_command
            .clone()
            .unwrap_or_else(|| "command".to_owned())
    })
}

fn is_quiet(facts: &ChangeNoticeFacts, event: &ChangeEvent) -> bool {
    event
        .writer
        .as_ref()
        .is_some_and(|writer| facts.waiting.agents.contains(writer))
        || facts
            .waiting
            .paths
            .iter()
            .any(|prefix| under(&event.path, prefix) || under(&event.held_path, prefix))
}

/// One notice for every change to one path: the newest kind and time, the best relation, every other writer newest first.
fn coalesce(events: &[&ChangeEvent]) -> ChangeNotice {
    let mut by_time: Vec<&ChangeEvent> = events.to_vec();
    by_time.sort_by_key(|event| std::cmp::Reverse(event.at_ms));
    let newest = by_time[0];
    let best = events
        .iter()
        .min_by_key(|event| rank(event.relation))
        .copied()
        .unwrap_or(newest);
    let mut agents: Vec<String> = Vec::new();
    for event in &by_time {
        if let Some(writer) = &event.writer
            && !agents.contains(writer)
        {
            agents.push(writer.clone());
        }
    }
    ChangeNotice {
        path: newest.path.clone(),
        kind: newest.kind,
        actor: if agents.is_empty() {
            ChangeActor::Outside
        } else {
            ChangeActor::Agent
        },
        agents,
        relation: best.relation,
        held_path: best.held_path.clone(),
        item: best.item.clone(),
        at_ms: newest.at_ms,
        // Marked only when every change to the path happened during an unconfined run: one outside it is plainly told.
        during: events
            .iter()
            .map(|event| during(event))
            .collect::<Option<Vec<_>>>()
            .and_then(|all| all.into_iter().next()),
    }
}

/// The plan for one flush of buffered changes.
#[must_use]
pub fn plan(facts: &ChangeNoticeFacts) -> ChangeNoticePlan {
    let window = facts.debounce_ms;
    let now = facts.now_ms;
    let mut last_notified: BTreeMap<String, u64> = facts
        .last_notified
        .iter()
        .filter(|(_, at)| now.saturating_sub(**at) < window)
        .map(|(path, at)| (path.clone(), *at))
        .collect();
    let mut by_path: BTreeMap<&str, Vec<&ChangeEvent>> = BTreeMap::new();
    for event in &facts.events {
        if !is_own(facts, event) && !is_quiet(facts, event) {
            by_path.entry(event.path.as_str()).or_default().push(event);
        }
    }
    let mut out = ChangeNoticePlan::default();
    let mut related = Vec::new();
    for (path, events) in by_path {
        if let Some(told_at) = last_notified.get(path) {
            let due = told_at.saturating_add(window);
            out.due_ms = Some(out.due_ms.map_or(due, |at| at.min(due)));
            // One event per writer is enough to tell later: a long burst does not grow the buffer.
            let mut kept: Vec<&ChangeEvent> = Vec::new();
            let mut newest_first = events.clone();
            newest_first.sort_by_key(|event| std::cmp::Reverse(event.at_ms));
            for event in newest_first {
                if !kept.iter().any(|seen| seen.writer == event.writer) {
                    kept.push(event);
                }
            }
            out.deferred.extend(kept.into_iter().cloned());
            continue;
        }
        let notice = coalesce(&events);
        last_notified.insert(notice.path.clone(), now);
        if notice.relation == ChangeRelation::Held {
            out.notices.push(notice);
        } else {
            related.push(notice);
        }
    }
    related.sort_by(|a, b| {
        rank(a.relation)
            .cmp(&rank(b.relation))
            .then(b.at_ms.cmp(&a.at_ms))
            .then(a.path.cmp(&b.path))
    });
    let cap = usize::try_from(facts.max_related).unwrap_or(usize::MAX);
    if related.len() > cap {
        out.more_related = u32::try_from(related.len() - cap).unwrap_or(u32::MAX);
        related.truncate(cap);
    }
    out.notices
        .sort_by(|a, b| b.at_ms.cmp(&a.at_ms).then(a.path.cmp(&b.path)));
    out.related = related;
    out.last_notified = last_notified;
    out
}

#[cfg(test)]
#[path = "change_notice_tests.rs"]
mod tests;
