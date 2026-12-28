//! Full-frame tests on the `TestBackend`: the demo session renders end to end, clicks expand cards, hover paints,
//! a two-question dialog answers both, modals block what is beneath, an idle screen requests no frame.

use std::time::Instant;

use ratatui::Terminal;
use ratatui::backend::TestBackend;
use ratatui::crossterm::event::{
    Event, KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind,
};
use ratatui::layout::Position;
use serde_json::json;

use super::*;
use crate::app::{demo, input};
use crate::protocol::{ClientFrame, CommandBody, Reply, decode_host_line};
use crate::store::{Action, CellId, Effect, OverlayKind, Store, reduce};
use crate::ui::interact::{Accepts, Target};

#[path = "tests/ascii_surfaces.rs"]
mod ascii_surfaces;
#[path = "tests/design_lint.rs"]
mod design_lint;
#[path = "tests/next_steps.rs"]
mod next_steps;
#[path = "tests/visual_capture.rs"]
mod visual_capture;

fn demo_store() -> Store {
    let mut store = Store::new();
    store.app.demo = true;
    for action in demo::initial_actions() {
        assert!(
            !matches!(action, Action::DecodeFailed(_)),
            "demo frame failed to decode: {action:?}"
        );
        reduce(&mut store, action);
    }
    store
}

struct Harness {
    store: Store,
    view: ViewState,
    timing: crate::app::timing::InputTiming,
    theme: Theme,
    terminal: Terminal<TestBackend>,
    effects: Vec<Effect>,
}

impl Harness {
    fn new(store: Store, width: u16, height: u16) -> Self {
        let mut store = store;
        store.transcript.settle_fades();
        store.app.cols = width;
        store.app.rows = height;
        let mut view = ViewState::new();
        view.transcript.unlimited_measure_budget();
        view.layers.sync(&store);
        Self {
            store,
            view,
            timing: crate::app::timing::InputTiming::default(),
            theme: Theme::default(),
            terminal: Terminal::new(TestBackend::new(width, height)).unwrap(),
            effects: Vec::new(),
        }
    }

    fn draw(&mut self) -> DrawReport {
        let (store, theme, view) = (&self.store, &self.theme, &mut self.view);
        let mut report = DrawReport::default();
        self.terminal
            .draw(|frame| {
                report = draw(
                    frame,
                    store,
                    theme,
                    view,
                    Instant::now(),
                    1_700_000_000_000.0,
                );
            })
            .unwrap();
        if let Some(dismiss) = self.view.take_retired_next_steps() {
            self.apply(vec![dismiss]);
        }
        report
    }

    fn screen(&self) -> String {
        let buffer = self.terminal.backend().buffer();
        let mut out = String::new();
        for y in 0..buffer.area.height {
            for x in 0..buffer.area.width {
                out.push_str(buffer[(x, y)].symbol());
            }
            out.push('\n');
        }
        out
    }

    fn apply(&mut self, actions: Vec<Action>) {
        for action in actions {
            self.effects.extend(reduce(&mut self.store, action));
        }
        self.view.layers.sync(&self.store);
    }

    fn event(&mut self, event: Event) {
        let outcome = input::handle_event(
            event,
            &mut self.view,
            &mut self.timing,
            &self.store,
            Instant::now(),
        );
        self.apply(outcome.actions);
    }

    fn key(&mut self, code: KeyCode) {
        self.event(Event::Key(KeyEvent::new(code, KeyModifiers::NONE)));
    }

    fn click(&mut self, at: Position) {
        for kind in [
            MouseEventKind::Down(MouseButton::Left),
            MouseEventKind::Up(MouseButton::Left),
        ] {
            self.event(Event::Mouse(MouseEvent {
                kind,
                column: at.x,
                row: at.y,
                modifiers: KeyModifiers::NONE,
            }));
        }
    }
}

#[test]
fn the_demo_session_renders_end_to_end() {
    for (width, height) in [(100, 32), (60, 24), (34, 16)] {
        let mut harness = Harness::new(demo_store(), width, height);
        harness.draw();
        let screen = harness.screen();
        assert!(screen.contains("octocode"), "{width}x{height}:\n{screen}");
        if width >= 60 {
            assert!(screen.contains("Edit"), "tool card missing:\n{screen}");
            assert!(screen.contains("Bash"), "tool card missing:\n{screen}");
            assert!(
                screen.contains("demo-model:medium"),
                "footer identity missing:\n{screen}"
            );
        }
    }
}

