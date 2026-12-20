use std::time::Duration;

use ratatui::crossterm::event::{KeyCode, KeyModifiers};
use serde_json::json;

use super::testing::Rig;
use crate::protocol::UiAnswer;
use crate::store::{Action, Effect, OverlayAction};
use crate::text::str_width;

fn select(rig: &mut Rig, id: &str, options: &[&str]) {
    rig.request(
        json!({ "id": id, "method": "select", "title": "Pick a thing", "options": options }),
    );
    rig.draw();
}

#[test]
fn a_select_lists_numbered_answers_and_answers_one_verbatim() {
    for (width, height) in [(100, 30), (60, 24), (34, 16)] {
        let mut rig = Rig::new(width, height);
        select(&mut rig, "s1", &["Alpha", "日本語の答え", "Gamma"]);
        let screen = rig.screen();
        assert!(screen.contains("Pick a thing"), "{screen}");
        assert!(screen.contains("1. Alpha"), "{screen}");
        assert!(screen.contains("3. Gamma"), "{screen}");
        for y in 0..height {
            assert!(str_width(&rig.row(y)) <= usize::from(width));
        }
    }
    let mut rig = Rig::new(90, 30);
    select(&mut rig, "s1", &["Alpha", "Beta", "Gamma"]);
    rig.key(KeyCode::Char('3'));
    rig.key(KeyCode::Enter);
    let responses = rig.responses();
    assert_eq!(responses.len(), 1);
    assert_eq!(responses[0].id, "s1");
    assert_eq!(responses[0].answer, UiAnswer::Value("Gamma".to_string()));
    // One answer closes the layer: nothing is left to draw.
    assert!(rig.store.overlay.top().is_none());
}

#[test]
fn a_select_moves_with_arrows_vim_keys_and_the_wheel_and_escape_cancels() {
    let mut rig = Rig::new(90, 30);
    select(&mut rig, "s1", &["A", "B", "C"]);
    rig.key(KeyCode::Char('j'));
    rig.key(KeyCode::Down);
    rig.key(KeyCode::Down);
    rig.key(KeyCode::Char('k'));
    rig.key(KeyCode::Enter);
    assert_eq!(rig.responses()[0].answer, UiAnswer::Value("B".to_string()));

    let mut rig = Rig::new(90, 30);
    select(&mut rig, "s2", &["A", "B", "C"]);
    let (x, y) = rig.find("1. A").expect("row");
    rig.wheel(x, y, true);
    rig.wheel(x, y, true);
    rig.wheel(x, y, true);
    rig.key(KeyCode::Enter);
    assert_eq!(rig.responses()[0].answer, UiAnswer::Value("C".to_string()));

    let mut rig = Rig::new(90, 30);
    select(&mut rig, "s3", &["A", "B"]);
    rig.key(KeyCode::Esc);
    assert_eq!(rig.responses()[0].answer, UiAnswer::Cancelled(true));
}

#[test]
fn a_click_selects_and_a_click_on_the_selected_row_confirms_unless_the_first_answer_is_safe() {
    let mut rig = Rig::new(90, 30);
    select(&mut rig, "s1", &["Allow", "Deny"]);
    let (x, y) = rig.find("2. Deny").expect("row");
    rig.click(x, y);
    assert!(rig.responses().is_empty(), "a first click only selects");
    rig.draw();
    rig.click(x, y);
    assert_eq!(
        rig.responses()[0].answer,
        UiAnswer::Value("Deny".to_string())
    );

    let mut rig = Rig::new(90, 30);
    select(&mut rig, "s2", &["Not now", "Trust"]);
    let (x, y) = rig.find("2. Trust").expect("row");
    rig.click(x, y);
    rig.draw();
    rig.click(x, y);
    assert!(
        rig.responses().is_empty(),
        "a safe first answer never confirms by click"
    );
}

