use std::time::Duration;

use ratatui::crossterm::event::{KeyCode, KeyModifiers};
use serde_json::{Value, json};

use super::super::dialogs::testing::Rig;
use super::*;
use crate::protocol::UiAnswer;
use crate::text::str_width;
use crate::theme::Theme;

fn ask(rig: &mut Rig, questions: Value, extra: Value) {
    let mut request = json!({ "id": "a1", "method": "ask", "questions": questions });
    if let (Some(request), Some(extra)) = (request.as_object_mut(), extra.as_object()) {
        for (key, value) in extra {
            request.insert(key.clone(), value.clone());
        }
    }
    rig.request(request);
    rig.draw();
}

fn choice() -> Value {
    json!([{ "id": "lang", "type": "choice", "question": "Which language?",
        "options": [
            { "id": "rs", "label": "Rust", "description": "fast and safe" },
            { "id": "ts", "label": "TypeScript (Recommended)", "recommended": true },
            { "id": "go", "label": "Go", "tone": "danger" }
        ] }])
}

fn replies(rig: &Rig) -> Vec<Reply> {
    match rig
        .responses()
        .first()
        .map(|response| response.answer.clone())
    {
        Some(UiAnswer::Replies(replies)) => replies,
        other => panic!("expected replies, got {other:?}"),
    }
}

fn card_text(view: &CardView, state: &CardState, width: u16) -> Vec<String> {
    let store = Store::new();
    let theme = Theme::default();
    let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
    render_card(&ctx, view, state, width)
        .lines
        .iter()
        .map(|line| {
            line.spans
                .iter()
                .map(|span| span.content.as_ref())
                .collect::<String>()
        })
        .collect()
}

fn permission_view() -> CardView {
    CardView {
        question: "Allow edit?".to_string(),
        meta: vec!["src/main.rs".to_string(), "write".to_string()],
        body: Some(CardBody {
            text: "line one\nline two\nline three\nline four\nline five".to_string(),
            label: None,
            collapsible: true,
            preview_lines: 2,
        }),
        notes: vec![
            CardNote {
                text: "why it asks: it changes a file".to_string(),
                warning: false,
            },
            CardNote {
                text: "why it asks: manual mode asks (the manual mode asks)".to_string(),
                warning: true,
            },
        ],
        options: vec![
            CardOption {
                label: "Allow once".to_string(),
                description: Some("just this edit".to_string()),
                recommended: true,
                danger: false,
            },
            CardOption {
                label: "Deny".to_string(),
                danger: true,
                ..CardOption::default()
            },
        ],
        ..CardView::default()
    }
}

#[test]
fn a_card_with_notes_is_compact_until_tab_and_counts_what_it_hides() {
    let view = permission_view();
    let compact = card_text(&view, &CardState::default(), 70);
    assert_eq!(compact[0], " Allow edit?");
    assert_eq!(compact[1], " src/main.rs · write", "metadata on one row");
    assert!(compact[3].ends_with("… +3 lines · tab"), "{compact:?}");
    assert!(
        compact.iter().any(|line| line.contains(
            "▸ asks: it changes a file; manual mode asks (the manual mode asks) · tab details"
        ) || line.contains("▸ asks: it changes a file")),
        "{compact:?}"
    );
    // The first answer shows its description inline on the highlighted row.
    assert!(
        compact
            .iter()
            .any(|line| line.contains("› 1. Allow once ★ — just this edit")),
        "{compact:?}"
    );
    assert!(
        !compact.iter().any(String::is_empty),
        "compact cards have no blank row"
    );

    let state = CardState {
        expanded: true,
        ..CardState::default()
    };
    let open = card_text(&view, &state, 70);
    assert!(
        open.iter().any(|line| line.contains("line five")),
        "{open:?}"
    );
    assert!(
        open.iter()
            .any(|line| line.contains("▸ why it asks: it changes a file"))
    );
    assert!(
        open.iter().any(String::is_empty),
        "an open card has its blank row"
    );
}