#[test]
fn messages_and_tools_render_in_call_order() {
    let mut harness = Harness::new(demo_store(), 100, 60);
    harness.draw();
    let screen = harness.screen();
    let position = |needle: &str| {
        screen
            .find(needle)
            .unwrap_or_else(|| panic!("{needle} missing:\n{screen}"))
    };
    assert!(position("Show me a tool card") < position("Demo transcript"));
    assert!(position("Demo transcript") < position("Edit"));
    assert!(position("Edit") < position("Bash"));
    // The message body is drawn once (the prototype printed `text` and `content` both).
    assert_eq!(screen.matches("Show me a tool card").count(), 1);
}

#[test]
fn clicking_a_collapsed_tool_card_expands_it() {
    let mut harness = Harness::new(demo_store(), 100, 60);
    harness.draw();
    assert!(
        !harness.screen().contains("-    println!(\"hi\")"),
        "the diff is collapsed at first"
    );
    let target = Target::ToggleCell(CellId::Tool("t1".to_string()));
    let region = harness
        .view
        .interact
        .by_target(&target)
        .expect("the card header registers a toggle")
        .clone();
    harness.click(Position {
        x: region.rect.x + 2,
        y: region.rect.y,
    });
    assert!(
        harness
            .store
            .transcript
            .get(&CellId::Tool("t1".to_string()))
            .is_some_and(|cell| cell.toggled)
    );
    harness.draw();
    assert!(
        harness.screen().contains("-    println!(\"hi\")"),
        "expanded card shows its diff:\n{}",
        harness.screen()
    );
}

#[test]
fn hover_paints_the_region_without_a_rerender() {
    // Card hover is on when the host says so (`host.settings.hover`: off in a multiplexer).
    let mut harness = Harness::new(demo_store(), 100, 60);
    harness.store.session.meta.settings.hover = true;
    harness.draw();
    let target = Target::ToggleCell(CellId::Tool("t2".to_string()));
    let rect = harness.view.interact.by_target(&target).unwrap().rect;
    let at = Position {
        x: rect.x + 1,
        y: rect.y,
    };
    let outcome = input::handle_event(
        Event::Mouse(MouseEvent {
            kind: MouseEventKind::Moved,
            column: at.x,
            row: at.y,
            modifiers: KeyModifiers::NONE,
        }),
        &mut harness.view,
        &mut harness.timing,
        &harness.store,
        Instant::now(),
    );
    assert_eq!(outcome.redraw, input::Redraw::Now);
    let builds = harness.view.transcript.cache.builds;
    harness.draw();
    assert_eq!(
        harness.view.transcript.cache.builds, builds,
        "hover rebuilt no layout"
    );
    let selected = harness.theme.bg(crate::theme::Token::SelectedBg);
    assert_eq!(
        harness.terminal.backend().buffer()[(at.x, at.y)].bg,
        selected
    );
}

#[test]
fn only_the_streaming_cell_lays_out_again() {
    let mut harness = Harness::new(demo_store(), 100, 40);
    harness.draw();
    let started = json!({ "type": "event", "protocolVersion": 1, "cursor": { "sessionId": "demo-session", "epoch": "demo", "sequence": 1 }, "at": 0,
        "event": { "type": "message.started", "message": { "id": "live", "role": "assistant", "text": "", "complete": false, "order": 20,
            "content": [{ "id": "c", "type": "text", "text": "" }] } } });
    harness.apply(vec![Action::Host(
        decode_host_line(&started.to_string()).unwrap(),
    )]);
    harness.draw();
    let builds = harness.view.transcript.cache.builds;
    harness.draw();
    let rebuilds = harness.view.transcript.rebuilds;
    let delta = json!({ "type": "event", "protocolVersion": 1, "cursor": { "sessionId": "demo-session", "epoch": "demo", "sequence": 2 }, "at": 0,
        "event": { "type": "message.delta", "messageId": "live", "delta": "streaming words", "block": { "index": 0, "length": 0 } } });
    harness.apply(vec![Action::Host(
        decode_host_line(&delta.to_string()).unwrap(),
    )]);
    harness.draw();
    assert_eq!(
        harness.view.transcript.cache.builds,
        builds + 1,
        "one delta rebuilds one cell"
    );
    assert_eq!(
        harness.view.transcript.rebuilds, rebuilds,
        "a delta patches the one cell: no height vector or prefix rebuild"
    );
    assert!(harness.screen().contains("streaming words"));
}

