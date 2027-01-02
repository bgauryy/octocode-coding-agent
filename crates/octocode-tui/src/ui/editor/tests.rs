use super::*;
use crate::store::reduce;
use crate::theme::Theme;
use ratatui::crossterm::event::{KeyCode, KeyModifiers};
use ratatui::style::{Color, Modifier};

struct Fixture {
    store: Store,
    view: ViewState,
    theme: Theme,
    clock: Instant,
}

impl Fixture {
    fn new(rows: u16) -> Self {
        let mut store = Store::new();
        store.app.rows = rows;
        Self {
            store,
            view: ViewState::new(),
            theme: Theme::default(),
            clock: Instant::now(),
        }
    }

    fn render(&mut self, width: u16) -> Buffer {
        let ctx = Ctx::new(&self.store, &self.theme, Instant::now(), 0.0);
        let height = Editor.desired_height(&ctx, width);
        let area = Rect::new(0, 0, width, height);
        let mut buf = Buffer::empty(area);
        self.view.interact = Default::default();
        Editor.render(&ctx, area, &mut buf, &mut self.view);
        buf
    }

    fn text(&mut self, text: &str) {
        self.apply(vec![Action::Editor(EditorAction::SetText(
            text.to_string(),
        ))]);
    }

    fn apply(&mut self, actions: Vec<Action>) {
        for action in actions {
            reduce(&mut self.store, action);
        }
    }

    fn key_at(
        &mut self,
        code: KeyCode,
        mods: KeyModifiers,
        kind: KeyEventKind,
        now: Instant,
    ) -> Vec<Action> {
        let event = KeyEvent::new_with_kind(code, mods, kind);
        match handle_key_at(&mut self.view, &event, &self.store, now) {
            KeyOutcome::Consumed(actions) => {
                self.apply(actions.clone());
                actions
            }
            KeyOutcome::Pass => Vec::new(),
        }
    }

    fn key(&mut self, code: KeyCode, mods: KeyModifiers) -> Vec<Action> {
        self.clock += Duration::from_millis(50);
        let now = self.clock;
        self.key_at(code, mods, KeyEventKind::Press, now)
    }

    fn type_str(&mut self, text: &str) {
        for ch in text.chars() {
            self.key(KeyCode::Char(ch), KeyModifiers::NONE);
        }
    }
}

#[test]
fn a_frame_wraps_the_draft_once_and_an_edit_or_a_new_width_wraps_it_again() {
    let mut fixture = Fixture::new(40);
    fixture.text("alpha beta gamma delta epsilon zeta eta theta iota kappa");
    let start = fixture.store.editor.row_builds();
    fixture.render(20);
    assert_eq!(
        fixture.store.editor.row_builds() - start,
        1,
        "size and draw share one wrap"
    );
    fixture.render(20);
    assert_eq!(
        fixture.store.editor.row_builds() - start,
        1,
        "a still frame wraps nothing"
    );
    fixture.render(30);
    assert_eq!(
        fixture.store.editor.row_builds() - start,
        2,
        "a new width wraps again"
    );
    fixture.type_str("!");
    let narrow = rows(&fixture.render(30));
    assert_eq!(
        fixture.store.editor.row_builds() - start,
        3,
        "an edit wraps again"
    );
    assert!(
        narrow.iter().any(|row| row.contains("kappa!")),
        "{narrow:?}"
    );
    let wrapped = fixture.store.editor.buffer.visual_lines(26);
    assert_eq!(
        *fixture.store.editor.visual_rows(26),
        wrapped,
        "the memo holds what a wrap gives"
    );
    // Moving the cursor across rows and re-rendering re-wraps nothing.
    fixture.render(30);
    let after_edit = fixture.store.editor.row_builds();
    fixture.key(KeyCode::Left, KeyModifiers::NONE);
    fixture.key(KeyCode::Up, KeyModifiers::NONE);
    fixture.key(KeyCode::Down, KeyModifiers::NONE);
    fixture.render(30);
    assert_eq!(
        fixture.store.editor.row_builds(),
        after_edit,
        "cursor movement and streaming redraws do not re-wrap unchanged text"
    );
}

/// A still frame with a 10,000-line draft: `cargo test -p octocode-tui ten_thousand_line_draft -- --ignored
/// --nocapture`. Prints the wrapped-row builds a frame costs and the wall time of 100 frames.
#[test]
#[ignore = "measurement, run explicitly"]
fn ten_thousand_line_draft_frame_cost() {
    let mut fixture = Fixture::new(40);
    let text = (0..10_000)
        .map(|line| format!("line {line} of a long draft with some words to wrap"))
        .collect::<Vec<_>>()
        .join("\n");
    fixture.text(&text);
    fixture.render(80);
    let before = fixture.store.editor.row_builds();
    fixture.render(80);
    let passes = fixture.store.editor.row_builds() - before;
    let start = Instant::now();
    for _ in 0..100 {
        fixture.render(80);
    }
    let total = start.elapsed();
    eprintln!(
        "10k-line draft: {passes} wrapped-row builds per frame, 100 frames in {total:?} ({:?} per frame)",
        total / 100
    );
}

/// The screen rows as text; the cell after a wide character belongs to it.
fn rows(buf: &Buffer) -> Vec<String> {
    (0..buf.area.height)
        .map(|y| {
            let mut line = String::new();
            let mut x = 0;
            while x < buf.area.width {
                let symbol = buf[(x, y)].symbol();
                line.push_str(symbol);
                x += u16::try_from(str_width(symbol).max(1)).unwrap_or(1);
            }
            line
        })
        .collect()
}

#[test]
fn draws_the_closed_box_with_its_label_and_hint() {
    let mut fixture = Fixture::new(30);
    let screen = rows(&fixture.render(60));
    assert_eq!(screen.len(), 3);
    assert!(screen[0].starts_with("╭── octocode ─"), "{}", screen[0]);
    assert!(screen[0].ends_with("──╮"));
    assert!(screen[1].starts_with("│ ") && screen[1].ends_with(" │"));
    assert!(screen[1].contains("Ask about any code · / commands · @ files · ! shell"));
    assert!(screen[2].starts_with("╰─") && screen[2].ends_with("─╯"));
    // The hint drops parts from the end to fit.
    let narrow = rows(&fixture.render(40));
    assert!(narrow[1].contains("Ask about any code · / commands"));
    assert!(!narrow[1].contains("@ files"));
    // Typing removes it.
    fixture.type_str("x");
    assert!(!rows(&fixture.render(60))[1].contains("Ask about"));
}

#[test]
fn below_24_columns_plain_rules_remain() {
    let mut fixture = Fixture::new(30);
    let screen = rows(&fixture.render(20));
    assert_eq!(screen[0], "─".repeat(20));
    assert_eq!(screen[2], "─".repeat(20));
    assert!(!screen[1].contains("Ask about"));
    let boxed = rows(&fixture.render(24));
    assert!(boxed[0].starts_with("╭─"));
}

#[test]
fn shell_drafts_are_labelled_and_tinted() {
    let mut fixture = Fixture::new(30);
    fixture.text("!ls");
    let buf = fixture.render(60);
    assert!(rows(&buf)[0].contains(" ! shell "));
    // The text ink: a theme that keeps the terminal's own foreground sets no colour, which a cell holds as `Reset`.
    let ink = |token| fixture.theme.style(token).fg.unwrap_or(Color::Reset);
    assert_eq!(buf[(0, 0)].fg, ink(Token::BashMode));
    assert_eq!(ink(Token::BashMode), ink(Token::Text));
    assert_ne!(
        ink(Token::BashMode),
        ink(Token::Border),
        "shell mode is told apart"
    );
    fixture.text("!!ls");
    assert!(rows(&fixture.render(60))[0].contains(" !! shell · no context "));
    fixture.text("hi");
    assert_eq!(
        fixture.render(60)[(0, 0)].style().fg,
        fixture.theme.style(Token::Border).fg
    );
}

