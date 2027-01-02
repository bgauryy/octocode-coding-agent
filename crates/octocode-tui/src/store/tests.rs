//! Reducer tests fed by wire frames written from the TypeScript contracts (`application.ts`, `stream.ts`,
//! `application-stream.ts` rules) and WIRE.md.

use serde_json::{Value, json};

use super::*;
use crate::protocol::{
    ClientFrame, CommandBody, Phase, SubmitIntent, ToolStatus, UiAnswer, decode_host_line,
};
use crate::store::transcript::CellBody;

fn host(value: Value) -> Action {
    match decode_host_line(&value.to_string()) {
        Ok(frame) => Action::Host(frame),
        Err(error) => panic!("fixture did not decode: {error}"),
    }
}

fn cursor(sequence: u64) -> Value {
    json!({ "sessionId": "s1", "epoch": "e1", "sequence": sequence })
}

fn snapshot(messages: Value, tools: Value) -> Action {
    host(json!({
        "type": "snapshot", "protocolVersion": 1, "cursor": cursor(0), "at": 0,
        "snapshot": { "sessionId": "s1", "streaming": false, "steering": [], "followUp": [], "receipts": [],
            "capabilities": ["prompt", "setModel"], "messages": messages, "tools": tools }
    }))
}

fn event(sequence: u64, event: Value) -> Action {
    host(
        json!({ "type": "event", "protocolVersion": 1, "cursor": cursor(sequence), "at": 0, "event": event }),
    )
}

fn message(id: &str, role: &str, order: u64, text: &str) -> Value {
    json!({ "id": id, "role": role, "text": text, "complete": true, "order": order,
        "content": [{ "id": "b", "type": "text", "text": text }] })
}

fn store_with(actions: Vec<Action>) -> (Store, Vec<Effect>) {
    let mut store = Store::new();
    let mut effects = Vec::new();
    for action in actions {
        effects.extend(reduce(&mut store, action));
    }
    (store, effects)
}

fn ids(store: &Store) -> Vec<CellId> {
    store
        .transcript
        .cells()
        .iter()
        .map(|cell| cell.id.clone())
        .collect()
}

fn sent(effects: &[Effect]) -> Vec<&ClientFrame> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            Effect::Send(frame) => Some(frame),
            _ => None,
        })
        .collect()
}

fn resyncs(effects: &[Effect]) -> usize {
    sent(effects)
        .iter()
        .filter(|frame| matches!(frame, ClientFrame::Resync { .. }))
        .count()
}

fn message_text(store: &Store, id: &str) -> String {
    let cell = store
        .transcript
        .get(&CellId::Message(id.to_string()))
        .unwrap();
    match &cell.body {
        CellBody::Message(message) => {
            match message.content.as_ref().and_then(|content| content.first()) {
                Some(crate::protocol::ContentBlock::Text(block)) => block.text.clone(),
                _ => message.text.clone(),
            }
        }
        _ => String::new(),
    }
}

/// One reply holding `thinking → call → thinking → call → text`: what follows a call draws after that call's row,
/// never above it.
#[test]
fn a_reply_draws_its_blocks_around_its_tool_calls() {
    let reply = json!({
        "id": "m1", "role": "assistant", "text": "", "complete": true, "order": 0,
        "content": [
            { "id": "a", "type": "thinking", "text": "first thought" },
            { "id": "c1", "type": "toolCall", "toolCallId": "t1", "name": "read", "arguments": {} },
            { "id": "b", "type": "thinking", "text": "second thought" },
            { "id": "c2", "type": "toolCall", "toolCallId": "t2", "name": "read", "arguments": {} },
            { "id": "d", "type": "text", "text": "answer" }
        ]
    });
    let tools = json!([
        { "toolCallId": "t1", "order": 1, "toolName": "read", "text": "", "status": "completed" },
        { "toolCallId": "t2", "order": 2, "toolName": "read", "text": "", "status": "completed" }
    ]);
    let (store, _) = store_with(vec![snapshot(json!([reply]), tools)]);
    assert_eq!(
        ids(&store),
        vec![
            CellId::Message("m1".to_string()),
            CellId::Tool("t1".to_string()),
            CellId::Message("m1#after:t1".to_string()),
            CellId::Tool("t2".to_string()),
            CellId::Message("m1#after:t2".to_string()),
        ]
    );
    // Each segment holds only the blocks between two calls.
    let texts: Vec<String> = store
        .transcript
        .cells()
        .iter()
        .filter_map(|cell| cell.message())
        .map(|message| message.text.clone())
        .collect();
    assert_eq!(texts[1], "second thought");
    assert_eq!(texts[2], "answer");
}

/// A progress or start event that arrives after a call finished (a host re-emit) does not bring its spinner back.
#[test]
fn a_finished_call_stays_finished_when_progress_follows() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    reduce(
        &mut store,
        event(
            1,
            json!({ "type": "tool.started", "toolCallId": "t", "toolName": "read", "order": 0 }),
        ),
    );
    reduce(
        &mut store,
        event(
            2,
            json!({ "type": "tool.completed", "toolCallId": "t", "toolName": "read", "order": 0 }),
        ),
    );
    reduce(
        &mut store,
        event(
            3,
            json!({ "type": "tool.progress", "toolCallId": "t", "toolName": "read", "order": 0 }),
        ),
    );
    let status = store
        .transcript
        .get(&CellId::Tool("t".to_string()))
        .and_then(|cell| cell.tool())
        .map(|tool| tool.status.clone());
    assert_eq!(status, Some(crate::protocol::ToolStatus::Completed));
}

/// A feature row that goes above a streaming reply has its own place in the order, so a re-sort by key keeps it above.
#[test]
fn a_feature_row_above_a_streaming_reply_sorts_before_it_by_key() {
    let streaming = json!({ "id": "m2", "role": "assistant", "text": "", "complete": false,
        "status": "streaming", "order": 2, "content": [] });
    let (store, _) = store_with(vec![
        snapshot(json!([message("m0", "user", 0, "hi")]), json!([])),
        event(
            1,
            json!({ "type": "message.started", "message": streaming }),
        ),
        event(2, json!({ "type": "run.started", "runId": "r1" })),
        event(
            3,
            json!({ "type": "session.activity", "activity": activity("f1", "custom", 3.0, "feature", json!(null)) }),
        ),
    ]);
    let key_of = |store: &Store, id: CellId| store.transcript.get(&id).map(|cell| cell.key);
    let feature = key_of(&store, CellId::Activity("f1".to_string())).expect("feature row");
    let reply = key_of(&store, CellId::Message("m2".to_string())).expect("reply");
    assert!(feature < reply, "{feature:?} vs {reply:?}");
}

/// A read that fails, and a read that has not started, stay in their Read & Search group: the group does not split or
/// change its head as calls start and fail.
#[test]
fn a_failed_or_queued_read_stays_in_its_group() {
    let tools = json!([
        { "toolCallId": "a", "order": 1, "toolName": "read", "text": "", "status": "completed",
          "display": { "kind": "read", "title": "a", "blocks": [] } },
        { "toolCallId": "b", "order": 2, "toolName": "read", "text": "", "status": "failed",
          "display": { "kind": "read", "title": "b", "blocks": [] } },
        { "toolCallId": "c", "order": 3, "toolName": "read", "text": "", "status": "running",
          "display": { "kind": "read", "title": "c", "blocks": [] } }
    ]);
    let (store, _) = store_with(vec![snapshot(
        json!([message("m0", "user", 0, "hi")]),
        tools,
    )]);
    let batch = store.transcript.tool_batch(&CellId::Tool("a".to_string()));
    assert_eq!(
        batch.len(),
        3,
        "{:?}",
        batch.iter().map(|cell| &cell.id).collect::<Vec<_>>()
    );
}

/// A live notice said while a run works goes above the work in progress, so it never sits between a reply and its
/// calls or inside a Read & Search group.
#[test]
fn a_notice_mid_batch_does_not_split_the_group() {
    let read = |id: &str, order: u64| {
        json!({ "type": "tool.started", "toolCallId": id, "toolName": "read", "order": order, "startedAt": 10,
            "display": { "title": "Read", "summary": id, "kind": "read", "blocks": [] } })
    };
    let (store, _) = store_with(vec![
        snapshot(json!([message("u1", "user", 0, "hi")]), json!([])),
        event(1, json!({ "type": "run.started", "runId": "r1" })),
        event(2, read("t1", 1)),
        event(
            3,
            json!({ "type": "session.activity", "activity": activity("n1", "notice", 5.0,
                "Model not answering for 20s", json!({ "level": "warning" })) }),
        ),
        event(4, read("t2", 2)),
    ]);
    let batch = store.transcript.tool_batch(&CellId::Tool("t1".to_string()));
    assert_eq!(batch.len(), 2, "{:?}", ids(&store));
}

#[test]
fn interleaves_messages_and_tools_by_wire_order() {
    let tool = json!({ "toolCallId": "t1", "order": 1, "toolName": "read", "text": "", "status": "completed" });
    let (store, effects) = store_with(vec![
        snapshot(
            json!([
                message("m0", "user", 0, "hi"),
                message("m2", "assistant", 2, "done")
            ]),
            json!([tool]),
        ),
        event(
            1,
            json!({ "type": "tool.started", "toolCallId": "t3", "toolName": "bash", "order": 3, "hint": "ls" }),
        ),
        event(
            2,
            json!({ "type": "message.started", "message": message("m4", "assistant", 4, "") }),
        ),
    ]);
    assert!(effects.is_empty(), "{effects:?}");
    assert_eq!(
        ids(&store),
        vec![
            CellId::Message("m0".to_string()),
            CellId::Tool("t1".to_string()),
            CellId::Message("m2".to_string()),
            CellId::Tool("t3".to_string()),
            CellId::Message("m4".to_string()),
        ]
    );
    assert_eq!(
        store.session.cursor.as_ref().map(|cursor| cursor.sequence),
        Some(2)
    );
}

#[test]
fn appends_deltas_checked_by_block_length() {
    let (mut store, _) = store_with(vec![
        snapshot(json!([]), json!([])),
        event(
            1,
            json!({ "type": "message.started", "message": { "id": "m", "role": "assistant", "text": "", "complete": false, "order": 0,
            "content": [{ "id": "b", "type": "text", "text": "" }] } }),
        ),
        event(
            2,
            json!({ "type": "message.delta", "messageId": "m", "delta": "Hé🦀", "block": { "index": 0, "length": 0 } }),
        ),
        // "Hé🦀" is 4 UTF-16 code units long (the crab is a surrogate pair).
        event(
            3,
            json!({ "type": "message.delta", "messageId": "m", "delta": " ok", "block": { "index": 0, "length": 4 } }),
        ),
    ]);
    assert_eq!(message_text(&store, "m"), "Hé🦀 ok");
    let rev = store
        .transcript
        .get(&CellId::Message("m".to_string()))
        .map(|cell| cell.rev);

    // A delta that assumes another length forces a resync, once, and later events wait for the snapshot.
    let effects = reduce(
        &mut store,
        event(
            4,
            json!({ "type": "message.delta", "messageId": "m", "delta": "!", "block": { "index": 0, "length": 99 } }),
        ),
    );
    assert_eq!(resyncs(&effects), 1);
    assert_eq!(store.session.cursor, None);
    let effects = reduce(
        &mut store,
        event(
            5,
            json!({ "type": "message.delta", "messageId": "m", "delta": "?", "block": { "index": 0, "length": 7 } }),
        ),
    );
    assert_eq!(
        resyncs(&effects),
        0,
        "no second resync while one is pending"
    );
    assert_eq!(message_text(&store, "m"), "Hé🦀 ok");
    assert_eq!(
        store
            .transcript
            .get(&CellId::Message("m".to_string()))
            .map(|cell| cell.rev),
        rev
    );

    reduce(
        &mut store,
        snapshot(json!([message("m", "assistant", 0, "fresh")]), json!([])),
    );
    assert!(!store.session.resyncing);
    assert_eq!(message_text(&store, "m"), "fresh");
}

#[test]
fn replacement_deltas_and_unknown_messages() {
    let (mut store, _) = store_with(vec![
        snapshot(json!([message("m", "assistant", 0, "old")]), json!([])),
        event(
            1,
            json!({ "type": "message.delta", "messageId": "m", "delta": "", "text": "new",
            "content": [{ "id": "b", "type": "text", "text": "new" }] }),
        ),
    ]);
    assert_eq!(message_text(&store, "m"), "new");
    let effects = reduce(
        &mut store,
        event(
            2,
            json!({ "type": "message.delta", "messageId": "ghost", "delta": "x" }),
        ),
    );
    assert_eq!(resyncs(&effects), 1);
}

#[test]
fn sequence_gaps_resync_but_coalesced_deltas_apply() {
    let started = json!({ "type": "message.started", "message": { "id": "m", "role": "assistant", "text": "", "complete": false, "order": 0,
        "content": [{ "id": "b", "type": "text", "text": "" }] } });
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([])), event(1, started)]);
    let coalesced = host(
        json!({ "type": "event", "protocolVersion": 1, "cursor": cursor(4), "fromSequence": 2, "at": 0,
        "event": { "type": "message.delta", "messageId": "m", "delta": "abc", "block": { "index": 0, "length": 0 } } }),
    );
    assert_eq!(resyncs(&reduce(&mut store, coalesced)), 0);
    assert_eq!(message_text(&store, "m"), "abc");
    // Coalesced tool progress applies the same way.
    let progress = host(
        json!({ "type": "event", "protocolVersion": 1, "cursor": cursor(7), "fromSequence": 5, "at": 0,
        "event": { "type": "tool.progress", "toolCallId": "t", "toolName": "bash", "order": 1,
            "progress": { "progress": 1, "total": 2 } } }),
    );
    assert_eq!(resyncs(&reduce(&mut store, progress)), 0);
    assert!(store.transcript.get(&CellId::Tool("t".into())).is_some());
    assert_eq!(store.session.cursor.as_ref().map(|c| c.sequence), Some(7));
    let gap = event(
        9,
        json!({ "type": "queue.changed", "steering": [], "followUp": [] }),
    );
    assert_eq!(resyncs(&reduce(&mut store, gap)), 1);
    // Old and duplicate frames are ignored.
    let (mut fresh, _) = store_with(vec![
        snapshot(json!([]), json!([])),
        event(1, json!({ "type": "run.started", "runId": "r" })),
    ]);
    assert_eq!(
        resyncs(&reduce(
            &mut fresh,
            event(
                1,
                json!({ "type": "run.settled", "runId": "r", "aborted": false })
            )
        )),
        0
    );
    assert!(fresh.session.streaming, "a duplicate sequence is ignored");
}

#[test]
fn an_undecodable_frame_becomes_a_notice_and_a_resync() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    let error = decode_host_line(r#"{"type":"event","protocolVersion":1,"cursor":{"sessionId":"s1","epoch":"e1","sequence":1},"at":0,"event":{"type":"session.phase","phase":"working"}}"#)
        .unwrap_err();
    let effects = reduce(&mut store, Action::DecodeFailed(error));
    assert_eq!(resyncs(&effects), 1);
    let notice = store.transcript.cells().last().unwrap();
    assert!(
        matches!(&notice.body, CellBody::Notice(notice) if notice.level == NoticeLevel::Error && notice.text.contains("event:session.phase"))
    );
}

#[test]
fn a_frame_kind_that_fails_again_after_a_resync_does_not_resync_again() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    let bad = r#"{"type":"host.footer","protocolVersion":1,"state":"not a footer"}"#;
    let error = decode_host_line(bad).unwrap_err();
    assert_eq!(error.frame_type.as_deref(), Some("host.footer"));

    let first = reduce(&mut store, Action::DecodeFailed(error.clone()));
    assert_eq!(resyncs(&first), 1);
    // The host answers the resync with a snapshot and then sends the same bad frame again.
    reduce(&mut store, snapshot(json!([]), json!([])));
    assert!(!store.session.resyncing);
    let second = reduce(&mut store, Action::DecodeFailed(error.clone()));
    assert_eq!(
        resyncs(&second),
        0,
        "the same kind failing again does not resync"
    );
    let third = reduce(&mut store, Action::DecodeFailed(error));
    assert_eq!(resyncs(&third), 0);

    let faults = store
        .transcript
        .cells()
        .iter()
        .filter(|cell| matches!(&cell.body, CellBody::Notice(notice) if notice.text.contains("keeps sending")))
        .count();
    assert_eq!(faults, 1, "one fault notice");

    // Another kind still resyncs, and a good frame of the failed kind ends the fault.
    let other = decode_host_line(r#"{"type":"host.commands","commands":"x"}"#).unwrap_err();
    assert_eq!(resyncs(&reduce(&mut store, Action::DecodeFailed(other))), 1);
}