#[test]
fn a_two_question_dialog_answers_both() {
    let mut store = demo_store();
    let request = json!({ "type": "ui.request", "request": { "type": "extension_ui_request", "id": "d1", "method": "ask",
        "questions": [
            { "id": "lang", "type": "choice", "question": "Which language?", "options": [{ "id": "rs", "label": "Rust" }, { "id": "ts", "label": "TypeScript" }] },
            { "id": "why", "type": "text", "question": "Why?" }
        ] } });
    reduce(
        &mut store,
        Action::Host(decode_host_line(&request.to_string()).unwrap()),
    );
    let mut harness = Harness::new(store, 100, 40);
    harness.draw();
    assert!(
        harness.screen().contains("Which language?"),
        "{}",
        harness.screen()
    );
    harness.key(KeyCode::Down);
    harness.key(KeyCode::Enter);
    harness.draw();
    assert!(harness.screen().contains("Why?"), "{}", harness.screen());
    for ch in "speed".chars() {
        harness.key(KeyCode::Char(ch));
    }
    harness.key(KeyCode::Enter);
    // Both answered: the Submit tab shows the review, Enter sends.
    harness.draw();
    assert!(
        harness.screen().contains("to submit"),
        "{}",
        harness.screen()
    );
    harness.key(KeyCode::Enter);
    let answer = harness.effects.iter().find_map(|effect| match effect {
        Effect::Send(ClientFrame::UiResponse { response }) if response.id == "d1" => {
            match &response.answer {
                crate::protocol::UiAnswer::Replies(replies) => Some(replies.clone()),
                _ => None,
            }
        }
        _ => None,
    });
    assert_eq!(
        answer,
        Some(vec![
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
        ])
    );
    assert!(harness.store.overlay.top().is_none());
}

#[test]
fn a_select_request_answers_with_the_option_text() {
    let mut store = demo_store();
    let request = json!({ "type": "ui.request", "request": { "type": "extension_ui_request", "id": "u1", "method": "select",
        "title": "Allow bash?", "options": ["Allow once", "Deny"], "approval": true } });
    reduce(
        &mut store,
        Action::Host(decode_host_line(&request.to_string()).unwrap()),
    );
    let mut harness = Harness::new(store, 90, 30);
    harness.draw();
    assert!(harness.screen().contains("Allow bash?"));
    harness.key(KeyCode::Down);
    harness.key(KeyCode::Enter);
    assert!(harness.effects.iter().any(|effect| matches!(effect,
        Effect::Send(ClientFrame::UiResponse { response }) if response.id == "u1" && response.answer == crate::protocol::UiAnswer::Value("Deny".to_string()))));
}

#[test]
fn a_modal_blocks_the_regions_beneath_it() {
    let mut harness = Harness::new(demo_store(), 100, 40);
    harness.apply(vec![Action::Overlay(crate::store::OverlayAction::Open(
        OverlayKind::ModelPicker,
    ))]);
    harness.draw();
    // The picker lists the snapshot's models over the transcript.
    assert!(
        harness.screen().contains("demo-fast"),
        "{}",
        harness.screen()
    );
    let corner = Position { x: 0, y: 0 };
    assert!(matches!(
        harness
            .view
            .interact
            .find(corner, Accepts::CLICK)
            .map(|region| &region.target),
        Some(Target::Blocker { .. })
    ));
    // Choosing a model sends setModel and closes the picker.
    harness.key(KeyCode::Down);
    harness.key(KeyCode::Enter);
    assert!(harness.effects.iter().any(|effect| matches!(effect,
        Effect::Send(ClientFrame::App { command, .. }) if matches!(&command.body, CommandBody::SetModel { model_id, .. } if model_id == "demo-fast"))));
    assert!(!harness.store.overlay.is_open(&OverlayKind::ModelPicker));
}