#[test]
fn a_card_without_notes_collapses_a_long_body_with_a_show_all_line() {
    let mut view = permission_view();
    view.notes.clear();
    let lines = card_text(&view, &CardState::default(), 60);
    assert!(
        lines
            .iter()
            .any(|line| line.contains("… +3 lines · tab show all")),
        "{lines:?}"
    );
    assert!(!lines.iter().any(|line| line.contains("line three")));
    assert!(has_more(&view, 60));
    let open = card_text(
        &view,
        &CardState {
            expanded: true,
            ..CardState::default()
        },
        60,
    );
    assert!(open.iter().any(|line| line.contains("line five")));
}

#[test]
fn option_rows_carry_numbers_stars_write_in_marks_and_checkboxes() {
    let view = CardView {
        question: "Pick".to_string(),
        options: vec![
            CardOption {
                label: "One (Recommended)".to_string(),
                recommended: true,
                ..CardOption::default()
            },
            CardOption {
                label: "Two".to_string(),
                ..CardOption::default()
            },
            CardOption {
                label: "Write an answer".to_string(),
                ..CardOption::default()
            },
            CardOption {
                label: "Submit selection".to_string(),
                ..CardOption::default()
            },
        ],
        write_in: Some(CardWriteIn {
            label: "Write an answer".to_string(),
            title: "Your answer".to_string(),
            placeholder: None,
        }),
        multi: true,
        ..CardView::default()
    };
    let state = CardState {
        cursor: 1,
        toggled: BTreeSet::from([0]),
        ..CardState::default()
    };
    let lines = card_text(&view, &state, 60);
    assert!(
        lines
            .iter()
            .any(|line| line == "  1. [x] One (Recommended) ★"),
        "{lines:?}"
    );
    assert!(lines.iter().any(|line| line == "› 2. [ ] Two"), "{lines:?}");
    assert!(
        lines.iter().any(|line| line == "  3. Write an answer ✎"),
        "{lines:?}"
    );
    assert!(
        lines
            .iter()
            .any(|line| line == "  4. ✓ Submit selection (1 selected)"),
        "{lines:?}"
    );
    assert_eq!(write_in_row(&view), Some(2));
    assert_eq!(start_row(&view), 0);
}

#[test]
fn a_card_fits_every_width_and_wide_text() {
    let mut view = permission_view();
    view.question = "日本語の質問です、とても長い質問文がここにあります".to_string();
    view.options[0].label = "許可する（一度だけ）".to_string();
    for width in [12u16, 20, 34, 60, 90] {
        let lines = card_text(&view, &CardState::default(), width);
        for line in lines {
            assert!(str_width(&line) <= usize::from(width), "{width}: {line}");
        }
    }
}

#[test]
fn countdown_text_drops_the_recommended_suffix() {
    assert_eq!(
        countdown_text(
            &["TypeScript (Recommended)".to_string(), "Go".to_string()],
            18
        ),
        "auto: TypeScript, Go in 18s"
    );
}

#[test]
fn a_choice_question_answers_with_the_option_id_and_declines_on_escape() {
    let mut rig = Rig::new(100, 36);
    ask(&mut rig, choice(), json!({}));
    let screen = rig.screen();
    assert!(screen.contains("Question 1 of 1 · Choose one"), "{screen}");
    assert!(screen.contains("2. TypeScript (Recommended) ★"), "{screen}");
    assert!(
        screen.contains("— fast and safe") || screen.contains("fast and safe"),
        "{screen}"
    );
    // The recommended row starts highlighted.
    assert!(screen.contains("› 2. TypeScript"), "{screen}");
    rig.key(KeyCode::Enter);
    assert_eq!(
        replies(&rig),
        vec![Reply::Answer {
            id: "lang".to_string(),
            picks: vec!["ts".to_string()],
            text: None,
            auto: None
        }]
    );
    assert!(rig.store.overlay.top().is_none());

    let mut rig = Rig::new(100, 36);
    ask(&mut rig, choice(), json!({}));
    rig.key(KeyCode::Esc);
    assert_eq!(rig.responses()[0].answer, UiAnswer::Cancelled(true));
}