#[test]
fn wraps_words_and_wide_characters_inside_the_box() {
    let mut fixture = Fixture::new(40);
    fixture.text("hello wide world 你好世界 and more words after that");
    for width in [24u16, 30, 60] {
        let screen = rows(&fixture.render(width));
        assert!(screen.len() >= 3);
        for line in &screen {
            assert_eq!(str_width(line), usize::from(width), "{line:?}");
        }
    }
    let screen = rows(&fixture.render(24));
    assert!(screen[1].contains("hello"));
    assert!(screen.iter().any(|line| line.contains("好世界")));
    // The box grows with the text up to the row cap, then scrolls.
    let ctx_rows = screen.len();
    fixture.text(&"word ".repeat(100));
    assert!(rows(&fixture.render(24)).len() > ctx_rows);
}

#[test]
fn long_drafts_scroll_with_marks_in_the_borders() {
    let mut fixture = Fixture::new(24);
    let text = (0..12)
        .map(|n| format!("line {n}"))
        .collect::<Vec<_>>()
        .join("\n");
    fixture.text(&text);
    let screen = rows(&fixture.render(40));
    // 30% of 24 rows is 7 text rows; the cursor is at the end.
    assert_eq!(screen.len(), 9);
    assert!(screen[0].contains("↑ 5 more"), "{}", screen[0]);
    assert!(screen[1].contains("line 5"));
    assert!(screen[7].contains("line 11"));
    assert!(screen[8].starts_with("╰─") && !screen[8].contains("more"));
    fixture.apply(vec![Action::Editor(EditorAction::SetCursor(0))]);
    fixture.view.editor.scroll = 0;
    let screen = rows(&fixture.render(40));
    assert!(screen[0].contains("octocode"));
    assert!(screen[8].contains("↓ 5 more"), "{}", screen[8]);
    // At least five rows however short the terminal.
    let mut short = Fixture::new(10);
    short.text(&text);
    assert_eq!(rows(&short.render(40)).len(), 7);
}

#[test]
fn a_running_status_takes_the_top_border_in_place_of_the_label() {
    let mut fixture = Fixture::new(30);
    fixture.store.session.streaming = true;
    fixture.store.status.working = Some(crate::store::status::Working {
        run_id: None,
        started: Instant::now(),
        started_wall: None,
    });
    let screen = rows(&fixture.render(60));
    assert_eq!(screen.len(), 3, "no row of its own above the box");
    assert!(screen[0].starts_with("╭──"), "{}", screen[0]);
    assert!(
        screen[0].contains("Working") && screen[0].ends_with("──╮"),
        "{}",
        screen[0]
    );
    assert!(!screen[0].contains("octocode"), "{}", screen[0]);
    // Scrolled-off rows show as the overflow label next to it.
    let text = (0..12)
        .map(|n| format!("line {n}"))
        .collect::<Vec<_>>()
        .join("\n");
    fixture.text(&text);
    let screen = rows(&fixture.render(60));
    assert!(
        screen[0].contains("Working") && screen[0].contains(" ↑ ") && screen[0].contains(" more "),
        "{}",
        screen[0]
    );
    // The run ends: the label returns.
    fixture.store.session.streaming = false;
    fixture.store.status.working = None;
    fixture.view.editor.scroll = 0;
    fixture.apply(vec![Action::Editor(EditorAction::SetCursor(0))]);
    assert!(rows(&fixture.render(60))[0].contains("octocode"));
    // The phase line (no run of the session's own) has its own row above: the border keeps its label.
    fixture.text("");
    fixture.store.session.phase = Some(crate::protocol::Phase::Waiting(
        crate::protocol::PhaseWaiting {
            agents: 2,
            queued: 0,
            bash: 0,
            external: 0,
            names: None,
            words: Some("Waiting on 2 agents".to_string()),
        },
    ));
    let top = &rows(&fixture.render(60))[0];
    assert!(
        top.starts_with("╭── octocode ─") && !top.contains("Waiting"),
        "{top}"
    );
}

#[test]
fn scroll_borders_shrink_to_fit() {
    assert_eq!(
        scroll_border("↑", 3, 20),
        format!("{}{}{}", "─".repeat(5), " ↑ 3 more ", "─".repeat(5))
    );
    assert_eq!(str_width(&scroll_border("↓", 12, 12)), 12);
    assert!(scroll_border("↓", 12, 12).starts_with("─── ↓ 12"));
    let tiny = scroll_border("↓", 12, 6);
    assert_eq!(str_width(&tiny), 6);
    assert!(tiny.ends_with('…'));
    assert_eq!(scroll_border("↓", 1, 0), "");
}

#[test]
fn the_cursor_is_reverse_video_under_the_text_or_after_it() {
    let mut fixture = Fixture::new(30);
    fixture.text("abc");
    let buf = fixture.render(40);
    assert!(
        buf[(5, 1)].modifier.contains(Modifier::REVERSED),
        "cursor after the text"
    );
    fixture.apply(vec![Action::Editor(EditorAction::Left)]);
    let buf = fixture.render(40);
    assert!(buf[(4, 1)].modifier.contains(Modifier::REVERSED));
    assert!(!buf[(5, 1)].modifier.contains(Modifier::REVERSED));
    assert!(fixture.view.cursor.is_some());
    // A wide character is reversed over both cells.
    fixture.text("你b");
    fixture.apply(vec![Action::Editor(EditorAction::Home)]);
    let buf = fixture.render(40);
    assert!(buf[(2, 1)].modifier.contains(Modifier::REVERSED));
    assert!(buf[(3, 1)].modifier.contains(Modifier::REVERSED));
}

#[test]
fn the_cursor_and_border_dim_while_the_terminal_is_unfocused() {
    let mut fixture = Fixture::new(30);
    fixture.text("abc");
    fixture.store.app.focused = false;
    let buf = fixture.render(40);
    assert!(!buf[(5, 1)].modifier.contains(Modifier::REVERSED));
    assert!(buf[(5, 1)].modifier.contains(Modifier::UNDERLINED));
    assert_eq!(
        buf[(0, 0)].style().fg,
        fixture.theme.style(Token::BorderMuted).fg
    );
    assert!(
        fixture.view.cursor.is_none(),
        "no hardware cursor unfocused"
    );
    // Focused with the terminal's own cursor shown, the cell is left plain and the cursor is placed.
    fixture.store.app.focused = true;
    fixture.store.session.meta.settings.show_hardware_cursor = true;
    let buf = fixture.render(40);
    assert!(!buf[(5, 1)].modifier.contains(Modifier::REVERSED));
    assert_eq!(
        fixture.view.cursor.map(|cursor| cursor.position),
        Some(Position { x: 5, y: 1 })
    );
}

#[test]
fn the_hint_outlives_notices_and_leaves_with_the_conversation() {
    let mut fixture = Fixture::new(30);
    fixture
        .store
        .notice(NoticeLevel::Warning, "Using the fallback model");
    assert!(rows(&fixture.render(60))[1].contains("Ask about any code"));
    // A run hides it, and so does a message.
    fixture.store.session.streaming = true;
    assert!(!rows(&fixture.render(60))[1].contains("Ask about"));
    fixture.store.session.streaming = false;
    let message: crate::protocol::Message = serde_json::from_value(serde_json::json!({
        "id": "m1", "role": "user", "text": "hi", "complete": true
    }))
    .expect("a message");
    let key = fixture.store.transcript.key_after_last();
    fixture.store.transcript.upsert(
        crate::store::CellId::Message("m1".to_string()),
        key,
        crate::store::CellBody::Message(Box::new(message)),
    );
    assert!(!rows(&fixture.render(60))[1].contains("Ask about"));
}