/// A malformed `message.delta` costs its own text only: the next good delta of the stream finds the sequence gap and
/// asks for a snapshot, every time the kind fails, so streaming never freezes behind a fault already reported.
#[test]
fn a_malformed_delta_never_freezes_the_stream() {
    let streaming = |text: &str| {
        let mut m = message("m", "assistant", 0, text);
        m["complete"] = json!(false);
        m
    };
    let delta = |text: &str, length: u64| json!({ "type": "message.delta", "messageId": "m", "delta": text, "block": { "index": 0, "length": length } });
    let bad = decode_host_line(
        &json!({ "type": "event", "protocolVersion": 1, "cursor": cursor(2), "at": 0,
            "event": { "type": "message.delta", "messageId": 7 } })
        .to_string(),
    )
    .unwrap_err();
    assert_eq!(bad.frame_type.as_deref(), Some("event:message.delta"));
    let (mut store, _) = store_with(vec![
        snapshot(json!([streaming("")]), json!([])),
        event(1, delta("Hel", 0)),
    ]);
    // Round after round: the bad delta, a good one after it, the snapshot the client asked for.
    for round in 0..3u64 {
        let base = 1 + round * 10;
        let first = reduce(&mut store, Action::DecodeFailed(bad.clone()));
        let gap = reduce(&mut store, event(base + 2, delta("lo", 3)));
        assert!(
            resyncs(&gap) + resyncs(&first) >= 1,
            "round {round}: {gap:?}"
        );
        reduce(&mut store, snapshot(json!([streaming("Hello")]), json!([])));
        assert_eq!(message_text(&store, "m"), "Hello");
        reduce(&mut store, event(1, delta("!", 5)));
        assert_eq!(message_text(&store, "m"), "Hello!", "round {round}");
        reduce(&mut store, snapshot(json!([streaming("Hel")]), json!([])));
        reduce(&mut store, event(1, delta("lo", 3)));
        assert_eq!(message_text(&store, "m"), "Hello", "round {round}");
    }
}

#[test]
fn two_undecodable_kinds_alternating_with_snapshots_resync_twice() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    let bad_meta =
        decode_host_line(r#"{"type":"host.meta","protocolVersion":1,"cwd":5}"#).unwrap_err();
    let bad_footer =
        decode_host_line(r#"{"type":"host.footer","protocolVersion":1,"state":"nope"}"#)
            .unwrap_err();
    assert_eq!(bad_meta.frame_type.as_deref(), Some("host.meta"));
    assert_eq!(bad_footer.frame_type.as_deref(), Some("host.footer"));

    let mut requested = 0;
    for _ in 0..4 {
        requested += resyncs(&reduce(&mut store, Action::DecodeFailed(bad_meta.clone())));
        reduce(&mut store, snapshot(json!([]), json!([])));
        requested += resyncs(&reduce(
            &mut store,
            Action::DecodeFailed(bad_footer.clone()),
        ));
        reduce(&mut store, snapshot(json!([]), json!([])));
    }
    assert_eq!(
        requested, 2,
        "one resync per faulted kind, not one per failure"
    );

    let faults = store
        .transcript
        .cells()
        .iter()
        .filter(|cell| matches!(&cell.body, CellBody::Notice(notice) if notice.text.contains("keeps sending")))
        .count();
    assert_eq!(faults, 2, "one fault notice per kind");

    // A good frame of one kind clears that kind only: its next failure resyncs again, the other stays quiet.
    reduce(
        &mut store,
        host(
            json!({ "type": "host.footer", "protocolVersion": 1, "branch": null, "statuses": [], "state": { "usage": {} } }),
        ),
    );
    assert_eq!(
        resyncs(&reduce(&mut store, Action::DecodeFailed(bad_footer))),
        1
    );
    assert_eq!(
        resyncs(&reduce(&mut store, Action::DecodeFailed(bad_meta))),
        0
    );
}

#[test]
fn an_unparsable_line_asks_again_after_a_snapshot() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    let bad = decode_host_line("not json at all").unwrap_err();
    assert_eq!(bad.frame_type, None);
    assert_eq!(
        resyncs(&reduce(&mut store, Action::DecodeFailed(bad.clone()))),
        1
    );
    assert_eq!(
        resyncs(&reduce(&mut store, Action::DecodeFailed(bad.clone()))),
        0
    );
    reduce(&mut store, snapshot(json!([]), json!([])));
    assert_eq!(resyncs(&reduce(&mut store, Action::DecodeFailed(bad))), 1);
}

#[test]
fn phase_awaiting_usage_and_status_arrive() {
    let (mut store, _) = store_with(vec![
        snapshot(json!([]), json!([])),
        event(
            1,
            json!({ "type": "session.phase", "phase": { "state": "waiting", "agents": 2, "queued": 0, "bash": 0, "external": 0 }, "jobStartedAt": 5 }),
        ),
        event(
            2,
            json!({ "type": "session.usage", "usage": { "metered": 1.25, "planEstimate": 0, "unpriced": 0, "contextPercent": 34 } }),
        ),
        event(
            3,
            json!({ "type": "session.status", "status": "retrying", "detail": "attempt 2", "until": 9 }),
        ),
        event(
            4,
            json!({ "type": "session.awaiting", "awaiting": { "kind": "approval", "id": "d1", "options": ["Allow", "Deny"] } }),
        ),
    ]);
    assert!(matches!(&store.session.phase, Some(Phase::Waiting(waiting)) if waiting.agents == 2));
    assert_eq!(store.session.job_started_at, Some(5.0));
    assert_eq!(
        store.session.usage.as_ref().map(|usage| usage.metered),
        Some(1.25)
    );
    assert_eq!(store.session.status_detail.as_deref(), Some("attempt 2"));
    // `session.awaiting` feeds the phase and the footer; it never opens a layer.
    assert!(store.session.awaiting.is_some());
    assert!(store.overlay.stack().is_empty());

    // A status without detail clears the earlier detail and deadline.
    reduce(
        &mut store,
        event(5, json!({ "type": "session.status", "status": "idle" })),
    );
    assert_eq!(
        (
            store.session.status_detail.clone(),
            store.session.status_until
        ),
        (None, None)
    );

    // The prompt is answered through its `ui.request` (WIRE.md 5.4); clearing it opens and sends nothing either.
    let effects = reduce(&mut store, event(6, json!({ "type": "session.awaiting" })));
    assert!(sent(&effects).is_empty());
    assert!(store.session.awaiting.is_none());
    assert!(store.overlay.stack().is_empty());
}

#[test]
fn the_startup_default_follows_the_snapshot_and_the_model_list() {
    let model = json!({ "provider": "openai", "id": "gpt-x", "name": "GPT X", "billing": "plan" });
    let (mut store, _) = store_with(vec![host(json!({
        "type": "snapshot", "protocolVersion": 1, "cursor": cursor(0), "at": 0,
        "snapshot": { "sessionId": "s1", "streaming": false, "steering": [], "followUp": [], "receipts": [],
            "capabilities": [], "messages": [], "models": [model],
            "startupModel": { "source": "project", "provider": "openai", "id": "gpt-x" } }
    }))]);
    let startup = |store: &Store| {
        store
            .session
            .startup_model
            .as_ref()
            .map(|startup| (startup.source.as_str().to_string(), startup.id.clone()))
    };
    assert_eq!(
        startup(&store),
        Some(("project".to_string(), Some("gpt-x".to_string())))
    );
    // A new list replaces the default with it; one from a session without settings has none.
    reduce(
        &mut store,
        event(
            1,
            json!({ "type": "session.models", "models": [model], "startupModel": { "source": "global" } }),
        ),
    );
    assert_eq!(startup(&store), Some(("global".to_string(), None)));
    reduce(
        &mut store,
        event(2, json!({ "type": "session.models", "models": [model] })),
    );
    assert_eq!(startup(&store), None);
}

#[test]
fn tool_events_merge_like_the_projection() {
    let (store, _) = store_with(vec![
        snapshot(json!([]), json!([])),
        event(
            1,
            json!({ "type": "tool.started", "toolCallId": "t", "toolName": "bash", "order": 0, "hint": "ls", "startedAt": 10 }),
        ),
        event(
            2,
            json!({ "type": "tool.progress", "toolCallId": "t", "toolName": "bash", "progress": { "progress": 1, "total": 2 } }),
        ),
        event(
            3,
            json!({ "type": "tool.completed", "toolCallId": "t", "toolName": "bash", "failed": true, "text": "boom",
            "content": [{ "id": "c", "type": "text", "text": "boom" }], "durationMs": 1500 }),
        ),
    ]);
    let tool = store
        .transcript
        .get(&CellId::Tool("t".to_string()))
        .and_then(Cell::tool)
        .unwrap();
    assert_eq!(tool.status, ToolStatus::Failed);
    assert_eq!(
        tool.hint.as_deref(),
        Some("ls"),
        "the hint of tool.started survives"
    );
    assert_eq!(tool.data.started_at, Some(10.0));
    assert_eq!(tool.data.progress, None, "a result replaces the progress");
    assert_eq!(tool.text, "boom");
}

#[test]
fn hidden_messages_are_kept_but_not_visible() {
    let (store, _) = store_with(vec![snapshot(
        json!([message("m", "user", 0, "hi"), { "id": "c", "role": "custom", "text": "ctx", "complete": true, "order": 1, "display": false }]),
        json!([]),
    )]);
    assert_eq!(store.transcript.len(), 2);
    assert_eq!(store.transcript.visible().count(), 1);
}

#[test]
fn ui_requests_open_dialogs_and_answer_in_rpc_shapes() {
    let (mut store, _) = store_with(vec![
        snapshot(json!([]), json!([])),
        host(
            json!({ "type": "ui.request", "request": { "type": "extension_ui_request", "id": "u1", "method": "select", "title": "Pick", "options": ["A", "B"] } }),
        ),
        host(
            json!({ "type": "ui.request", "request": { "type": "extension_ui_request", "id": "n", "method": "notify", "message": "Heads up", "notifyType": "warning" } }),
        ),
    ]);
    assert!(store.overlay.is_open(&OverlayKind::UiDialog {
        request_id: "u1".to_string()
    }));
    assert!(
        store.transcript.cells().iter().any(
            |cell| matches!(&cell.body, CellBody::Notice(notice) if notice.text == "Heads up")
        )
    );

    let effects = reduce(
        &mut store,
        Action::Overlay(OverlayAction::AnswerUi {
            request_id: "u1".to_string(),
            answer: UiAnswer::Value("B".to_string()),
        }),
    );
    assert!(
        matches!(sent(&effects).as_slice(), [ClientFrame::UiResponse { response }] if response.id == "u1" && response.answer == UiAnswer::Value("B".to_string()))
    );
    assert!(store.overlay.stack().is_empty());

    // Closing a dialog without an answer cancels it; a host dismiss closes it silently.
    reduce(
        &mut store,
        host(
            json!({ "type": "ui.request", "request": { "type": "extension_ui_request", "id": "u2", "method": "confirm", "title": "Sure?", "message": "m" } }),
        ),
    );
    let top = store.overlay.top().map(|entry| entry.id).unwrap();
    let effects = reduce(&mut store, Action::Overlay(OverlayAction::Close(top)));
    assert!(
        matches!(sent(&effects).as_slice(), [ClientFrame::UiResponse { response }] if response.answer == UiAnswer::Cancelled(true))
    );
    reduce(
        &mut store,
        host(
            json!({ "type": "ui.request", "request": { "type": "extension_ui_request", "id": "u3", "method": "input", "title": "Name" } }),
        ),
    );
    reduce(
        &mut store,
        host(json!({ "type": "ui.dismiss", "id": "u3" })),
    );
    assert!(store.overlay.stack().is_empty());

    // A dialog method this client does not know is cancelled so the host never waits.
    let effects = reduce(
        &mut store,
        host(
            json!({ "type": "ui.request", "request": { "type": "extension_ui_request", "id": "u4", "method": "hologram" } }),
        ),
    );
    assert!(
        matches!(sent(&effects).as_slice(), [ClientFrame::UiResponse { response }] if response.id == "u4")
    );
}

fn typed(store: &mut Store, text: &str) {
    reduce(
        store,
        Action::Editor(EditorAction::SetText(text.to_string())),
    );
}

fn submitted(effects: &[Effect]) -> Option<(String, String, SubmitIntent)> {
    sent(effects).into_iter().find_map(|frame| match frame {
        ClientFrame::Submit {
            id, text, intent, ..
        } => Some((id.clone(), text.clone(), *intent)),
        _ => None,
    })
}

fn respond(store: &mut Store, id: &str, data: Value) -> Vec<Effect> {
    reduce(
        store,
        host(json!({ "type": "response", "id": id, "ok": true, "data": data })),
    )
}

#[test]
fn queue_restore_ignores_an_unrelated_delete_and_retries_after_failure() {
    let mut store = Store::new();
    store.status.queue_view = queue::QueueView::of_texts(&["first", "last"], &[]);
    let delete = store.send(Outgoing::Rpc(crate::protocol::RpcCommand::RemoveQueued {
        queue_id: "q1".into(),
    }));
    let Some(Effect::Send(ClientFrame::Rpc { id, .. })) = delete else {
        panic!("delete")
    };
    let restore = || Action::Queue(status::QueueAction::Restore);
    reduce(&mut store, restore());
    let pending = store.status.restoring.as_ref().unwrap().request_id.clone();
    assert!(reduce(&mut store, restore()).is_empty());
    respond(&mut store, &id, json!({"removed": true}));
    assert!(store.editor.is_empty());
    reduce(
        &mut store,
        host(json!({"type": "response", "id": pending, "ok": false, "error": "busy"})),
    );
    assert!(store.status.restoring.is_none());
    reduce(&mut store, restore());
    let retry = store.status.restoring.as_ref().unwrap().request_id.clone();
    respond(&mut store, &retry, json!({"removed": true}));
    assert_eq!(store.editor.text(), "last");
}

#[test]
fn a_failed_hold_unblocks_queue_editing() {
    let mut store = Store::new();
    let effect = store.send(Outgoing::Invoke {
        op: crate::protocol::InvokeOp::HoldQueuedInput,
        args: vec![json!("q1")],
    });
    let Some(Effect::Send(ClientFrame::Invoke { id, .. })) = effect else {
        panic!("hold")
    };
    let rev = store.status.held_rev;
    reduce(
        &mut store,
        host(json!({"type":"response","id":id,"ok":false,"error":"busy"})),
    );
    assert_ne!(store.status.held_rev, rev);
    assert!(store.status.held.is_none());
}

#[test]
fn every_typed_line_goes_out_as_submit_and_the_host_decides_its_route() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    typed(&mut store, "hello");
    let effects = reduce(&mut store, Action::Submit(SubmitKind::Default));
    assert_eq!(
        submitted(&effects).map(|(_, text, intent)| (text, intent)),
        Some(("hello".to_string(), SubmitIntent::Send))
    );
    assert!(store.editor.is_empty(), "the editor clears at once");

    // While a run streams the host steers or queues (WIRE.md 5.1); the client only names the intent.
    reduce(
        &mut store,
        event(1, json!({ "type": "run.started", "runId": "r1" })),
    );
    typed(&mut store, "after");
    let effects = reduce(&mut store, Action::Submit(SubmitKind::FollowUp));
    assert_eq!(
        submitted(&effects).map(|(_, _, intent)| intent),
        Some(SubmitIntent::FollowUp)
    );

    // Slash and shell lines go to the host's submit order, never as `app` prompts or RPC `bash`.
    for line in ["/compact keep the API notes", "!!git status", "!ls"] {
        typed(&mut store, line);
        let effects = reduce(&mut store, Action::Submit(SubmitKind::Default));
        assert_eq!(
            submitted(&effects).map(|(_, text, _)| text).as_deref(),
            Some(line)
        );
        assert!(
            !sent(&effects)
                .iter()
                .any(|frame| matches!(frame, ClientFrame::App { .. } | ClientFrame::Rpc { .. }))
        );
    }

    // Interrupt aborts the run by its id: one of the three application commands the bridge takes.
    let effects = reduce(&mut store, Action::Interrupt);
    assert!(
        matches!(sent(&effects).as_slice(), [ClientFrame::App { command, .. }] if matches!(&command.body, CommandBody::Abort { run_id } if run_id == "r1"))
    );
}

