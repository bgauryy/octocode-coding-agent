//! Drive real host frames, key routing, the reducer and both root layouts together.

use super::*;
use crate::store::{EditorAction, SubmitKind};
use ratatui::crossterm::event::KeyEventKind;
use serde_json::Value;

const SECOND: &str = "Review status --json for path leaks in public CI logs. Suggest redactions without editing files.";

fn host(value: Value) -> Action {
    Action::Host(decode_host_line(&value.to_string()).unwrap())
}

fn event(sequence: usize, body: Value) -> Action {
    host(json!({
        "type": "event", "protocolVersion": 1, "at": 0, "event": body,
        "cursor": {"sessionId":"s","epoch":"e","sequence":sequence}
    }))
}

fn connected() -> Store {
    let mut store = Store::new();
    reduce(
        &mut store,
        host(json!({"type":"host.meta","protocol":2,"sessionId":"s",
        "cwd":"","version":"test","nextSteps":true})),
    );
    reduce(
        &mut store,
        host(json!({"type":"snapshot","protocolVersion":1,"at":0,
        "cursor":{"sessionId":"s","epoch":"e","sequence":0},
        "snapshot":{"sessionId":"s","streaming":false,"messages":[],"tools":[],
            "steering":[],"followUp":[],"receipts":[],"capabilities":["prompt"]}})),
    );
    store
}

fn choices() -> Value {
    json!({"type":"host.nextSteps","sessionId":"s","runId":"r","messageId":"m","submitId":"tui-1",
    "steps":[
        {"label":"Show a parser","prompt":"Show a Python parser.","reason":"You can read failures in CI."},
        {"label":"Check privacy","prompt":SECOND,"reason":"Paths may reveal project structure in public CI logs."},
        {"label":"Draft release notes","prompt":"Draft a release note.","reason":"Users need a compatibility note."}
    ]})
}

fn started() -> Store {
    let mut store = connected();
    store.editor.set_text("Add JSON output");
    let sent = reduce(&mut store, Action::Submit(SubmitKind::Default));
    assert!(
        matches!(&sent[..], [Effect::Send(ClientFrame::Submit { next_steps: true, id, .. })] if id == "tui-1")
    );
    reduce(
        &mut store,
        event(1, json!({"type":"run.started","runId":"r"})),
    );
    reduce(
        &mut store,
        event(
            2,
            json!({"type":"message.completed","message":{
        "id":"m","role":"assistant","complete":true,"status":"completed","stopReason":"stop",
        "text":"Checks passed."}}),
        ),
    );
    store
}

fn settle(store: &mut Store) {
    reduce(
        store,
        event(
            3,
            json!({"type":"run.settled","runId":"r","aborted":false,
        "outcome":{"status":"completed"}}),
        ),
    );
}

fn shown(width: u16, height: u16, inline: bool) -> Harness {
    let mut store = started();
    settle(&mut store);
    reduce(&mut store, host(choices()));
    let mut h = Harness::new(store, width, height);
    if inline {
        h.view.inline = Some(inline::InlineView::default());
        h.store.app.inline = true;
    }
    h.draw();
    h
}

#[test]
fn preview_second_space_to_edit_then_fresh_enter_sends_exactly_once() {
    for inline in [false, true] {
        for (width, height) in [(120, 32), (48, 24)] {
            let mut h = shown(width, height, inline);
            let passive = h.screen();
            assert!(passive.contains("Show a parser"), "{passive}");
            assert!(passive.contains(if width == 48 {
                "+2"
            } else {
                "Draft release notes"
            }));
            assert!(!passive.contains("Why"));
            let editor_top = h.view.editor.area.y;
            h.key(KeyCode::Right);
            h.draw();
            assert!(h.screen().contains("1/3"));
            h.key(KeyCode::Right);
            let report = h.draw();
            let preview = h.screen();
            assert!(preview.contains("2/3  Check privacy"), "{preview}");
            assert!(preview.contains("Paths may reveal"));
            assert!(preview.contains("Space Use draft"));
            let joined = preview.split_whitespace().collect::<Vec<_>>().join(" ");
            assert!(joined.contains(SECOND), "{preview}");
            assert!(report.next_frame_in.is_none(), "{report:?}");
            assert_eq!(editor_top, h.view.editor.area.y);
            h.key(KeyCode::Enter);
            assert!(h.store.editor.is_empty());
            h.key(KeyCode::Char(' '));
            h.event(Event::Key(KeyEvent::new_with_kind(
                KeyCode::Char(' '),
                KeyModifiers::NONE,
                KeyEventKind::Repeat,
            )));
            h.draw();
            assert_eq!(h.store.editor.text(), SECOND);
            assert_eq!(h.store.editor.buffer.cursor(), SECOND.len());
            assert!(!h.screen().contains("Space Use draft"));
            assert!(h.effects.is_empty(), "{:?}", h.effects);
            h.key(KeyCode::Char('!'));
            h.key(KeyCode::Enter);
            assert!(
                matches!(h.effects.as_slice(), [Effect::Send(ClientFrame::Submit { text, .. })] if text == &format!("{SECOND}!"))
            );
            assert_eq!(h.store.transcript.len(), 1);
        }
    }
}