#[test]
fn the_hint_keeps_inside_the_box_with_padding() {
    let mut fixture = Fixture::new(30);
    fixture.store.session.meta.settings.editor_padding_x = 3;
    for width in [24u16, 30, 60] {
        let screen = rows(&fixture.render(width));
        assert!(screen[1].ends_with(" │"), "{width}: {:?}", screen[1]);
        assert!(screen[1].contains("Ask about"), "{width}: {:?}", screen[1]);
        assert_eq!(str_width(&screen[1]), usize::from(width));
    }
}

#[test]
fn clicks_on_a_marker_wider_than_the_row_land_on_its_start() {
    let mut fixture = Fixture::new(30);
    let big = (0..40)
        .map(|n| format!("line {n}"))
        .collect::<Vec<_>>()
        .join("\n");
    fixture.apply(vec![Action::Editor(EditorAction::Paste(big))]);
    fixture.type_str("z");
    // At 24 columns the text wraps to 19: `[paste #1 +40 lines]` (20 wide) takes two rows.
    let screen = rows(&fixture.render(24));
    assert!(screen.len() >= 4, "{screen:?}");
    let click = |x, y| PointerEvent::Click {
        target: Target::Editor,
        pos: Position { x, y },
    };
    for (x, y) in [(3, 1), (10, 1), (2, 2), (4, 2)] {
        let actions = handle_pointer(&mut fixture.view, &click(x, y), &fixture.store);
        assert_eq!(
            actions,
            vec![Action::Editor(EditorAction::SetCursor(0))],
            "({x}, {y})"
        );
    }
    // The text after the marker on its last row is still addressable.
    let marker = "[paste #1 +40 lines]".len();
    let after = screen[2].find('z').map(|at| str_width(&screen[2][..at]));
    let column = u16::try_from(after.unwrap_or(0)).unwrap_or(0);
    let actions = handle_pointer(&mut fixture.view, &click(column, 2), &fixture.store);
    assert_eq!(
        actions,
        vec![Action::Editor(EditorAction::SetCursor(marker))]
    );
}

/// Ctrl+C on a draft only clears it (no exit hint: another press never quits then); on an empty editor the exit note shows.
#[test]
fn ctrl_c_on_a_draft_says_up_restores_it() {
    let mut fixture = Fixture::new(30);
    fixture.text("line one\nline two");
    fixture.key(KeyCode::Char('c'), KeyModifiers::CONTROL);
    assert!(fixture.store.editor.is_empty());
    assert!(fixture.view.last_ctrl_c.is_none());
    let screen = rows(&fixture.render(60));
    assert!(
        !screen.iter().any(|row| row.contains("again to exit")),
        "{screen:?}"
    );
    fixture.view.last_ctrl_c = None;
    fixture.key(KeyCode::Up, KeyModifiers::NONE);
    assert_eq!(fixture.store.editor.text(), "line one\nline two");
    fixture.apply(vec![Action::Editor(EditorAction::Clear)]);
    fixture.view.last_ctrl_c = None;
    let actions = fixture.key(KeyCode::Char('c'), KeyModifiers::CONTROL);
    assert!(actions.is_empty(), "{actions:?}");
    let screen = rows(&fixture.render(60));
    assert!(
        screen
            .iter()
            .any(|row| row.contains(" ctrl+c again to exit ") && !row.contains("cleared")),
        "{screen:?}"
    );
}

#[test]
fn the_exit_note_takes_the_bottom_rule_for_a_second() {
    let mut fixture = Fixture::new(30);
    fixture.view.last_ctrl_c = Some(Instant::now());
    let screen = rows(&fixture.render(50));
    assert!(
        screen[2].contains(" ctrl+c again to exit "),
        "{}",
        screen[2]
    );
    let ctx = Ctx::new(&fixture.store, &fixture.theme, Instant::now(), 0.0);
    assert!(Editor.next_frame_in(&ctx, &fixture.view).is_some());
    fixture.view.last_ctrl_c = Some(Instant::now() - Duration::from_millis(1500));
    let screen = rows(&fixture.render(50));
    assert!(!screen[2].contains("again"));
    let ctx = Ctx::new(&fixture.store, &fixture.theme, Instant::now(), 0.0);
    assert_eq!(Editor.next_frame_in(&ctx, &fixture.view), None);
}

#[test]
fn prose_words_matching_skills_are_never_highlighted_and_preserve_streaming_steer_hint() {
    let mut fixture = Fixture::new(30);
    fixture.store.session.commands = vec![crate::protocol::CommandEntry {
        name: "octocode-debugging".to_string(),
        source: crate::protocol::CommandSource::Skill,
        triggers: vec!["crash".to_string()],
        ..Default::default()
    }];
    fixture.text("please debug this crash");
    let buf = fixture.render(70);
    let screen = rows(&buf);
    assert!(!screen[2].contains('→'), "{}", screen[2]);
    let text_fg = fixture
        .theme
        .style(Token::Text)
        .fg
        .unwrap_or(ratatui::style::Color::Reset);
    for x in 3..25 {
        assert_eq!(buf[(x, 1)].fg, text_fg);
    }
    // Streaming steer/follow-up hint remains visible even when typing words that match skills.
    fixture.store.session.streaming = true;
    let streaming_rows = rows(&fixture.render(70));
    assert!(
        streaming_rows[2].contains("enter steer")
            && streaming_rows[2].contains("alt+enter follow-up"),
        "{}",
        streaming_rows[2]
    );
    // And ctrl+c exit note still takes the bottom rule first.
    fixture.view.last_ctrl_c = Some(Instant::now());
    assert!(rows(&fixture.render(70))[2].contains("again to exit"));
}

#[test]
fn clipboard_file_paths_are_joined_quoted_and_spaced_from_the_text_around_them() {
    let paths = ["/a/b.png".to_string(), "/a b/c.txt".to_string()];
    assert_eq!(
        file_paths_text(&paths, false, None, None).as_deref(),
        Ok("/a/b.png\n/a b/c.txt")
    );
    // A `!` draft takes them quoted on one line.
    assert_eq!(
        file_paths_text(&paths, true, None, None).as_deref(),
        Ok("/a/b.png '/a b/c.txt'")
    );
    // A space separates them from a word on either side, not from a blank.
    assert_eq!(
        file_paths_text(&paths[..1], false, Some('x'), Some('y')).as_deref(),
        Ok(" /a/b.png ")
    );
    assert_eq!(
        file_paths_text(&paths[..1], false, Some(' '), None).as_deref(),
        Ok("/a/b.png")
    );
    assert!(file_paths_text(&["/a\u{1b}b".to_string()], false, None, None).is_err());
}

#[test]
fn ctrl_v_asks_for_the_clipboard_off_the_event_loop() {
    let mut fixture = Fixture::new(30);
    fixture.type_str("ab");
    fixture.apply(vec![Action::Editor(EditorAction::SetCursor(1))]);
    let context = PasteContext {
        shell: false,
        before: Some('a'),
        after: Some('b'),
        takes_images: false,
    };
    // The key only asks: the clipboard is read where the effect runs, never in the key handler.
    assert_eq!(
        fixture.key(KeyCode::Char('v'), KeyModifiers::CONTROL),
        vec![Action::PasteClipboard(context.clone())]
    );
    assert_eq!(fixture.store.editor.buffer.text(), "ab");
    assert_eq!(
        crate::store::reduce(&mut fixture.store, Action::PasteClipboard(context.clone())),
        vec![crate::store::Effect::PasteClipboard(context)]
    );
}