#[test]
fn a_permission_select_draws_its_ask_card_with_the_warning_border() {
    let mut rig = Rig::new(100, 30);
    rig.request(json!({
        "id": "p1", "method": "select", "title": "Allow bash?", "approval": true,
        "options": ["Allow once", "Deny", "Deny with a note"],
        "permission": { "toolName": "bash", "targets": ["rm -rf build"], "allowOnce": "Allow once", "rejectOnce": "Deny" },
        "ask": {
            "question": "Allow bash?",
            "meta": ["bash"],
            "body": { "text": "rm -rf build" },
            "notes": [{ "text": "why it asks: deletes files", "tone": "warning" }],
            "options": [
                { "label": "Allow once", "recommended": true },
                { "label": "Deny", "tone": "danger" },
                { "label": "Deny with a note" }
            ],
            "writeIn": { "label": "Deny with a note", "title": "Why deny?" }
        }
    }));
    rig.draw();
    let screen = rig.screen();
    assert!(screen.contains("▲ Permission"), "{screen}");
    assert!(screen.contains("Allow bash?"), "{screen}");
    assert!(screen.contains("1. Allow once ★"), "{screen}");
    assert!(screen.contains("3. Deny with a note ✎"), "{screen}");
    assert!(
        screen.contains("asks: deletes files · tab details"),
        "{screen}"
    );
    // The recommended answer starts selected; the write-in row opens its editor and answers its label.
    rig.key(KeyCode::Char('3'));
    rig.key(KeyCode::Enter);
    rig.type_text("too risky");
    rig.draw();
    assert!(
        rig.screen().contains("Why deny?: too risky"),
        "{}",
        rig.screen()
    );
    rig.key(KeyCode::Enter);
    assert_eq!(
        rig.responses()[0].answer,
        UiAnswer::Value("Deny with a note".to_string())
    );
}

#[test]
fn tab_opens_the_details_and_the_card_is_compact_until_then() {
    let mut rig = Rig::new(100, 30);
    rig.request(json!({
        "id": "p1", "method": "select", "title": "t", "options": ["Yes", "No"],
        "ask": {
            "question": "Run it?", "options": [{ "label": "Yes" }, { "label": "No" }],
            "notes": [{ "text": "network: reaches example.com", "tone": "muted" }]
        }
    }));
    rig.draw();
    assert!(
        rig.screen().contains("▸ network · tab details"),
        "{}",
        rig.screen()
    );
    rig.key(KeyCode::Tab);
    rig.draw();
    assert!(
        rig.screen().contains("▸ network: reaches example.com"),
        "{}",
        rig.screen()
    );
}

#[test]
fn a_confirm_lists_no_first_and_a_click_never_confirms() {
    let mut rig = Rig::new(90, 30);
    rig.request(json!({ "id": "c1", "method": "confirm", "title": "Running work", "message": "Stop 2 agents?" }));
    rig.draw();
    let screen = rig.screen();
    assert!(screen.contains("Running work"), "{screen}");
    assert!(screen.contains("Stop 2 agents?"), "{screen}");
    let no = rig.find("1. No").expect("No row");
    let yes = rig.find("2. Yes").expect("Yes row");
    assert!(no.1 < yes.1, "No comes first");
    rig.click(yes.0, yes.1);
    rig.draw();
    rig.click(yes.0, yes.1);
    assert!(
        rig.responses().is_empty(),
        "clicks only select in a confirmation"
    );
    rig.key(KeyCode::Enter);
    assert_eq!(rig.responses()[0].answer, UiAnswer::Confirmed(true));

    let mut rig = Rig::new(90, 30);
    rig.request(json!({ "id": "c2", "method": "confirm", "title": "Sure?", "message": "" }));
    rig.draw();
    rig.key(KeyCode::Enter);
    assert_eq!(rig.responses()[0].answer, UiAnswer::Confirmed(false));
    let mut rig = Rig::new(90, 30);
    rig.request(json!({ "id": "c3", "method": "confirm", "title": "Sure?", "message": "x" }));
    rig.draw();
    rig.key(KeyCode::Esc);
    assert_eq!(rig.responses()[0].answer, UiAnswer::Cancelled(true));
}