#[test]
fn submit_outcomes_open_views_report_copy_and_refuse() {
    let (mut store, _) = store_with(vec![snapshot(
        json!([message("m1", "assistant", 0, "the answer")]),
        json!([]),
    )]);

    // Bare `/model` opens locally in 0 ms; `/model sonnet` submits to the host and supports `SubmitOutcome::Open`.
    typed(&mut store, "/model");
    assert!(submitted(&reduce(&mut store, Action::Submit(SubmitKind::Default))).is_none());
    assert!(store.overlay.is_open(&OverlayKind::ModelPicker));
    reduce(&mut store, Action::Overlay(OverlayAction::CloseTop));

    typed(&mut store, "/model sonnet");
    let (id, _, _) = submitted(&reduce(&mut store, Action::Submit(SubmitKind::Default))).unwrap();
    respond(&mut store, &id, json!({ "kind": "open", "view": "model" }));
    assert!(store.overlay.is_open(&OverlayKind::ModelPicker));

    // A refusal puts the line back and warns.
    typed(&mut store, "/providers");
    let (id, _, _) = submitted(&reduce(&mut store, Action::Submit(SubmitKind::Default))).unwrap();
    assert!(store.editor.is_empty());
    respond(
        &mut store,
        &id,
        json!({ "kind": "refused", "message": "not here" }),
    );
    assert_eq!(store.editor.text(), "/providers");
    assert!(store.transcript.cells().iter().any(
        |cell| matches!(&cell.body, CellBody::Notice(notice) if notice.level == NoticeLevel::Warning)
    ));

    // A failed request puts it back too.
    store.editor.set_text("");
    typed(&mut store, "keep me");
    let (id, _, _) = submitted(&reduce(&mut store, Action::Submit(SubmitKind::Default))).unwrap();
    reduce(
        &mut store,
        host(json!({ "type": "response", "id": id, "ok": false, "error": "busy" })),
    );
    assert_eq!(store.editor.text(), "keep me");

    // A report is a local cell; `copy` copies the last reply; `editor{text: ""}` changes nothing.
    store.editor.set_text("");
    typed(&mut store, "/context");
    let (id, _, _) = submitted(&reduce(&mut store, Action::Submit(SubmitKind::Default))).unwrap();
    respond(
        &mut store,
        &id,
        json!({ "kind": "report", "title": "Context", "markdown": "**12%** used" }),
    );
    assert!(store.transcript.cells().iter().any(|cell| matches!(
        &cell.body,
        CellBody::Report(report) if report.title == "Context"
    )));
    let id = store.requests.issue(Purpose::Submit {
        label: "/copy".to_string(),
        draft: None,
    });
    let effects = respond(&mut store, &id, json!({ "kind": "copy" }));
    assert_eq!(
        effects,
        vec![Effect::CopyToClipboard("the answer".to_string())]
    );
    typed(&mut store, "draft");
    let id = store.requests.issue(Purpose::Submit {
        label: "message".to_string(),
        draft: None,
    });
    respond(&mut store, &id, json!({ "kind": "editor", "text": "" }));
    assert_eq!(store.editor.text(), "draft");

    // `mouse` toggles capture; `exit` quits.
    let id = store.requests.issue(Purpose::Submit {
        label: "/mouse".to_string(),
        draft: None,
    });
    let effects = respond(&mut store, &id, json!({ "kind": "mouse" }));
    assert_eq!(effects, vec![Effect::SetMouseCapture(false)]);
    let id = store.requests.issue(Purpose::Submit {
        label: "/quit".to_string(),
        draft: None,
    });
    let effects = respond(&mut store, &id, json!({ "kind": "exit" }));
    assert!(effects.is_empty());
    assert!(store.app.quit);

    // A failed application command (`abort`) shows its message.
    reduce(
        &mut store,
        event(1, json!({ "type": "run.started", "runId": "r" })),
    );
    let effects = reduce(&mut store, Action::Interrupt);
    let Some(ClientFrame::App { id, .. }) = sent(&effects).first().copied() else {
        panic!("{effects:?}")
    };
    let id = id.clone();
    respond(
        &mut store,
        &id,
        json!({ "id": id, "status": "failed", "message": "Nothing to stop" }),
    );
    assert!(store.transcript.cells().iter().any(
        |cell| matches!(&cell.body, CellBody::Notice(notice) if notice.text == "Nothing to stop")
    ));

    // A response nobody waits for is ignored.
    reduce(
        &mut store,
        host(json!({ "type": "response", "id": "nobody", "ok": false, "error": "x" })),
    );
    assert_eq!(store.requests.pending(), 0);
}

#[test]
fn an_empty_enter_sends_carried_messages_only_when_there_are_some() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    assert!(reduce(&mut store, Action::Submit(SubmitKind::Default)).is_empty());
    reduce(
        &mut store,
        host(json!({ "type": "host.queue", "compacting": false,
            "items": [{ "id": "held-1", "mode": "steer", "text": "carried over", "imageCount": 0, "source": "interactive", "carried": true }] })),
    );
    let effects = reduce(&mut store, Action::Submit(SubmitKind::Default));
    assert_eq!(
        submitted(&effects).map(|(_, text, _)| text).as_deref(),
        Some("")
    );
}

#[test]
fn the_session_picker_comes_from_the_hosts_pick_session_request() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    // Ctrl+R and `/resume` go to the host, whose native `/resume` asks the client to pick.
    let effects = reduce(&mut store, Action::Send(Outgoing::command("/resume")));
    assert_eq!(
        submitted(&effects).map(|(_, text, _)| text).as_deref(),
        Some("/resume")
    );
    let effects = reduce(
        &mut store,
        host(
            json!({ "type": "ui.request", "request": { "type": "extension_ui_request", "id": "p1",
            "method": "pickSession", "initialScope": "all", "actions": [] } }),
        ),
    );
    let Some(ClientFrame::SessionsList {
        id, picker, scope, ..
    }) = sent(&effects).first().copied()
    else {
        panic!("{effects:?}")
    };
    assert_eq!(
        (picker.as_deref(), scope.as_deref()),
        (Some("p1"), Some("all"))
    );
    let id = id.clone();
    respond(
        &mut store,
        &id,
        json!({ "sessions": [{ "path": "/p", "id": "s", "cwd": "/w", "created": "x", "modified": "y",
            "messageCount": 3, "firstMessage": "hi" }] }),
    );
    assert_eq!(store.overlay.data.sessions.as_ref().map(Vec::len), Some(1));
    // A picker opened with a search asks for its rows with that search, so the host marks transcript matches.
    let effects = reduce(
        &mut store,
        host(
            json!({ "type": "ui.request", "request": { "type": "extension_ui_request", "id": "p2",
            "method": "pickSession", "initialScope": "current", "initialQuery": "login", "actions": [] } }),
        ),
    );
    assert!(
        matches!(sent(&effects).as_slice(), [ClientFrame::SessionsList { picker, query, .. }]
            if picker.as_deref() == Some("p2") && query.as_deref() == Some("login")),
        "{effects:?}"
    );
}

#[test]
fn focus_permission_cycle_and_links_use_the_new_frames() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    assert_eq!(
        sent(&reduce(&mut store, Action::Focus(false))),
        vec![&ClientFrame::FocusChanged { focused: false }]
    );
    assert!(matches!(
        sent(&reduce(&mut store, Action::Send(Outgoing::PermissionCycle))).as_slice(),
        [ClientFrame::PermissionCycle { .. }]
    ));
    let effects = reduce(
        &mut store,
        Action::Send(Outgoing::Open(crate::protocol::OpenTarget::Url {
            url: "https://example.com".to_string(),
        })),
    );
    assert!(
        matches!(sent(&effects).as_slice(), [ClientFrame::Open { target, .. }] if target == "https://example.com")
    );
}

#[test]
fn working_message_indicator_title_and_notify_reach_their_slices() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    let request = |store: &mut Store, body: Value| {
        let mut body = body;
        body["type"] = json!("extension_ui_request");
        reduce(
            store,
            host(json!({ "type": "ui.request", "request": body })),
        )
    };
    request(
        &mut store,
        json!({ "id": "w", "method": "setWorkingMessage", "message": "Reading files" }),
    );
    assert_eq!(
        store.status.working_message.as_deref(),
        Some("Reading files")
    );
    request(
        &mut store,
        json!({ "id": "w2", "method": "setWorkingMessage" }),
    );
    assert_eq!(
        store.status.working_message, None,
        "absent restores the default"
    );
    request(
        &mut store,
        json!({ "id": "i", "method": "setWorkingIndicator", "frames": ["a", "b"], "intervalMs": 120 }),
    );
    assert_eq!(
        store.status.working_frames.as_deref().map(<[String]>::len),
        Some(2)
    );
    assert_eq!(
        store.status.working_interval,
        Some(std::time::Duration::from_millis(120))
    );
    let effects = request(
        &mut store,
        json!({ "id": "t", "method": "setTitle", "title": "◈ Idle - repo" }),
    );
    assert_eq!(effects, vec![Effect::SetTitle("◈ Idle - repo".to_string())]);

    let notify = reduce(
        &mut store,
        host(json!({ "type": "notify", "sequence": "\u{1b}]9;Octocode: done\u{7}" })),
    );
    assert_eq!(
        notify,
        vec![Effect::Notify("\u{1b}]9;Octocode: done\u{7}".to_string())]
    );
    let refused = reduce(
        &mut store,
        host(json!({ "type": "notify", "sequence": "\u{1b}[2J" })),
    );
    assert!(
        refused.is_empty(),
        "anything but a notification is not written"
    );
}

#[test]
fn host_meta_rebuilds_the_keymap_and_bumps_the_theme() {
    let (store, _) = store_with(vec![host(
        json!({ "type": "host.meta", "version": "9.9.9", "cwd": "/w",
        "theme": { "name": "custom", "json": { "colors": {} } }, "keybindings": { "app.tools.expand": ["ctrl+e"] } }),
    )]);
    assert_eq!(store.app.theme_rev, 1);
    assert_eq!(
        store.keymap.keys(crate::keymap::cmd::TOOLS_EXPAND),
        vec!["ctrl+e".to_string()]
    );
    assert_eq!(store.session.meta.version, "9.9.9");
}

#[test]
fn a_file_index_of_a_folder_the_session_left_is_dropped() {
    let meta = |cwd: &str| host(json!({ "type": "host.meta", "version": "1", "cwd": cwd }));
    let walked = |effects: &[Effect]| -> Vec<std::path::PathBuf> {
        effects
            .iter()
            .filter_map(|effect| match effect {
                Effect::IndexFiles { root } => Some(root.clone()),
                _ => None,
            })
            .collect()
    };
    let mut store = Store::new();
    let old = walked(&reduce(&mut store, meta("/old")));
    let new = walked(&reduce(&mut store, meta("/new")));
    assert_eq!((old.len(), new.len()), (1, 1));
    // The new folder's walk ends first; the slow walk of the old one must not replace it.
    let indexed = |root: &std::path::Path, file: &str| Action::FilesIndexed {
        root: root.to_path_buf(),
        files: vec![file.to_string()],
    };
    reduce(&mut store, indexed(&new[0], "new.rs"));
    reduce(&mut store, indexed(&old[0], "old.rs"));
    assert_eq!(*store.session.files, ["new.rs"]);
}

#[test]
fn the_client_leaves_when_the_host_closes_the_channel() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    let effects = reduce(
        &mut store,
        Action::Disconnected {
            reason: "the host closed the connection".to_string(),
        },
    );
    assert!(effects.is_empty());
    assert!(store.app.quit);
    // The scripted demo host never closes for real; a demo keeps running.
    let mut demo = Store::new();
    demo.app.demo = true;
    let effects = reduce(
        &mut demo,
        Action::Disconnected {
            reason: "x".to_string(),
        },
    );
    assert!(effects.is_empty() && !demo.app.quit);
}

fn activity(id: &str, kind: &str, at: f64, text: &str, data: Value) -> Value {
    json!({ "id": id, "kind": kind, "at": at, "text": text, "source": "live", "data": data })
}

fn visible_texts(store: &Store) -> Vec<String> {
    store
        .transcript
        .visible()
        .map(|cell| match &cell.body {
            CellBody::Message(message) => message.text.clone(),
            CellBody::Activity(activity) => activity.text.clone(),
            CellBody::Notice(notice) => notice.text.clone(),
            _ => String::new(),
        })
        .collect()
}

/// The e2e run drew `System · Model: …`, `Turn started`, `Feature state: …` and `Warnings changed` rows that the Node
/// UI never shows; only the activities `isTerminalActivityRow` keeps draw.
#[test]
fn only_terminal_row_activities_draw() {
    let (mut store, _) = store_with(vec![host(json!({
        "type": "snapshot", "protocolVersion": 1, "cursor": cursor(0), "at": 0,
        "snapshot": { "sessionId": "s1", "streaming": false, "steering": [], "followUp": [], "receipts": [],
            "capabilities": [], "messages": [], "tools": [], "activities": [
                activity("a1", "model_change", 1.0, "Model: faux/faux-1", json!({ "provider": "faux" })),
                activity("a2", "custom", 2.0, "Feature state: octocode-team", json!({ "customType": "octocode-team" })),
                activity("a3", "custom", 3.0, "B-1 done", json!({ "customType": "octocode-notice-line" })),
                activity("a3b", "custom", 3.5, "Feature state: octocode-compaction-note",
                    json!({ "customType": "octocode-compaction-note", "kind": "downshift" })),
            ] }
    }))]);
    for (sequence, item) in [
        activity("a4", "turn_start", 4.0, "Turn started", json!(null)),
        activity(
            "a5",
            "warnings",
            5.0,
            "Warnings changed",
            json!({ "revision": 1 }),
        ),
        activity(
            "a6",
            "notice",
            6.0,
            "Disk low",
            json!({ "level": "warning" }),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        reduce(
            &mut store,
            event(
                sequence as u64 + 1,
                json!({ "type": "session.activity", "activity": item }),
            ),
        );
    }
    assert_eq!(visible_texts(&store), vec!["B-1 done", "Disk low"]);
    // The hidden ones stay for placement and paging.
    assert_eq!(store.transcript.len(), 7);
}

/// The first `!` command's card drew above the startup notices: the first wire item sorted before cells placed by
/// arrival at order 0.
#[test]
fn the_first_message_goes_after_the_startup_notices() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    store.notice(NoticeLevel::Warning, "MCP failed");
    reduce(
        &mut store,
        event(
            1,
            json!({ "type": "session.activity",
            "activity": activity("n1", "notice", 1.0, "GitHub is not connected", json!({ "level": "warning" })) }),
        ),
    );
    let mut bash = message("b1", "bashExecution", 0, "out");
    bash["timestamp"] = json!(2.0);
    reduce(
        &mut store,
        event(2, json!({ "type": "message.completed", "message": bash })),
    );
    reduce(
        &mut store,
        event(
            3,
            json!({ "type": "message.completed", "message": message("u1", "user", 1, "next") }),
        ),
    );
    assert_eq!(
        visible_texts(&store),
        vec!["MCP failed", "GitHub is not connected", "out", "next"]
    );
    // An update of the first message keeps its place.
    reduce(
        &mut store,
        event(4, json!({ "type": "message.completed", "message": bash })),
    );
    assert_eq!(
        visible_texts(&store),
        vec!["MCP failed", "GitHub is not connected", "out", "next"]
    );
}

/// A `!` command's live output (`bash_execution_update`) gives way to its card; a later command's live output stays.
#[test]
fn a_shell_card_replaces_its_live_output() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    reduce(
        &mut store,
        event(
            1,
            json!({ "type": "session.activity",
            "activity": activity("bash:1", "bash_execution_update", 1.0, "shell-ok\n", json!(null)) }),
        ),
    );
    assert_eq!(
        visible_texts(&store),
        vec!["shell-ok\n"],
        "live output shows while the command runs"
    );
    let mut bash = message("b1", "bashExecution", 0, "shell-ok");
    bash["timestamp"] = json!(2.0);
    reduce(
        &mut store,
        event(2, json!({ "type": "message.completed", "message": bash })),
    );
    assert_eq!(visible_texts(&store), vec!["shell-ok"]);
    reduce(
        &mut store,
        event(
            3,
            json!({ "type": "session.activity",
            "activity": activity("bash:2", "bash_execution_update", 3.0, "still running\n", json!(null)) }),
        ),
    );
    assert_eq!(visible_texts(&store), vec!["shell-ok", "still running\n"]);
}

/// A notice said while the features start is in the snapshot as a live activity too; the client drew it from
/// `ui.request notify` and shows it once, whichever of the two arrives first.
fn snapshot_with_notice(text: &str) -> Action {
    host(json!({
        "type": "snapshot", "protocolVersion": 1, "cursor": cursor(0), "at": 0,
        "snapshot": { "sessionId": "s1", "streaming": false, "steering": [], "followUp": [], "receipts": [],
            "capabilities": [], "messages": [], "tools": [], "activities": [
                activity("n1", "notice", 1.0, text, json!({ "level": "warning" })),
            ] }
    }))
}

#[test]
fn a_startup_notice_before_the_snapshot_is_not_drawn_twice() {
    let text = "29 items are off until you check them in /security: a, b";
    let (store, _) = store_with(vec![
        ui_request(
            json!({ "id": "r1", "method": "notify", "message": text, "notifyType": "warning" }),
        ),
        snapshot_with_notice(text),
    ]);
    assert_eq!(visible_texts(&store), vec![text]);
}

#[test]
fn a_startup_notice_after_the_snapshot_is_not_drawn_twice() {
    let text = "29 items are off until you check them in /security: a, b";
    let (store, _) = store_with(vec![
        snapshot_with_notice(text),
        ui_request(
            json!({ "id": "r1", "method": "notify", "message": text, "notifyType": "warning" }),
        ),
    ]);
    assert_eq!(visible_texts(&store), vec![text]);
}