#[test]
fn undo_and_escape_retire_the_offer_and_ordinary_space_and_paste_stay_literal() {
    let mut h = shown(80, 24, false);
    h.key(KeyCode::Left);
    h.draw();
    assert!(h.screen().contains("3/3"));
    h.key(KeyCode::Char(' '));
    assert_eq!(h.store.editor.text(), "Draft a release note.");
    h.apply(vec![Action::Editor(EditorAction::Undo), host(choices())]);
    assert!(h.store.editor.is_empty());
    assert!(h.store.next_steps.is_none());

    for key in [KeyCode::Esc, KeyCode::Char(' '), KeyCode::Char('1')] {
        let mut h = shown(80, 24, false);
        h.key(key);
        assert!(h.store.next_steps.is_none());
        let expected = match key {
            KeyCode::Char(ch) => ch.to_string(),
            _ => String::new(),
        };
        assert_eq!(h.store.editor.text(), expected);
        assert!(h.effects.is_empty());
    }
    let mut h = shown(80, 24, false);
    h.key(KeyCode::Right);
    h.event(Event::Paste(" x".to_owned()));
    assert_eq!(h.store.editor.text(), " x");
    assert!(h.store.next_steps.is_none());
}

#[test]
fn stale_delivery_or_acceptance_cannot_restore_or_overwrite_drafts() {
    let mut h = shown(80, 24, false);
    h.key(KeyCode::Right);
    h.draw();
    let accept = layers::route_key(
        &mut h.view,
        &KeyEvent::new(KeyCode::Char(' '), KeyModifiers::NONE),
        &h.store,
        Instant::now(),
    );
    assert!(matches!(accept.as_slice(), [Action::NextStep { .. }]));
    for competing in [
        Action::Editor(EditorAction::Insert('x')),
        event(4, json!({"type":"run.started","runId":"new"})),
        event(
            4,
            json!({"type":"queue.changed","steering":["busy"],"followUp":[]}),
        ),
        event(4, json!({"type":"session.status","status":"retrying"})),
        host(
            json!({"type":"host.meta","sessionId":"other","cwd":"","version":"test","nextSteps":true}),
        ),
        host(json!({"type":"editor.suggestion","text":"!ls"})),
        host(
            json!({"type":"ui.request","request":{"method":"select","id":"p","title":"Approve?","options":["Yes","No"],"approval":true}}),
        ),
    ] {
        let mut store = h.store.clone();
        reduce(&mut store, competing);
        let before = store.editor.text().to_string();
        reduce(&mut store, accept[0].clone());
        reduce(&mut store, host(choices()));
        assert_eq!(store.editor.text(), before);
        assert!(store.next_steps.is_none());
    }
    let mut store = started();
    reduce(&mut store, Action::Editor(EditorAction::Insert('x')));
    reduce(&mut store, Action::Editor(EditorAction::Backspace));
    settle(&mut store);
    reduce(&mut store, host(choices()));
    assert!(store.next_steps.is_none());
}

#[test]
fn short_or_scrolled_preview_releases_input_and_unicode_wraps() {
    for inline in [false, true] {
        let mut h = shown(32, 6, inline);
        assert!(!h.screen().contains("Preview"));
        assert!(h.store.next_steps.is_none());
        h.key(KeyCode::Right);
        h.key(KeyCode::Char(' '));
        assert_eq!(h.store.editor.text(), " ");
    }
    let mut h = shown(80, 24, false);
    h.key(KeyCode::Left);
    h.view.transcript.scroll.scroll(-1);
    h.draw();
    assert!(!h.screen().contains("Space Use draft"));
    h.key(KeyCode::Char(' '));
    assert_eq!(h.store.editor.text(), " ");

    let mut store = started();
    settle(&mut store);
    let mut frame = choices();
    let prompt = "例題e\u{301}".repeat(25);
    frame["steps"][0]["prompt"] = json!(prompt);
    reduce(&mut store, host(frame));
    let mut h = Harness::new(store, 120, 32);
    h.draw();
    h.key(KeyCode::Right);
    h.draw();
    h.event(Event::Resize(48, 24));
    h.terminal.backend_mut().resize(48, 24);
    h.apply(vec![Action::Resize { cols: 48, rows: 24 }]);
    h.draw();
    assert_eq!(h.screen().matches("e\u{301}").count(), 25);
    h.key(KeyCode::Char(' '));
    assert_eq!(h.store.editor.text(), prompt);
}