#[test]
fn a_confirm_timeout_counts_down_and_answers_no_when_it_ends() {
    let mut rig = Rig::new(90, 30);
    rig.request(json!({ "id": "c1", "method": "confirm", "title": "Sure?", "message": "x", "timeout": 20000 }));
    rig.draw();
    assert!(rig.screen().contains("auto: No in 20s"), "{}", rig.screen());
    // A key does not stop a confirmation's expiry.
    rig.key(KeyCode::Down);
    rig.draw();
    assert!(rig.screen().contains("auto: No in 20s"), "{}", rig.screen());
    let start = rig.store.now;
    let early = rig
        .view
        .layers
        .tick(start + Duration::from_secs(5), &rig.store);
    assert!(early.is_empty());
    let late = rig
        .view
        .layers
        .tick(start + Duration::from_secs(21), &rig.store);
    rig.apply(late);
    let responses = rig.responses();
    assert_eq!(responses.len(), 1);
    assert_eq!(responses[0].answer, UiAnswer::Confirmed(false));
    // The host's own dismissal that follows finds nothing to close.
    rig.host(json!({ "type": "ui.dismiss", "id": "c1" }));
    assert_eq!(rig.responses().len(), 1);
}

#[test]
fn a_select_timeout_shows_in_the_title_and_cancels() {
    let mut rig = Rig::new(90, 30);
    rig.request(json!({ "id": "s1", "method": "select", "title": "Pick", "options": ["A", "B"], "timeout": 9000 }));
    rig.draw();
    assert!(rig.screen().contains("Pick (9s)"), "{}", rig.screen());
    let start = rig.store.now;
    let actions = rig
        .view
        .layers
        .tick(start + Duration::from_secs(10), &rig.store);
    rig.apply(actions);
    assert_eq!(rig.responses()[0].answer, UiAnswer::Cancelled(true));
}

#[test]
fn a_secret_input_draws_stars_and_answers_the_typed_text() {
    let mut rig = Rig::new(80, 24);
    rig.request(json!({ "id": "k1", "method": "input", "title": "API key", "secret": true }));
    rig.draw();
    rig.type_text("sk-abc");
    rig.draw();
    let screen = rig.screen();
    assert!(screen.contains("******"), "{screen}");
    assert!(!screen.contains("sk-abc"), "{screen}");
    rig.key(KeyCode::Enter);
    assert_eq!(
        rig.responses()[0].answer,
        UiAnswer::Value("sk-abc".to_string())
    );
}

#[test]
fn an_input_types_wide_text_and_answers_its_value_with_a_placeholder() {
    for (width, height) in [(100, 30), (50, 20), (30, 14)] {
        let mut rig = Rig::new(width, height);
        rig.request(json!({ "id": "i1", "method": "input", "title": "Name it", "placeholder": "type here" }));
        rig.draw();
        let screen = rig.screen();
        assert!(screen.contains("Name it"), "{screen}");
        assert!(
            screen.contains("type here"),
            "placeholder should be shown when empty: {screen}"
        );
        rig.type_text("日本語 ok");
        rig.draw();
        assert!(rig.screen().contains("日本語 ok"), "{}", rig.screen());
        assert!(!rig.screen().contains("type here"), "{}", rig.screen());
        rig.key(KeyCode::Enter);
        assert_eq!(
            rig.responses()[0].answer,
            UiAnswer::Value("日本語 ok".to_string())
        );
    }
    let mut rig = Rig::new(80, 24);
    rig.request(json!({ "id": "i2", "method": "input", "title": "x" }));
    rig.draw();
    rig.type_text("abc");
    rig.key(KeyCode::Esc);
    assert_eq!(rig.responses()[0].answer, UiAnswer::Cancelled(true));
}