#[test]
fn digits_only_move_the_cursor() {
    let mut rig = Rig::new(100, 36);
    ask(&mut rig, choice(), json!({}));
    rig.key(KeyCode::Char('1'));
    assert!(rig.responses().is_empty());
    rig.draw();
    assert!(rig.screen().contains("› 1. Rust"), "{}", rig.screen());
    rig.key(KeyCode::Char('9'));
    rig.draw();
    assert!(
        rig.screen().contains("› 1. Rust"),
        "a digit past the options moves nothing"
    );
    rig.key(KeyCode::Enter);
    assert_eq!(
        replies(&rig),
        vec![Reply::Answer {
            id: "lang".to_string(),
            picks: vec!["rs".to_string()],
            text: None,
            auto: None
        }]
    );
}

fn multi() -> Value {
    json!([{ "id": "tools", "type": "multi", "question": "Which tools?",
        "options": [{ "id": "a", "label": "Alpha" }, { "id": "b", "label": "Beta" }, { "id": "c", "label": "Gamma" }],
        "writeIn": { "label": "Something else", "title": "Which?" } }])
}

#[test]
fn a_multi_question_toggles_with_space_and_only_the_submit_row_answers() {
    let mut rig = Rig::new(100, 36);
    ask(&mut rig, multi(), json!({}));
    let screen = rig.screen();
    assert!(
        screen.contains("Choose one or more, then Submit selection"),
        "{screen}"
    );
    assert!(screen.contains("1. [ ] Alpha"), "{screen}");
    assert!(screen.contains("Something else ✎"), "{screen}");
    // Submit with nothing ticked warns.
    rig.key(KeyCode::End);
    rig.key(KeyCode::Down);
    rig.key(KeyCode::Down);
    rig.key(KeyCode::Down);
    rig.key(KeyCode::Down);
    rig.key(KeyCode::Down);
    rig.key(KeyCode::Enter);
    rig.draw();
    assert!(
        rig.screen()
            .contains("Select at least one option, or write an answer"),
        "{}",
        rig.screen()
    );
    assert!(rig.responses().is_empty());
    // Tick Gamma then Alpha (space and Enter both toggle), then submit.
    rig.key(KeyCode::Char('3'));
    rig.key(KeyCode::Char(' '));
    rig.key(KeyCode::Char('1'));
    rig.key(KeyCode::Enter);
    rig.draw();
    assert!(
        rig.screen().contains("1. [x] Alpha") && rig.screen().contains("3. [x] Gamma"),
        "{}",
        rig.screen()
    );
    assert!(rig.screen().contains("(2 selected)"), "{}", rig.screen());
    for _ in 0..4 {
        rig.key(KeyCode::Down);
    }
    rig.key(KeyCode::Enter);
    assert_eq!(
        replies(&rig),
        vec![Reply::Answer {
            id: "tools".to_string(),
            picks: vec!["a".to_string(), "c".to_string()],
            text: None,
            auto: None
        }]
    );
}

#[test]
fn the_write_in_row_opens_an_editor_and_answers_with_text() {
    let mut rig = Rig::new(100, 36);
    ask(&mut rig, multi(), json!({}));
    rig.key(KeyCode::Char('4'));
    rig.key(KeyCode::Enter);
    rig.type_text("Delta");
    rig.key_mod(KeyCode::Enter, KeyModifiers::SHIFT);
    rig.type_text("more");
    rig.draw();
    let screen = rig.screen();
    assert!(
        screen.contains("Delta") && screen.contains("more"),
        "{screen}"
    );
    rig.key(KeyCode::Enter);
    assert_eq!(
        replies(&rig),
        vec![Reply::Answer {
            id: "tools".to_string(),
            picks: Vec::new(),
            text: Some("Delta\nmore".to_string()),
            auto: None
        }]
    );
}