#[test]
fn an_unpainted_selection_cannot_be_accepted() {
    let mut h = shown(80, 24, false);
    h.key(KeyCode::Right);
    h.draw();
    h.key(KeyCode::Right);
    h.key(KeyCode::Char(' '));
    assert!(h.store.editor.is_empty());
    h.draw();
    assert!(h.screen().contains("2/3"));
    h.event(Event::Resize(32, 6));
    h.terminal.backend_mut().resize(32, 6);
    h.apply(vec![Action::Resize { cols: 32, rows: 6 }]);
    h.draw();
    assert!(!h.screen().contains("Space Use draft"));
    h.key(KeyCode::Char(' '));
    assert_eq!(h.store.editor.text(), " ");
}

#[test]
fn trailing_phase_waits_for_idle_but_a_sequence_gap_drops_the_offer() {
    let mut store = started();
    settle(&mut store);
    reduce(
        &mut store,
        event(
            4,
            json!({"type":"session.phase","phase":{"state":"working"}}),
        ),
    );
    reduce(&mut store, host(choices()));
    let mut h = Harness::new(store, 80, 24);
    h.draw();
    assert!(!h.screen().contains("Show a parser"));
    h.apply(vec![event(
        5,
        json!({"type":"session.phase","phase":{"state":"idle"}}),
    )]);
    h.draw();
    assert!(h.screen().contains("Show a parser"));
    h.apply(vec![
        event(7, json!({"type":"session.phase","phase":{"state":"idle"}})),
        host(choices()),
    ]);
    assert!(h.store.session.resyncing);
    assert!(h.store.next_steps.is_none());
}

#[test]
fn history_and_remapped_space_keep_their_normal_actions() {
    let mut h = shown(80, 24, false);
    h.key(KeyCode::Right);
    h.draw();
    h.key(KeyCode::Up);
    assert_eq!(h.store.editor.text(), "Add JSON output");
    assert!(h.store.next_steps.is_none());

    let mut h = shown(80, 24, false);
    h.apply(vec![host(
        json!({"type":"host.meta","sessionId":"s","version":"test","cwd":"",
        "nextSteps":true, "keybindings":{"tui.editor.historyPrevious":["space"]}}),
    )]);
    h.draw();
    assert!(!h.screen().contains("Show a parser"));
    h.key(KeyCode::Char(' '));
    assert_eq!(h.store.editor.text(), "Add JSON output");
}

#[test]
fn non_opted_in_commands_and_replay_never_get_an_offer() {
    for (text, enabled, kind) in [
        ("hello", false, SubmitKind::Default),
        ("/help", true, SubmitKind::Default),
        ("!ls", true, SubmitKind::Default),
        ("hello", true, SubmitKind::FollowUp),
    ] {
        let mut store = connected();
        store.session.meta.next_steps = enabled;
        store.editor.set_text(text);
        let effects = reduce(&mut store, Action::Submit(kind));
        assert!(matches!(
            effects.as_slice(),
            [Effect::Send(ClientFrame::Submit {
                next_steps: false,
                ..
            })]
        ));
        reduce(&mut store, host(choices()));
        assert!(store.next_steps.is_none());
    }
    let mut store = started();
    settle(&mut store);
    let mut invalid = choices();
    invalid["steps"].as_array_mut().unwrap().pop();
    let error = decode_host_line(&invalid.to_string()).unwrap_err();
    assert!(reduce(&mut store, Action::DecodeFailed(error)).is_empty());
    assert!(!store.session.resyncing);
    assert!(store.next_steps.is_none());
    for field in ["sessionId", "runId", "messageId", "submitId"] {
        let mut store = started();
        settle(&mut store);
        let mut frame = choices();
        frame[field] = json!("wrong");
        reduce(&mut store, host(frame));
        assert!(crate::store::next_steps::offer(&store).is_none());
    }
    for outcome in ["aborted", "truncated", "failed"] {
        let mut store = started();
        reduce(
            &mut store,
            event(
                3,
                json!({"type":"run.settled","runId":"r","aborted":false,"outcome":{"status":outcome}}),
            ),
        );
        reduce(&mut store, host(choices()));
        assert!(store.next_steps.is_none());
    }
}

fn idle_after_answer() -> Store {
    let mut store = started();
    reduce(
        &mut store,
        host(json!({"type":"response","id":"tui-1","ok":true,"data":{"kind":"sent"}})),
    );
    settle(&mut store);
    reduce(
        &mut store,
        event(4, json!({"type":"session.phase","phase":{"state":"idle"}})),
    );
    store.transcript.settle_fades();
    store
}