#[test]
fn clicks_place_the_cursor_on_the_grapheme_under_the_pointer() {
    let mut fixture = Fixture::new(30);
    fixture.text("ab\n你好");
    fixture.render(40);
    let region = fixture
        .view
        .interact
        .by_target(&Target::Editor)
        .map(|region| region.rect);
    assert!(region.is_some());
    let click = |x, y| PointerEvent::Click {
        target: Target::Editor,
        pos: Position { x, y },
    };
    // Row 0 is `ab`, columns start at x = 2.
    let actions = handle_pointer(&mut fixture.view, &click(3, 1), &fixture.store);
    assert_eq!(actions, vec![Action::Editor(EditorAction::SetCursor(1))]);
    // The second cell of a wide character belongs to it.
    let actions = handle_pointer(&mut fixture.view, &click(5, 2), &fixture.store);
    assert_eq!(actions, vec![Action::Editor(EditorAction::SetCursor(6))]);
    // Past the end of the row: the end of the text.
    let actions = handle_pointer(&mut fixture.view, &click(30, 1), &fixture.store);
    assert_eq!(actions, vec![Action::Editor(EditorAction::SetCursor(2))]);
    // Outside the text rows nothing moves.
    assert!(handle_pointer(&mut fixture.view, &click(3, 0), &fixture.store).is_empty());
}

#[test]
fn typing_moves_and_the_question_mark_follow_the_node_rules() {
    let mut fixture = Fixture::new(30);
    let opened = fixture.key(KeyCode::Char('?'), KeyModifiers::SHIFT);
    assert!(matches!(
        opened.as_slice(),
        [Action::Overlay(OverlayAction::Open(OverlayKind::Hotkeys))]
    ));
    assert!(fixture.store.editor.is_empty());
    fixture.type_str("why");
    fixture.key(KeyCode::Char('?'), KeyModifiers::SHIFT);
    assert_eq!(fixture.store.editor.text(), "why?");
    // Shift+Space types a space; an Alt chord inserts nothing.
    fixture.key(KeyCode::Char(' '), KeyModifiers::SHIFT);
    fixture.key(KeyCode::Char('z'), KeyModifiers::ALT);
    assert_eq!(fixture.store.editor.text(), "why? ");
}

#[test]
fn enter_submits_but_a_trailing_backslash_makes_a_newline() {
    let mut fixture = Fixture::new(30);
    fixture.type_str("one\\");
    let actions = fixture.key(KeyCode::Enter, KeyModifiers::NONE);
    assert_eq!(actions.len(), 2);
    assert_eq!(fixture.store.editor.text(), "one\n");
    fixture.type_str("two");
    let actions = fixture.key(KeyCode::Enter, KeyModifiers::NONE);
    assert!(matches!(
        actions.as_slice(),
        [Action::Submit(crate::store::SubmitKind::Default)]
    ));
    let follow = fixture.key(KeyCode::Enter, KeyModifiers::ALT);
    assert!(matches!(
        follow.as_slice(),
        [Action::Submit(crate::store::SubmitKind::FollowUp)]
    ));
    // Shift+Enter and Ctrl+J are newlines.
    fixture.type_str("a");
    fixture.key(KeyCode::Enter, KeyModifiers::SHIFT);
    fixture.key(KeyCode::Char('j'), KeyModifiers::CONTROL);
    assert_eq!(fixture.store.editor.text(), "a\n\n");
}

#[test]
fn a_burst_of_keys_ending_in_enter_is_a_paste() {
    let mut fixture = Fixture::new(30);
    let start = Instant::now();
    // On by default: a rapid multi-char burst ending in Enter inserts a newline instead of submitting.
    assert!(fixture.view.editor.burst_detection);
    for (n, ch) in "abcdefgh".chars().enumerate() {
        fixture.key_at(
            KeyCode::Char(ch),
            KeyModifiers::NONE,
            KeyEventKind::Press,
            start + Duration::from_millis(n as u64),
        );
    }
    fixture.key_at(
        KeyCode::Enter,
        KeyModifiers::NONE,
        KeyEventKind::Press,
        start + Duration::from_millis(9),
    );
    assert_eq!(fixture.store.editor.text(), "abcdefgh\n");
    // A human pause then Enter submits.
    let actions = fixture.key_at(
        KeyCode::Enter,
        KeyModifiers::NONE,
        KeyEventKind::Press,
        start + Duration::from_millis(900),
    );
    assert!(matches!(actions.as_slice(), [Action::Submit(_)]));
    // When burst detection is explicitly turned off, a rapid burst ending in Enter submits.
    fixture.view.editor.burst_detection = false;
    for (n, ch) in "abcdefgh".chars().enumerate() {
        fixture.key_at(
            KeyCode::Char(ch),
            KeyModifiers::NONE,
            KeyEventKind::Press,
            start + Duration::from_millis(1000 + n as u64),
        );
    }
    let actions = fixture.key_at(
        KeyCode::Enter,
        KeyModifiers::NONE,
        KeyEventKind::Press,
        start + Duration::from_millis(1009),
    );
    assert!(matches!(actions.as_slice(), [Action::Submit(_)]));
    // Even with burst detection on, a single-line `/slash` command (e.g. `/model` typed during
    // the 100 ms startup terminal probe) submits on Enter instead of inserting a trailing newline.
    fixture.view.editor.burst_detection = true;
    for (n, ch) in "/model".chars().enumerate() {
        fixture.key_at(
            KeyCode::Char(ch),
            KeyModifiers::NONE,
            KeyEventKind::Press,
            start + Duration::from_millis(2000 + n as u64),
        );
    }
    let actions = fixture.key_at(
        KeyCode::Enter,
        KeyModifiers::NONE,
        KeyEventKind::Press,
        start + Duration::from_millis(2006),
    );
    assert!(matches!(actions.as_slice(), [Action::Submit(_)]));
}

#[test]
fn the_escape_chain() {
    let mut fixture = Fixture::new(30);
    let start = Instant::now();
    let esc = |fixture: &mut Fixture, at: Duration| {
        fixture.key_at(
            KeyCode::Esc,
            KeyModifiers::NONE,
            KeyEventKind::Press,
            start + at,
        )
    };
    // Empty editor: one Esc does nothing, a second within 500 ms opens the tree (the default).
    assert!(esc(&mut fixture, Duration::ZERO).is_empty());
    let second = esc(&mut fixture, Duration::from_millis(300));
    assert!(matches!(
        second.as_slice(),
        [Action::Overlay(OverlayAction::Open(
            OverlayKind::TreePicker
        ))]
    ));
    // A third press starts over.
    assert!(esc(&mut fixture, Duration::from_millis(400)).is_empty());
    // Presses further apart than 500 ms are no gesture.
    assert!(esc(&mut fixture, Duration::from_millis(1500)).is_empty());
    // `fork` and `none`.
    fixture.store.session.meta.settings.double_escape_action = "fork".to_string();
    esc(&mut fixture, Duration::from_millis(3000));
    let fork = esc(&mut fixture, Duration::from_millis(3100));
    assert!(matches!(
        fork.as_slice(),
        [Action::Overlay(OverlayAction::Open(
            OverlayKind::ForkPicker
        ))]
    ));
    fixture.store.session.meta.settings.double_escape_action = "none".to_string();
    esc(&mut fixture, Duration::from_millis(5000));
    assert!(esc(&mut fixture, Duration::from_millis(5100)).is_empty());
    // A draft is left alone, shell mode is left by Esc.
    fixture.store.session.meta.settings.double_escape_action = "tree".to_string();
    fixture.text("!ls");
    esc(&mut fixture, Duration::from_millis(7000));
    assert!(fixture.store.editor.is_empty());
    fixture.type_str("draft");
    esc(&mut fixture, Duration::from_millis(8000));
    assert!(esc(&mut fixture, Duration::from_millis(8100)).is_empty());
    assert_eq!(fixture.store.editor.text(), "draft");
}