#[test]
fn an_input_click_places_the_cursor_and_a_paste_stays_on_one_line() {
    let mut rig = Rig::new(80, 24);
    rig.request(json!({ "id": "i1", "method": "input", "title": "x" }));
    rig.draw();
    rig.type_text("abcdef");
    rig.draw();
    let (x, y) = rig.find("> abcdef").expect("input row");
    // Click between `c` and `d` (the prompt takes two columns), then type.
    rig.click(x + 2 + 3, y);
    rig.type_text("-");
    rig.key(KeyCode::Enter);
    assert_eq!(
        rig.responses()[0].answer,
        UiAnswer::Value("abc-def".to_string())
    );
}

#[test]
fn an_editor_submits_with_enter_breaks_lines_and_keeps_its_prefill() {
    let mut rig = Rig::new(90, 30);
    rig.request(
        json!({ "id": "e1", "method": "editor", "title": "Edit message", "prefill": "first" }),
    );
    rig.draw();
    assert!(rig.screen().contains("first"), "{}", rig.screen());
    rig.key_mod(KeyCode::Enter, KeyModifiers::SHIFT);
    rig.type_text("second");
    rig.draw();
    let screen = rig.screen();
    assert!(
        screen.contains("first") && screen.contains("second"),
        "{screen}"
    );
    assert!(screen.contains("newline"), "{screen}");
    rig.key(KeyCode::Enter);
    assert_eq!(
        rig.responses()[0].answer,
        UiAnswer::Value("first\nsecond".to_string())
    );
}

#[test]
fn an_editor_hands_ctrl_g_to_the_external_editor_and_takes_its_result() {
    let mut rig = Rig::new(90, 30);
    rig.request(json!({ "id": "e1", "method": "editor", "title": "Edit", "prefill": "draft" }));
    rig.draw();
    rig.key_mod(KeyCode::Char('g'), KeyModifiers::CONTROL);
    assert!(rig.effects.iter().any(|effect| matches!(effect,
        Effect::OpenExternalEditor { text, .. } if text == "draft")));
    // The prompt editor's text stays untouched: the result belongs to the dialog.
    rig.apply(vec![Action::ExternalEditorDone(Ok(
        "rewritten\n".to_string()
    ))]);
    assert!(rig.store.editor.is_empty());
    rig.draw();
    assert!(rig.screen().contains("rewritten"), "{}", rig.screen());
    rig.key(KeyCode::Enter);
    assert_eq!(
        rig.responses()[0].answer,
        UiAnswer::Value("rewritten".to_string())
    );
    // A failure shows under the editor.
    let mut rig = Rig::new(90, 30);
    rig.request(json!({ "id": "e2", "method": "editor", "title": "Edit" }));
    rig.key_mod(KeyCode::Char('g'), KeyModifiers::CONTROL);
    rig.apply(vec![Action::ExternalEditorDone(Err(
        "no such editor".to_string()
    ))]);
    rig.draw();
    assert!(
        rig.screen()
            .contains("External editor failed: no such editor"),
        "{}",
        rig.screen()
    );
}

#[test]
fn closing_a_dialog_by_any_route_cancels_it_so_the_host_never_waits() {
    let mut rig = Rig::new(90, 30);
    select(&mut rig, "s1", &["A", "B"]);
    let id = rig.store.overlay.top().expect("open").id;
    rig.apply(vec![Action::Overlay(OverlayAction::Close(id))]);
    assert_eq!(rig.responses()[0].answer, UiAnswer::Cancelled(true));
}

#[test]
fn one_layer_per_request_id_and_the_host_dismissal_closes_it_without_a_response() {
    let mut rig = Rig::new(90, 30);
    select(&mut rig, "s1", &["A", "B"]);
    // The same id again replaces the request instead of stacking a second layer.
    select(&mut rig, "s1", &["A", "B", "C"]);
    assert_eq!(rig.view.layers.len(), 1);
    rig.request(json!({ "id": "c1", "method": "confirm", "title": "Second", "message": "m" }));
    rig.draw();
    assert_eq!(rig.view.layers.len(), 2);
    assert!(rig.screen().contains("Second"));
    rig.host(json!({ "type": "ui.dismiss", "id": "c1" }));
    rig.draw();
    assert_eq!(rig.view.layers.len(), 1);
    assert!(rig.responses().is_empty());
    assert!(rig.screen().contains("Pick a thing"));
}