/// The working row and the editor border show a quiet model request live; the host's stall notice (tagged
/// `topic: "model_stall"`) is for clients without them. It is never a transcript row, whatever the status is by the
/// time it arrives, live or replayed, and repeats of it do not group into `×N`.
#[test]
fn a_stall_tagged_notice_is_never_drawn() {
    let stall = |id: &str, at: f64, text: &str| {
        activity(
            id,
            "notice",
            at,
            text,
            json!({ "level": "warning", "topic": "model_stall" }),
        )
    };
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    // Live, with the status not stalled (the quiet already ended) and with different seconds.
    for (n, secs) in [(1, 20), (2, 23), (3, 31)] {
        reduce(
            &mut store,
            event(
                n,
                json!({ "type": "session.activity", "activity": stall(
                    &format!("n{n}"), 9.0 + f64::from(n as u32), &format!("Model not answering for {secs}s (m/x)")) }),
            ),
        );
    }
    assert_eq!(visible_texts(&store), Vec::<String>::new());
    // Replayed in a snapshot.
    let (store, _) = store_with(vec![host(json!({
        "type": "snapshot", "protocolVersion": 1, "cursor": cursor(0), "at": 0,
        "snapshot": { "sessionId": "s1", "streaming": false, "steering": [], "followUp": [], "receipts": [],
            "capabilities": [], "messages": [], "tools": [], "activities": [
                stall("n9", 3.0, "Model not answering for 20s (m/x)"),
            ] }
    }))]);
    assert_eq!(visible_texts(&store), Vec::<String>::new());
}

/// `/new` kept the old session's notices on screen; the chat is cleared when the session is replaced.
#[test]
fn a_new_session_drops_the_old_sessions_notices() {
    let meta = |session: &str| {
        host(
            json!({ "type": "host.meta", "version": "1", "cwd": "/w", "sessionId": session,
            "theme": { "name": "dark" } }),
        )
    };
    let (mut store, _) = store_with(vec![meta("s1"), snapshot(json!([]), json!([]))]);
    store.notice(NoticeLevel::Warning, "Nothing to compact");
    reduce(&mut store, meta("s1"));
    assert_eq!(
        visible_texts(&store),
        vec!["Nothing to compact"],
        "the same session keeps them"
    );
    reduce(&mut store, meta("s2"));
    assert!(
        visible_texts(&store).is_empty(),
        "{:?}",
        visible_texts(&store)
    );
    store.notice(NoticeLevel::Success, "New session started");
    assert_eq!(visible_texts(&store), vec!["New session started"]);
}

// ---------------------------------------------------------------------------------------------------------------
// Host events drawn on screen
// ---------------------------------------------------------------------------------------------------------------

/// The wall clock the screen tests draw at (ms since the epoch).
const WALL_MS: f64 = 1_700_000_000_000.0;

/// The whole screen as the app draws it, one string per row without trailing blanks.
fn screen(store: &Store, width: u16, height: u16) -> Vec<String> {
    let mut store = store.clone();
    store.app.cols = width;
    store.app.rows = height;
    let theme = crate::theme::Theme::default();
    let mut view = crate::ui::ViewState::new();
    view.layers.sync(&store);
    let mut terminal = ratatui::Terminal::new(ratatui::backend::TestBackend::new(width, height))
        .expect("test terminal");
    terminal
        .draw(|frame| {
            crate::ui::draw(frame, &store, &theme, &mut view, store.now, WALL_MS);
        })
        .expect("draw");
    let buffer = terminal.backend().buffer();
    (0..height)
        .map(|y| {
            (0..width)
                .map(|x| buffer[(x, y)].symbol())
                .collect::<String>()
                .trim_end()
                .to_string()
        })
        .collect()
}

fn shows(rows: &[String], text: &str) -> bool {
    rows.iter().any(|row| row.contains(text))
}

fn notices(store: &Store) -> Vec<(NoticeLevel, String)> {
    store
        .transcript
        .cells()
        .iter()
        .filter_map(|cell| match &cell.body {
            CellBody::Notice(notice) => Some((notice.level, notice.text.clone())),
            _ => None,
        })
        .collect()
}

fn ui_request(body: Value) -> Action {
    let mut body = body;
    body["type"] = json!("extension_ui_request");
    host(json!({ "type": "ui.request", "request": body }))
}

/// the compaction's reason and progress travel with `session.status`, and the working row says them; a cancel
/// is a transcript row.
#[test]
fn the_compaction_reason_and_progress_reach_the_working_row() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    reduce(
        &mut store,
        event(
            1,
            json!({ "type": "session.status", "status": "compacting", "compaction": { "reason": "threshold" } }),
        ),
    );
    assert!(shows(&screen(&store, 120, 20), "Auto-compacting…"));
    reduce(
        &mut store,
        event(
            2,
            json!({ "type": "session.status", "status": "compacting",
            "compaction": { "reason": "overflow", "elapsedMs": 65000, "receivedChars": 8000 } }),
        ),
    );
    let rows = screen(&store, 120, 20);
    assert!(
        shows(
            &rows,
            "Context overflow detected, Auto-compacting… 1m05s · ~3.2k tokens received"
        ),
        "{rows:#?}"
    );
    reduce(
        &mut store,
        event(
            3,
            json!({ "type": "session.activity", "activity": activity("c1", "compaction_end", 3.0,
            "Auto-compaction cancelled", json!({ "reason": "overflow", "aborted": true, "willRetry": false })) }),
        ),
    );
    reduce(
        &mut store,
        event(4, json!({ "type": "session.status", "status": "idle" })),
    );
    assert_eq!(store.status.compaction, None);
    let rows = screen(&store, 120, 20);
    assert!(!shows(&rows, "Auto-compacting"), "{rows:#?}");
    assert!(shows(&rows, "Auto-compaction cancelled"), "{rows:#?}");

    // A view that connects during a compaction gets it in the snapshot.
    let (store, _) = store_with(vec![host(json!({
        "type": "snapshot", "protocolVersion": 1, "cursor": cursor(0), "at": 0,
        "snapshot": { "sessionId": "s1", "streaming": false, "steering": [], "followUp": [], "receipts": [],
            "capabilities": [], "messages": [], "tools": [], "status": "compacting",
            "statusCompaction": { "reason": "manual", "elapsedMs": 5000 } }
    }))]);
    assert!(shows(&screen(&store, 120, 20), "Compacting context… 5s"));
}

/// a retry series that was cancelled or gave up says so in the transcript; one that succeeded does not.
#[test]
fn retry_outcomes_are_transcript_rows() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    for (sequence, item) in [
        activity(
            "r1",
            "auto_retry_end",
            1.0,
            "Retry succeeded",
            json!({ "success": true, "attempt": 2 }),
        ),
        activity(
            "r2",
            "auto_retry_end",
            2.0,
            "Retry cancelled",
            json!({ "success": false, "attempt": 1, "cancelledBeforeRetry": true }),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        reduce(
            &mut store,
            event(
                sequence as u64 + 1,
                json!({ "type": "session.activity", "activity": item }),
            ),
        );
    }
    let mut failed = activity(
        "r3",
        "auto_retry_end",
        3.0,
        "Retry failed after 3 attempts: overloaded",
        json!({ "success": false, "attempt": 3, "finalError": "overloaded" }),
    );
    failed["outcome"] = json!("failed");
    reduce(
        &mut store,
        event(3, json!({ "type": "session.activity", "activity": failed })),
    );
    let rows = screen(&store, 100, 20);
    assert!(!shows(&rows, "Retry succeeded"), "{rows:#?}");
    assert!(shows(&rows, "Retry cancelled"), "{rows:#?}");
    assert!(
        shows(&rows, "Retry failed after 3 attempts: overloaded"),
        "{rows:#?}"
    );
}

/// a run the session ended for repeated cut-off replies says why, and a warning about a finished run shows.
#[test]
fn a_settled_runs_outcome_adds_its_error_and_warning() {
    let (mut store, _) = store_with(vec![
        snapshot(json!([]), json!([])),
        event(1, json!({ "type": "run.started", "runId": "r1" })),
        event(
            2,
            json!({ "type": "run.settled", "runId": "r1", "aborted": false, "outcome": { "status": "truncated",
            "errorMessage": "The reply was cut off twice", "warning": "Held message not saved" } }),
        ),
    ]);
    assert_eq!(
        notices(&store),
        vec![
            (
                NoticeLevel::Error,
                "The reply was cut off twice".to_string()
            ),
            (NoticeLevel::Warning, "Held message not saved".to_string()),
        ]
    );
    let rows = screen(&store, 100, 20);
    assert!(shows(&rows, "The reply was cut off twice"), "{rows:#?}");
    assert!(shows(&rows, "Held message not saved"), "{rows:#?}");

    // A failed run's error is its message's; a warning that repeats the error is not shown twice.
    reduce(
        &mut store,
        event(3, json!({ "type": "run.started", "runId": "r2" })),
    );
    reduce(
        &mut store,
        event(
            4,
            json!({ "type": "run.settled", "runId": "r2", "aborted": false, "outcome": { "status": "failed",
            "errorMessage": "boom", "warning": "boom" } }),
        ),
    );
    reduce(
        &mut store,
        event(5, json!({ "type": "run.started", "runId": "r3" })),
    );
    reduce(
        &mut store,
        event(
            6,
            json!({ "type": "run.settled", "runId": "r3", "aborted": false, "outcome": { "status": "completed" } }),
        ),
    );
    assert_eq!(notices(&store).len(), 2, "{:?}", notices(&store));
}

/// the attempt a retry sends again reads `Retried after error:`; a retry cancelled before it ran takes it back.
#[test]
fn a_retried_attempt_reads_as_retried_until_the_retry_is_cancelled() {
    let mut failed = message("a1", "assistant", 0, "partial");
    failed["stopReason"] = json!("error");
    failed["errorMessage"] = json!("502 bad gateway");
    let (mut store, _) = store_with(vec![snapshot(
        json!([message("u1", "user", 0, "hi"), failed]),
        json!([]),
    )]);
    assert!(shows(&screen(&store, 80, 20), "Error: 502 bad gateway"));
    reduce(
        &mut store,
        event(
            1,
            json!({ "type": "session.activity", "activity": activity("s1", "auto_retry_start", 1.0,
            "Retry 1/3 scheduled", json!({ "attempt": 1, "maxAttempts": 3, "delayMs": 2000 })) }),
        ),
    );
    let rows = screen(&store, 80, 20);
    assert!(
        shows(&rows, "Retried after error: 502 bad gateway"),
        "{rows:#?}"
    );
    reduce(
        &mut store,
        event(
            2,
            json!({ "type": "session.activity", "activity": activity("e1", "auto_retry_end", 2.0,
            "Retry cancelled", json!({ "success": false, "attempt": 1, "cancelledBeforeRetry": true })) }),
        ),
    );
    let rows = screen(&store, 80, 20);
    assert!(shows(&rows, "Error: 502 bad gateway"), "{rows:#?}");
    assert!(!shows(&rows, "Retried after error"), "{rows:#?}");
}

/// interrupting a retry after its request started keeps `Retried after error:` on the failed attempt and shows one
/// `Interrupted` stop row without a duplicate `Retry cancelled` or `Retry failed` row.
#[test]
fn an_interrupted_retried_request_keeps_retried_mark_and_draws_one_stop_row() {
    let mut failed = message("a1", "assistant", 1, "");
    failed["content"] = json!([{ "id": "t1", "type": "thinking", "text": "checking" }]);
    failed["stopReason"] = json!("error");
    failed["errorMessage"] = json!("terminated");
    let (mut store, _) = store_with(vec![snapshot(
        json!([message("u1", "user", 0, "hi"), failed]),
        json!([]),
    )]);
    reduce(
        &mut store,
        event(
            1,
            json!({ "type": "session.activity", "activity": activity("s1", "auto_retry_start", 1.0,
            "Retry 1/3 scheduled", json!({ "attempt": 1, "maxAttempts": 3, "delayMs": 1000 })) }),
        ),
    );
    let mut retried_reply = message("a2", "assistant", 2, "");
    retried_reply["content"] = json!([]);
    retried_reply["status"] = json!("aborted");
    retried_reply["stopReason"] = json!("aborted");
    retried_reply["errorMessage"] = json!("Request was aborted");
    reduce(
        &mut store,
        event(
            2,
            json!({ "type": "message.completed", "message": retried_reply }),
        ),
    );
    reduce(
        &mut store,
        event(
            3,
            json!({ "type": "session.activity", "activity": activity("e1", "auto_retry_end", 2.0,
            "Retry cancelled", json!({ "success": false, "attempt": 1, "finalError": "Retry cancelled", "cancelled": true })) }),
        ),
    );
    let rows = screen(&store, 80, 20);
    assert!(shows(&rows, "Thinking stopped"), "{rows:#?}");
    assert!(shows(&rows, "Retried after error: terminated"), "{rows:#?}");
    assert!(shows(&rows, "Interrupted"), "{rows:#?}");
    assert!(!shows(&rows, "Retry cancelled"), "{rows:#?}");
    assert!(!shows(&rows, "Retry failed"), "{rows:#?}");
}

/// a resumed session replays the retry as the context edit that set the failed attempt aside: that attempt reads
/// `Retried after error:`, also after a later reply; an edit that omitted another message marks nothing.
#[test]
fn a_replayed_context_edit_marks_the_failed_attempt_as_retried() {
    let stamped = |id: &str, order: u64, stamp: f64, error: bool| {
        let mut m = message(id, "assistant", order, "reply");
        m["timestamp"] = json!(stamp);
        if error {
            m["stopReason"] = json!("error");
            m["errorMessage"] = json!("502 bad gateway");
        }
        m
    };
    let edit = |operation: &str, at: f64| {
        json!({ "id": "entry:e3", "kind": "context_edit", "at": at, "text": "Context entry omitted",
            "source": "session", "data": { "targetId": "e1", "operation": operation } })
    };
    let resumed = |activities: Value| {
        let (store, _) = store_with(vec![host(json!({
            "type": "snapshot", "protocolVersion": 1, "cursor": cursor(0), "at": 0,
            "snapshot": { "sessionId": "s1", "streaming": false, "steering": [], "followUp": [], "receipts": [],
                "capabilities": [], "tools": [], "activities": activities,
                "messages": [stamped("a1", 0, 1.0, true), stamped("a2", 1, 5.0, false)] }
        }))]);
        screen(&store, 80, 30)
    };
    let rows = resumed(json!([edit("omit", 2.0)]));
    assert!(
        shows(&rows, "Retried after error: 502 bad gateway"),
        "{rows:#?}"
    );
    let rows = resumed(json!([edit("replace", 2.0)]));
    assert!(!shows(&rows, "Retried after error"), "{rows:#?}");
    assert!(shows(&rows, "Error: 502 bad gateway"), "{rows:#?}");
}

/// the frames the TypeScript bridge test writes for an auto-retry whose context edit rebuilt the transcript
/// (`fixtures/wire/retry.ndjson`): a live client's snapshot then `session.reset`, and a resumed client's snapshot,
/// both read `Retried after error:`. This also holds the host's `at` and message `timestamp` to one clock.
#[test]
fn the_hosts_retry_frames_read_as_retried_live_and_after_a_resume() {
    let (live, resumed) = retry_fixture_rows("retry.ndjson");
    for rows in [live, resumed] {
        assert!(
            shows(&rows, "Retried after error: 502 bad gateway"),
            "{rows:#?}"
        );
    }
}

/// the frames a real application service wrote for a retry cancelled before it ran: the failed attempt keeps its
/// error and does not read as retried, live or after a resume.
#[test]
fn the_hosts_cancelled_retry_frames_do_not_read_as_retried() {
    let (live, resumed) = retry_fixture_rows("retry-cancelled.ndjson");
    for rows in [live, resumed] {
        assert!(shows(&rows, "Error: 502 bad gateway"), "{rows:#?}");
        assert!(!shows(&rows, "Retried after error"), "{rows:#?}");
    }
}