#[test]
fn an_alt_escape_chord_is_no_double_escape() {
    let mut fixture = Fixture::new(30);
    let start = Instant::now();
    // Kitty reports Alt+Esc as a chord; Node binds nothing to it, so it neither interrupts nor opens the tree.
    let chord = fixture.key_at(KeyCode::Esc, KeyModifiers::ALT, KeyEventKind::Press, start);
    assert!(chord.is_empty(), "{chord:?}");
    let first = fixture.key_at(KeyCode::Esc, KeyModifiers::NONE, KeyEventKind::Press, start);
    assert!(first.is_empty());
    let second = fixture.key_at(
        KeyCode::Esc,
        KeyModifiers::NONE,
        KeyEventKind::Press,
        start + Duration::from_millis(100),
    );
    assert!(matches!(
        second.as_slice(),
        [Action::Overlay(OverlayAction::Open(
            OverlayKind::TreePicker
        ))]
    ));
}

#[test]
fn a_legacy_ctrl_minus_undoes_and_a_legacy_ctrl_bracket_jumps() {
    let mut fixture = Fixture::new(30);
    fixture.type_str("ab cd");
    // Without the kitty protocol 0x1f arrives as Ctrl+7: Node's `ctrl+-`.
    fixture.key(KeyCode::Char('7'), KeyModifiers::CONTROL);
    assert_eq!(fixture.store.editor.text(), "ab");
    // ESC 0x1d is Alt+Ctrl+5: `ctrl+alt+]`, the backward jump.
    fixture.key(
        KeyCode::Char('5'),
        KeyModifiers::CONTROL | KeyModifiers::ALT,
    );
    fixture.key(KeyCode::Char('a'), KeyModifiers::NONE);
    assert_eq!(fixture.store.editor.buffer.cursor(), 0);
    assert_eq!(fixture.store.editor.text(), "ab");
}

/// Esc with `fixture`'s queue: the `clear_queue` request it sends, by id.
fn escape_clear_request(fixture: &mut Fixture) -> String {
    let event = KeyEvent::new_with_kind(KeyCode::Esc, KeyModifiers::NONE, KeyEventKind::Press);
    let KeyOutcome::Consumed(actions) =
        handle_key_at(&mut fixture.view, &event, &fixture.store, Instant::now())
    else {
        panic!("Esc passed");
    };
    let mut cleared = None;
    for action in actions {
        for effect in reduce(&mut fixture.store, action) {
            if let crate::store::Effect::Send(crate::protocol::ClientFrame::Rpc {
                id,
                command: RpcCommand::ClearQueue,
            }) = effect
            {
                cleared = Some(id);
            }
        }
    }
    cleared.expect("Esc sends clear_queue")
}

fn host(fixture: &mut Fixture, frame: serde_json::Value) {
    let frame: crate::protocol::HostFrame = serde_json::from_value(frame).expect("host frame");
    reduce(&mut fixture.store, Action::Host(frame));
}

#[test]
fn a_stop_of_a_preparing_prompt_puts_what_it_withdrew_before_the_draft() {
    // No run id yet: Esc asks the host to stop the session's work, and its answer carries the withdrawn texts.
    for answer in [
        serde_json::json!({"withdrawn": ["first", "second"]}),
        serde_json::json!({"withdrawn": ["first", "second"], "extra": 1}),
    ] {
        let mut fixture = Fixture::new(30);
        fixture.store.session.session_id = "s1".to_string();
        fixture.store.session.phase = Some(crate::protocol::Phase::Working(
            crate::protocol::PhaseWorking {
                activity: None,
                words: None,
            },
        ));
        fixture.text("draft");
        let effects = reduce(&mut fixture.store, Action::Interrupt);
        let Some(crate::store::Effect::Send(crate::protocol::ClientFrame::Invoke {
            id, op, ..
        })) = effects.into_iter().next()
        else {
            panic!("no stop");
        };
        assert_eq!(op, crate::protocol::InvokeOp::StopActiveWork);
        host(
            &mut fixture,
            serde_json::json!({"type": "response", "id": id, "ok": true, "data": answer}),
        );
        assert_eq!(fixture.store.editor.text(), "first\n\nsecond\n\ndraft");
    }
    // An answer without texts (a null, an empty list) leaves the draft alone.
    for answer in [
        serde_json::Value::Null,
        serde_json::json!({"withdrawn": []}),
    ] {
        let mut fixture = Fixture::new(30);
        fixture.store.session.session_id = "s1".to_string();
        fixture.store.session.phase = Some(crate::protocol::Phase::Working(
            crate::protocol::PhaseWorking {
                activity: None,
                words: None,
            },
        ));
        fixture.text("draft");
        let effects = reduce(&mut fixture.store, Action::Interrupt);
        let Some(crate::store::Effect::Send(crate::protocol::ClientFrame::Invoke { id, .. })) =
            effects.into_iter().next()
        else {
            panic!("no stop");
        };
        host(
            &mut fixture,
            serde_json::json!({"type": "response", "id": id, "ok": true, "data": answer}),
        );
        assert_eq!(fixture.store.editor.text(), "draft");
        assert!(
            !fixture.store.transcript.visible().any(|cell| matches!(
                &cell.body,
                crate::store::transcript::CellBody::Notice(notice)
                    if notice.level == crate::store::transcript::NoticeLevel::Error
            )),
            "a null answer is accepted without an error"
        );
    }
}

#[test]
fn escape_restores_every_queued_message_whole() {
    // Twelve queued: eleven in the session (one longer than a preview carries) and one the bridge holds.
    let long = "long ".repeat(400);
    let mut steering: Vec<String> = (1..=8).map(|n| format!("steer {n}")).collect();
    steering[2] = long.clone();
    let follow_up: Vec<String> = (1..=3).map(|n| format!("follow {n}")).collect();
    let held = "held during compaction".to_string();

    let mut fixture = Fixture::new(30);
    fixture.store.session.streaming = true;
    let item = |id: String, mode: &str, text: &String| {
        serde_json::json!({
            "id": id, "mode": mode, "text": text, "imageCount": 0, "source": "interactive", "carried": false
        })
    };
    let items: Vec<serde_json::Value> = steering
        .iter()
        .enumerate()
        .map(|(n, text)| item(format!("s{n}"), "steer", text))
        .chain(std::iter::once(item("held-1".to_string(), "steer", &held)))
        .chain(
            follow_up
                .iter()
                .enumerate()
                .map(|(n, text)| item(format!("f{n}"), "followUp", text)),
        )
        .collect();
    host(
        &mut fixture,
        serde_json::json!({ "type": "host.queue", "items": items, "compacting": false }),
    );
    fixture.text("draft");

    let id = escape_clear_request(&mut fixture);
    assert_eq!(fixture.store.editor.text(), "draft");
    // The host's answer: its queues, then the held lines of each kind.
    let mut cleared = steering.clone();
    cleared.push(held.clone());
    host(
        &mut fixture,
        serde_json::json!({
            "type": "response", "id": id, "ok": true,
            "data": {"steering": cleared, "followUp": follow_up}
        }),
    );

    let mut expected = cleared;
    expected.extend(follow_up);
    assert_eq!(expected.len(), 12);
    expected.push("draft".to_string());
    let restored = fixture.store.editor.expanded_text();
    assert_eq!(restored, expected.join("\n\n"));
    assert!(restored.contains(long.trim_end()) && !restored.contains("preview shortened"));
}