#[test]
fn typing_and_submitting_from_the_editor() {
    let mut harness = Harness::new(demo_store(), 90, 30);
    for ch in "hi".chars() {
        harness.key(KeyCode::Char(ch));
    }
    harness.draw();
    assert!(harness.screen().contains("hi"));
    assert!(
        harness.view.cursor.is_some(),
        "the editor places the cursor"
    );
    harness.key(KeyCode::Enter);
    // The line goes to the host's submit order (WIRE.md 5.1), never as an `app` prompt.
    assert!(harness.effects.iter().any(|effect| matches!(effect,
        Effect::Send(ClientFrame::Submit { text, .. }) if text == "hi")));
    assert!(harness.store.editor.is_empty());
}

#[test]
fn an_idle_screen_requests_no_frame_and_unfocused_decoration_slows() {
    let mut harness = Harness::new(demo_store(), 90, 30);
    let report = harness.draw();
    assert_eq!(report.next_frame_in, None, "idle: nothing animates");

    let running = json!({ "type": "event", "protocolVersion": 1, "cursor": { "sessionId": "demo-session", "epoch": "demo", "sequence": 1 }, "at": 0,
        "event": { "type": "run.started", "runId": "r" } });
    harness.apply(vec![Action::Host(
        decode_host_line(&running.to_string()).unwrap(),
    )]);
    let focused = harness.draw().next_frame_in;
    assert!(
        focused.is_some_and(|delay| delay <= crate::theme::glyphs::SPINNER_INTERVAL),
        "the working row steps with the spinner while running: {focused:?}"
    );
    // Unfocused, decoration freezes to the still mark and only the run clock ticks (~1 Hz).
    harness.event(Event::FocusLost);
    assert!(!harness.store.app.focused);
    let unfocused = harness.draw().next_frame_in;
    assert!(
        unfocused.is_some_and(|delay| delay > crate::theme::glyphs::SPINNER_INTERVAL
            && delay <= Duration::from_secs(1)),
        "{unfocused:?}"
    );
    // The run settles: nothing asks for a frame, focused or not.
    let settled = json!({ "type": "event", "protocolVersion": 1, "cursor": { "sessionId": "demo-session", "epoch": "demo", "sequence": 2 }, "at": 0,
        "event": { "type": "run.settled", "runId": "r", "aborted": false } });
    harness.apply(vec![Action::Host(
        decode_host_line(&settled.to_string()).unwrap(),
    )]);
    assert_eq!(harness.draw().next_frame_in, None);
}

#[test]
fn the_popup_completes_commands_from_the_host_catalog() {
    let mut harness = Harness::new(demo_store(), 90, 30);
    for ch in "/eff".chars() {
        harness.key(KeyCode::Char(ch));
    }
    harness.draw();
    let screen = harness.screen();
    assert!(
        screen.contains("effort") && screen.contains("Thinking level"),
        "{screen}"
    );
    // The list's rows are reserved under the editor: the footer moves down, not under the list.
    assert!(
        screen.contains("demo-model"),
        "the footer still shows:\n{screen}"
    );
    harness.key(KeyCode::Tab);
    assert_eq!(harness.store.editor.text(), "/effort ");
}

#[test]
fn links_register_open_through_the_host_and_write_osc8_only_when_supported() {
    let url = "https://example.com/octocode/docs";
    let target = Target::Link {
        url: url.to_string(),
    };
    let mut harness = Harness::new(demo_store(), 100, 60);
    harness.draw();
    let rect = harness
        .view
        .interact
        .by_target(&target)
        .expect("the URL registers a link region")
        .rect;
    let cell = &harness.terminal.backend().buffer()[(rect.x, rect.y)];
    assert!(
        !cell.symbol().contains("\x1b]8;"),
        "no OSC 8 unless the host says the terminal supports it"
    );
    harness.click(Position {
        x: rect.x + 1,
        y: rect.y,
    });
    assert!(harness.effects.iter().any(|effect| matches!(effect,
        Effect::Send(ClientFrame::Open { target, .. }) if target == url)));

    let mut store = demo_store();
    store.session.meta.terminal.hyperlinks = true;
    let mut harness = Harness::new(store, 100, 60);
    harness.draw();
    let rect = harness.view.interact.by_target(&target).unwrap().rect;
    let cell = &harness.terminal.backend().buffer()[(rect.x, rect.y)];
    assert!(
        cell.symbol().starts_with("\x1b]8;id="),
        "{:?}",
        cell.symbol()
    );
}