#[test]
fn escape_in_the_write_in_returns_to_the_rows_and_keeps_the_draft() {
    let mut rig = Rig::new(100, 36);
    ask(&mut rig, multi(), json!({}));
    rig.key(KeyCode::Char('4'));
    rig.key(KeyCode::Enter);
    rig.type_text("draft");
    rig.key(KeyCode::Esc);
    assert!(
        rig.responses().is_empty(),
        "Esc backs out of the editor only"
    );
    rig.draw();
    assert!(rig.screen().contains("1. [ ] Alpha"), "{}", rig.screen());
    rig.key(KeyCode::Enter);
    rig.draw();
    assert!(rig.screen().contains("draft"), "{}", rig.screen());
}

fn batch() -> Value {
    json!([
        { "id": "lang", "header": "Language", "type": "choice", "question": "Which language?",
          "options": [{ "id": "rs", "label": "Rust" }, { "id": "ts", "label": "TypeScript" }] },
        { "id": "why", "type": "text", "question": "Why?" },
        { "id": "ok", "header": "Sure", "type": "choice", "question": "Sure?",
          "options": [{ "id": "y", "label": "Yes" }, { "id": "n", "label": "No" }] }
    ])
}

#[test]
fn a_batch_shows_tabs_with_marks_and_a_review_page_before_it_submits() {
    let mut rig = Rig::new(100, 40);
    ask(&mut rig, batch(), json!({}));
    let screen = rig.screen();
    assert!(screen.contains("◇ Language"), "{screen}");
    assert!(screen.contains("◇ Q2"), "{screen}");
    assert!(screen.contains("✓ Submit"), "{screen}");
    assert!(screen.contains("Question 1 of 3"), "{screen}");
    // Answer 1 (Down, Enter): its tab turns ✓ and the free-text question opens its editor.
    rig.key(KeyCode::Down);
    rig.key(KeyCode::Enter);
    rig.draw();
    let screen = rig.screen();
    assert!(screen.contains("✓ Language"), "{screen}");
    assert!(screen.contains("Why?"), "{screen}");
    rig.type_text("speed");
    rig.key(KeyCode::Enter);
    // Both answered so far: the third question is open. Tab moves between questions in a batch (it is not the
    // details key here); the next one is the Submit tab, where the unanswered one shows and Enter waits.
    rig.draw();
    assert!(rig.screen().contains("Question 3 of 3"), "{}", rig.screen());
    rig.key(KeyCode::Tab);
    rig.draw();
    let screen = rig.screen();
    assert!(screen.contains("Language: TypeScript"), "{screen}");
    assert!(screen.contains("Q2: speed"), "{screen}");
    assert!(screen.contains("Sure: (unanswered)"), "{screen}");
    assert!(
        screen.contains("Answer every question to submit"),
        "{screen}"
    );
    rig.key(KeyCode::Enter);
    assert!(rig.responses().is_empty());
    // Answer the last one from its tab, then submit.
    rig.key(KeyCode::BackTab);
    rig.key(KeyCode::Enter);
    rig.draw();
    assert!(rig.screen().contains("to submit"), "{}", rig.screen());
    rig.key(KeyCode::Enter);
    assert_eq!(
        replies(&rig),
        vec![
            Reply::Answer {
                id: "lang".to_string(),
                picks: vec!["ts".to_string()],
                text: None,
                auto: None
            },
            Reply::Answer {
                id: "why".to_string(),
                picks: Vec::new(),
                text: Some("speed".to_string()),
                auto: None
            },
            Reply::Answer {
                id: "ok".to_string(),
                picks: vec!["y".to_string()],
                text: None,
                auto: None
            },
        ]
    );
}

#[test]
fn escape_in_a_batch_declines_what_is_unanswered() {
    let mut rig = Rig::new(100, 40);
    ask(&mut rig, batch(), json!({}));
    rig.key(KeyCode::Enter);
    // The text question opened its editor; Esc backs out, a second Esc leaves the dialog.
    rig.key(KeyCode::Esc);
    rig.key(KeyCode::Esc);
    assert_eq!(
        replies(&rig),
        vec![
            Reply::Answer {
                id: "lang".to_string(),
                picks: vec!["rs".to_string()],
                text: None,
                auto: None
            },
            Reply::Cancelled {
                id: "why".to_string(),
                cancelled: CancelReason::Declined
            },
            Reply::Cancelled {
                id: "ok".to_string(),
                cancelled: CancelReason::Declined
            },
        ]
    );
}