#[test]
fn escape_takes_back_a_line_only_the_bridge_holds() {
    let mut fixture = Fixture::new(30);
    host(
        &mut fixture,
        serde_json::json!({
            "type": "host.queue", "compacting": false,
            "items": [{"id": "held-1", "mode": "followUp", "text": "carried over", "imageCount": 0, "source": "interactive", "carried": true}]
        }),
    );
    let id = escape_clear_request(&mut fixture);
    host(
        &mut fixture,
        serde_json::json!({
            "type": "response", "id": id, "ok": true,
            "data": {"steering": [], "followUp": ["carried over"]}
        }),
    );
    assert_eq!(fixture.store.editor.text(), "carried over");
}

#[test]
fn a_stop_that_withdrew_the_queue_puts_it_before_the_draft() {
    // The Stop reached the host before `clear_queue`: its receipt carries the session's messages.
    let mut fixture = Fixture::new(30);
    fixture.store.session.session_id = "s1".to_string();
    fixture.store.session.streaming = true;
    fixture.store.session.run_id = Some("run-1".to_string());
    fixture.text("draft");
    let effects = reduce(&mut fixture.store, Action::Interrupt);
    let Some(crate::store::Effect::Send(crate::protocol::ClientFrame::App { id, .. })) =
        effects.into_iter().next()
    else {
        panic!("no abort");
    };
    host(
        &mut fixture,
        serde_json::json!({
            "type": "response", "id": id, "ok": true,
            "data": {"id": id, "status": "completed", "withdrawn": ["first", "second"]}
        }),
    );
    assert_eq!(fixture.store.editor.text(), "first\n\nsecond\n\ndraft");
}

#[test]
fn escape_interrupts_a_run_and_the_burst_after_it_is_no_gesture() {
    let mut fixture = Fixture::new(30);
    fixture.store.session.streaming = true;
    fixture.store.status.queue_view = crate::store::queue::QueueView::of_texts(&["next"], &[]);
    let start = Instant::now();
    let actions = fixture.key_at(KeyCode::Esc, KeyModifiers::NONE, KeyEventKind::Press, start);
    assert!(actions.contains(&Action::Interrupt));
    assert!(actions.contains(&Action::Send(Outgoing::Rpc(RpcCommand::ClearQueue))));
    // The previews are never what is restored: the text comes with the host's answer.
    assert_eq!(fixture.store.editor.text(), "");
    // The run stopped; Esc presses right after belong to the burst.
    fixture.store.session.streaming = false;
    fixture.store.status.queue_view = crate::store::queue::QueueView::default();
    fixture.apply(vec![Action::Editor(EditorAction::Clear)]);
    for step in [100, 250, 400] {
        let actions = fixture.key_at(
            KeyCode::Esc,
            KeyModifiers::NONE,
            KeyEventKind::Press,
            start + Duration::from_millis(step),
        );
        assert!(actions.is_empty(), "{actions:?}");
    }
}

fn ctrl_c_at(fixture: &mut Fixture, at: Instant) -> Vec<Action> {
    fixture.key_at(
        KeyCode::Char('c'),
        KeyModifiers::CONTROL,
        KeyEventKind::Press,
        at,
    )
}

#[test]
fn ctrl_c_on_a_draft_while_busy_clears_without_aborting() {
    let mut fixture = Fixture::new(30);
    fixture.store.session.streaming = true;
    fixture.type_str("draft");
    let actions = ctrl_c_at(&mut fixture, Instant::now());
    assert!(fixture.store.editor.is_empty());
    assert!(actions.contains(&Action::Editor(EditorAction::Clear)));
    assert!(!actions.contains(&Action::Interrupt), "{actions:?}");
}

#[test]
fn rapid_double_ctrl_c_with_a_draft_clears_and_never_quits() {
    let mut fixture = Fixture::new(30);
    let start = Instant::now();
    fixture.type_str("draft");
    let first = ctrl_c_at(&mut fixture, start);
    assert!(fixture.store.editor.is_empty());
    assert!(first.contains(&Action::Editor(EditorAction::Clear)));
    // The draft is gone, so the second press only arms the exit.
    let second = ctrl_c_at(&mut fixture, start + Duration::from_millis(100));
    assert!(!second.contains(&Action::Quit), "{second:?}");
    // A draft typed in between is cleared, not quit on.
    fixture.type_str("again");
    let third = ctrl_c_at(&mut fixture, start + Duration::from_millis(200));
    assert!(!third.contains(&Action::Quit), "{third:?}");
    assert!(fixture.store.editor.is_empty());
}

#[test]
fn rapid_double_ctrl_c_on_an_empty_busy_editor_aborts_and_never_quits() {
    let mut fixture = Fixture::new(30);
    let start = Instant::now();
    fixture.store.session.streaming = true;
    let first = ctrl_c_at(&mut fixture, start);
    assert!(first.contains(&Action::Interrupt), "{first:?}");
    assert!(fixture.view.last_ctrl_c.is_none());
    let second = ctrl_c_at(&mut fixture, start + Duration::from_millis(100));
    assert!(!second.contains(&Action::Quit), "{second:?}");
}

#[test]
fn double_ctrl_c_on_an_empty_idle_editor_within_a_second_quits() {
    let mut fixture = Fixture::new(30);
    let start = Instant::now();
    let first = ctrl_c_at(&mut fixture, start);
    assert!(first.is_empty(), "{first:?}");
    assert!(fixture.view.last_ctrl_c.is_some());
    let second = ctrl_c_at(&mut fixture, start + Duration::from_millis(800));
    assert_eq!(second, vec![Action::Quit]);
    // Further apart than a second it starts over.
    let late = ctrl_c_at(&mut fixture, start + Duration::from_millis(3000));
    assert!(!late.contains(&Action::Quit));
}

#[test]
fn ctrl_d_exits_only_on_an_empty_editor() {
    let mut fixture = Fixture::new(30);
    assert!(
        fixture
            .key(KeyCode::Char('d'), KeyModifiers::CONTROL)
            .is_empty(),
        "passes to the global exit"
    );
    fixture.type_str("ab");
    fixture.key(KeyCode::Home, KeyModifiers::NONE);
    fixture.key(KeyCode::Char('d'), KeyModifiers::CONTROL);
    assert_eq!(fixture.store.editor.text(), "b");
}