#[test]
fn enter_on_a_completed_command_sends_it_to_the_host() {
    let mut harness = Harness::new(demo_store(), 90, 30);
    for ch in "/quit".chars() {
        harness.key(KeyCode::Char(ch));
    }
    harness.draw();
    harness.key(KeyCode::Enter);
    assert!(
        harness.effects.iter().any(|effect| matches!(effect,
            Effect::Send(ClientFrame::Submit { text, .. }) if text.trim() == "/quit")),
        "{:?}",
        harness.effects
    );
}

fn banner_store(notices: usize) -> Store {
    let mut store = Store::new();
    store.app.focused = true;
    store.session.meta.version = "1.3.0".into();
    store.session.meta.cwd = "/home/me/app".into();
    store.session.meta.startup = Some(crate::protocol::StartupInfo {
        reason: "resume".into(),
        has_messages: true,
        backlog: None,
        strip: Vec::new(),
    });
    for index in 0..notices {
        store.transcript.push_notice(
            crate::store::transcript::NoticeLevel::Info,
            format!("note {index:03}"),
        );
    }
    store
}

#[test]
fn the_banner_stays_above_the_first_notice_and_scrolls_away() {
    let mut harness = Harness::new(banner_store(1), 100, 20);
    harness.draw();
    let screen = harness.screen();
    let rows: Vec<&str> = screen.lines().collect();
    let mark = rows.iter().position(|row| row.contains("▄██▄"));
    let note = rows.iter().position(|row| row.contains("note 000"));
    assert!(
        matches!((mark, note), (Some(mark), Some(note)) if mark < note),
        "the banner is drawn above the first notice:\n{screen}"
    );

    // A long session: the banner is above the fold, and scrolling to the top brings it back.
    let mut harness = Harness::new(banner_store(80), 100, 20);
    harness.draw();
    assert!(!harness.screen().contains("▄██▄"), "scrolled away");
    harness
        .view
        .transcript
        .scroll_lines(-10_000, &harness.store);
    harness.draw();
    let screen = harness.screen();
    assert!(
        screen.contains("▄██▄") && screen.contains("note 000"),
        "{screen}"
    );
}

#[test]
fn quiet_startup_hides_the_banner_and_header_keeps_it() {
    let mut quiet = banner_store(1);
    quiet.session.meta.settings.quiet_startup = json!(true);
    let mut harness = Harness::new(quiet, 100, 20);
    harness.draw();
    let screen = harness.screen();
    assert!(
        !screen.contains("▄██▄") && screen.contains("note 000"),
        "{screen}"
    );

    let mut header = banner_store(1);
    header.session.meta.settings.quiet_startup = json!("header");
    let mut harness = Harness::new(header, 100, 20);
    harness.draw();
    assert!(harness.screen().contains("▄██▄"));
}

#[test]
fn a_banner_out_of_view_at_a_fresh_start_settles_without_frames() {
    // Startup notices push the banner above the view before the first frame: nobody sees the reveal, so it asks for
    // no frame, and scrolling back later shows the settled banner rather than starting the reveal then.
    let mut store = banner_store(80);
    store.session.meta.startup = Some(crate::protocol::StartupInfo {
        reason: "startup".into(),
        has_messages: false,
        backlog: None,
        strip: Vec::new(),
    });
    // A kept scrollbar runs no hide timer after the scroll, so any frame asked for would be the reveal's.
    store.session.meta.settings.interaction.scrollbar = "always".into();
    let mut harness = Harness::new(store, 100, 20);
    assert_eq!(harness.draw().next_frame_in, None);
    harness
        .view
        .transcript
        .scroll_lines(-10_000, &harness.store);
    let report = harness.draw();
    let screen = harness.screen();
    assert!(
        screen.contains("▄██▄") && screen.contains("v1.3.0 beta"),
        "{screen}"
    );
    assert_eq!(report.next_frame_in, None);
}