/// The rows a live client (snapshot, then the reset) and a resumed client (the last snapshot) draw from a fixture.
fn retry_fixture_rows(name: &str) -> (Vec<String>, Vec<String>) {
    let path = format!("{}/fixtures/wire/{name}", env!("CARGO_MANIFEST_DIR"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{path}: {error}"));
    let frames: Vec<Value> = text
        .lines()
        .filter(|line| !line.trim().is_empty())
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    let (first, resumed) = (frames.first().unwrap(), frames.last().unwrap());
    let reset = frames
        .iter()
        .find(|frame| frame["event"]["type"] == "session.reset")
        .expect("the fixture holds a session.reset");
    let mut live = Store::new();
    reduce(&mut live, host(first.clone()));
    // The reset reaches the first client as the next event of its own stream.
    let mut reset = reset.clone();
    reset["cursor"] = first["cursor"].clone();
    reset["cursor"]["sequence"] = json!(first["cursor"]["sequence"].as_u64().unwrap() + 1);
    reduce(&mut live, host(reset));
    let mut resume = Store::new();
    reduce(&mut resume, host(resumed.clone()));
    (screen(&live, 80, 30), screen(&resume, 80, 30))
}

/// a status answer replaces the row its owner wrote last, so repeating `/model` does not pile up rows; a link
/// is drawn after the text.
#[test]
fn a_notice_replaces_its_owners_last_row_and_carries_its_link() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    let notify = |store: &mut Store, id: &str, text: &str, owner: Value| {
        reduce(
            store,
            ui_request(
                json!({ "id": id, "method": "notify", "message": text, "notifyType": "info", "owner": owner }),
            ),
        );
    };
    notify(&mut store, "n1", "Model: a", json!("model"));
    notify(&mut store, "n2", "Model: b", json!("model"));
    assert_eq!(visible_texts(&store), vec!["Model: b"]);
    let rows = screen(&store, 80, 20);
    assert!(
        shows(&rows, "Model: b") && !shows(&rows, "Model: a"),
        "{rows:#?}"
    );

    // Another row in between, or another owner, starts a new row.
    notify(&mut store, "n3", "Thinking: high", json!("thinking"));
    notify(&mut store, "n4", "Model: c", json!("model"));
    assert_eq!(
        visible_texts(&store),
        vec!["Model: b", "Thinking: high", "Model: c"]
    );
    // Notices without an owner never coalesce.
    let id = store.requests.issue(Purpose::Submit {
        label: "/share".to_string(),
        draft: None,
    });
    respond(
        &mut store,
        &id,
        json!({ "kind": "ran", "command": "share", "message": "Shared: ",
        "link": { "url": "https://gist.github.com/x", "label": "gist" } }),
    );
    let id = store.requests.issue(Purpose::Submit {
        label: "/share".to_string(),
        draft: None,
    });
    respond(
        &mut store,
        &id,
        json!({ "kind": "ran", "command": "share", "message": "Shared again: ",
        "link": { "url": "https://gist.github.com/y" } }),
    );
    assert_eq!(
        visible_texts(&store)[3..],
        [
            "Shared: gist".to_string(),
            "Shared again: https://gist.github.com/y".to_string()
        ]
    );
    let links: Vec<_> = store
        .transcript
        .cells()
        .iter()
        .filter_map(|cell| store.transcript.notice_links.get(&cell.id))
        .cloned()
        .collect();
    assert_eq!(
        links,
        vec![
            (
                "gist".to_string(),
                Some("https://gist.github.com/x".to_string())
            ),
            (
                "https://gist.github.com/y".to_string(),
                Some("https://gist.github.com/y".to_string())
            ),
        ]
    );
    assert!(shows(&screen(&store, 80, 20), "Shared: gist"));

    // The notice activity that repeats a linked notice is still recognised as its repeat.
    reduce(
        &mut store,
        event(
            1,
            json!({ "type": "session.activity", "activity": activity("x", "notice", 9.0, "Shared: ",
            json!({ "level": "info" })) }),
        ),
    );
    assert_eq!(visible_texts(&store).len(), 5);
}

/// a report the host keeps writing (`/btw`, `/context`) stays one block that its later frames replace.
#[test]
fn a_report_with_a_known_id_is_replaced_in_place() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    let id = store.requests.issue(Purpose::Submit {
        label: "/btw".to_string(),
        draft: None,
    });
    respond(
        &mut store,
        &id,
        json!({ "kind": "report", "title": "Side question", "markdown": "**Question:** why", "id": "btw-1" }),
    );
    store.notice(NoticeLevel::Info, "later row");
    reduce(
        &mut store,
        host(
            json!({ "type": "report", "id": "btw-1", "title": "Side question",
            "markdown": "**Question:** why\n\nBecause it grew", "done": true }),
        ),
    );
    reduce(
        &mut store,
        host(
            json!({ "type": "report", "id": "ctx-1", "title": "Context", "markdown": "12% used", "done": true }),
        ),
    );
    let reports: Vec<String> = store
        .transcript
        .cells()
        .iter()
        .filter_map(|cell| match &cell.body {
            CellBody::Report(report) => Some(report.markdown.clone()),
            CellBody::Notice(notice) => Some(notice.text.clone()),
            _ => None,
        })
        .collect();
    assert_eq!(
        reports,
        vec![
            "**Question:** why\n\nBecause it grew",
            "later row",
            "12% used"
        ]
    );
    let rows = screen(&store, 80, 30);
    assert!(shows(&rows, "Because it grew"), "{rows:#?}");
}

/// a feature's row that arrives while a reply streams goes above the reply, which stays whole; a notice
/// still goes after it.
#[test]
fn feature_rows_go_above_the_streaming_reply() {
    let (mut store, _) = store_with(vec![
        snapshot(json!([message("u1", "user", 0, "hi")]), json!([])),
        event(1, json!({ "type": "run.started", "runId": "r1" })),
        event(
            2,
            json!({ "type": "message.started", "message": { "id": "a1", "role": "assistant", "text": "",
            "complete": false, "order": 1, "content": [{ "id": "b", "type": "text", "text": "streaming" }] } }),
        ),
    ]);
    for (sequence, item) in [
        activity(
            "f1",
            "custom",
            3.0,
            "B-1 done",
            json!({ "customType": "octocode-notice-line" }),
        ),
        activity(
            "f2",
            "custom",
            4.0,
            "B-2 done",
            json!({ "customType": "octocode-notice-line" }),
        ),
        activity(
            "n1",
            "notice",
            5.0,
            "Disk low",
            json!({ "level": "warning" }),
        ),
    ]
    .into_iter()
    .enumerate()
    {
        reduce(
            &mut store,
            event(
                sequence as u64 + 3,
                json!({ "type": "session.activity", "activity": item }),
            ),
        );
    }
    assert_eq!(
        visible_texts(&store),
        vec!["hi", "B-1 done", "B-2 done", "Disk low", ""]
    );
    // Once nothing streams, a feature row goes after the last row.
    reduce(
        &mut store,
        event(
            6,
            json!({ "type": "run.settled", "runId": "r1", "aborted": false }),
        ),
    );
    reduce(
        &mut store,
        event(
            7,
            json!({ "type": "session.activity", "activity": activity("f3", "custom", 7.0, "B-3 done",
            json!({ "customType": "octocode-notice-line" })) }),
        ),
    );
    assert_eq!(
        visible_texts(&store).last().map(String::as_str),
        Some("B-3 done")
    );
}

/// a resumed session's prompts come back with Up, newest first; a large one behind a paste marker.
#[test]
fn a_snapshot_fills_the_prompt_history_with_its_sessions_prompts() {
    let large = "x".repeat(1200);
    let (mut store, _) = store_with(vec![snapshot(
        json!([
            message("u1", "user", 0, "first prompt"),
            message("a1", "assistant", 1, "answer"),
            message("u2", "user", 2, &large),
            message("u3", "user", 3, "  last prompt  "),
        ]),
        json!([]),
    )]);
    let entries: Vec<String> = store
        .editor
        .history
        .entries()
        .iter()
        .map(|entry| entry.text.clone())
        .collect();
    assert_eq!(
        entries,
        vec!["last prompt", "[paste #1 1200 chars]", "first prompt"]
    );
    assert_eq!(store.editor.history.entries()[1].expanded(), large);
    reduce(&mut store, Action::Editor(EditorAction::HistoryPrevious));
    assert_eq!(store.editor.text(), "last prompt");

    // A resync of the same session keeps what was typed since; another session's snapshot replaces it all.
    store.editor.set_text("");
    store
        .editor
        .history
        .add(crate::store::editor::history::HistoryEntry::plain("/model"));
    reduce(&mut store, snapshot(json!([]), json!([])));
    assert_eq!(store.editor.history.entries().len(), 4);
    reduce(
        &mut store,
        host(json!({
            "type": "snapshot", "protocolVersion": 1,
            "cursor": { "sessionId": "s2", "epoch": "e1", "sequence": 0 }, "at": 0,
            "snapshot": { "sessionId": "s2", "streaming": false, "steering": [], "followUp": [], "receipts": [],
                "capabilities": [], "messages": [message("v1", "user", 0, "other session")], "tools": [] }
        })),
    );
    assert_eq!(
        store
            .editor
            .history
            .entries()
            .iter()
            .map(|entry| entry.text.as_str())
            .collect::<Vec<_>>(),
        vec!["other session"]
    );
}

/// the mouse notices are the host's (`mouseCaptureMessage` knows the terminal program); the client does not word
/// them again.
#[test]
fn mouse_notices_are_the_hosts() {
    let (mut store, _) = store_with(vec![
        snapshot(json!([]), json!([])),
        host(
            json!({ "type": "host.meta", "version": "1", "cwd": "/w", "settings": { "interaction": { "mouseNotices": {
            "on": "Mouse on: option+drag selects with your terminal",
            "off": "Mouse off: alt+m turns it back on",
            "selectionHint": "option+drag selects with your terminal" } } } }),
        ),
    ]);
    reduce(&mut store, Action::SetMouseCapture(false));
    reduce(&mut store, Action::SetMouseCapture(true));
    let flashes: Vec<&str> = store
        .transcript
        .live_flashes(store.now)
        .map(|flash| flash.text.as_str())
        .collect();
    assert_eq!(
        flashes,
        vec![
            "Mouse off: alt+m turns it back on",
            "Mouse on: option+drag selects with your terminal"
        ]
    );
    // The selection hint after a first selection copy is the host's too.
    reduce(
        &mut store,
        Action::Transcript(TranscriptAction::CopySelection("ab".to_string())),
    );
    reduce(&mut store, Action::Copied(Ok(())));
    assert!(
        store
            .transcript
            .live_flashes(store.now)
            .any(|flash| flash.text == "option+drag selects with your terminal")
    );
}

/// a typed `/copy` confirms with how much it copied; ctrl+x (which sends `/copy` itself) with a flash.
#[test]
fn copying_the_last_reply_says_how_much_was_copied() {
    let (mut store, _) = store_with(vec![snapshot(
        json!([message("a1", "assistant", 0, "line one\nline two")]),
        json!([]),
    )]);
    typed(&mut store, "/copy");
    let (id, _, _) = submitted(&reduce(&mut store, Action::Submit(SubmitKind::Default))).unwrap();
    let effects = respond(&mut store, &id, json!({ "kind": "copy" }));
    assert_eq!(
        effects,
        vec![Effect::CopyToClipboard("line one\nline two".to_string())]
    );
    reduce(&mut store, Action::Copied(Ok(())));
    assert_eq!(
        notices(&store).last(),
        Some(&(
            NoticeLevel::Info,
            "Copied last agent message to clipboard · 2 lines · 17 chars".to_string()
        ))
    );

    let effects = reduce(&mut store, Action::Send(Outgoing::command("/copy")));
    let (id, _, _) = submitted(&effects).unwrap();
    respond(&mut store, &id, json!({ "kind": "copy" }));
    let before = notices(&store).len();
    reduce(&mut store, Action::Copied(Ok(())));
    assert_eq!(notices(&store).len(), before, "a flash, not a notice");
    assert!(
        store
            .transcript
            .live_flashes(store.now)
            .any(|flash| flash.text == "Copied 2 lines · 17 chars")
    );

    // Nothing to copy warns.
    let (mut empty, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    let id = empty.requests.issue(Purpose::Submit {
        label: "/copy".to_string(),
        draft: None,
    });
    assert!(respond(&mut empty, &id, json!({ "kind": "copy" })).is_empty());
    assert_eq!(
        notices(&empty),
        vec![(
            NoticeLevel::Warning,
            "No agent messages to copy yet.".to_string()
        )]
    );
}

/// a `!` command's live output is its running card (`! cmd · you`, the latest lines, `Running… · esc
/// cancel`), which the finished card replaces.
#[test]
fn a_running_shell_command_draws_its_card_until_the_result_replaces_it() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    reduce(
        &mut store,
        event(
            1,
            json!({ "type": "session.activity", "activity": activity("bash:x", "bash_execution_update",
            WALL_MS - 12_400.0, "building\nlinking\n", json!({ "command": "cargo test" })) }),
        ),
    );
    let rows = screen(&store, 80, 24);
    assert!(shows(&rows, "! cargo test · you"), "{rows:#?}");
    assert!(shows(&rows, "linking"), "{rows:#?}");
    assert!(shows(&rows, "Running… 12s · esc cancel"), "{rows:#?}");

    // Past the inline text the activity carries the latest lines.
    reduce(
        &mut store,
        event(
            2,
            json!({ "type": "session.activity", "activity": activity("bash:x", "bash_execution_update",
            WALL_MS - 12_400.0, "building\n", json!({ "command": "cargo test", "tail": "…\ntest result: ok" })) }),
        ),
    );
    assert!(shows(&screen(&store, 80, 24), "test result: ok"));

    let mut done = message("b1", "bashExecution", 0, "test result: ok");
    done["timestamp"] = json!(WALL_MS);
    done["content"] = json!([
        { "id": "c0", "type": "text", "text": "$ cargo test" },
        { "id": "c1", "type": "text", "text": "test result: ok" },
    ]);
    done["details"] = json!({ "exitCode": 0, "header": "[exit 0 · 12.4s]" });
    reduce(
        &mut store,
        event(3, json!({ "type": "message.completed", "message": done })),
    );
    let rows = screen(&store, 80, 24);
    assert!(!shows(&rows, "Running…"), "{rows:#?}");
    assert!(shows(&rows, "! cargo test · you"), "{rows:#?}");
    assert_eq!(store.transcript.visible().count(), 1);
}

/// a command's card shows from its start, and one that ended while a run streams (its result is recorded at
/// the run's end) stops running at once with its exit code; the recorded result still replaces it.
#[test]
fn a_shell_command_that_ended_stops_running_before_its_result_arrives() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    let live = |sequence: u64, text: &str, data: Value| {
        event(
            sequence,
            json!({ "type": "session.activity", "activity": activity("bash:x", "bash_execution_update",
            WALL_MS - 3_000.0, text, data) }),
        )
    };
    reduce(&mut store, live(1, "", json!({ "command": "sleep 5" })));
    let rows = screen(&store, 80, 24);
    assert!(shows(&rows, "! sleep 5 · you"), "{rows:#?}");
    assert!(shows(&rows, "Running… 3s · esc cancel"), "{rows:#?}");

    reduce(
        &mut store,
        live(
            2,
            "zzz\n",
            json!({ "command": "sleep 5", "ended": true, "exitCode": 2 }),
        ),
    );
    let rows = screen(&store, 80, 24);
    assert!(!shows(&rows, "Running…"), "{rows:#?}");
    assert!(shows(&rows, "exit 2"), "{rows:#?}");
    assert!(shows(&rows, "zzz"), "{rows:#?}");

    let mut done = message("b1", "bashExecution", 0, "zzz");
    done["timestamp"] = json!(WALL_MS);
    done["content"] = json!([
        { "id": "c0", "type": "text", "text": "$ sleep 5" },
        { "id": "c1", "type": "text", "text": "zzz" },
    ]);
    done["details"] = json!({ "exitCode": 2 });
    reduce(
        &mut store,
        event(3, json!({ "type": "message.completed", "message": done })),
    );
    assert_eq!(store.transcript.visible().count(), 1);
    assert!(
        store
            .transcript
            .visible()
            .all(|cell| matches!(cell.id, CellId::Message(_)))
    );
    // Without a streaming run the result is recorded first: the word that the command ended brings nothing back.
    reduce(
        &mut store,
        live(
            4,
            "zzz\n",
            json!({ "command": "sleep 5", "ended": true, "exitCode": 2 }),
        ),
    );
    assert_eq!(store.transcript.visible().count(), 1);

    // A command that ended without a result (it could not start) reads as failed, not as running.
    reduce(
        &mut store,
        event(
            5,
            json!({ "type": "session.activity", "activity": activity("bash:y", "bash_execution_update",
            WALL_MS + 1.0, "", json!({ "command": "missing", "ended": true })) }),
        ),
    );
    let rows = screen(&store, 80, 24);
    assert!(shows(&rows, "! missing · you"), "{rows:#?}");
    assert!(!shows(&rows, "Running…"), "{rows:#?}");
}

/// Esc while a prompt still prepares (the compaction check, `before_agent_start`; the run has no id yet) stops
/// the session's work; once the run has its id, Esc aborts that run.
#[test]
fn esc_stops_a_run_that_has_no_id_yet() {
    let (mut store, _) = store_with(vec![
        snapshot(json!([]), json!([])),
        event(
            1,
            json!({ "type": "session.phase", "phase": { "state": "working" } }),
        ),
    ]);
    assert!(store.session.is_busy());
    let effects = reduce(&mut store, Action::Interrupt);
    assert!(
        matches!(sent(&effects).as_slice(), [ClientFrame::Invoke { op: InvokeOp::StopActiveWork, args, .. }]
            if args.is_empty()),
        "{effects:?}"
    );
    reduce(
        &mut store,
        event(2, json!({ "type": "run.started", "runId": "r1" })),
    );
    let effects = reduce(&mut store, Action::Interrupt);
    assert!(
        matches!(sent(&effects).as_slice(), [ClientFrame::App { command, .. }]
            if matches!(&command.body, CommandBody::Abort { run_id } if run_id == "r1")),
        "{effects:?}"
    );
    // Idle, Esc sends nothing.
    reduce(
        &mut store,
        event(
            3,
            json!({ "type": "run.settled", "runId": "r1", "aborted": true }),
        ),
    );
    reduce(
        &mut store,
        event(
            4,
            json!({ "type": "session.phase", "phase": { "state": "idle" } }),
        ),
    );
    assert!(reduce(&mut store, Action::Interrupt).is_empty());
}