#[test]
fn shift_tab_cycles_the_permission_once_per_press() {
    let mut fixture = Fixture::new(30);
    let press = fixture.key(KeyCode::BackTab, KeyModifiers::SHIFT);
    assert!(matches!(
        press.as_slice(),
        [Action::Send(Outgoing::PermissionCycle)]
    ));
    let held = fixture.key_at(
        KeyCode::BackTab,
        KeyModifiers::SHIFT,
        KeyEventKind::Repeat,
        Instant::now(),
    );
    assert!(held.is_empty());
    let released = fixture.key_at(
        KeyCode::BackTab,
        KeyModifiers::SHIFT,
        KeyEventKind::Release,
        Instant::now(),
    );
    assert!(released.is_empty());
    // A held Ctrl+T is swallowed; a press passes on to the global toggle.
    let repeat = KeyEvent::new_with_kind(
        KeyCode::Char('t'),
        KeyModifiers::CONTROL,
        KeyEventKind::Repeat,
    );
    assert!(matches!(
        handle_key_at(&mut fixture.view, &repeat, &fixture.store, Instant::now()),
        KeyOutcome::Consumed(actions) if actions.is_empty()
    ));
    let press = KeyEvent::new(KeyCode::Char('t'), KeyModifiers::CONTROL);
    assert_eq!(
        handle_key_at(&mut fixture.view, &press, &fixture.store, Instant::now()),
        KeyOutcome::Pass
    );
}

#[test]
fn jump_to_character_takes_the_next_key() {
    let mut fixture = Fixture::new(30);
    fixture.text("hello world");
    fixture.apply(vec![Action::Editor(EditorAction::Home)]);
    fixture.key(KeyCode::Char(']'), KeyModifiers::CONTROL);
    fixture.key(KeyCode::Char('o'), KeyModifiers::NONE);
    assert_eq!(fixture.store.editor.buffer.cursor(), 4);
    assert_eq!(fixture.store.editor.text(), "hello world");
    // The trigger again cancels; a control key cancels and acts.
    fixture.key(KeyCode::Char(']'), KeyModifiers::CONTROL);
    fixture.key(KeyCode::Char(']'), KeyModifiers::CONTROL);
    fixture.key(KeyCode::Char('o'), KeyModifiers::NONE);
    assert_eq!(fixture.store.editor.text(), "helloo world");
    fixture.key(
        KeyCode::Char(']'),
        KeyModifiers::CONTROL | KeyModifiers::ALT,
    );
    fixture.key(KeyCode::Char('h'), KeyModifiers::NONE);
    assert_eq!(fixture.store.editor.buffer.cursor(), 0);
}

#[test]
fn a_shell_command_is_refused_while_another_runs() {
    let mut fixture = Fixture::new(30);
    fixture.text("!sleep 1");
    fixture.store.session.phase = Some(crate::protocol::Phase::Waiting(
        crate::protocol::PhaseWaiting {
            bash: 1,
            ..Default::default()
        },
    ));
    let actions = fixture.key(KeyCode::Enter, KeyModifiers::NONE);
    assert!(matches!(
        actions.as_slice(),
        [Action::Notice { level: NoticeLevel::Warning, text }] if text.contains("already running")
    ));
    assert_eq!(fixture.store.editor.text(), "!sleep 1");
    // Esc aborts that command (and nothing else).
    let esc = fixture.key(KeyCode::Esc, KeyModifiers::NONE);
    assert_eq!(
        esc,
        vec![Action::Send(Outgoing::Rpc(RpcCommand::AbortBash))]
    );
}