fn set_widget(harness: &mut Harness, key: &str, lines: &[&str], placement: &str) {
    let frame = json!({"type": "ui.request", "request": {
        "type": "extension_ui_request", "id": format!("w-{key}"), "method": "setWidget",
        "widgetKey": key, "widgetLines": lines, "widgetPlacement": placement,
    }});
    harness.apply(vec![Action::Host(
        decode_host_line(&frame.to_string()).unwrap(),
    )]);
}

fn row_of(harness: &Harness, needle: &str) -> Option<u16> {
    let buffer = harness.terminal.backend().buffer();
    (0..buffer.area.height).find(|y| {
        (0..buffer.area.width)
            .map(|x| buffer[(x, *y)].symbol())
            .collect::<String>()
            .contains(needle)
    })
}

/// One blank row parts the transcript from the rows pinned under it. It is the first row to go on a short terminal,
/// and the transcript's last row stays on screen either way.
#[test]
fn a_blank_row_parts_the_transcript_from_the_editor_until_height_is_short() {
    for inline in [false, true] {
        for (height, blank) in [(24, true), (10, false), (6, false)] {
            let mut harness = Harness::new(demo_store(), 80, height);
            harness.view.inline = inline.then(super::inline::InlineView::default);
            harness.draw();
            let screen = harness.screen();
            let rows: Vec<&str> = screen.lines().collect();
            let editor = usize::from(row_of(&harness, "╭").expect(&screen));
            let last = editor - 1 - usize::from(blank);
            assert_eq!(
                rows[editor - 1].trim().is_empty(),
                blank,
                "inline {inline}, {height} rows\n{screen}"
            );
            assert!(
                rows[last].contains("+3 lines"),
                "inline {inline}, {height} rows\n{screen}"
            );
        }
    }
}

#[test]
fn the_rows_above_the_editor_omit_the_blank_row_without_widgets() {
    let store = banner_store(1);
    let theme = Theme::default();
    let above = super::widget_rows(&store, &theme, WidgetPlacement::AboveEditor, 40);
    assert!(above.is_empty());
    assert!(super::widget_rows(&store, &theme, WidgetPlacement::BelowEditor, 40).is_empty());
}

#[test]
fn widgets_draw_above_and_below_the_editor_with_colours_and_without_control_sequences() {
    let mut store = banner_store(1);
    store.status.queue_view = crate::store::queue::QueueView::of_texts(&["steer this way"], &[]);
    let mut harness = Harness::new(store, 40, 30);
    set_widget(
        &mut harness,
        "above",
        &["\u{1b}[31mred\u{1b}[0m plain \u{1b}]0;title\u{7}tail"],
        "aboveEditor",
    );
    set_widget(
        &mut harness,
        "below",
        &["below line that is long enough to wrap onto a second row"],
        "belowEditor",
    );
    harness.draw();
    let above = row_of(&harness, "red plain tail").expect("the above widget draws, sanitized");
    let below = row_of(&harness, "below line").expect("the below widget draws");
    // The editor's input row (the cursor's row) sits between the two widgets.
    let cursor = harness
        .view
        .cursor
        .expect("the editor places the cursor")
        .position
        .y;
    assert!(
        above < cursor && cursor < below,
        "{above} {cursor} {below}\n{}",
        harness.screen()
    );
    // As Node mounts its chrome, the queued messages come before the widgets above the editor.
    let queued = row_of(&harness, "steer this way").expect("the queue preview draws");
    assert!(queued < above, "{queued} {above}\n{}", harness.screen());
    // Node leads the rows above the editor with one blank row (`renderWidgetContainer`'s spacer).
    let buffer = harness.terminal.backend().buffer();
    let blank_before = (0..buffer.area.width)
        .map(|x| buffer[(x, above - 1)].symbol())
        .collect::<String>();
    assert_eq!(blank_before.trim(), "", "{}", harness.screen());
    let buffer = harness.terminal.backend().buffer();
    // `Text(line, 1, 0)`: one column of padding, the terminal's own colour where the line sets none.
    assert_eq!(buffer[(0, above)].symbol(), " ");
    assert_eq!(buffer[(1, above)].symbol(), "r");
    assert_eq!(buffer[(1, above)].fg, ratatui::style::Color::Red);
    assert_eq!(buffer[(5, above)].symbol(), "p");
    assert_eq!(buffer[(5, above)].fg, ratatui::style::Color::Reset);
    assert!(!harness.screen().contains('\u{1b}'));
    // A long line wraps, as Node's `Text` does, instead of being cut.
    assert_eq!(
        row_of(&harness, "second row"),
        Some(below + 1),
        "{}",
        harness.screen()
    );

    // A widget shows sixteen lines, then says it was cut.
    let lines: Vec<String> = (1..=18).map(|index| format!("queued {index:02}")).collect();
    let lines: Vec<&str> = lines.iter().map(String::as_str).collect();
    set_widget(&mut harness, "above", &lines, "aboveEditor");
    harness.draw();
    let first = row_of(&harness, "queued 01").expect("the first line");
    assert_eq!(row_of(&harness, "queued 16"), Some(first + 15));
    assert!(row_of(&harness, "queued 17").is_none());
    assert_eq!(row_of(&harness, "... (widget truncated)"), Some(first + 16));

    // Clearing a widget (no lines) removes it.
    let clear = json!({"type": "ui.request", "request": {
        "type": "extension_ui_request", "id": "w-clear", "method": "setWidget", "widgetKey": "below",
    }});
    harness.apply(vec![Action::Host(
        decode_host_line(&clear.to_string()).unwrap(),
    )]);
    harness.draw();
    assert!(row_of(&harness, "below line").is_none());
}