#[test]
fn repeated_interrupts_are_scoped_to_the_pending_run() {
    let (mut store, _) = store_with(vec![
        snapshot(json!([]), json!([])),
        event(1, json!({"type":"run.started","runId":"r1"})),
    ]);
    let first = reduce(&mut store, Action::Interrupt);
    let Some(ClientFrame::App { id, .. }) = sent(&first).first().copied() else {
        panic!("{first:?}");
    };
    assert!(sent(&reduce(&mut store, Action::Interrupt)).is_empty());
    reduce(
        &mut store,
        event(
            2,
            json!({"type":"run.settled","runId":"r1","aborted":false}),
        ),
    );
    reduce(
        &mut store,
        event(3, json!({"type":"run.started","runId":"r2"})),
    );
    let next = reduce(&mut store, Action::Interrupt);
    let Some(ClientFrame::App {
        id: second,
        command,
    }) = sent(&next).first().copied()
    else {
        panic!("{next:?}");
    };
    assert!(matches!(&command.body, CommandBody::Abort { run_id } if run_id == "r2"));
    reduce(
        &mut store,
        host(json!({"type":"response","id":id,"ok":false,"error":"Run changed"})),
    );
    assert!(store.transcript.cells().iter().all(|cell|
        !matches!(&cell.body, CellBody::Notice(notice) if notice.text.contains("Run changed"))));
    assert!(sent(&reduce(&mut store, Action::Interrupt)).is_empty());
    reduce(
        &mut store,
        host(json!({"type":"response","id":second,"ok":false,"error":"Permission denied"})),
    );
    assert!(store.transcript.cells().iter().any(|cell|
        matches!(&cell.body, CellBody::Notice(notice) if notice.text.contains("Permission denied"))));
    assert_eq!(sent(&reduce(&mut store, Action::Interrupt)).len(), 1);
}

/// widgets keep the order they were first set in (Node's `Map`): setting one again replaces it in place, and
/// one cleared and set again goes last.
#[test]
fn widgets_keep_the_order_they_were_first_set_in() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    let set = |store: &mut Store, key: &str, lines: Value| {
        reduce(
            store,
            ui_request(
                json!({ "id": key, "method": "setWidget", "widgetKey": key, "widgetLines": lines }),
            ),
        );
    };
    let order = |store: &Store| -> Vec<String> {
        store
            .status
            .widgets
            .values()
            .map(|widget| widget.lines.join("|"))
            .collect()
    };
    set(&mut store, "zeta", json!(["z1"]));
    set(&mut store, "alpha", json!(["a1"]));
    assert_eq!(order(&store), vec!["z1", "a1"]);
    set(&mut store, "zeta", json!(["z2"]));
    assert_eq!(order(&store), vec!["z2", "a1"]);
    set(&mut store, "zeta", Value::Null);
    set(&mut store, "zeta", json!(["z3"]));
    assert_eq!(order(&store), vec!["a1", "z3"]);
}

/// a prompt Esc stopped before it reached the model comes back ahead of what was typed since
/// (`set_editor_text` with `prepend`); without `prepend` the text replaces the draft.
#[test]
fn a_returned_prompt_goes_ahead_of_the_draft() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    typed(&mut store, "and the tests");
    reduce(
        &mut store,
        ui_request(
            json!({ "id": "e1", "method": "set_editor_text", "text": "fix the login page", "prepend": true }),
        ),
    );
    assert_eq!(store.editor.text(), "fix the login page\n\nand the tests");
    reduce(
        &mut store,
        ui_request(json!({ "id": "e2", "method": "set_editor_text", "text": "/compact" })),
    );
    assert_eq!(store.editor.text(), "/compact");
}

/// The host opens the client's own model picker (after a sign-in), searching for what it names.
#[test]
fn the_host_opens_the_model_picker_with_a_search() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    reduce(
        &mut store,
        ui_request(json!({ "id": "v1", "method": "open_view", "view": "model", "query": "acme/" })),
    );
    assert!(store.overlay.is_open(&OverlayKind::ModelPicker));
    assert_eq!(store.overlay.data.model_query.as_deref(), Some("acme/"));
}

/// The host hands a terminal program (a terminal editor) to the client, which runs it in the foreground.
#[test]
fn the_host_runs_a_terminal_editor_in_the_foreground() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    let effects = reduce(
        &mut store,
        ui_request(json!({
            "id": "f1", "method": "run_foreground", "command": "nvim", "args": ["-d", "a", "b"]
        })),
    );
    assert!(
        effects.iter().any(|effect| matches!(effect,
        Effect::RunForeground { command, args } if command == "nvim" && args == &["-d", "a", "b"]))
    );
    let none = reduce(
        &mut store,
        ui_request(json!({ "id": "f2", "method": "run_foreground", "command": "", "args": [] })),
    );
    assert!(none.is_empty());
}

/// The colours the terminal's probes read go to the host in `hello` and again with each `terminal.appearance`, so the
/// host's system theme is built from them.
#[test]
fn the_terminal_colours_go_to_the_host() {
    use crate::protocol::{Appearance, ProbedAppearance, TerminalColorsWire};
    use crate::theme::{Rgb, TerminalColors};
    let background = |hex: &str| {
        Some(TerminalColorsWire {
            background: Some(hex.to_string()),
            ..TerminalColorsWire::default()
        })
    };
    let colors = |rgb: Rgb| TerminalColors {
        background: Some(rgb),
        ..TerminalColors::default()
    };
    let mut store = Store::new();
    store.app.appearance = Some(ProbedAppearance::Dark);
    store.app.terminal_colors = colors(Rgb(0x1c, 0x1c, 0x1c));
    let effects = reduce(&mut store, Action::Connected);
    assert!(
        matches!(sent(&effects).as_slice(), [ClientFrame::Hello { terminal: Some(terminal), .. }, ClientFrame::TerminalSize { .. }]
            if terminal.colors == background("#1c1c1c")),
        "{effects:?}"
    );
    let effects = reduce(
        &mut store,
        Action::TerminalColors(colors(Rgb(0xfa, 0xfa, 0xfa))),
    );
    assert!(
        matches!(sent(&effects).as_slice(), [ClientFrame::TerminalAppearance { appearance: Appearance::Light, colors }]
            if *colors == background("#fafafa")),
        "{effects:?}"
    );
    assert_eq!(store.app.appearance, Some(ProbedAppearance::Light));
}

/// The host renders component widgets at the terminal's width: it hears the size after `hello` and on each change.
#[test]
fn the_terminal_size_goes_to_the_host_after_hello_and_on_every_change() {
    let mut store = Store::new();
    // Before the host connects nothing is sent: the size rides after `hello`.
    assert!(reduce(&mut store, Action::Resize { cols: 90, rows: 30 }).is_empty());
    let effects = reduce(&mut store, Action::Connected);
    assert!(
        matches!(
            sent(&effects).as_slice(),
            [
                ClientFrame::Hello { .. },
                ClientFrame::TerminalSize {
                    columns: 90,
                    rows: 30
                }
            ]
        ),
        "{effects:?}"
    );
    let effects = reduce(&mut store, Action::Resize { cols: 70, rows: 30 });
    assert!(
        matches!(
            sent(&effects).as_slice(),
            [ClientFrame::TerminalSize {
                columns: 70,
                rows: 30
            }]
        ),
        "{effects:?}"
    );
    // The same size again says nothing.
    assert!(reduce(&mut store, Action::Resize { cols: 70, rows: 30 }).is_empty());
}

/// The startup answer sets the appearance `hello` reports (`unknown` when the terminal did not answer); a later
/// probe reports only a change, or changed colours under the same appearance, and an unanswered probe nothing.
#[test]
fn terminal_colours_report_a_changed_appearance_or_changed_colours_only() {
    use crate::protocol::{Appearance, ProbedAppearance};
    use crate::theme::{Rgb, TerminalColors};
    let colors = |fg: Option<Rgb>, bg: Option<Rgb>| TerminalColors {
        foreground: fg,
        background: bg,
        ..TerminalColors::default()
    };
    let dark = colors(Some(Rgb(255, 255, 255)), Some(Rgb(0x1e, 0x1e, 0x2e)));
    let darker = colors(Some(Rgb(255, 255, 255)), Some(Rgb(0, 0, 0)));
    let light = colors(None, Some(Rgb(0xfa, 0xfa, 0xf0)));

    // Before the host connects: the startup answer sets the appearance, no frame, and the theme is told to follow.
    let mut store = Store::new();
    assert!(reduce(&mut store, Action::TerminalColors(dark)).is_empty());
    assert_eq!(store.app.appearance, Some(ProbedAppearance::Dark));
    assert_eq!(store.app.terminal_colors, dark);
    assert_eq!(store.app.colors_rev, 1);
    let mut silent = Store::new();
    reduce(
        &mut silent,
        Action::TerminalColors(TerminalColors::default()),
    );
    assert_eq!(silent.app.appearance, Some(ProbedAppearance::Unknown));
    assert_eq!(silent.app.colors_rev, 0, "nothing moved");

    reduce(&mut store, Action::Connected);
    let frames = |effects: &[Effect]| {
        sent(effects)
            .into_iter()
            .filter_map(|frame| match frame {
                ClientFrame::TerminalAppearance { appearance, .. } => Some(*appearance),
                _ => None,
            })
            .collect::<Vec<_>>()
    };
    // The same answer again: nothing moved, nothing sent.
    assert!(reduce(&mut store, Action::TerminalColors(dark)).is_empty());
    // The same appearance with other colours: reported once.
    let effects = reduce(&mut store, Action::TerminalColors(darker));
    assert_eq!(frames(&effects), [Appearance::Dark]);
    assert!(reduce(&mut store, Action::TerminalColors(darker)).is_empty());
    // Another appearance.
    let effects = reduce(&mut store, Action::TerminalColors(light));
    assert_eq!(frames(&effects), [Appearance::Light]);
    assert_eq!(store.app.appearance, Some(ProbedAppearance::Light));
    // A re-probe that answered no background keeps the appearance and sends nothing for it.
    let effects = reduce(
        &mut store,
        Action::TerminalColors(TerminalColors::default()),
    );
    assert!(frames(&effects).is_empty(), "{effects:?}");
    assert_eq!(store.app.appearance, Some(ProbedAppearance::Light));

    // A terminal that never answered has no appearance to resend with new colours (`unknown` is no frame value).
    let mut unknown = Store::new();
    reduce(
        &mut unknown,
        Action::TerminalColors(TerminalColors::default()),
    );
    reduce(&mut unknown, Action::Connected);
    let foreground_only = colors(Some(Rgb(0xdd, 0xdd, 0xdd)), None);
    assert!(
        frames(&reduce(
            &mut unknown,
            Action::TerminalColors(foreground_only)
        ))
        .is_empty()
    );
    assert_eq!(unknown.app.appearance, Some(ProbedAppearance::Unknown));
    // The light/dark report decides while no background is known.
    let scheme = TerminalColors {
        scheme: Some(Appearance::Light),
        ..TerminalColors::default()
    };
    let effects = reduce(&mut unknown, Action::TerminalColors(scheme));
    assert_eq!(frames(&effects), [Appearance::Light]);
}

/// The classifier: the background decides (with its contrast against the foreground), then the terminal's report;
/// without either it is unknown, and a theme falls back to dark.
#[test]
fn the_terminal_classifier_prefers_the_background_then_the_report() {
    use crate::protocol::Appearance;
    use crate::theme::{Rgb, TerminalColors};
    let colors = |fg: Option<Rgb>, bg: Option<Rgb>, scheme: Option<Appearance>| TerminalColors {
        foreground: fg,
        background: bg,
        palette: None,
        scheme,
    };
    assert_eq!(
        colors(Some(Rgb(255, 255, 255)), Some(Rgb(0x1e, 0x1e, 0x2e)), None).detected(),
        Some(Appearance::Dark)
    );
    assert_eq!(
        colors(None, Some(Rgb(0xfa, 0xfa, 0xf0)), None).detected(),
        Some(Appearance::Light)
    );
    assert_eq!(colors(Some(Rgb(0, 0, 0)), None, None).detected(), None);
    assert_eq!(
        colors(Some(Rgb(0, 0, 0)), None, None).appearance(),
        Appearance::Dark
    );
    assert_eq!(
        colors(None, None, Some(Appearance::Light)).detected(),
        Some(Appearance::Light)
    );
    // A reported background beats the report.
    assert_eq!(
        colors(None, Some(Rgb(0, 0, 0)), Some(Appearance::Light)).detected(),
        Some(Appearance::Dark)
    );
}

#[test]
fn a_lost_terminal_or_a_signal_quits_with_its_exit_code() {
    let mut store = Store::new();
    assert!(!store.app.quit);
    assert_eq!(store.app.exit_code, 0);
    assert!(reduce(&mut store, Action::Signal(143)).is_empty());
    assert!(store.app.quit);
    assert_eq!(store.app.exit_code, 143);
    // The terminal going away after a signal is the code the loop reports (the later event wins).
    assert!(reduce(&mut store, Action::TerminalGone).is_empty());
    assert_eq!(store.app.exit_code, 129);

    let mut lost = Store::new();
    reduce(&mut lost, Action::TerminalGone);
    assert!(lost.app.quit);
    assert_eq!(lost.app.exit_code, 129);

    let mut asked = Store::new();
    reduce(&mut asked, Action::Quit);
    assert!(asked.app.quit);
    assert_eq!(asked.app.exit_code, 0, "a plain quit exits 0");
}

#[test]
fn a_host_that_ended_quits_with_a_one_line_message() {
    let mut store = Store::new();
    reduce(
        &mut store,
        Action::Disconnected {
            reason: "the host closed the connection".into(),
        },
    );
    assert!(store.app.quit);
    // Not 1: the host tells a closed channel from a client crash by this code, and starts nothing after it.
    assert_eq!(store.app.exit_code, 69);
    assert_eq!(store.app.exit_message.as_deref(), Some("host ended"));

    // A host that closes after the user already quit keeps the plain exit.
    let mut quit = Store::new();
    reduce(&mut quit, Action::Quit);
    reduce(
        &mut quit,
        Action::Disconnected {
            reason: "closed".into(),
        },
    );
    assert_eq!(quit.app.exit_code, 0);
    assert_eq!(quit.app.exit_message, None);
}

fn indexing_effects(effects: &[Effect]) -> Vec<std::path::PathBuf> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            Effect::IndexFiles { root } => Some(root.clone()),
            _ => None,
        })
        .collect()
}

/// The index refreshes when it is stale: no build runs, and it is at least 10 s old.
#[test]
fn a_stale_file_index_is_refreshed_once() {
    use std::time::Duration;
    let meta = host(json!({ "type": "host.meta", "version": "1", "cwd": "/w" }));
    let mut store = Store::new();
    let started = indexing_effects(&reduce(&mut store, meta));
    assert_eq!(started, [std::path::PathBuf::from("/w")]);
    assert!(store.session.files_status.building, "the first build runs");
    // While a build runs, a refresh asks for nothing.
    assert!(reduce(&mut store, Action::RefreshFiles).is_empty());
    reduce(
        &mut store,
        Action::FilesProgress {
            root: "/w".into(),
            count: 1_500,
        },
    );
    assert_eq!(store.session.files_status.count, 1_500);
    reduce(
        &mut store,
        Action::FilesIndexed {
            root: "/w".into(),
            files: vec!["a.rs".to_string()],
        },
    );
    assert!(!store.session.files_status.building);
    assert_eq!(store.session.files_status.built_at, Some(store.now));
    // A fresh index is left alone.
    store.now += Duration::from_secs(5);
    assert!(reduce(&mut store, Action::RefreshFiles).is_empty());
    assert!(reduce(&mut store, Action::RefreshFiles).is_empty());
    // A stale one is rebuilt, once: the build in flight refuses the next request.
    store.now += Duration::from_secs(6);
    let effects = reduce(&mut store, Action::RefreshFiles);
    assert_eq!(indexing_effects(&effects), [std::path::PathBuf::from("/w")]);
    assert!(store.session.files_status.building);
    assert_eq!(store.session.files_status.count, 0);
    assert!(reduce(&mut store, Action::RefreshFiles).is_empty());
    // The refreshed list replaces the old one and the age starts again.
    reduce(
        &mut store,
        Action::FilesIndexed {
            root: "/w".into(),
            files: vec!["b.rs".to_string()],
        },
    );
    assert_eq!(*store.session.files, ["b.rs"]);
    assert!(reduce(&mut store, Action::RefreshFiles).is_empty());
}