#[test]
fn delayed_offer_wakes_the_idle_client_after_the_answer_enters_scrollback() {
    use crate::app::{Client, inline::Inline};
    use std::time::Duration;

    let mut client = Client::new(idle_after_answer(), Default::default(), None);
    client.view.inline = Some(inline::InlineView::default());
    let mut screen = Inline::new(80, 24);
    let now = client.store.now;
    let (bytes, _) = screen.draw(&mut client, None, true, true, now, 0.0);
    assert!(
        client
            .view
            .inline
            .as_ref()
            .unwrap()
            .is_committed(&CellId::Message("m".into()))
    );
    assert!(!String::from_utf8_lossy(&bytes).contains("Show a parser"));

    let later = now + Duration::from_secs(7);
    assert!(
        client
            .batch(vec![host(choices())], Vec::new(), later)
            .stream
    );
    let (bytes, _) = screen.draw(&mut client, None, true, true, later, 7000.0);
    let text = String::from_utf8_lossy(&bytes);
    assert!(text.contains("Show a parser"), "{text:?}");
    assert!(!text.contains("Checks passed."));

    let key = |code| Event::Key(KeyEvent::new(code, KeyModifiers::NONE));
    client.batch(
        Vec::new(),
        vec![key(KeyCode::Right), key(KeyCode::Right)],
        later,
    );
    let (bytes, _) = screen.draw(&mut client, None, true, true, later, 7000.0);
    let text = String::from_utf8_lossy(&bytes);
    assert!(text.contains("Check privacy"), "{text:?}");
    client.batch(Vec::new(), vec![key(KeyCode::Char(' '))], later);
    assert_eq!(client.store.editor.text(), SECOND);
    assert!(
        !client
            .effects
            .iter()
            .any(|effect| matches!(effect, Effect::Send(ClientFrame::Submit { .. })))
    );
}

#[test]
fn a_delayed_offer_cannot_follow_an_edit_or_replace_the_next_answers_offer() {
    for erase in [false, true] {
        let mut h = Harness::new(idle_after_answer(), 80, 24);
        h.draw();
        h.key(KeyCode::Char('x'));
        if erase {
            h.key(KeyCode::Backspace);
        }
        h.apply(vec![host(choices())]);
        h.draw();
        assert!(!h.screen().contains("Show a parser"));
        assert_eq!(h.store.editor.text(), if erase { "" } else { "x" });
        assert!(h.store.next_steps.is_none());
    }

    let mut h = Harness::new(idle_after_answer(), 80, 24);
    h.draw();
    h.key(KeyCode::Char('x'));
    h.key(KeyCode::Enter);
    let [
        Effect::Send(ClientFrame::Submit {
            id,
            next_steps: true,
            ..
        }),
    ] = h.effects.as_slice()
    else {
        panic!("expected a fresh submission, got {:?}", h.effects);
    };
    let mut fresh = choices();
    fresh["submitId"] = json!(id);
    fresh["runId"] = json!("r2");
    fresh["messageId"] = json!("m2");
    fresh["steps"][0]["label"] = json!("Check the second answer");
    h.apply(vec![
        event(5,json!({"type":"run.started","runId":"r2"})),
        event(6,json!({"type":"message.completed","message":{
            "id":"m2","role":"assistant","complete":true,"status":"completed","stopReason":"stop","text":"Fixed."}})),
        event(7,json!({"type":"run.settled","runId":"r2","aborted":false,"outcome":{"status":"completed"}})),
        host(choices()),
    ]);
    h.draw();
    assert!(!h.screen().contains("Show a parser"));
    h.apply(vec![host(fresh), host(choices())]);
    h.draw();
    assert!(h.screen().contains("Check the second answer"));
    assert!(!h.screen().contains("Show a parser"));
}

#[test]
fn waiting_for_a_request_slot_keeps_the_submission_but_retrying_drops_it() {
    for (kind, keep) in [("cooldown", true), ("attempt", false), ("offline", false)] {
        let mut store = started();
        reduce(
            &mut store,
            event(
                3,
                json!({"type":"session.status","status":"retrying","retry":{"kind":kind}}),
            ),
        );
        assert_eq!(store.next_steps.is_some(), keep);
        reduce(
            &mut store,
            event(4, json!({"type":"session.status","status":"idle"})),
        );
        reduce(
            &mut store,
            event(
                5,
                json!({"type":"run.settled","runId":"r","aborted":false,"outcome":{"status":"completed"}}),
            ),
        );
        reduce(&mut store, host(choices()));
        let mut h = Harness::new(store, 80, 24);
        h.draw();
        assert_eq!(h.screen().contains("Show a parser"), keep);
    }
}