#[test]
fn a_dialog_that_arrives_twice_is_drawn_once_and_answered_once() {
    // The same prompt as `ui.request` and as `session.awaiting`: one layer, one `ui.response`.
    let mut rig = Rig::new(90, 30);
    rig.request(json!({ "id": "u1", "method": "select", "title": "Allow?", "options": ["Allow", "Deny"], "approval": true }));
    rig.host(json!({ "type": "event", "protocolVersion": 1,
        "cursor": { "sessionId": "s", "epoch": "e", "sequence": 1 }, "at": 0,
        "event": { "type": "session.awaiting", "awaiting": { "kind": "approval", "id": "d1", "options": ["Allow", "Deny"] } } }));
    rig.draw();
    assert_eq!(rig.view.layers.len(), 1);
    rig.key(KeyCode::Enter);
    assert_eq!(rig.responses().len(), 1);
    assert!(
        !rig.effects.iter().any(|effect| matches!(
            effect,
            Effect::Send(crate::protocol::ClientFrame::App { .. })
        )),
        "no answer command goes out for the awaiting copy"
    );
}

#[test]
fn a_dialog_that_opens_mid_run_keeps_what_is_typed_as_a_message() {
    let mut rig = Rig::new(90, 30);
    rig.store.session.session_id = "s1".to_string();
    rig.store.session.streaming = true;
    rig.store.editor.set_text("my draft");
    select(&mut rig, "s1", &["Allow", "Deny"]);
    assert!(
        rig.screen()
            .contains("Type to message the agent; Enter sends it and does not select."),
        "{}",
        rig.screen()
    );
    // j, k and digits are text now, not moves.
    rig.type_text("j2 ok");
    rig.draw();
    assert!(rig.screen().contains("Message: j2 ok"), "{}", rig.screen());
    rig.key(KeyCode::Backspace);
    rig.key(KeyCode::Char('!'));
    rig.key(KeyCode::Enter);
    // The message goes out as a submit (the host steers it into the run), the prompt draft comes back, and the dialog
    // is still open.
    assert!(rig.responses().is_empty());
    assert!(rig.store.overlay.top().is_some());
    assert_eq!(rig.store.editor.text(), "my draft");
    assert!(
        rig.effects.iter().any(|effect| matches!(effect,
        Effect::Send(crate::protocol::ClientFrame::Submit { text, .. }) if text == "j2 o!")),
        "{:?}",
        rig.effects
    );
    // Esc clears a typed message first and cancels only when none is typed.
    rig.type_text("abc");
    rig.key(KeyCode::Esc);
    assert!(rig.responses().is_empty());
    rig.key(KeyCode::Esc);
    assert_eq!(rig.responses()[0].answer, UiAnswer::Cancelled(true));
    // Enter with no message selects.
    let mut rig = Rig::new(90, 30);
    rig.store.session.streaming = true;
    select(&mut rig, "s2", &["Allow", "Deny"]);
    rig.key(KeyCode::Enter);
    assert_eq!(
        rig.responses()[0].answer,
        UiAnswer::Value("Allow".to_string())
    );
}

fn approval_ask(rig: &mut Rig, extra: serde_json::Value) {
    let mut request = json!({ "id": "p1", "method": "ask", "approval": true, "questions": [{
        "id": "perm", "type": "approval", "question": "Allow bash?", "meta": ["bash"],
        "notes": [{ "text": "why it asks: deletes files", "tone": "warning" }],
        "options": [
            { "id": "allow_once", "label": "Allow once", "role": "allow_once", "recommended": true },
            { "id": "deny", "label": "Deny", "role": "deny", "tone": "danger" },
            { "id": "deny_note", "label": "Deny with a note", "role": "deny_note" }
        ],
        "writeIn": { "label": "Deny with a note", "title": "Why deny?" },
        "approval": { "toolName": "bash", "targets": ["rm -rf build"] } }] });
    if let (Some(request), Some(extra)) = (request.as_object_mut(), extra.as_object()) {
        for (key, value) in extra {
            request.insert(key.clone(), value.clone());
        }
    }
    rig.request(request);
    rig.draw();
}