/// A miss refreshes on the stale cadence, no earlier: the index a query missed in is rebuilt once it is 10 s old.
#[test]
fn a_file_index_miss_refreshes_on_the_stale_cadence() {
    use std::time::Duration;
    let meta = host(json!({ "type": "host.meta", "version": "1", "cwd": "/w" }));
    let mut store = Store::new();
    reduce(&mut store, meta);
    reduce(
        &mut store,
        Action::FilesIndexed {
            root: "/w".into(),
            files: Vec::new(),
        },
    );
    store.now += Duration::from_secs(9);
    assert!(reduce(&mut store, Action::RefreshFiles).is_empty());
    store.now += Duration::from_secs(1);
    let effects = reduce(&mut store, Action::RefreshFiles);
    assert_eq!(indexing_effects(&effects).len(), 1, "{effects:?}");
}

/// The index covers the folder `host.meta` names; a walk of the folder the session has left (a resume changed it
/// while the walk ran) does not land.
#[test]
fn the_file_index_follows_the_meta_folder() {
    use std::time::Duration;
    let mut store = Store::new();
    reduce(
        &mut store,
        host(json!({ "type": "host.meta", "version": "1", "cwd": "/w" })),
    );
    reduce(
        &mut store,
        host(json!({ "type": "host.meta", "version": "1", "cwd": "/w/sub" })),
    );
    // The walk of the first folder is dropped: the new folder's walk brings the index.
    reduce(
        &mut store,
        Action::FilesIndexed {
            root: "/w".into(),
            files: vec!["a.rs".to_string()],
        },
    );
    assert!(store.session.files_status.building);
    store.now += Duration::from_secs(11);
    reduce(
        &mut store,
        Action::FilesIndexed {
            root: "/w/sub".into(),
            files: vec!["b.rs".to_string()],
        },
    );
    assert_eq!(*store.session.files, ["b.rs"]);
    assert!(!store.session.files_status.building);
    store.now += Duration::from_secs(11);
    let effects = reduce(&mut store, Action::RefreshFiles);
    assert_eq!(
        indexing_effects(&effects),
        [std::path::PathBuf::from("/w/sub")]
    );
}

/// Nothing is walked before the host named the folder, nor for a first index that was never asked for.
#[test]
fn a_refresh_needs_a_folder_and_a_first_index() {
    use std::time::Duration;
    let mut store = Store::new();
    store.now += Duration::from_secs(60);
    assert!(reduce(&mut store, Action::RefreshFiles).is_empty());
    store.session.meta.cwd = "/w".to_string();
    // No index yet: the session start asked for the first build; a refresh does not race it.
    assert!(reduce(&mut store, Action::RefreshFiles).is_empty());
}

fn thinking_hidden(store: &Store, id: &CellId, run: usize, host_hidden: bool) -> bool {
    store
        .transcript
        .thinking_run_view(id, run, host_hidden, false)
        == crate::store::transcript::ThinkingView::Hidden
}

/// Ctrl+T saves `hideThinkingBlock`, which the host then sends back as the default; a click shows or hides one
/// thinking run of a message, and Ctrl+T clears those choices.
#[test]
fn thinking_visibility_is_saved_and_chosen_per_run() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    let effects = reduce(
        &mut store,
        Action::Transcript(TranscriptAction::ToggleThinking),
    );
    assert!(
        matches!(sent(&effects).as_slice(), [ClientFrame::SettingsSet { key, value, .. }]
            if key == "hideThinkingBlock" && *value == json!(true)),
        "{effects:?}"
    );
    let id = CellId::Message("a1".to_string());
    assert!(thinking_hidden(&store, &id, 0, false));
    // The saved setting comes back; it is the default now, and the screen stays as the user chose.
    reduce(
        &mut store,
        host(
            json!({ "type": "host.meta", "version": "1", "cwd": "/w", "settings": { "hideThinkingBlock": true } }),
        ),
    );
    assert!(thinking_hidden(&store, &id, 0, true));
    let effects = reduce(
        &mut store,
        Action::Transcript(TranscriptAction::ToggleThinking),
    );
    assert!(
        matches!(sent(&effects).as_slice(), [ClientFrame::SettingsSet { value, .. }] if *value == json!(false))
    );

    // One run of a message flips; its other run and other messages keep the default.
    reduce(
        &mut store,
        host(
            json!({ "type": "host.meta", "version": "1", "cwd": "/w", "settings": { "hideThinkingBlock": false } }),
        ),
    );
    reduce(
        &mut store,
        Action::Transcript(TranscriptAction::ToggleThinkingRun {
            id: id.clone(),
            run: 1,
        }),
    );
    let other = CellId::Message("a2".to_string());
    assert_eq!(
        (
            thinking_hidden(&store, &id, 0, false),
            thinking_hidden(&store, &id, 1, false),
            thinking_hidden(&store, &other, 1, false),
        ),
        // A finished run folds by itself; the click opened run 1 alone.
        (true, false, true)
    );
    reduce(
        &mut store,
        Action::Transcript(TranscriptAction::ToggleThinkingRun {
            id: id.clone(),
            run: 1,
        }),
    );
    assert!(thinking_hidden(&store, &id, 1, false));
    reduce(
        &mut store,
        Action::Transcript(TranscriptAction::ToggleThinkingRun {
            id: id.clone(),
            run: 0,
        }),
    );
    reduce(
        &mut store,
        Action::Transcript(TranscriptAction::ToggleThinking),
    );
    // Ctrl+T hides every run, the clicked one too.
    assert!(thinking_hidden(&store, &id, 0, false));
}

/// `/model <term>` that matched nothing opens the model picker searching for the term.
#[test]
fn the_model_view_opens_with_the_commands_search() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    let id = store.requests.issue(Purpose::Submit {
        label: "/model".to_string(),
        draft: None,
    });
    respond(
        &mut store,
        &id,
        json!({ "kind": "open", "view": "model", "query": "sonnet" }),
    );
    assert!(store.overlay.is_open(&OverlayKind::ModelPicker));
    assert_eq!(store.overlay.data.model_query.as_deref(), Some("sonnet"));
}

/// a search asks the open picker for rows whose messages match too; a rename goes out as
/// `sessions.rename`, and the renamed row replaces the listed one.
#[test]
fn a_renamed_session_replaces_its_listed_row() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    let effects = reduce(
        &mut store,
        Action::Send(Outgoing::SessionsSearch {
            picker: "p1".to_string(),
            scope: "all".to_string(),
            query: "login loop".to_string(),
        }),
    );
    assert!(
        matches!(sent(&effects).as_slice(), [ClientFrame::SessionsList { picker, query, all: true, .. }]
            if picker.as_deref() == Some("p1") && query.as_deref() == Some("login loop")),
        "{effects:?}"
    );
    let row = |name: &str| {
        json!({ "path": "/s/a.jsonl", "id": "a", "cwd": "/w", "name": name, "created": "x", "modified": "y",
            "messageCount": 2, "firstMessage": "hi" })
    };
    let effects = reduce(
        &mut store,
        Action::Send(Outgoing::SessionsListPicker {
            picker: "p1".to_string(),
            scope: "current".to_string(),
        }),
    );
    let Some(ClientFrame::SessionsList { id, .. }) = sent(&effects).first().copied() else {
        panic!("{effects:?}")
    };
    let id = id.clone();
    respond(&mut store, &id, json!({ "sessions": [row("old")] }));
    let rev = store.overlay.data.sessions_rev;
    let effects = reduce(
        &mut store,
        Action::Send(Outgoing::SessionsRename {
            picker: "p1".to_string(),
            path: "/s/a.jsonl".to_string(),
            name: "release notes".to_string(),
        }),
    );
    let Some(ClientFrame::SessionsRename {
        id,
        picker,
        path,
        name,
    }) = sent(&effects).first().copied()
    else {
        panic!("{effects:?}")
    };
    assert_eq!(
        (picker.as_str(), path.as_str(), name.as_str()),
        ("p1", "/s/a.jsonl", "release notes")
    );
    let id = id.clone();
    respond(&mut store, &id, row("release notes"));
    assert_eq!(store.overlay.data.sessions_rev, rev + 1);
    assert_eq!(
        store
            .overlay
            .data
            .sessions
            .as_ref()
            .and_then(|rows| rows.first())
            .and_then(|row| row.name.as_deref()),
        Some("release notes")
    );
}

// ---------------------------------------------------------------------------------------------------------------
// Extension frames (WIRE.md §4.11)
// ---------------------------------------------------------------------------------------------------------------

fn sent_json(effects: &[Effect]) -> Vec<Value> {
    effects
        .iter()
        .filter_map(|effect| match effect {
            Effect::Send(frame) => Some(serde_json::to_value(frame).unwrap()),
            _ => None,
        })
        .collect()
}

fn type_text(store: &mut Store, text: &str) {
    for ch in text.chars() {
        reduce(store, Action::Editor(EditorAction::Insert(ch)));
    }
}

#[test]
fn a_panel_opens_a_layer_updates_its_rows_and_closes_on_the_host_frame() {
    let mut store = Store::new();
    reduce(
        &mut store,
        host(json!({ "type": "panel.open", "id": "p1", "title": "Gallery", "lines": ["one"] })),
    );
    let kind = OverlayKind::Panel {
        panel_id: "p1".into(),
    };
    assert!(store.overlay.is_open(&kind));
    reduce(
        &mut store,
        host(json!({ "type": "panel.lines", "id": "p1", "lines": ["a", "b"] })),
    );
    assert_eq!(store.extension.panel("p1").unwrap().lines, ["a", "b"]);
    reduce(
        &mut store,
        host(json!({ "type": "panel.close", "id": "p1" })),
    );
    assert!(!store.overlay.is_open(&kind));
    assert!(store.extension.panel("p1").is_none());
}

#[test]
fn panel_size_is_sent_once_per_change() {
    let mut store = Store::new();
    reduce(
        &mut store,
        host(json!({ "type": "panel.open", "id": "p1", "lines": [] })),
    );
    let size = |width| ExtensionAction::PanelSize {
        id: "p1".into(),
        width,
        height: 10,
    };
    let first = reduce(&mut store, Action::Extension(size(80)));
    assert_eq!(
        sent_json(&first),
        [json!({ "type": "panel.size", "id": "p1", "width": 80, "height": 10 })]
    );
    assert!(reduce(&mut store, Action::Extension(size(80))).is_empty());
    assert_eq!(
        sent_json(&reduce(&mut store, Action::Extension(size(90)))).len(),
        1
    );
}

#[test]
fn the_host_hears_the_draft_only_while_it_watches() {
    let mut store = Store::new();
    let silent = reduce(&mut store, Action::Editor(EditorAction::Insert('a')));
    assert!(sent_json(&silent).is_empty());
    reduce(
        &mut store,
        host(json!({ "type": "editor.watch", "change": true, "complete": false })),
    );
    let effects = reduce(&mut store, Action::Editor(EditorAction::Insert('é')));
    assert_eq!(
        sent_json(&effects),
        [json!({ "type": "editor.change", "text": "aé", "cursor": 2 })]
    );
}

fn completing(store: &mut Store, text: &str) -> String {
    reduce(
        store,
        host(json!({ "type": "editor.watch", "change": false, "complete": true })),
    );
    type_text(store, text);
    let effects = reduce(store, Action::Extension(ExtensionAction::Complete));
    let frames = sent_json(&effects);
    assert_eq!(frames[0]["type"], "editor.complete");
    assert_eq!(frames[0]["text"], text);
    frames[0]["id"].as_str().unwrap().to_string()
}

#[test]
fn a_single_completion_inserts_at_once_and_several_wait_for_the_popup() {
    let mut store = Store::new();
    let id = completing(&mut store, "!git sta");
    reduce(
        &mut store,
        host(
            json!({ "type": "editor.completions", "id": id, "prefix": "sta",
            "items": [{ "label": "status", "insert": "status " }] }),
        ),
    );
    assert_eq!(store.editor.text(), "!git status ");
    assert!(store.extension.list.is_none());

    let mut store = Store::new();
    let id = completing(&mut store, "!git s");
    reduce(
        &mut store,
        host(
            json!({ "type": "editor.completions", "id": id, "prefix": "s",
            "items": [{ "label": "status", "insert": "status" }, { "label": "stash", "insert": "stash" }] }),
        ),
    );
    assert_eq!(store.editor.text(), "!git s");
    assert_eq!(store.extension.list.as_ref().unwrap().items.len(), 2);
}

#[test]
fn an_answer_for_a_draft_that_changed_is_dropped() {
    let mut store = Store::new();
    let id = completing(&mut store, "!ls ");
    type_text(&mut store, "x");
    reduce(
        &mut store,
        host(
            json!({ "type": "editor.completions", "id": id, "prefix": "",
            "items": [{ "label": "a", "insert": "a" }] }),
        ),
    );
    assert_eq!(store.editor.text(), "!ls x");
    assert!(store.extension.list.is_none());
}

#[test]
fn ghost_text_shows_only_the_untyped_rest_at_the_end_of_the_draft() {
    let mut store = Store::new();
    reduce(
        &mut store,
        host(json!({ "type": "editor.suggestion", "text": "!git status" })),
    );
    type_text(&mut store, "!git");
    let ghost = |store: &Store| {
        store
            .extension
            .ghost(store.editor.text(), store.editor.buffer.cursor())
            .map(str::to_string)
    };
    assert_eq!(ghost(&store).as_deref(), Some(" status"));
    reduce(&mut store, Action::Editor(EditorAction::Left));
    assert_eq!(ghost(&store), None);
    reduce(&mut store, host(json!({ "type": "editor.suggestion" })));
    assert!(store.extension.suggestion.is_none());
}

#[test]
fn next_word_takes_leading_space_and_stops_after_a_separator() {
    use crate::store::extension::next_word;
    assert_eq!(next_word(" status -s"), " status ");
    assert_eq!(next_word("src/main.rs"), "src/");
    assert_eq!(next_word("last"), "last");
}

#[test]
fn a_malformed_extension_frame_is_a_decode_failure_not_a_silent_drop() {
    let mut store = Store::new();
    let effects = reduce(&mut store, host(json!({ "type": "panel.open", "id": 7 })));
    assert!(!effects.is_empty() || !store.transcript.cells().is_empty());
}

#[test]
fn an_extension_frame_that_decodes_again_ends_its_fault() {
    let mut store = Store::new();
    reduce(
        &mut store,
        host(json!({ "type": "input.watch", "on": "yes" })),
    );
    assert!(!store.session.decode_faults.is_empty());
    reduce(
        &mut store,
        host(json!({ "type": "input.watch", "on": true })),
    );
    assert!(
        store.session.decode_faults.is_empty(),
        "a fault left behind redraws an idle screen at every beat"
    );
}

/// An event that draws nothing asks for no frame, but still moves the cursor; the same kind asks for one when it has
/// something to show or arrives out of order.
#[test]
fn events_that_draw_nothing_ask_for_no_frame() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    let mut drawn = |sequence: u64, value: Value| {
        let before = store.visual_rev;
        reduce(&mut store, event(sequence, value));
        let at = store.session.cursor.as_ref().map(|cursor| cursor.sequence);
        (store.visual_rev != before, at)
    };
    let receipt = |status: &str| json!({ "type": "command.receipt", "receipt": { "id": "c1", "status": status } });
    let quota = json!({ "type": "session.quota", "quota": [] });
    assert_eq!(drawn(1, quota.clone()), (false, Some(1)));
    assert_eq!(drawn(2, receipt("accepted")), (false, Some(2)));
    assert_eq!(drawn(3, receipt("completed")), (false, Some(3)));
    assert_eq!(drawn(4, receipt("failed")), (true, Some(4)));
    assert_eq!(drawn(9, quota), (true, None), "a gap asks for a snapshot");
}

#[test]
fn a_failed_command_without_a_message_is_still_said() {
    let (mut store, _) = store_with(vec![snapshot(json!([]), json!([]))]);
    let before = store.transcript.cells().len();
    reduce(
        &mut store,
        event(
            1,
            json!({ "type": "command.receipt", "receipt": { "id": "c1", "status": "failed" } }),
        ),
    );
    assert_eq!(store.transcript.cells().len(), before + 1);
}