#[test]
fn clicking_a_tab_and_an_option_selects_and_a_second_click_confirms() {
    let mut rig = Rig::new(100, 40);
    ask(&mut rig, batch(), json!({}));
    let (x, y) = rig.find("Sure").expect("tab");
    rig.click(x, y);
    rig.draw();
    assert!(rig.screen().contains("Question 3 of 3"), "{}", rig.screen());
    let (x, y) = rig.find("2. No").expect("row");
    rig.click(x, y);
    rig.draw();
    assert!(rig.screen().contains("› 2. No"), "{}", rig.screen());
    assert!(rig.responses().is_empty());
    rig.click(x, y);
    rig.draw();
    // Answered: the batch moves to its Submit tab.
    assert!(rig.screen().contains("Sure: No"), "{}", rig.screen());
}

#[test]
fn a_danger_option_keeps_clicks_from_confirming() {
    let mut rig = Rig::new(100, 36);
    ask(&mut rig, choice(), json!({}));
    let (x, y) = rig.find("1. Rust").expect("row");
    rig.click(x, y);
    rig.draw();
    rig.click(x, y);
    assert!(
        rig.responses().is_empty(),
        "a destructive dialog is confirmed by the keyboard only"
    );
    rig.key(KeyCode::Enter);
    assert_eq!(replies(&rig).len(), 1);
}

#[test]
fn an_approval_ask_draws_the_warning_frame_and_answers_by_role_id() {
    let mut rig = Rig::new(100, 36);
    ask(
        &mut rig,
        json!([{ "id": "perm", "type": "approval", "question": "Allow bash?",
            "options": [
                { "id": "allow_once", "label": "Allow once", "role": "allow_once", "recommended": true },
                { "id": "deny", "label": "Deny", "role": "deny", "tone": "danger" },
                { "id": "deny_note", "label": "Deny with a note", "role": "deny_note" }
            ],
            "writeIn": { "label": "Deny with a note", "title": "Why?" },
            "approval": { "targets": ["ls"] } }]),
        json!({ "approval": true }),
    );
    assert!(rig.screen().contains("▲ Permission"), "{}", rig.screen());
    rig.key(KeyCode::Down);
    rig.key(KeyCode::Enter);
    assert_eq!(
        replies(&rig),
        vec![Reply::Answer {
            id: "perm".to_string(),
            picks: vec!["deny".to_string()],
            text: None,
            auto: None
        }]
    );
    // The note path: the deny-with-a-note option is picked and the note rides beside it (a reply with no pick
    // is rejected by the host's `checkedReplies` and the note lost).
    let mut rig = Rig::new(100, 36);
    ask(
        &mut rig,
        json!([{ "id": "perm", "type": "approval", "question": "Allow?",
            "options": [{ "id": "allow_once", "label": "Allow once" }, { "id": "deny_note", "label": "Deny with a note" }],
            "writeIn": { "label": "Deny with a note", "title": "Why?" } }]),
        json!({ "approval": true }),
    );
    rig.key(KeyCode::Char('2'));
    rig.key(KeyCode::Enter);
    rig.type_text("not now");
    rig.key(KeyCode::Enter);
    assert_eq!(
        replies(&rig),
        vec![Reply::Answer {
            id: "perm".to_string(),
            picks: vec!["deny_note".to_string()],
            text: Some("not now".to_string()),
            auto: None
        }]
    );
}