fn replies_of(rig: &Rig) -> Vec<crate::protocol::Reply> {
    match rig
        .responses()
        .first()
        .map(|response| response.answer.clone())
    {
        Some(UiAnswer::Replies(replies)) => replies,
        other => panic!("expected replies, got {other:?}"),
    }
}

#[test]
fn a_lone_approval_ask_is_the_selector_card_and_answers_by_option_id() {
    use crate::protocol::Reply;
    for (width, height) in [(100, 30), (60, 26), (34, 24)] {
        let mut rig = Rig::new(width, height);
        approval_ask(&mut rig, json!({}));
        let screen = rig.screen();
        assert!(screen.contains("▲ Permission"), "{screen}");
        assert!(screen.contains("Allow bash?"), "{screen}");
        assert!(screen.contains("1. Allow once"), "{screen}");
        // The selector's card, not the tabbed dialog: no question counter.
        assert!(!screen.contains("Question 1 of 1"), "{screen}");
        for y in 0..height {
            assert!(str_width(&rig.row(y)) <= usize::from(width));
        }
    }
    let mut rig = Rig::new(100, 30);
    approval_ask(&mut rig, json!({}));
    assert!(rig.screen().contains("pick"), "{}", rig.screen());
    rig.key(KeyCode::Char('2'));
    rig.key(KeyCode::Enter);
    assert_eq!(
        replies_of(&rig),
        vec![Reply::Answer {
            id: "perm".to_string(),
            picks: vec!["deny".to_string()],
            text: None,
            auto: None
        }]
    );
    // Deny with a note: the note rides beside the deny_note pick.
    let mut rig = Rig::new(100, 30);
    approval_ask(&mut rig, json!({}));
    rig.key(KeyCode::Char('3'));
    rig.draw();
    assert!(rig.screen().contains("write"), "{}", rig.screen());
    rig.key(KeyCode::Enter);
    rig.type_text(" 日本語 risky ");
    rig.draw();
    assert!(
        rig.screen().contains("Why deny?:  日本語 risky"),
        "{}",
        rig.screen()
    );
    rig.key(KeyCode::Enter);
    assert_eq!(
        replies_of(&rig),
        vec![Reply::Answer {
            id: "perm".to_string(),
            picks: vec!["deny_note".to_string()],
            text: Some("日本語 risky".to_string()),
            auto: None
        }]
    );
    // No note typed: the pick alone (a plain deny).
    let mut rig = Rig::new(100, 30);
    approval_ask(&mut rig, json!({}));
    rig.key(KeyCode::Char('3'));
    rig.key(KeyCode::Enter);
    rig.key(KeyCode::Enter);
    assert_eq!(
        replies_of(&rig),
        vec![Reply::Answer {
            id: "perm".to_string(),
            picks: vec!["deny_note".to_string()],
            text: None,
            auto: None
        }]
    );
    // Esc cancels (the host declines every question).
    let mut rig = Rig::new(100, 30);
    approval_ask(&mut rig, json!({}));
    rig.key(KeyCode::Esc);
    assert_eq!(rig.responses()[0].answer, UiAnswer::Cancelled(true));
}

#[test]
fn a_timed_approval_counts_down_and_times_out_its_question() {
    use crate::protocol::{CancelReason, Reply};
    let mut rig = Rig::new(100, 30);
    approval_ask(&mut rig, json!({ "timeout": 30000 }));
    assert!(rig.screen().contains("30s left"), "{}", rig.screen());
    let start = rig.store.now;
    let late = rig
        .view
        .layers
        .tick(start + Duration::from_secs(31), &rig.store);
    rig.apply(late);
    assert_eq!(
        replies_of(&rig),
        vec![Reply::Cancelled {
            id: "perm".to_string(),
            cancelled: CancelReason::Timeout
        }]
    );
}