#[test]
fn a_paste_of_image_paths_attaches_them_when_the_model_takes_images() {
    let dir = std::env::temp_dir().join(format!("octocode-tui-editor-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&dir);
    let image = dir.join("a b.png");
    let _ = std::fs::write(&image, b"png-bytes");
    let mut fixture = Fixture::new(30);
    fixture.store.session.meta.cwd = dir.display().to_string();
    let text = format!("'{}'", image.display());
    // Without image input the path stays text and a warning says why.
    let refused = handle_paste(&mut fixture.view, text.clone(), &fixture.store);
    assert!(matches!(
        &refused[0],
        Action::Notice {
            level: NoticeLevel::Warning,
            ..
        }
    ));
    assert_eq!(
        refused[1],
        Action::Editor(EditorAction::Paste(text.clone()))
    );
    fixture.store.session.model = Some(crate::protocol::Model {
        provider: "p".to_string(),
        id: "m".to_string(),
        name: "m".to_string(),
        input: vec!["text".to_string(), "image".to_string()],
        thinking_level: None,
        thinking_levels: None,
        billing: None,
        kind: None,
    });
    // With image input the paste becomes the quoted absolute path; the host attaches it at send, so nothing
    // uploads here (an upload too would attach the image twice).
    let actions = handle_paste(&mut fixture.view, text, &fixture.store);
    let quoted = paste::quote_if_needed(&image.display().to_string());
    assert_eq!(actions.len(), 2, "{actions:?}");
    assert_eq!(actions[0], Action::Editor(EditorAction::Paste(quoted)));
    assert!(
        matches!(&actions[1], Action::Notice { text, .. } if text == "1 image attaches when you send.")
    );
    assert!(
        !actions
            .iter()
            .any(|action| matches!(action, Action::Send(_)))
    );
    // Two dropped files are two paths and the plural status.
    let second = dir.join("b.jpg");
    let _ = std::fs::write(&second, b"jpg-bytes");
    let both = format!("'{}' {}", image.display(), second.display());
    let actions = handle_paste(&mut fixture.view, both, &fixture.store);
    assert!(
        matches!(&actions[1], Action::Notice { text, .. } if text == "2 images attach when you send.")
    );
    // Prose is an ordinary paste.
    let plain = handle_paste(&mut fixture.view, "just words".to_string(), &fixture.store);
    assert_eq!(
        plain,
        vec![Action::Editor(EditorAction::Paste(
            "just words".to_string()
        ))]
    );
    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn the_viewport_follows_the_drawn_width_before_a_vertical_move() {
    let mut fixture = Fixture::new(30);
    fixture.text("abcdefghijklmnopqrstuvwxyz0123456789");
    fixture.render(24);
    assert_eq!(fixture.view.editor.wrap_width, 19);
    let actions = fixture.key(KeyCode::Up, KeyModifiers::NONE);
    assert_eq!(
        actions[0],
        Action::Editor(EditorAction::Viewport { width: 19 })
    );
    assert_eq!(fixture.store.editor.layout_width, 19);
    // Up moved to the row above, not to the line start.
    assert_eq!(fixture.store.editor.buffer.cursor(), 17);
}

#[test]
fn markers_draw_as_one_unit_and_survive_narrow_widths() {
    let mut fixture = Fixture::new(30);
    let big = (0..40)
        .map(|n| format!("line {n}"))
        .collect::<Vec<_>>()
        .join("\n");
    fixture.apply(vec![Action::Editor(EditorAction::Paste(big))]);
    let wide = rows(&fixture.render(50));
    assert!(wide[1].contains("[paste #1 +40 lines]"));
    let narrow = rows(&fixture.render(24));
    assert!(narrow.len() >= 3);
    for line in &narrow {
        assert_eq!(str_width(line), 24);
    }
    fixture.apply(vec![Action::Editor(EditorAction::Backspace)]);
    assert!(fixture.store.editor.is_empty());
}

#[test]
fn visual_rows_keeps_working_for_plain_callers() {
    let (rows, cursor) = visual_rows("abcdef\ngh", 9, 4);
    assert_eq!(rows, vec!["abcd", "ef", "gh"]);
    assert_eq!(cursor, (2, 2));
    let (_, start) = visual_rows("abc", 0, 10);
    assert_eq!(start, (0, 0));
}

#[test]
fn ctrl_v_text_routes_through_paste_marker_folding_and_sanitization() {
    let mut fixture = Fixture::new(30);
    let large = (0..40)
        .map(|n| format!("line {n}\x07"))
        .collect::<Vec<_>>()
        .join("\n");
    let actions = clipboard_text_actions(large);
    assert!(matches!(
        actions.as_slice(),
        [Action::Editor(EditorAction::Paste(_))]
    ));
    fixture.apply(actions);
    assert_eq!(fixture.store.editor.text(), "[paste #1 +40 lines]");
    assert!(!fixture.store.editor.expanded_text().contains('\x07'));
}

#[test]
fn ctrl_v_file_list_and_screenshot_gate_images_and_quote_paths() {
    let img = PathBuf::from("/tmp/my shot.png");
    let no_vision = PasteContext {
        shell: false,
        before: Some('a'),
        after: Some('b'),
        takes_images: false,
    };
    let actions = clipboard_file_list_actions(std::slice::from_ref(&img), &no_vision);
    assert!(matches!(
        actions.as_slice(),
        [
            Action::Notice {
                level: NoticeLevel::Warning,
                text,
            },
            Action::Editor(EditorAction::InsertStr(inserted)),
        ] if text.contains("cannot take images") && inserted == " /tmp/my shot.png "
    ));

    let vision = PasteContext {
        takes_images: true,
        ..no_vision
    };
    let actions = clipboard_file_list_actions(std::slice::from_ref(&img), &vision);
    assert!(matches!(
        actions.as_slice(),
        [
            Action::Editor(EditorAction::InsertStr(inserted)),
            Action::Notice {
                level: NoticeLevel::Info,
                text,
            },
        ] if inserted == " '/tmp/my shot.png' " && text == "1 image attaches when you send."
    ));

    let shot_actions = clipboard_image_path_actions("/tmp/my clip.png".to_string(), &vision);
    assert!(matches!(
        shot_actions.as_slice(),
        [
            Action::Editor(EditorAction::InsertStr(inserted)),
            Action::Notice {
                level: NoticeLevel::Info,
                text,
            },
        ] if inserted == " '/tmp/my clip.png' " && text == "1 image attaches when you send."
    ));
}

#[test]
fn ghost_text_starts_at_cursor_without_a_one_column_hole() {
    let mut fixture = Fixture::new(30);
    fixture.text("hel");
    fixture.store.extension.suggestion = Some("hello".to_string());
    let buf = fixture.render(40);
    let lines = rows(&buf);
    assert!(
        lines[1].contains("hello"),
        "ghost text should read continuously without gap: {:?}",
        lines[1]
    );
    // `hel` is at x=2,3,4; `l` of `lo` is at cursor_x=5 with REVERSED style, `o` at x=6.
    assert_eq!(buf[(5, 1)].symbol(), "l");
    assert!(buf[(5, 1)].modifier.contains(Modifier::REVERSED));
    assert_eq!(buf[(6, 1)].symbol(), "o");
    assert!(!buf[(6, 1)].modifier.contains(Modifier::REVERSED));
}

#[test]
fn the_border_names_the_expand_key_once_while_something_is_folded() {
    let mut fixture = Fixture::new(30);
    let bottom = |fixture: &mut Fixture, width: u16| rows(&fixture.render(width))[2].clone();
    assert!(!bottom(&mut fixture, 80).contains("ctrl+o"));
    let transcript = |fixture: &Fixture, lines: &[&str]| {
        let area = Rect::new(0, 0, 60, 4);
        let mut buf = Buffer::empty(area);
        for (y, line) in lines.iter().enumerate() {
            buf.set_string(0, y as u16, line, ratatui::style::Style::default());
        }
        let ctx = Ctx::new(&fixture.store, &fixture.theme, Instant::now(), 0.0);
        Folds::shown(&ctx, area, &buf)
    };
    fixture.view.folds = transcript(
        &fixture,
        &[" ● Bash ls", "   ⎿ 3 lines ▸", "   ⎿ 4 lines ▸"],
    );
    let row = bottom(&mut fixture, 80);
    assert_eq!(row.matches("ctrl+o expand").count(), 1, "{row:?}");
    assert!(!row.contains("thoughts"), "{row:?}");
    fixture.view.folds = transcript(&fixture, &[" ▸ ∴ Thought for 3s", "   ⎿ 3 lines ▸"]);
    let row = bottom(&mut fixture, 80);
    assert!(row.contains(" ctrl+o expand · ctrl+t thoughts "), "{row:?}");
    fixture.view.folds = transcript(&fixture, &[" ▾ ∴ Thought for 3s", " plain ▸ text"]);
    assert_eq!(fixture.view.folds, Folds::default());
    // Without the mouse, as in inline mode, the rows themselves name the key.
    fixture.store.app.mouse_capture = false;
    let folds = transcript(&fixture, &["   ⎿ 3 lines ▸"]);
    assert_eq!(folds, Folds::default());
}

#[test]
fn the_border_names_the_interrupt_key_during_a_run_and_drops_other_keys_first() {
    let mut fixture = Fixture::new(30);
    let bottom = |fixture: &mut Fixture, width: u16| rows(&fixture.render(width))[2].clone();
    assert!(!bottom(&mut fixture, 80).contains("interrupt"));
    fixture.store.session.streaming = true;
    fixture.view.folds = Folds {
        cards: true,
        thoughts: true,
    };
    let wide = bottom(&mut fixture, 80);
    assert!(
        wide.contains(" esc interrupt · ctrl+o expand · ctrl+t thoughts "),
        "{wide:?}"
    );
    let narrow = bottom(&mut fixture, 40);
    assert!(
        narrow.contains(" esc interrupt · ctrl+o expand ") && !narrow.contains("thoughts"),
        "{narrow:?}"
    );
    // A retry names the key in its own status.
    fixture.store.session.status = SessionStatus::Retrying;
    assert!(!bottom(&mut fixture, 80).contains("interrupt"));
}

#[test]
fn shell_badge_and_steer_hint_show_while_streaming() {
    let mut fixture = Fixture::new(30);
    fixture.store.session.streaming = true;
    fixture.text("!ls");
    let buf = fixture.render(70);
    let lines = rows(&buf);
    assert!(
        lines[0].contains("!"),
        "shell badge should stay visible while streaming: {:?}",
        lines[0]
    );
    assert!(
        lines[2].contains("enter steer") && lines[2].contains("alt+enter follow-up"),
        "bottom rule should show steer/follow-up hint while streaming: {:?}",
        lines[2]
    );
}

#[test]
fn a_helper_image_keeps_its_format_in_a_private_temp_file_and_needs_a_model_that_takes_images() {
    let context = PasteContext {
        shell: false,
        before: None,
        after: None,
        takes_images: true,
    };
    let jpeg = [0xff, 0xd8, 0xff, 0xe0, 0, 16, b'J', b'F', b'I', b'F', 0, 1];
    let actions = clipboard_image_actions(&jpeg, "jpg", &context);
    let [
        Action::Editor(EditorAction::InsertStr(inserted)),
        Action::Notice { .. },
    ] = actions.as_slice()
    else {
        panic!("{actions:?}");
    };
    let path = inserted.trim().trim_matches('\'').to_string();
    assert!(path.ends_with(".jpg"), "{path}");
    assert_eq!(std::fs::read(&path).ok().as_deref(), Some(jpeg.as_slice()));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        let mode = std::fs::metadata(&path).map(|meta| meta.permissions().mode() & 0o777);
        assert_eq!(mode.ok(), Some(0o600));
    }
    let _ = std::fs::remove_file(&path);

    let no_vision = PasteContext {
        takes_images: false,
        ..context
    };
    let actions = clipboard_image_actions(&jpeg, "jpg", &no_vision);
    assert!(matches!(
        actions.as_slice(),
        [Action::Notice { level: NoticeLevel::Warning, text }] if text.contains("cannot take images")
    ));
}