/// The agents panel's rows are a widget the host draws; a click on one goes back to the host as the line it hit, so the
/// panel can open that agent's detail. A blank line takes no row, so the line numbers are the host's, not the screen's.
#[test]
fn a_click_on_a_widget_row_sends_that_widget_line_to_the_host() {
    let mut harness = Harness::new(demo_store(), 100, 32);
    set_widget(
        &mut harness,
        "octocode-agents",
        &["🦑 lead", "", "├ ⠋ scout", "├ ✓ fixer"],
        "belowEditor",
    );
    harness.draw();
    let y = row_of(&harness, "fixer").expect("the third line is drawn");
    harness.effects.clear();
    harness.click(Position::new(6, y));
    assert!(
        harness.effects.iter().any(|effect| matches!(
            effect,
            Effect::Send(ClientFrame::WidgetClick { key, line })
                if key == "octocode-agents" && *line == 3
        )),
        "{:?}",
        harness.effects
    );
}

#[test]
fn a_click_beside_the_widget_sends_nothing() {
    let mut harness = Harness::new(demo_store(), 100, 32);
    set_widget(&mut harness, "w", &["only line"], "belowEditor");
    harness.draw();
    harness.effects.clear();
    harness.click(Position::new(6, 0));
    assert!(
        !harness
            .effects
            .iter()
            .any(|effect| matches!(effect, Effect::Send(ClientFrame::WidgetClick { .. })))
    );
}

#[test]
fn a_large_roster_leaves_room_for_input_and_preserves_original_click_targets() {
    let mut harness = Harness::new(demo_store(), 36, 14);
    let entries: Vec<_> = (0..100)
        .map(|n| format!("agent-{n:02} {}", "wide 名 ".repeat(40)))
        .collect();
    let refs: Vec<_> = entries.iter().map(String::as_str).collect();
    set_widget(&mut harness, "octocode-agents", &refs, "belowEditor");
    harness.draw();
    let cursor = harness.view.cursor.expect("input stays visible");
    let first = row_of(&harness, "agent-00").expect("first agent");
    let next = row_of(&harness, "agent-01").expect("second agent");
    assert!(cursor.position.y < first);
    assert_eq!(first + 1, next);
    let more = row_of(&harness, "/agents").expect("route to full roster");
    harness.effects.clear();
    harness.click(Position::new(4, more));
    assert!(
        !harness
            .effects
            .iter()
            .any(|e| matches!(e, Effect::Send(ClientFrame::WidgetClick { .. })))
    );
    harness.click(Position::new(4, next));
    assert!(harness.effects.iter().any(|e|matches!(e, Effect::Send(ClientFrame::WidgetClick{key,line:1}) if key=="octocode-agents")));
}