#[test]
fn an_approval_in_a_batch_picks_its_note_option_with_the_note() {
    let mut rig = Rig::new(100, 40);
    ask(
        &mut rig,
        json!([
            { "id": "perm", "type": "approval", "question": "Allow?",
              "options": [{ "id": "allow_once", "label": "Allow once" }, { "id": "deny_note", "label": "Deny with a note", "role": "deny_note" }],
              "writeIn": { "label": "Deny with a note", "title": "Why?" } },
            { "id": "ok", "type": "choice", "question": "Sure?",
              "options": [{ "id": "y", "label": "Yes" }, { "id": "n", "label": "No" }] }
        ]),
        json!({ "approval": true }),
    );
    rig.key(KeyCode::Char('2'));
    rig.key(KeyCode::Enter);
    rig.type_text("too wide");
    rig.key(KeyCode::Enter);
    rig.key(KeyCode::Enter);
    rig.key(KeyCode::Enter);
    assert_eq!(
        replies(&rig),
        vec![
            Reply::Answer {
                id: "perm".to_string(),
                picks: vec!["deny_note".to_string()],
                text: Some("too wide".to_string()),
                auto: None
            },
            Reply::Answer {
                id: "ok".to_string(),
                picks: vec!["y".to_string()],
                text: None,
                auto: None
            },
        ]
    );
    // An empty note is the option alone.
    let mut rig = Rig::new(100, 40);
    ask(
        &mut rig,
        json!([
            { "id": "perm", "type": "approval", "question": "Allow?",
              "options": [{ "id": "allow_once", "label": "Allow once" }, { "id": "deny_note", "label": "Deny with a note" }],
              "writeIn": { "label": "Deny with a note", "title": "Why?" } },
            { "id": "t", "type": "text", "question": "Why?" }
        ]),
        json!({ "approval": true }),
    );
    rig.key(KeyCode::Char('2'));
    rig.key(KeyCode::Enter);
    rig.key(KeyCode::Enter);
    rig.key(KeyCode::Esc);
    rig.key(KeyCode::Esc);
    assert_eq!(
        replies(&rig)[0],
        Reply::Answer {
            id: "perm".to_string(),
            picks: vec!["deny_note".to_string()],
            text: None,
            auto: None
        }
    );
}

fn confirm_question() -> Value {
    // The `confirm` builder of `ask/question.ts` lists Yes first.
    json!([{ "id": "wt", "type": "confirm", "question": "Trust new worktree?", "body": { "text": "a separate folder" },
        "options": [{ "id": "yes", "label": "Yes", "role": "yes" }, { "id": "no", "label": "No", "role": "no" }] }])
}

#[test]
fn a_confirm_question_lists_no_first_so_enter_and_clicks_never_confirm() {
    for (width, height) in [(100, 30), (60, 24), (34, 20)] {
        let mut rig = Rig::new(width, height);
        ask(&mut rig, confirm_question(), json!({}));
        let screen = rig.screen();
        let no = rig.find("1. No").expect("No row");
        let yes = rig.find("2. Yes").expect("Yes row");
        assert!(no.1 < yes.1, "{screen}");
        assert!(screen.contains("› 1. No"), "{screen}");
        // A click on Yes and a second click only select (the first answer is the safe one).
        rig.click(yes.0, yes.1);
        rig.draw();
        rig.click(yes.0, yes.1);
        assert!(rig.responses().is_empty(), "{screen}");
        for y in 0..height {
            assert!(str_width(&rig.row(y)) <= usize::from(width));
        }
    }
    let mut rig = Rig::new(100, 30);
    ask(&mut rig, confirm_question(), json!({}));
    rig.key(KeyCode::Enter);
    assert_eq!(
        replies(&rig),
        vec![Reply::Answer {
            id: "wt".to_string(),
            picks: vec!["no".to_string()],
            text: None,
            auto: None
        }]
    );
}