/// A switch to another session: `host.meta` names it, its features send their footer, status and notices, and its
/// snapshot follows. The old session's go at the name; the new one's stay through the snapshot.
#[test]
fn a_new_sessions_footer_and_notices_survive_its_first_snapshot() {
    let meta = |id: &str| {
        host(
            json!({ "type": "host.meta", "protocolVersion": 1, "sessionId": id, "cwd": "",
            "version": "0", "settings": {}, "keybindings": {}, "terminal": {} }),
        )
    };
    let footer = |branch: &str| {
        host(
            json!({ "type": "host.footer", "branch": branch, "statuses": [],
            "state": { "cwd": "/w", "reported": [], "live": [],
                "usage": { "input": 0, "cacheRead": 0, "output": 0, "cost": 0, "unpriced": false } } }),
        )
    };
    let notice = |id: &str, text: &str| {
        host(
            json!({ "type": "ui.request", "request": { "type": "extension_ui_request", "id": id,
            "method": "notify", "message": text, "notifyType": "warning" } }),
        )
    };
    let (mut store, _) = store_with(vec![
        meta("s1"),
        snapshot(json!([message("m1", "user", 0, "old")]), json!([])),
        footer("old-branch"),
        notice("n1", "from the old session"),
        meta("s2"),
    ]);
    assert_eq!(store.session.footer.branch, None, "the old footer goes");
    reduce(&mut store, footer("new-branch"));
    reduce(&mut store, notice("n2", "from the new session"));
    reduce(
        &mut store,
        host(json!({
            "type": "snapshot", "protocolVersion": 1,
            "cursor": { "sessionId": "s2", "epoch": "e2", "sequence": 0 }, "at": 0,
            "snapshot": { "sessionId": "s2", "streaming": false, "steering": [], "followUp": [], "receipts": [],
                "capabilities": [], "messages": [], "tools": [] }
        })),
    );
    assert_eq!(store.session.footer.branch.as_deref(), Some("new-branch"));
    let drawn = format!("{:?}", store.transcript.cells());
    assert!(drawn.contains("from the new session"), "{drawn}");
    assert!(!drawn.contains("from the old session"), "{drawn}");
    assert!(
        store
            .transcript
            .get(&CellId::Message("m1".to_string()))
            .is_none(),
        "the old session's messages go with the snapshot"
    );
}

fn thinking_text(store: &Store, id: &str) -> String {
    let cell = store
        .transcript
        .get(&CellId::Message(id.to_string()))
        .unwrap();
    let CellBody::Message(message) = &cell.body else {
        panic!("not a message");
    };
    message
        .content
        .iter()
        .flatten()
        .filter_map(|block| match block {
            crate::protocol::ContentBlock::Thinking(block) => Some(block.text.clone()),
            _ => None,
        })
        .collect()
}

#[test]
fn streamed_thinking_equals_the_session_content_across_deltas() {
    let pieces = ["Let me ", "think 🦀 ", "about é", " and 日本", " — done."];
    let mut actions = vec![
        snapshot(json!([]), json!([])),
        event(
            1,
            json!({ "type": "message.started", "message": { "id": "m", "role": "assistant", "text": "", "complete": false,
                "order": 0, "content": [{ "id": "t", "type": "thinking", "text": "" }] } }),
        ),
    ];
    let mut length = 0usize;
    for (at, piece) in pieces.iter().enumerate() {
        actions.push(event(
            2 + at as u64,
            json!({ "type": "message.delta", "messageId": "m", "delta": piece,
                "block": { "index": 0, "length": length } }),
        ));
        length += piece.encode_utf16().count();
    }
    let (store, effects) = store_with(actions);
    assert_eq!(resyncs(&effects), 0, "every delta applies");
    assert_eq!(thinking_text(&store, "m"), pieces.concat());
}

#[test]
fn a_reset_keeps_the_usage_and_a_later_usage_event_replaces_it() {
    let usage = |metered: f64| json!({ "type": "session.usage", "usage": { "metered": metered, "planEstimate": 0, "unpriced": 0 } });
    let (mut store, _) = store_with(vec![
        snapshot(json!([]), json!([])),
        event(1, usage(1.5)),
        event(
            2,
            json!({ "type": "session.reset", "messages": [], "tools": [], "activities": [], "errors": [] }),
        ),
    ]);
    let metered = |store: &Store| store.session.usage.as_ref().map(|usage| usage.metered);
    assert_eq!(metered(&store), Some(1.5));
    reduce(&mut store, event(3, usage(1.75)));
    assert_eq!(metered(&store), Some(1.75));
    // Another session's snapshot without usage clears the old total.
    reduce(
        &mut store,
        host(json!({
            "type": "snapshot", "protocolVersion": 1,
            "cursor": { "sessionId": "s2", "epoch": "e2", "sequence": 0 }, "at": 0,
            "snapshot": { "sessionId": "s2", "streaming": false, "steering": [], "followUp": [], "receipts": [],
                "capabilities": [], "messages": [], "tools": [] }
        })),
    );
    assert_eq!(metered(&store), None);
}

#[test]
fn nothing_shown_for_a_run_outlives_it() {
    // A run's own working message and indicator, a held queue marker and the compaction label belong to it.
    let running = host(json!({
        "type": "snapshot", "protocolVersion": 1, "cursor": cursor(0), "at": 0,
        "snapshot": { "sessionId": "s1", "streaming": true, "runId": "r1", "steering": [], "followUp": [],
            "receipts": [], "capabilities": [], "messages": [], "tools": [] }
    }));
    let (mut store, _) = store_with(vec![running]);
    let request = |store: &mut Store, body: Value| {
        let mut body = body;
        body["type"] = json!("extension_ui_request");
        reduce(
            store,
            host(json!({ "type": "ui.request", "request": body })),
        )
    };
    request(
        &mut store,
        json!({ "id": "w", "method": "setWorkingMessage", "message": "Reading files" }),
    );
    request(
        &mut store,
        json!({ "id": "i", "method": "setWorkingIndicator", "frames": ["a", "b"], "intervalMs": 120 }),
    );
    reduce(
        &mut store,
        host(json!({ "type": "host.queue", "items": [
            { "id": "q1", "mode": "followUp", "text": "later", "held": true }], "compacting": true })),
    );
    assert!(store.status.working_message.is_some());
    // The run ended: the host reports a settled session (a new snapshot, as after a cancel or a resume).
    reduce(&mut store, snapshot(json!([]), json!([])));
    assert_eq!(store.status.working_message, None, "working message");
    assert_eq!(store.status.working_frames, None, "working indicator");
    // The connection closed: no queue marker or compaction label stays for a host that is gone.
    reduce(
        &mut store,
        Action::Disconnected {
            reason: "closed".to_string(),
        },
    );
    store.app.quit = false;
    assert!(store.status.queue_view.is_empty(), "queue marker");
    assert!(!store.status.queue_view.compacting, "compacting label");
}

fn running_snapshot(session: &str) -> Action {
    host(json!({
        "type": "snapshot", "protocolVersion": 1,
        "cursor": { "sessionId": session, "epoch": "e1", "sequence": 0 }, "at": 0,
        "snapshot": { "sessionId": session, "streaming": true, "runId": "r1", "steering": [], "followUp": [],
            "receipts": [], "capabilities": [], "messages": [], "tools": [],
            "phase": { "state": "waiting", "agents": 2, "queued": 0, "bash": 1, "external": 0 } }
    }))
}

#[test]
fn another_session_inherits_none_of_the_old_ones_indicators() {
    let (mut store, _) = store_with(vec![running_snapshot("s1")]);
    for body in [
        json!({ "id": "x", "method": "setWidget", "widgetKey": "plan", "widgetLines": ["step 1"] }),
        json!({ "id": "w", "method": "setWorkingMessage", "message": "Reading files" }),
    ] {
        let mut body = body;
        body["type"] = json!("extension_ui_request");
        reduce(
            &mut store,
            host(json!({ "type": "ui.request", "request": body })),
        );
    }
    reduce(
        &mut store,
        host(json!({ "type": "host.queue", "items": [
            { "id": "q1", "mode": "followUp", "text": "later", "held": false }], "compacting": true })),
    );
    // Another session's snapshot (a new session, a resume, a fork): it settles, with nothing waiting.
    let other = host(json!({
        "type": "snapshot", "protocolVersion": 1,
        "cursor": { "sessionId": "s2", "epoch": "e2", "sequence": 0 }, "at": 0,
        "snapshot": { "sessionId": "s2", "streaming": false, "steering": [], "followUp": [], "receipts": [],
            "capabilities": [], "messages": [], "tools": [] }
    }));
    reduce(&mut store, other);
    assert!(store.status.widgets.values().next().is_none(), "widgets");
    assert_eq!(store.status.working_message, None, "working message");
    assert!(store.status.queue_view.is_empty(), "queue marker");
    assert!(!store.status.queue_view.compacting, "compacting");
    assert!(store.status.working.is_none(), "working row");
    assert!(
        store.session.phase.is_none(),
        "the child and job chips come from the phase"
    );
}

#[test]
fn the_working_row_ends_with_the_run_a_cancel_stopped() {
    let (mut store, _) = store_with(vec![running_snapshot("s1")]);
    assert!(store.status.working.is_some());
    reduce(&mut store, Action::Interrupt);
    // The host answers the abort by settling the session.
    reduce(
        &mut store,
        event(
            1,
            json!({ "type": "run.settled", "runId": "r1", "aborted": true }),
        ),
    );
    assert!(!store.session.streaming);
    assert!(store.status.working.is_none());
}

fn open_dialog(store: &mut Store, id: &str, method: &str) {
    let mut body =
        json!({ "type": "extension_ui_request", "id": id, "method": method, "title": "Sure?" });
    if method == "confirm" {
        body["message"] = json!("Delete it?");
    }
    reduce(
        store,
        host(json!({ "type": "ui.request", "request": body })),
    );
}

fn dialogs(store: &Store) -> usize {
    store
        .overlay
        .stack()
        .iter()
        .filter(|entry| {
            matches!(
                entry.kind,
                crate::store::overlay::OverlayKind::UiDialog { .. }
            )
        })
        .count()
}

#[test]
fn a_dialog_the_host_awaits_closes_with_its_session_and_connection() {
    let (mut store, _) = store_with(vec![running_snapshot("s1")]);
    open_dialog(&mut store, "d1", "confirm");
    reduce(
        &mut store,
        Action::Overlay(OverlayAction::Open(OverlayKind::ModelPicker)),
    );
    assert_eq!(dialogs(&store), 1);
    // Another session's snapshot: nobody awaits the old session's answer; the picker the user opened stays.
    reduce(
        &mut store,
        host(json!({
            "type": "snapshot", "protocolVersion": 1,
            "cursor": { "sessionId": "s2", "epoch": "e2", "sequence": 0 }, "at": 0,
            "snapshot": { "sessionId": "s2", "streaming": false, "steering": [], "followUp": [], "receipts": [],
                "capabilities": [], "messages": [], "tools": [] }
        })),
    );
    assert_eq!(dialogs(&store), 0, "dialog after a session switch");
    assert!(
        store
            .overlay
            .stack()
            .iter()
            .any(|entry| entry.kind == OverlayKind::ModelPicker),
        "a picker the user opened stays"
    );
    open_dialog(&mut store, "d2", "confirm");
    assert_eq!(dialogs(&store), 1);
    reduce(
        &mut store,
        Action::Disconnected {
            reason: "closed".to_string(),
        },
    );
    assert_eq!(dialogs(&store), 0, "dialog after a disconnect");
}

#[test]
fn a_completion_the_host_owes_dies_with_its_session_and_connection() {
    for ending in ["switch", "disconnect"] {
        let mut store = Store::new();
        reduce(&mut store, running_snapshot("s1"));
        let id = completing(&mut store, "!git s");
        match ending {
            "switch" => {
                reduce(&mut store, running_snapshot("s2"));
            }
            _ => {
                reduce(
                    &mut store,
                    Action::Disconnected {
                        reason: "gone".into(),
                    },
                );
            }
        }
        reduce(
            &mut store,
            host(
                json!({ "type": "editor.completions", "id": id, "prefix": "s",
                "items": [{ "label": "status", "insert": "status" }, { "label": "stash", "insert": "stash" }] }),
            ),
        );
        assert!(
            store.extension.list.is_none(),
            "a late answer opened a list after {ending}"
        );
    }
}

#[test]
fn the_hosts_open_completion_list_closes_with_its_session() {
    let mut store = Store::new();
    reduce(&mut store, running_snapshot("s1"));
    let id = completing(&mut store, "!git s");
    reduce(
        &mut store,
        host(
            json!({ "type": "editor.completions", "id": id, "prefix": "s",
            "items": [{ "label": "status", "insert": "status" }, { "label": "stash", "insert": "stash" }] }),
        ),
    );
    assert!(store.extension.list.is_some());
    reduce(&mut store, running_snapshot("s2"));
    assert!(store.extension.list.is_none());
}

/// Cells laid out under the old terminal colours are laid out again when the terminal answers with others.
#[test]
fn moved_terminal_colours_invalidate_the_laid_out_cells() {
    use crate::theme::{Rgb, TerminalColors};
    let dark = TerminalColors {
        foreground: Some(Rgb(255, 255, 255)),
        background: Some(Rgb(0, 0, 0)),
        ..TerminalColors::default()
    };
    let mut store = Store::new();
    let before = store.transcript.layout_epoch;
    reduce(&mut store, Action::TerminalColors(dark));
    assert_eq!(store.transcript.layout_epoch, before + 1);
    reduce(&mut store, Action::TerminalColors(dark));
    assert_eq!(
        store.transcript.layout_epoch,
        before + 1,
        "same colours: nothing to lay out again"
    );
}

#[test]
fn the_settings_start_ends_when_its_list_closes() {
    let mut store = Store::new();
    store.app.exit_when_closed = true;
    reduce(
        &mut store,
        Action::Overlay(OverlayAction::Open(OverlayKind::SettingsPicker)),
    );
    reduce(
        &mut store,
        Action::Overlay(OverlayAction::Open(OverlayKind::ThemePicker)),
    );
    reduce(&mut store, Action::Overlay(OverlayAction::CloseTop));
    assert!(!store.app.quit, "the theme picker closing leaves the list");
    reduce(&mut store, Action::Overlay(OverlayAction::CloseTop));
    assert!(store.app.quit);
}

#[test]
fn live_rendering_settles_only_the_aborted_assistant_including_segments() {
    let (mut store, _) = store_with(vec![
        snapshot(json!([]), json!([])),
        event(1, json!({"type":"run.started","runId":"r"})),
        event(
            2,
            json!({"type":"message.started","message":{"id":"shell","role":"bashExecution","complete":false,"status":"streaming","text":"running"}}),
        ),
        event(
            3,
            json!({"type":"message.started","message":{"id":"m","role":"assistant","complete":false,"status":"streaming","text":"Checking","content":[
        {"id":"c","type":"toolCall","toolCallId":"t","name":"read","arguments":{}},
        {"id":"b","type":"thinking","text":"Checking"}]}}),
        ),
        event(4, json!({"type":"run.settled","runId":"r","aborted":true})),
        event(5, json!({"type":"run.started","runId":"next"})),
    ]);
    for id in ["m", "m#after:t"] {
        let msg = store
            .transcript
            .get(&CellId::Message(id.into()))
            .unwrap()
            .message()
            .unwrap();
        assert!(msg.complete);
        assert_eq!(msg.status, Some(crate::protocol::MessageStatus::Aborted));
        assert_eq!(msg.stop_reason.as_deref(), Some("aborted"));
    }
    assert!(
        !store
            .transcript
            .get(&CellId::Message("shell".into()))
            .unwrap()
            .message()
            .unwrap()
            .complete
    );
    reduce(
        &mut store,
        event(6, json!({"type":"run.settled","runId":"r","aborted":true})),
    );
    assert_eq!(store.session.run_id.as_deref(), Some("next"));
    reduce(
        &mut store,
        event(
            7,
            json!({"type":"message.completed","message":{"id":"m","role":"assistant","complete":true,"status":"completed","text":"late"}}),
        ),
    );
    let msg = store
        .transcript
        .get(&CellId::Message("m".into()))
        .unwrap()
        .message()
        .unwrap();
    assert_eq!(msg.status, Some(crate::protocol::MessageStatus::Aborted));
    assert_eq!(msg.text, "late");
}

#[test]
fn live_rendering_preserves_toggles_by_block_and_keeps_cancelled_history_still() {
    let partial = json!({"id":"m","role":"assistant","complete":false,"status":"streaming","text":"Checking","content":[
        {"id":"first","type":"thinking","text":""},
        {"id":"answer","type":"text","text":"Text"},
        {"id":"second","type":"thinking","text":"Checking"}]});
    let (mut store, _) = store_with(vec![
        snapshot(json!([]), json!([])),
        event(1, json!({"type":"run.started","runId":"r"})),
        event(2, json!({"type":"message.started","message":partial})),
    ]);
    let id = CellId::Message("m".into());
    reduce(
        &mut store,
        Action::Transcript(super::transcript::TranscriptAction::ToggleThinkingRun {
            id: id.clone(),
            run: 0,
        }),
    );
    assert_eq!(store.transcript.thinking_run_explicit(&id, 0), Some(true));
    let mut blocks = partial["content"].clone();
    blocks[0]["text"] = json!("Earlier");
    reduce(
        &mut store,
        event(
            3,
            json!({"type":"message.delta","messageId":"m","text":"Earlier Text Checking","delta":"","content":blocks}),
        ),
    );
    assert_eq!(store.transcript.thinking_run_explicit(&id, 0), None);
    assert_eq!(store.transcript.thinking_run_explicit(&id, 1), Some(true));
    reduce(
        &mut store,
        event(4, json!({"type":"run.settled","runId":"r","aborted":true})),
    );
    reduce(&mut store, snapshot(json!([partial]), json!([])));
    let restored = store.transcript.get(&id).unwrap().message().unwrap();
    assert!(restored.complete);
    assert_eq!(
        restored.status,
        Some(crate::protocol::MessageStatus::Aborted)
    );
}