#[test]
fn an_approval_whose_rows_differ_from_its_card_is_a_plain_list_under_its_plain_title() {
    use crate::protocol::Reply;
    let mut rig = Rig::new(100, 30);
    rig.request(json!({ "id": "p1", "method": "ask", "approval": true, "questions": [{
        "id": "perm", "type": "approval", "question": "Allow bash?",
        "notes": [{ "text": "deletes files", "tone": "warning" }],
        "options": [{ "id": "allow_once", "label": "Allow once" }, { "id": "deny", "label": "Deny" }],
        "writeIn": { "label": "Deny with a note", "title": "Why?" },
        "approval": { "targets": ["rm -rf build\n▸ forged"] } }] }));
    rig.draw();
    let screen = rig.screen();
    assert!(screen.contains("rm -rf build⏎▸ forged"), "{screen}");
    assert!(screen.contains("▸ deletes files"), "{screen}");
    assert!(screen.contains("1. Allow once"), "{screen}");
    rig.key(KeyCode::Enter);
    assert_eq!(
        replies_of(&rig),
        vec![Reply::Answer {
            id: "perm".to_string(),
            picks: vec!["allow_once".to_string()],
            text: None,
            auto: None
        }]
    );
}

#[test]
fn while_a_message_is_typed_a_click_answers_nothing() {
    let mut rig = Rig::new(90, 30);
    rig.store.session.streaming = true;
    select(&mut rig, "s1", &["Allow", "Deny"]);
    let (x, y) = rig.find("2. Deny").expect("row");
    rig.type_text("wait");
    rig.click(x, y);
    rig.draw();
    rig.click(x, y);
    rig.draw();
    assert!(rig.responses().is_empty(), "{}", rig.screen());
    // The cursor did not move: with the message cleared, Enter answers the first row.
    rig.key(KeyCode::Esc);
    rig.key(KeyCode::Enter);
    assert_eq!(
        rig.responses()[0].answer,
        UiAnswer::Value("Allow".to_string())
    );
    // A paste mid-run joins the message as one line (`typedText`); one holding a control character is no text.
    let mut rig = Rig::new(90, 30);
    rig.store.session.streaming = true;
    select(&mut rig, "s2", &["Allow", "Deny"]);
    rig.paste("two \r\n  lines");
    rig.paste("bad\u{7}");
    rig.draw();
    assert!(
        rig.screen().contains("Message: two lines"),
        "{}",
        rig.screen()
    );
    assert!(rig.store.editor.is_empty(), "nothing leaks to the prompt");
    assert!(!rig.screen().contains("bad"), "{}", rig.screen());
}

#[test]
fn a_confirm_reads_like_the_ask_dialog_and_takes_no_vim_keys() {
    let mut rig = Rig::new(90, 30);
    rig.request(
        json!({ "id": "c1", "method": "confirm", "title": "Running work", "message": "Stop it?" }),
    );
    rig.draw();
    let screen = rig.screen();
    assert!(screen.contains("Question 1 of 1 · Choose one"), "{screen}");
    assert!(screen.contains("1-9 move"), "{screen}");
    // `j` is no move in a confirmation, and the No row stays the clickable target it was.
    rig.key(KeyCode::Char('j'));
    rig.draw();
    let (x, y) = rig.find("2. Yes").expect("Yes row");
    rig.click(x, y);
    rig.draw();
    assert!(rig.screen().contains("› 2. Yes"), "{}", rig.screen());
    rig.key(KeyCode::Char('k'));
    rig.key(KeyCode::Enter);
    assert_eq!(rig.responses()[0].answer, UiAnswer::Confirmed(true));
    let mut rig = Rig::new(90, 30);
    rig.request(json!({ "id": "c2", "method": "confirm", "title": "Sure?", "message": "x" }));
    rig.draw();
    rig.key(KeyCode::Char('j'));
    rig.key(KeyCode::Enter);
    assert_eq!(rig.responses()[0].answer, UiAnswer::Confirmed(false));
}