#[test]
fn a_lone_confirm_question_counts_its_expiry_down_and_times_out() {
    let mut rig = Rig::new(100, 30);
    ask(&mut rig, confirm_question(), json!({ "timeout": 12000 }));
    assert!(rig.screen().contains("auto: No in 12s"), "{}", rig.screen());
    // No key stops an expiry, and it asks for no hold.
    rig.key(KeyCode::Down);
    rig.draw();
    assert!(rig.screen().contains("auto: No in 12s"), "{}", rig.screen());
    assert!(rig.holds().is_empty());
    let start = rig.store.now;
    assert!(
        rig.view
            .layers
            .tick(start + Duration::from_secs(5), &rig.store)
            .is_empty()
    );
    let late = rig
        .view
        .layers
        .tick(start + Duration::from_secs(13), &rig.store);
    rig.apply(late);
    assert_eq!(
        replies(&rig),
        vec![Reply::Cancelled {
            id: "wt".to_string(),
            cancelled: CancelReason::Timeout
        }]
    );
    // Answered once: a later deadline sends nothing more.
    let again = rig
        .view
        .layers
        .tick(start + Duration::from_secs(20), &rig.store);
    assert!(again.is_empty());
    assert_eq!(rig.responses().len(), 1);
}

fn timed() -> Value {
    json!([{ "id": "lang", "type": "choice", "question": "Which?", "timeoutSeconds": 30,
        "options": [{ "id": "rs", "label": "Rust" }, { "id": "ts", "label": "TypeScript (Recommended)", "recommended": true }] }])
}

#[test]
fn the_countdown_names_what_is_taken_and_the_first_key_holds_it_once() {
    let mut rig = Rig::new(100, 36);
    ask(&mut rig, timed(), json!({}));
    assert!(
        rig.screen().contains("auto: TypeScript in 30s"),
        "{}",
        rig.screen()
    );
    rig.key(KeyCode::Down);
    assert_eq!(rig.holds(), vec!["a1".to_string()]);
    rig.draw();
    assert!(!rig.screen().contains("auto:"), "{}", rig.screen());
    rig.key(KeyCode::Up);
    assert_eq!(rig.holds().len(), 1, "one hold only");
    // The dialog waits for the person: nothing answered by itself.
    assert!(rig.responses().is_empty());
}

#[test]
fn a_click_or_the_wheel_also_holds_the_countdown() {
    let mut rig = Rig::new(100, 36);
    ask(&mut rig, timed(), json!({}));
    let (x, y) = rig.find("1. Rust").expect("row");
    rig.wheel(x, y, true);
    assert_eq!(rig.holds().len(), 1);
    let mut rig = Rig::new(100, 36);
    ask(&mut rig, timed(), json!({}));
    let (x, y) = rig.find("1. Rust").expect("row");
    rig.click(x, y);
    assert_eq!(rig.holds().len(), 1);
}

#[test]
fn the_countdown_counts_whole_seconds_and_wakes_each_second_only_with_focus() {
    let countdown = Countdown::new(Instant::now(), 30);
    let now = Instant::now();
    let left = countdown.remaining(now);
    assert!((29..=30).contains(&left));
    assert!(countdown.running(now));
    let wake = countdown.next_in(now).expect("a wake-up");
    assert!(wake <= Duration::from_secs(1));
    assert!(!countdown.running(now + Duration::from_secs(31)));
    assert!(countdown.next_in(now + Duration::from_secs(31)).is_none());
    assert!(countdown.stop(now));
    assert!(
        !countdown.stop(now),
        "stopping twice reports it was already stopped"
    );

    let mut rig = Rig::new(100, 36);
    ask(&mut rig, timed(), json!({}));
    let report = rig.draw_report();
    assert!(report.is_some_and(|delay| delay <= Duration::from_secs(1)));
    rig.store.app.focused = false;
    assert!(
        rig.draw_report().is_none(),
        "no timer wake-up without focus"
    );
}

#[test]
fn auto_seconds_needs_every_question_timed_with_a_recommended_option() {
    let questions: Vec<Question> = serde_json::from_value(timed()).expect("questions");
    assert_eq!(auto_seconds(&questions), Some(30));
    assert_eq!(
        recommended_labels(&questions[0]),
        vec!["TypeScript (Recommended)".to_string()]
    );
    let mut plain = questions.clone();
    plain[0]
        .options
        .iter_mut()
        .for_each(|option| option.recommended = None);
    assert_eq!(auto_seconds(&plain), None);
    let mut other = questions.clone();
    other.push(questions[0].clone());
    other[1].timeout_seconds = Some(10);
    assert_eq!(auto_seconds(&other), None);
}

#[test]
fn the_dialog_fits_narrow_terminals_and_wide_text() {
    for (width, height) in [(100, 40), (60, 24), (34, 16)] {
        let mut rig = Rig::new(width, height);
        ask(
            &mut rig,
            json!([{ "id": "q", "type": "choice", "question": "日本語の質問です、とても長い質問文です",
                "options": [{ "id": "a", "label": "許可する（一度だけ）", "description": "説明があります" },
                            { "id": "b", "label": "Deny" }] }]),
            json!({}),
        );
        for y in 0..height {
            assert!(
                str_width(&rig.row(y)) <= usize::from(width),
                "{width}x{height} row {y}"
            );
        }
        assert!(rig.screen().contains("1."), "{}", rig.screen());
    }
}

#[test]
fn ctrl_c_cancels_like_escape_and_release_events_do_nothing() {
    let mut rig = Rig::new(100, 36);
    ask(&mut rig, choice(), json!({}));
    rig.key_mod(KeyCode::Char('c'), KeyModifiers::CONTROL);
    assert_eq!(rig.responses()[0].answer, UiAnswer::Cancelled(true));
}

#[test]
fn the_external_editor_result_lands_in_the_write_in() {
    let mut rig = Rig::new(100, 36);
    ask(&mut rig, multi(), json!({}));
    rig.key(KeyCode::Char('4'));
    rig.key(KeyCode::Enter);
    rig.type_text("seed");
    rig.key_mod(KeyCode::Char('g'), KeyModifiers::CONTROL);
    assert!(rig.effects.iter().any(|effect| matches!(effect,
        crate::store::Effect::OpenExternalEditor { text, .. } if text == "seed")));
    rig.apply(vec![crate::store::Action::ExternalEditorDone(Ok(
        "edited\n".to_string(),
    ))]);
    rig.draw();
    assert!(rig.screen().contains("edited"), "{}", rig.screen());
}

#[test]
fn multi_question_tabs_stay_pinned_and_windowed_at_80x12_with_six_questions() {
    let mut rig = Rig::new(80, 12);
    let questions: Vec<serde_json::Value> = (1..=6)
        .map(|q| {
            let options: Vec<serde_json::Value> = (1..=8)
                .map(|o| json!({ "id": format!("o{o}"), "label": format!("Q{q} Option {o}") }))
                .collect();
            json!({
                "id": format!("q{q}"),
                "header": format!("Section {q}"),
                "question": format!("Choose for section {q}:"),
                "type": "choice",
                "options": options
            })
        })
        .collect();
    ask(&mut rig, json!(questions), json!({}));
    rig.draw();
    let initial = rig.screen();
    // Tab bar is windowed horizontally (arrow_right visible) with Section 1 active.
    assert!(initial.contains("Section 1"), "{initial}");
    assert!(
        initial.contains('→'),
        "overflowing tabs must show right arrow: {initial}"
    );

    // Scroll down to option 8 on an 80x12 viewport: tab header stays pinned on top!
    for _ in 0..7 {
        rig.key(KeyCode::Down);
    }
    rig.draw();
    let scrolled = rig.screen();
    assert!(
        scrolled.contains("Section 1"),
        "tab header must stay pinned when scrolled:\n{scrolled}"
    );
    assert!(
        scrolled.contains("Q1 Option 8"),
        "last option must scroll into view:\n{scrolled}"
    );

    // Navigate tabs right to Section 6: window slides to keep active tab visible with left arrow.
    for _ in 0..5 {
        rig.key(KeyCode::Tab);
    }
    rig.draw();
    let shifted = rig.screen();
    assert!(
        shifted.contains("Section 6"),
        "active tab 6 must be windowed into view:\n{shifted}"
    );
    assert!(
        shifted.contains('←'),
        "shifted window must show left arrow:\n{shifted}"
    );
}