#[test]
fn a_select_without_options_reads_no_answers_and_enter_answers_nothing() {
    let mut rig = Rig::new(90, 30);
    select(&mut rig, "s1", &[]);
    assert!(rig.screen().contains("No answers"), "{}", rig.screen());
    rig.key(KeyCode::Enter);
    rig.key(KeyCode::Char('1'));
    assert!(rig.responses().is_empty());
    rig.key(KeyCode::Esc);
    assert_eq!(rig.responses()[0].answer, UiAnswer::Cancelled(true));
}

#[test]
fn every_dialog_draws_on_tiny_terminals_without_panicking() {
    let requests = [
        json!({ "id": "d", "method": "select", "title": "Pick one of these", "options": ["A", "B", "C", "D"], "timeout": 5000 }),
        json!({ "id": "d", "method": "select", "title": "Allow?", "options": ["Allow", "Deny"],
            "ask": { "question": "Allow?", "options": [{ "label": "Allow" }, { "label": "Deny" }],
                "notes": [{ "text": "why it asks: x", "tone": "warning" }] } }),
        json!({ "id": "d", "method": "confirm", "title": "Sure?", "message": "a\nb\nc", "timeout": 5000 }),
        json!({ "id": "d", "method": "input", "title": "Name", "timeout": 5000 }),
        json!({ "id": "d", "method": "editor", "title": "Edit", "prefill": "one\ntwo\nthree" }),
        json!({ "id": "d", "method": "ask", "questions": [{ "id": "q", "type": "choice", "question": "Q?",
            "options": [{ "id": "a", "label": "A" }, { "id": "b", "label": "B" }] }] }),
        json!({ "id": "d", "method": "ask", "questions": [{ "id": "p", "type": "approval", "question": "Allow bash?",
            "options": [{ "id": "allow_once", "label": "Allow once", "role": "allow_once" },
                        { "id": "deny_note", "label": "Deny with a note", "role": "deny_note" }],
            "writeIn": { "label": "Deny with a note", "title": "Why?" } }], "approval": true }),
        json!({ "id": "d", "method": "trust", "title": "Trust?", "subject": "/x", "body": ["b"], "detail": "d",
            "rows": [{ "label": "Not now", "note": "n", "value": "not-now" },
                     { "label": "Trust", "note": "t", "value": "folder" }], "armDelayMs": 0 }),
    ];
    for request in requests {
        for (width, height) in [
            (1, 1),
            (5, 2),
            (20, 3),
            (30, 4),
            (34, 5),
            (40, 6),
            (12, 9),
            (60, 7),
        ] {
            let mut rig = Rig::new(width, height);
            rig.request(request.clone());
            rig.draw();
            rig.store.session.streaming = true;
            rig.type_text("x");
            rig.draw();
            for y in 0..height {
                assert!(str_width(&rig.row(y)) <= usize::from(width));
            }
        }
    }
}

#[test]
fn a_text_area_scrolls_to_keep_the_cursor_and_wraps_wide_text() {
    use super::TextArea;
    use crate::store::Store;
    use crate::theme::Theme;
    use crate::ui::component::Ctx;
    let store = Store::new();
    let theme = Theme::default();
    let ctx = Ctx::new(&store, &theme, std::time::Instant::now(), 0.0);
    let mut area = TextArea::new("");
    for line in 0..20 {
        area.handle_paste(&format!("line {line}\n"));
    }
    let (rows, (row, _)) = area.lines(&ctx, 20, 5);
    assert_eq!(rows.len(), 5);
    assert_eq!(row, 4, "the cursor stays on the last visible row");
    let wide = TextArea::new("日本語日本語日本語日本語");
    let (rows, _) = wide.lines(&ctx, 9, 8);
    assert!(rows.len() >= 3);
    for line in rows {
        let width: usize = line.spans.iter().map(|span| str_width(&span.content)).sum();
        assert!(width <= 9);
    }
}
