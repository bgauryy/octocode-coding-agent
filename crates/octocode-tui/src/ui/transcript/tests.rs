use super::*;
use ratatui::style::Modifier;
mod performance;
use crate::store::transcript::{Notice, NoticeLevel};
use crate::store::{CellBody, Effect, reduce};
use crate::theme::Theme;
use crate::ui::{DrawReport, render_root};
use ratatui::crossterm::event::{Event, KeyModifiers, MouseButton, MouseEvent, MouseEventKind};

struct Rig {
    store: Store,
    view: ViewState,
    timing: crate::app::timing::InputTiming,
    theme: Theme,
    now: Instant,
}

/// The rows as text; the cell after a wide glyph is skipped, as a terminal does.
fn rows_of(buf: &Buffer) -> Vec<String> {
    (0..buf.area.height)
        .map(|y| {
            let mut row = String::new();
            let mut x = 0;
            while x < buf.area.width {
                let symbol = buf[(x, y)].symbol();
                row.push_str(symbol);
                x += u16::try_from(str_width(symbol).max(1)).unwrap_or(1);
            }
            row
        })
        .collect()
}

/// The rows without the last column (where the scrollbar draws).
fn body_rows(rows: &[String]) -> Vec<String> {
    rows.iter()
        .map(|row| {
            let mut chars: Vec<char> = row.chars().collect();
            chars.pop();
            chars.into_iter().collect()
        })
        .collect()
}

impl Rig {
    fn new(count: usize) -> Self {
        let mut store = Store::new();
        for index in 0..count {
            store
                .transcript
                .push_notice(NoticeLevel::Info, format!("note {index:03}"));
        }
        store.transcript.settle_fades();
        let mut view = ViewState::new();
        view.transcript.measure_budget = MeasureBudget::unlimited();
        Self {
            store,
            view,
            timing: crate::app::timing::InputTiming::default(),
            theme: Theme::default(),
            now: Instant::now(),
        }
    }

    fn draw_at(&mut self, width: u16, height: u16, now: Instant) -> Buffer {
        let area = Rect::new(0, 0, width, height);
        let mut buf = Buffer::empty(area);
        self.view.interact.clear();
        let ctx = Ctx::new(&self.store, &self.theme, now, 0.0);
        Transcript.render(&ctx, area, &mut buf, &mut self.view);
        buf
    }

    fn draw(&mut self, width: u16, height: u16) -> Buffer {
        self.draw_at(width, height, self.now)
    }

    fn rows(&mut self, width: u16, height: u16) -> Vec<String> {
        let buf = self.draw(width, height);
        rows_of(&buf)
    }

    fn key(&mut self, code: KeyCode, modifiers: KeyModifiers) -> KeyOutcome {
        handle_key(&mut self.view, &KeyEvent::new(code, modifiers), &self.store)
    }

    fn pointer(&mut self, event: &PointerEvent) -> Vec<Action> {
        handle_pointer(&mut self.view, event, &self.store).unwrap_or_default()
    }

    fn push(&mut self, text: &str) -> CellId {
        self.store.transcript.push_notice(NoticeLevel::Info, text)
    }

    /// A session activity after the last cell, as the host's `session.activity` brings it.
    fn activity(&mut self, id: &str, kind: &str, text: &str, data: serde_json::Value) {
        let activity: crate::protocol::Activity = serde_json::from_value(serde_json::json!({
            "id": id, "kind": kind, "at": 1.0, "text": text, "source": "session", "data": data
        }))
        .expect("activity decodes");
        let key = self.store.transcript.key_after_last();
        self.store.transcript.upsert(
            CellId::Activity(id.to_string()),
            key,
            CellBody::Activity(Box::new(activity)),
        );
    }
}

fn position_of(rows: &[String], needle: &str) -> Option<(u16, u16)> {
    rows.iter().enumerate().find_map(|(y, row)| {
        row.find(needle).map(|byte| {
            let x = crate::text::str_width(&row[..byte]);
            (u16::try_from(x).unwrap_or(0), u16::try_from(y).unwrap_or(0))
        })
    })
}

fn has(rows: &[String], needle: &str) -> bool {
    rows.iter().any(|row| row.contains(needle))
}

#[test]
fn follows_the_newest_cell_and_returns_to_it_through_the_pill() {
    for (width, height) in [(80, 12), (40, 10), (20, 8)] {
        let mut rig = Rig::new(60);
        let rows = rig.rows(width, height);
        assert!(has(&rows, "note 059"), "{width}x{height}: {rows:?}");
        assert!(!has(&rows, "note 000"));
        assert!(rig.view.interact.by_target(&Target::JumpToBottom).is_none());

        rig.view.transcript.scroll_lines(-6, &rig.store);
        let rows = rig.rows(width, height);
        assert!(!has(&rows, "note 059"), "{rows:?}");
        let pill = rig
            .view
            .interact
            .by_target(&Target::JumpToBottom)
            .map(|r| r.rect);
        let Some(pill) = pill else {
            panic!("the pill is registered at {width}x{height}: {rows:?}");
        };
        assert_eq!(pill.y, height - 1);
        assert!(has(&rows, "rows below"), "{rows:?}");

        let actions = rig.pointer(&PointerEvent::Click {
            target: Target::JumpToBottom,
            pos: Position {
                x: pill.x,
                y: pill.y,
            },
        });
        assert!(actions.is_empty());
        let rows = rig.rows(width, height);
        assert!(has(&rows, "note 059"), "{rows:?}");
        assert!(rig.view.interact.by_target(&Target::JumpToBottom).is_none());
    }
}

#[test]
fn the_pill_says_new_output_only_when_rows_arrived_below_a_reader_who_stayed() {
    let mut rig = Rig::new(40);
    rig.rows(60, 10);
    rig.view.transcript.scroll_lines(-8, &rig.store);
    let rows = rig.rows(60, 10);
    assert!(!has(&rows, "New output"), "{rows:?}");
    let held = body_rows(&rows);
    rig.push("fresh output");
    let rows = rig.rows(60, 10);
    assert_eq!(body_rows(&rows)[0], held[0], "the reading position holds");
    assert!(has(&rows, "New output · "), "{rows:?}");
}

#[test]
fn the_reading_position_survives_growth_above_it_and_prepended_history() {
    let mut rig = Rig::new(40);
    rig.rows(60, 10);
    // A note and the blank row after it take two rows: an odd count puts a note's row at the top.
    rig.view.transcript.scroll_lines(-31, &rig.store);
    let before = body_rows(&rig.rows(60, 10));
    let first_visible = before[0].trim().to_string();
    assert!(!first_visible.is_empty());

    // A cell above the viewport grows (a collapsed row expands): the top row stays.
    let id = CellId::Local(2);
    rig.store.transcript.update(&id, |cell| {
        cell.body = CellBody::Notice(Notice {
            level: NoticeLevel::Info,
            text: "a much longer notice that wraps over several rows at this width ".repeat(4),
            status: false,
        });
    });
    let after = body_rows(&rig.rows(60, 10));
    assert_eq!(after[0].trim(), first_visible);

    // History prepends cells before the first one.
    rig.store.transcript.has_more_before = true;
    for index in 0..5u64 {
        rig.store.transcript.upsert(
            CellId::Message(format!("old{index}")),
            SortKey { order: 0, sub: 0 },
            CellBody::Notice(Notice {
                level: NoticeLevel::Info,
                text: format!("old {index}"),
                status: false,
            }),
        );
    }
    let after = body_rows(&rig.rows(60, 10));
    assert_eq!(after[0].trim(), first_visible);
}

#[test]
fn a_resize_keeps_the_cell_at_the_top() {
    let mut rig = Rig::new(30);
    for index in 0..10 {
        rig.push(&format!("wrapping {index} {}", "word ".repeat(30)));
    }
    rig.rows(80, 12);
    rig.view.transcript.scroll_lines(-40, &rig.store);
    rig.rows(80, 12);
    let top = rig.view.transcript.window.first().map(|w| w.id.clone());
    assert!(top.is_some());
    for width in [40, 20, 60, 80] {
        rig.rows(width, 12);
        assert_eq!(
            rig.view.transcript.window.first().map(|w| w.id.clone()),
            top
        );
    }
}

#[test]
fn only_the_changed_cell_lays_out_again_in_a_long_session() {
    let mut rig = Rig::new(5_000);
    rig.view.transcript.measure_budget = MeasureBudget {
        frame: Duration::ZERO,
        floor: Duration::ZERO,
    };
    rig.rows(80, 24);
    assert!(
        rig.view.transcript.cache.builds <= 24 + 3,
        "the first frame measures the view and a spent budget one cell: {}",
        rig.view.transcript.cache.builds
    );
    rig.view.transcript.measure_budget = MeasureBudget::default();
    for _ in 0..200 {
        rig.rows(80, 24);
    }
    assert_eq!(
        rig.view.transcript.cache.entry_count(),
        5_000,
        "every height is known"
    );
    let builds = rig.view.transcript.cache.builds;
    let id = CellId::Local(5_000);
    rig.store.transcript.update(&id, |cell| {
        cell.body = CellBody::Notice(Notice {
            level: NoticeLevel::Info,
            text: "streamed".to_string(),
            status: false,
        });
    });
    let rows = rig.rows(80, 24);
    assert!(has(&rows, "streamed"));
    assert_eq!(rig.view.transcript.cache.builds, builds + 1);
    rig.rows(80, 24);
    assert_eq!(
        rig.view.transcript.cache.builds,
        builds + 1,
        "a still frame builds nothing"
    );
    assert!(
        rig.view.transcript.cache.retained() <= cache::MAX_ENTRIES,
        "layouts stay bounded"
    );
}

/// Wall time of a still frame on a long session with every height known: `cargo test -p octocode-tui
/// still_frame_cost -- --ignored --nocapture` (add `--release` for production numbers).
#[test]
#[ignore = "measurement, run explicitly"]
fn still_frame_cost_on_a_5000_cell_session() {
    let mut rig = Rig::new(5_000);
    for _ in 0..200 {
        rig.rows(80, 24);
    }
    assert_eq!(rig.view.transcript.cache.entry_count(), 5_000);
    let builds = rig.view.transcript.cache.builds;
    let start = Instant::now();
    for _ in 0..1_000 {
        rig.rows(80, 24);
    }
    let total = start.elapsed();
    eprintln!(
        "1000 still frames, 5000 cells, all heights known: {total:?} ({:?} per frame)",
        total / 1_000
    );
    assert_eq!(rig.view.transcript.cache.builds, builds);
}

/// A still frame on 20k cells with every height known rebuilds no per-cell vector; a cell change, a resize and a
/// layout epoch (a theme change) each rebuild them once and the rows stay right.
#[test]
fn a_still_frame_rebuilds_no_per_cell_vector() {
    let mut rig = Rig::new(20_000);
    rig.view.transcript.measure_budget = MeasureBudget {
        frame: Duration::from_secs(60),
        floor: Duration::from_secs(60),
    };
    let first = rig.rows(80, 24);
    let rebuilds = rig.view.transcript.rebuilds;
    assert!(rebuilds > 0);
    let total = rig.view.transcript.total_rows;
    for _ in 0..20 {
        assert_eq!(rig.rows(80, 24), first);
    }
    assert_eq!(
        rig.view.transcript.rebuilds, rebuilds,
        "a still frame rebuilds nothing"
    );
    assert_eq!(rig.view.transcript.total_rows, total);

    // A resize lays out again at the new width, then is still once more.
    let narrow = rig.rows(40, 24);
    let after_resize = rig.view.transcript.rebuilds;
    assert!(after_resize > rebuilds);
    let mut fresh = Rig::new(20_000);
    fresh.view.transcript.measure_budget = rig.view.transcript.measure_budget;
    assert_eq!(
        narrow,
        fresh.rows(40, 24),
        "the resized frame equals a first frame at that width"
    );
    assert_eq!(
        fresh.view.transcript.total_rows,
        rig.view.transcript.total_rows
    );
    rig.rows(40, 24);
    assert_eq!(rig.view.transcript.rebuilds, after_resize);

    // A layout epoch (theme) change invalidates too.
    rig.store.transcript.layout_epoch += 1;
    rig.rows(40, 24);
    assert!(rig.view.transcript.rebuilds > after_resize);
}

#[test]
fn huge_1mb_tool_cell_transcript_frame_stays_within_budget() {
    let mut huge = String::with_capacity(1_100_000);
    for n in 0..20_000 {
        huge.push_str(&format!(
            "line {n:05}: transcript frame budget payload for 1mb output cell\n"
        ));
    }
    assert!(huge.len() >= 1_000_000);
    let tool: crate::protocol::Tool = serde_json::from_value(serde_json::json!({
        "toolCallId": "huge-1mb",
        "toolName": "bash",
        "status": "completed",
        "text": "",
        "display": {
            "title": "Bash",
            "summary": "cat huge.log",
            "outcome": { "text": "20000 lines" },
            "blocks": [{
                "type": "output",
                "command": "cat huge.log",
                "exitCode": 0,
                "text": huge
            }]
        }
    }))
    .unwrap();
    let mut rig = Rig::new(0);
    let id = CellId::Tool("huge-1mb".to_string());
    rig.store.transcript.upsert(
        id.clone(),
        Default::default(),
        CellBody::Tool(Box::new(tool)),
    );
    rig.store.transcript.update(&id, |cell| cell.toggled = true);
    let start = Instant::now();
    let rows = rig.rows(100, 30);
    let elapsed = start.elapsed();
    eprintln!("1 MB expanded tool cell transcript frame: {elapsed:?}");
    let budget = if cfg!(debug_assertions) {
        Duration::from_millis(500)
    } else {
        Duration::from_millis(25)
    };
    assert!(
        elapsed < budget,
        "1 MB tool cell transcript frame took {elapsed:?} (budget {budget:?})"
    );
    // Scroll to the top of the cell to verify the truncation notice row is rendered.
    rig.view.transcript.scroll.follow = false;
    rig.view.transcript.scroll.anchor = Some(Anchor {
        id,
        key: Default::default(),
        offset: 0,
    });
    let top_rows = rig.rows(100, 30);
    assert!(
        has(&top_rows, "omitted for frame budget") || has(&rows, "omitted for frame budget"),
        "expected truncation notice in 1 MB expanded tool cell"
    );
}

#[test]
fn the_wheel_moves_three_lines_a_notch_and_a_page_keeps_four_rows() {
    let mut rig = Rig::new(60);
    let base = rig.rows(60, 20);
    let target = Some(Target::Transcript);
    let actions = rig.pointer(&PointerEvent::Scroll {
        target,
        pos: Position { x: 5, y: 5 },
        dx: 0,
        dy: -1,
    });
    assert!(actions.is_empty());
    let moved = rig.rows(60, 20);
    let (base_body, moved_body) = (body_rows(&base), body_rows(&moved));
    // The last row carries the jump pill.
    for row in 0..16 {
        assert_eq!(
            moved_body[row + 3],
            base_body[row],
            "row {row} shifted by a notch"
        );
    }
    // Horizontal wheel does nothing.
    rig.pointer(&PointerEvent::Scroll {
        target: Some(Target::Transcript),
        pos: Position { x: 5, y: 5 },
        dx: 1,
        dy: 0,
    });
    assert_eq!(body_rows(&rig.rows(60, 20)), moved_body);

    let outcome = rig.key(KeyCode::PageUp, KeyModifiers::NONE);
    assert!(matches!(outcome, KeyOutcome::Consumed(_)));
    let paged = body_rows(&rig.rows(60, 20));
    for row in 0..3 {
        assert_eq!(paged[row + 16], moved_body[row], "four rows overlap a page");
    }
}

#[test]
fn alt_multiplies_the_wheel_by_five() {
    let mut rig = Rig::new(80);
    let base = body_rows(&rig.rows(60, 20));
    rig.view.pointer.modifiers = KeyModifiers::ALT;
    rig.pointer(&PointerEvent::Scroll {
        target: Some(Target::Transcript),
        pos: Position { x: 5, y: 5 },
        dx: 0,
        dy: -1,
    });
    let moved = body_rows(&rig.rows(60, 20));
    for row in 0..4 {
        assert_eq!(moved[row + 15], base[row], "fifteen rows: five notches");
    }
}

#[test]
fn a_width_change_measures_the_backlog_by_time_not_by_cell_count() {
    let mut rig = Rig::new(400);
    rig.rows(80, 12);
    // A spent budget still measures the nearest cell, and the rest waits for a following frame.
    rig.view.transcript.measure_budget = MeasureBudget {
        frame: Duration::ZERO,
        floor: Duration::ZERO,
    };
    rig.view.next_frame = None;
    rig.rows(50, 12);
    assert_eq!(
        rig.view.next_frame,
        Some(Duration::ZERO),
        "a spent budget leaves cells unmeasured and asks for another frame"
    );
    // The real budget measures the whole backlog of a large session in a frame or two.
    rig.view.transcript.measure_budget = MeasureBudget::default();
    for _ in 0..50 {
        rig.view.next_frame = None;
        rig.rows(50, 12);
        if rig.view.next_frame.is_none() {
            return;
        }
    }
    panic!("the backlog never finished measuring");
}

#[test]
fn the_wheel_model_comes_from_the_host_setting_not_the_platform() {
    // Two wheel events 10 ms apart: a per-notch terminal speeds the second notch up (3 + 12 rows); a per-line
    // terminal, which sends one OS-accelerated event per line, starts a flick that moves one row (3 + 1).
    let rows_moved = |model: &str, platform: &str| {
        let mut rig = Rig::new(200);
        rig.store.session.meta.platform = Some(platform.to_string());
        rig.store.session.meta.settings.interaction.wheel_model = model.to_string();
        rig.rows(60, 20);
        let before = rig.view.transcript.top_row;
        let start = rig.store.now;
        for at in [0u64, 10] {
            rig.store.now = start + Duration::from_millis(at);
            rig.pointer(&PointerEvent::Scroll {
                target: Some(Target::Transcript),
                pos: Position { x: 5, y: 5 },
                dx: 0,
                dy: -1,
            });
        }
        rig.rows(60, 20);
        before - rig.view.transcript.top_row
    };
    // An IDE terminal on macOS is per-notch; an SSH session on Linux can be per-line.
    assert_eq!(rows_moved("per-notch", "darwin"), 15);
    assert_eq!(rows_moved("per-line", "linux"), 4);
}

#[test]
fn the_scrollbar_setting_hides_it_or_keeps_it_on_screen() {
    let column = |rig: &mut Rig, now: Instant| {
        let buf = rig.draw_at(40, 10, now);
        (0..10)
            .map(|y| buf[(39, y)].symbol().to_string())
            .collect::<Vec<_>>()
    };
    let mut hidden = Rig::new(100);
    hidden.store.session.meta.settings.interaction.scrollbar = "hidden".to_string();
    hidden.view.transcript.scroll_to_bottom();
    let now = hidden.now;
    let cells = column(&mut hidden, now);
    assert!(!cells.iter().any(|c| c == "┃" || c == "│"), "{cells:?}");
    let bar = Target::Scrollbar {
        owner: ScrollOwner::Transcript,
    };
    assert!(
        hidden.view.interact.by_target(&bar).is_none(),
        "a hidden scrollbar takes no hover or press"
    );

    let mut always = Rig::new(100);
    always.store.session.meta.settings.interaction.scrollbar = "always".to_string();
    always.view.transcript.scroll_to_bottom();
    let now = always.now;
    always.view.next_frame = None;
    column(&mut always, now);
    assert_eq!(always.view.next_frame, None, "no hide timer runs");
    let later = column(&mut always, now + Duration::from_secs(5));
    assert!(later.iter().any(|c| c == "┃"), "{later:?}");

    let mut short = Rig::new(2);
    short.store.session.meta.settings.interaction.scrollbar = "always".to_string();
    let now = short.now;
    let cells = column(&mut short, now);
    assert!(cells.iter().all(|c| c == "┃"), "{cells:?}");

    // `always` keeps its column: the text wraps one column narrower, so the bar covers none of it.
    let text = format!("start {} end", "word ".repeat(30));
    let mut kept = Rig::new(0);
    kept.store.session.meta.settings.interaction.scrollbar = "always".to_string();
    kept.push(&text);
    let mut narrow = Rig::new(0);
    narrow.push(&text);
    assert_eq!(body_rows(&kept.rows(40, 10)), narrow.rows(39, 10));
    assert!(has(&kept.rows(40, 10), "end"));
}

#[test]
fn shift_click_extends_the_selection_from_its_anchor() {
    let mut rig = Rig::new(0);
    rig.push("alpha beta gamma");
    let rows = rig.rows(50, 8);
    let (x, y) = position_of(&rows, "alpha").unwrap_or_default();
    let (gx, _) = position_of(&rows, "gamma").unwrap_or_default();
    rig.view.transcript.selection.start(Point {
        cell: CellId::Local(1),
        row: rig
            .view
            .transcript
            .point_at(Position { x, y }, false)
            .map_or(0, |p| p.row),
        col: x,
    });
    rig.view.transcript.selection.finish();
    rig.view.pointer.modifiers = KeyModifiers::SHIFT;
    let actions = rig.pointer(&PointerEvent::Click {
        target: Target::Transcript,
        pos: Position { x: gx + 4, y },
    });
    assert_eq!(copy_text(&actions).as_deref(), Some("alpha beta gamma"));
}

#[test]
fn keys_jump_to_the_top_bottom_and_between_prompts() {
    let mut rig = Rig::new(30);
    rig.rows(60, 10);
    rig.key(KeyCode::Home, KeyModifiers::CONTROL);
    let rows = rig.rows(60, 10);
    assert!(has(&rows, "note 000"), "{rows:?}");
    rig.key(KeyCode::End, KeyModifiers::CONTROL);
    let rows = rig.rows(60, 10);
    assert!(has(&rows, "note 029"), "{rows:?}");
    // Prompt jumps do nothing without user messages, and Home alone is not bound.
    let before = rows.clone();
    rig.key(KeyCode::Up, KeyModifiers::CONTROL);
    assert_eq!(rig.rows(60, 10), before);
    assert_eq!(rig.key(KeyCode::Home, KeyModifiers::NONE), KeyOutcome::Pass);
}

#[test]
fn consecutive_notices_stack_and_other_neighbours_keep_one_blank_row() {
    let mut rig = Rig::new(0);
    rig.push("alpha");
    rig.push("beta");
    let message: Result<crate::protocol::Message, _> = serde_json::from_value(serde_json::json!({
        "id": "u", "role": "user", "text": "prompt", "complete": true, "order": 5
    }));
    let Ok(message) = message else {
        panic!("message decodes");
    };
    let key = rig.store.transcript.key_for_order(message.order);
    rig.store.transcript.upsert(
        CellId::Message("u".to_string()),
        key,
        CellBody::Message(Box::new(message)),
    );
    rig.push("gamma");
    let rows = rig.rows(60, 20);
    let at = |needle: &str| position_of(&rows, needle).map(|(_, y)| usize::from(y));
    let (Some(alpha), Some(beta), Some(prompt), Some(gamma)) =
        (at("alpha"), at("beta"), at("prompt"), at("gamma"))
    else {
        panic!("all cells draw: {rows:?}");
    };
    assert_eq!(beta, alpha + 1, "no blank row between notices: {rows:?}");
    assert_eq!(
        prompt,
        beta + 3,
        "one blank row before the prompt: {rows:?}"
    );
    assert_eq!(
        gamma,
        prompt + 3,
        "one blank row after the prompt: {rows:?}"
    );
    // The scroll math counts the same rows the draw used.
    let last = rows.iter().rposition(|row| !row.trim().is_empty());
    assert_eq!(
        last.map(|row| row + 1),
        Some(rig.view.transcript.total_rows)
    );
}

fn system_line(rig: &mut Rig, id: &str, text: &str) {
    rig.activity(
        id,
        "custom",
        text,
        serde_json::json!({ "customType": "octocode-notice-line" }),
    );
}

fn drawn(rows: &[String]) -> Vec<String> {
    let last = rows.iter().rposition(|row| !row.trim().is_empty());
    rows[..last.map_or(0, |last| last + 1)].to_vec()
}

#[test]
fn system_activity_rows_stack_without_blank_rows() {
    let mut rig = Rig::new(0);
    system_line(&mut rig, "a1", "Backlog B1 done");
    rig.push("middle");
    system_line(&mut rig, "a2", "Backlog B2 done");
    let rows = drawn(&rig.rows(60, 12));
    assert_eq!(rows.len(), 3, "{rows:?}");
    assert!(rows.iter().all(|row| !row.trim().is_empty()), "{rows:?}");
    assert_eq!(rig.view.transcript.total_rows, 3);
}

#[test]
fn identical_system_rows_collapse_with_a_count() {
    let mut rig = Rig::new(0);
    for index in 0..3 {
        system_line(&mut rig, &format!("r{index}"), "Backlog B1 claimed");
    }
    system_line(&mut rig, "other", "Backlog B2 done");
    let rows = drawn(&rig.rows(60, 12));
    assert_eq!(rows.len(), 2, "{rows:?}");
    assert!(
        rows[0].contains("Backlog B1 claimed") && rows[0].contains("×3"),
        "{rows:?}"
    );
    assert!(!rows[1].contains('×'), "{rows:?}");
    // A repeat that arrives later updates the count of the row already drawn.
    rig.activity(
        "late",
        "custom",
        "Backlog B2 done",
        serde_json::json!({ "customType": "octocode-notice-line" }),
    );
    let rows = drawn(&rig.rows(60, 12));
    assert_eq!(rows.len(), 2, "{rows:?}");
    assert!(rows[1].contains("×2"), "{rows:?}");
}

#[test]
fn a_collapsed_run_keeps_one_blank_row_before_the_next_message() {
    let mut rig = Rig::new(0);
    system_line(&mut rig, "r1", "Backlog B1 claimed");
    system_line(&mut rig, "r2", "Backlog B1 claimed");
    let message: crate::protocol::Message = serde_json::from_value(serde_json::json!({
        "id": "u", "role": "user", "text": "prompt", "complete": true, "order": 5
    }))
    .expect("message decodes");
    let key = rig.store.transcript.key_for_order(message.order);
    rig.store.transcript.upsert(
        CellId::Message("u".to_string()),
        key,
        CellBody::Message(Box::new(message)),
    );
    let rows = rig.rows(60, 12);
    let at = |needle: &str| position_of(&rows, needle).map(|(_, y)| usize::from(y));
    let (Some(line), Some(prompt)) = (at("Backlog B1"), at("prompt")) else {
        panic!("both draw: {rows:?}");
    };
    assert_eq!(prompt, line + 3, "{rows:?}");
}

#[test]
fn a_warning_with_a_trailing_newline_leaves_no_blank_row() {
    let mut rig = Rig::new(0);
    rig.activity(
        "w1",
        "notice",
        "ps failed: no access\n",
        serde_json::json!({ "level": "warning" }),
    );
    system_line(&mut rig, "a1", "Backlog B1 done");
    let rows = drawn(&rig.rows(60, 12));
    assert_eq!(rows.len(), 2, "{rows:?}");
}

/// The session of the 1.12.10 screenshot: a recall row, the ps warning, the compaction warning, three internal
/// compaction notes, two notes drew 19 rows (each separated by a blank row).
#[test]
fn the_screenshot_session_draws_at_most_half_its_old_rows() {
    let mut rig = Rig::new(0);
    rig.activity(
        "m1",
        "custom",
        "Memory saved 1 note",
        serde_json::json!({ "customType": "octocode-memory-pass" }),
    );
    rig.activity(
        "n1",
        "notice",
        "ps: operation not permitted\n",
        serde_json::json!({ "level": "warning" }),
    );
    rig.activity(
        "n2",
        "notice",
        "The context reached the compaction threshold without an early summary.",
        serde_json::json!({ "level": "warning" }),
    );
    for index in 0..3 {
        rig.activity(
            &format!("f{index}"),
            "custom",
            "Feature state: octocode-compaction-note",
            serde_json::json!({ "customType": "octocode-compaction-note", "kind": "downshift" }),
        );
    }
    system_line(
        &mut rig,
        "b1",
        "Backlog B4 claimed · mouse modes were rewritten…",
    );
    system_line(&mut rig, "b2", "Backlog B5 claimed");
    let rows = rig.rows(80, 30);
    let shown = drawn(&rows);
    assert!(shown.len() * 2 <= 19, "{} rows: {shown:?}", shown.len());
    assert!(shown.iter().all(|row| !row.trim().is_empty()), "{shown:?}");
    assert!(
        !shown.iter().any(|row| row.contains("Feature state")),
        "{shown:?}"
    );
}

#[test]
fn a_page_of_notices_scrolls_by_the_rows_it_draws() {
    let mut rig = Rig::new(30);
    rig.rows(60, 10);
    assert_eq!(rig.view.transcript.total_rows, 30);
    rig.view.transcript.scroll_lines(-1000, &rig.store);
    rig.rows(60, 10);
    rig.view.transcript.scroll_lines(7, &rig.store);
    let rows = rig.rows(60, 10);
    assert!(rows[0].contains("note 007"), "{rows:?}");
    assert!(rows[1].contains("note 008"), "{rows:?}");
}

#[test]
fn jumps_between_user_messages() {
    let mut rig = Rig::new(0);
    for index in 0..6 {
        let id = format!("u{index}");
        let message: Result<crate::protocol::Message, _> = serde_json::from_value(
            serde_json::json!({
                "id": id, "role": "user", "text": format!("prompt {index}"), "complete": true, "order": index * 2
            }),
        );
        let Ok(message) = message else {
            panic!("message decodes");
        };
        let key = rig.store.transcript.key_for_order(message.order);
        rig.store.transcript.upsert(
            CellId::Message(id),
            key,
            CellBody::Message(Box::new(message)),
        );
        let key = rig.store.transcript.key_for_order(Some(index * 2 + 1));
        rig.store.transcript.upsert(
            CellId::Local(100 + index),
            key,
            CellBody::Notice(Notice {
                level: NoticeLevel::Info,
                text: format!("filler {index}"),
                status: false,
            }),
        );
    }
    // Four rows end inside the last prompt, so the first jump goes to its start.
    rig.rows(60, 4);
    for _ in 0..3 {
        rig.key(KeyCode::Up, KeyModifiers::CONTROL);
        rig.rows(60, 4);
    }
    let top = rig.view.transcript.window.first().map(|w| w.id.clone());
    assert_eq!(
        top,
        Some(CellId::Message("u3".to_string())),
        "three prompts back from the end"
    );
    rig.key(KeyCode::Down, KeyModifiers::CONTROL);
    rig.rows(60, 4);
    assert_eq!(
        rig.view.transcript.window.first().map(|w| w.id.clone()),
        Some(CellId::Message("u4".to_string()))
    );
}

fn drag(rig: &mut Rig, from: (u16, u16), to: (u16, u16)) -> Vec<Action> {
    let origin = Position {
        x: from.0,
        y: from.1,
    };
    let end = Position { x: to.0, y: to.1 };
    let mut actions = rig.pointer(&PointerEvent::DragStart {
        target: Target::Transcript,
        origin,
        pos: Position {
            x: from.0 + 1,
            y: from.1,
        },
    });
    actions.extend(rig.pointer(&PointerEvent::DragMove {
        target: Target::Transcript,
        origin,
        pos: end,
    }));
    actions.extend(rig.pointer(&PointerEvent::DragEnd {
        target: Target::Transcript,
        origin,
        pos: end,
    }));
    actions
}

fn copy_text(actions: &[Action]) -> Option<String> {
    actions.iter().find_map(|action| match action {
        Action::Transcript(TranscriptAction::CopySelection(text)) => Some(text.clone()),
        _ => None,
    })
}

#[test]
fn a_drag_selects_highlights_and_copies_the_text() {
    let mut rig = Rig::new(0);
    rig.push("alpha beta gamma");
    rig.push("delta epsilon");
    let rows = rig.rows(50, 10);
    let (x, y) = position_of(&rows, "beta").unwrap_or_default();
    let actions = drag(&mut rig, (x, y), (x + 3, y));
    assert_eq!(copy_text(&actions).as_deref(), Some("beta"));
    let buf = rig.draw(50, 10);
    for dx in 0..4 {
        assert!(
            buf[(x + dx, y)].modifier.contains(Modifier::REVERSED),
            "cell {dx}"
        );
    }
    assert!(!buf[(x + 4, y)].modifier.contains(Modifier::REVERSED));
    assert!(
        !buf[(x.saturating_sub(1), y)]
            .modifier
            .contains(Modifier::REVERSED)
    );

    // Escape drops the selection before it reaches the app; the next one passes.
    assert_eq!(
        rig.key(KeyCode::Esc, KeyModifiers::NONE),
        KeyOutcome::consumed()
    );
    let buf = rig.draw(50, 10);
    assert!(!buf[(x, y)].modifier.contains(Modifier::REVERSED));
    assert_eq!(rig.key(KeyCode::Esc, KeyModifiers::NONE), KeyOutcome::Pass);
}

#[test]
fn escape_with_a_selection_still_reaches_a_run() {
    let mut rig = Rig::new(0);
    rig.push("alpha beta gamma");
    let rows = rig.rows(50, 10);
    let (x, y) = position_of(&rows, "beta").unwrap_or_default();
    drag(&mut rig, (x, y), (x + 3, y));
    assert!(!rig.view.transcript.selection.is_empty());
    rig.store.session.streaming = true;
    assert_eq!(rig.key(KeyCode::Esc, KeyModifiers::NONE), KeyOutcome::Pass);
    assert!(rig.view.transcript.selection.is_empty());
}

#[test]
fn a_drag_across_rows_and_cells_copies_whole_lines_between() {
    let mut rig = Rig::new(0);
    rig.push("first line here");
    rig.push("second line here");
    let rows = rig.rows(50, 10);
    let (x1, y1) = position_of(&rows, "line here").unwrap_or_default();
    let (_, y2) = position_of(&rows, "second").unwrap_or_default();
    let actions = drag(&mut rig, (x1, y1), (x1 + 3, y2));
    let text = copy_text(&actions).unwrap_or_default();
    assert!(text.starts_with("line here"), "{text:?}");
    assert!(
        text.contains("\n\n"),
        "a blank line stands for the row between cells: {text:?}"
    );
    assert!(text.contains("seco"), "{text:?}");
    assert!(!text.contains("sec o"));
}

#[test]
fn copy_on_select_off_selects_without_copying_and_ctrl_c_copies() {
    let mut rig = Rig::new(0);
    rig.push("alpha beta gamma");
    rig.store.session.meta.settings.copy_on_select = false;
    let rows = rig.rows(50, 10);
    let (x, y) = position_of(&rows, "gamma").unwrap_or_default();
    let actions = drag(&mut rig, (x, y), (x + 4, y));
    assert!(actions.is_empty());
    let outcome = rig.key(KeyCode::Char('c'), KeyModifiers::CONTROL);
    let KeyOutcome::Consumed(actions) = outcome else {
        panic!("ctrl+c with a selection copies");
    };
    assert_eq!(copy_text(&actions).as_deref(), Some("gamma"));
}

#[test]
fn double_click_selects_a_word_and_triple_click_the_row() {
    let mut rig = Rig::new(0);
    rig.push("open src/ui/transcript.rs now");
    let rows = rig.rows(60, 6);
    let (x, y) = position_of(&rows, "ui").unwrap_or_default();
    let actions = rig.pointer(&PointerEvent::DoubleClick {
        target: Target::Transcript,
        pos: Position { x, y },
    });
    assert_eq!(copy_text(&actions).as_deref(), Some("src/ui/transcript.rs"));
    let actions = rig.pointer(&PointerEvent::TripleClick {
        target: Target::Transcript,
        pos: Position { x, y },
    });
    let line = copy_text(&actions).unwrap_or_default();
    assert!(line.contains("open src/ui/transcript.rs now"), "{line:?}");
    // A plain click clears it.
    rig.pointer(&PointerEvent::Click {
        target: Target::Transcript,
        pos: Position { x, y },
    });
    assert!(rig.view.transcript.selection.is_empty());
}

#[test]
fn wide_characters_and_emoji_select_and_copy_whole() {
    let mut rig = Rig::new(0);
    rig.push("日本語 🦀 end");
    for width in [30u16, 12] {
        rig.view.transcript.selection.clear();
        let rows = rig.rows(width, 8);
        let (x, y) = position_of(&rows, "日本語").unwrap_or_default();
        let actions = drag(&mut rig, (x, y), (x + 5, y));
        assert_eq!(
            copy_text(&actions).as_deref(),
            Some("日本語"),
            "width {width}"
        );
        let buf = rig.draw(width, 8);
        assert!(buf[(x, y)].modifier.contains(Modifier::REVERSED));
        assert!(buf[(x + 5, y)].modifier.contains(Modifier::REVERSED));
    }
}

#[test]
fn a_selection_freezes_the_layouts_it_covers_while_the_drag_lasts() {
    let mut rig = Rig::new(0);
    let id = rig.push("alpha beta gamma");
    let rows = rig.rows(50, 8);
    let (x, y) = position_of(&rows, "alpha").unwrap_or_default();
    rig.pointer(&PointerEvent::DragStart {
        target: Target::Transcript,
        origin: Position { x, y },
        pos: Position { x: x + 2, y },
    });
    assert!(rig.view.transcript.selection.dragging);
    rig.store.transcript.update(&id, |cell| {
        cell.body = CellBody::Notice(Notice {
            level: NoticeLevel::Info,
            text: "changed while selecting".to_string(),
            status: false,
        });
    });
    let rows = rig.rows(50, 8);
    assert!(has(&rows, "alpha beta gamma"), "{rows:?}");
    rig.pointer(&PointerEvent::DragEnd {
        target: Target::Transcript,
        origin: Position { x, y },
        pos: Position { x: x + 2, y },
    });
    let rows = rig.rows(50, 8);
    assert!(has(&rows, "changed while selecting"), "{rows:?}");
}

#[test]
fn a_drag_past_the_edge_scrolls_and_keeps_extending() {
    let mut rig = Rig::new(60);
    rig.rows(40, 10);
    let rows = rig.rows(40, 10);
    let (x, y) = position_of(&rows, "note 058").unwrap_or_default();
    rig.pointer(&PointerEvent::DragStart {
        target: Target::Transcript,
        origin: Position { x, y },
        pos: Position { x: x + 1, y },
    });
    rig.pointer(&PointerEvent::DragMove {
        target: Target::Transcript,
        origin: Position { x, y },
        pos: Position { x: x + 1, y: 0 },
    });
    assert!(rig.view.transcript.auto_scroll.is_active());
    let start = rig.now;
    let mut first = String::new();
    for tick in 1..=5 {
        let rows = {
            let buf = rig.draw_at(40, 10, start + Duration::from_millis(60 * tick));
            rows_of(&buf)
        };
        first = rows[0].trim().to_string();
    }
    assert!(
        !rig.view.transcript.scroll.follow,
        "the view scrolled up under the drag"
    );
    assert!(
        !first.contains("note 059"),
        "scrolled up from the bottom: {first}"
    );
    rig.pointer(&PointerEvent::DragEnd {
        target: Target::Transcript,
        origin: Position { x, y },
        pos: Position { x: x + 1, y: 0 },
    });
    assert!(!rig.view.transcript.auto_scroll.is_active());
    let text = rig
        .view
        .transcript
        .selection_text(&rig.store)
        .unwrap_or_default();
    assert!(text.contains("note 057"), "{text:?}");
    assert!(
        text.lines().count() > 5,
        "the selection spans the scrolled rows"
    );
}

#[test]
fn copying_confirms_with_a_flash_and_not_a_transcript_notice() {
    let mut rig = Rig::new(0);
    rig.push("alpha");
    let cells_before = rig.store.transcript.len();
    let effects = reduce(
        &mut rig.store,
        Action::Transcript(TranscriptAction::CopySelection("one\ntwo".to_string())),
    );
    assert_eq!(
        effects,
        vec![Effect::CopyToClipboard("one\ntwo".to_string())]
    );
    reduce(&mut rig.store, Action::Copied(Ok(())));
    assert_eq!(rig.store.transcript.len(), cells_before, "no notice cell");
    let now = rig.store.now;
    let texts: Vec<String> = rig
        .store
        .transcript
        .live_flashes(now)
        .map(|flash| flash.text.clone())
        .collect();
    assert_eq!(texts[0], "Copied 2 lines · 7 chars");
    assert!(texts[1].contains("select with your terminal"), "{texts:?}");
    // The hint shows once.
    reduce(
        &mut rig.store,
        Action::Transcript(TranscriptAction::CopySelection("x".to_string())),
    );
    reduce(&mut rig.store, Action::Copied(Ok(())));
    assert_eq!(rig.store.transcript.live_flashes(now).count(), 3);
    // A failure says so; a copy that was not a selection keeps the old notice.
    reduce(
        &mut rig.store,
        Action::Transcript(TranscriptAction::CopySelection("y".to_string())),
    );
    reduce(
        &mut rig.store,
        Action::Copied(Err("no display".to_string())),
    );
    assert!(
        rig.store
            .transcript
            .live_flashes(now)
            .any(|flash| flash.text == "Copy failed: no display")
    );
    reduce(&mut rig.store, Action::Copied(Ok(())));
    assert_eq!(
        rig.store.transcript.len(),
        cells_before + 1,
        "an unrelated copy notices"
    );
}

#[test]
fn an_oversized_selection_is_refused_with_a_flash() {
    let mut rig = Rig::new(0);
    let huge = "x".repeat(crate::clipboard::NATIVE_CLIPBOARD_BYTES + 1);
    let effects = reduce(
        &mut rig.store,
        Action::Transcript(TranscriptAction::CopySelection(huge)),
    );
    assert!(effects.is_empty());
    let now = rig.store.now;
    assert!(
        rig.store
            .transcript
            .live_flashes(now)
            .any(|flash| flash.text == "Copy failed: selection too large to copy")
    );
}

#[test]
fn flashes_draw_top_right_in_reverse_video_and_expire() {
    let mut rig = Rig::new(10);
    let now = rig.now;
    reduce(
        &mut rig.store,
        Action::Transcript(TranscriptAction::Flash {
            text: "Copied 4 chars".to_string(),
            ttl: Duration::from_millis(1_000),
        }),
    );
    rig.store.now = now;
    let buf = rig.draw_at(40, 8, now);
    let rows = rows_of(&buf);
    assert!(rows[0].ends_with(" Copied 4 chars "), "{rows:?}");
    assert!(buf[(39, 0)].modifier.contains(Modifier::REVERSED));
    let buf = rig.draw_at(40, 8, now + Duration::from_millis(1_500));
    assert!(!has(&rows_of(&buf), "Copied 4 chars"));
    // Narrow: the text is cut to fit, never past the edge.
    reduce(
        &mut rig.store,
        Action::Transcript(TranscriptAction::Flash {
            text: "Mouse off: select, copy and scroll with your terminal".to_string(),
            ttl: Duration::from_millis(4_000),
        }),
    );
    let buf = rig.draw_at(20, 8, rig.store.now);
    let rows = rows_of(&buf);
    assert!(has(&rows, " Mouse off: select, "), "{rows:?}");
    assert!(rows.iter().all(|row| str_width(row) <= 20));
}

#[test]
fn the_mouse_capture_toggle_flashes_its_notice() {
    let mut rig = Rig::new(0);
    reduce(&mut rig.store, Action::SetMouseCapture(false));
    let now = rig.store.now;
    let text = rig
        .store
        .transcript
        .live_flashes(now)
        .next()
        .map(|flash| flash.text.clone())
        .unwrap_or_default();
    assert!(
        text.starts_with("Mouse off: select, copy and scroll with your terminal"),
        "{text}"
    );
    reduce(&mut rig.store, Action::SetMouseCapture(true));
    assert!(
        rig.store
            .transcript
            .live_flashes(now)
            .any(|flash| flash.text.starts_with("Mouse on: the wheel scrolls here"))
    );
}

fn type_text(rig: &mut Rig, text: &str) {
    for ch in text.chars() {
        rig.key(KeyCode::Char(ch), KeyModifiers::NONE);
    }
}

fn settle(rig: &mut Rig, width: u16, height: u16) -> Buffer {
    let mut buf = rig.draw(width, height);
    for _ in 0..40 {
        if matches!(
            rig.view.transcript.search.progress,
            Some(search::Progress::Done) | None
        ) {
            break;
        }
        buf = rig.draw(width, height);
    }
    rig.draw(width, height).clone_from(&buf);
    rig.draw(width, height)
}

#[test]
fn a_finished_search_stops_walking_the_transcript_until_it_changes() {
    let mut rig = Rig::new(5_000);
    rig.view.transcript.search.open();
    type_text(&mut rig, "note 4999");
    let mut frames = 0;
    while rig.view.transcript.search.progress != Some(search::Progress::Done) {
        rig.rows(80, 24);
        frames += 1;
        assert!(frames < 400, "indexing finishes");
    }
    rig.rows(80, 24);
    rig.rows(80, 24);
    let matches = rig.view.transcript.search.matches.len();
    assert_eq!(matches, 1);
    let before = rig.view.transcript.search.walked;
    for _ in 0..20 {
        rig.rows(80, 24);
    }
    let per_frame = (rig.view.transcript.search.walked - before) / 20;
    eprintln!(
        "search Done, 5000 cells: {per_frame} cells walked per frame ({frames} frames to index)"
    );
    assert_eq!(
        per_frame, 0,
        "a finished search walks nothing on a still frame"
    );

    // A change anywhere indexes again, and the result is current.
    let id = CellId::Local(5_000);
    rig.store.transcript.update(&id, |cell| {
        cell.body = CellBody::Notice(Notice {
            level: NoticeLevel::Info,
            text: "note 4999 and note 4999".to_string(),
            status: false,
        });
    });
    rig.rows(80, 24);
    rig.rows(80, 24);
    assert_eq!(rig.view.transcript.search.matches.len(), 2);
    // A new width lays out again and searches again; a new query too.
    let before = rig.view.transcript.search.walked;
    rig.rows(60, 24);
    assert!(
        rig.view.transcript.search.walked > before,
        "a width change walks"
    );
    let before = rig.view.transcript.search.walked;
    rig.key(KeyCode::Backspace, KeyModifiers::NONE);
    rig.rows(60, 24);
    assert!(
        rig.view.transcript.search.walked > before,
        "a new query walks"
    );
    // Enter still steps to the next match without a transcript change.
    for _ in 0..200 {
        if rig.view.transcript.search.progress == Some(search::Progress::Done) {
            break;
        }
        rig.rows(60, 24);
    }
    rig.rows(60, 24);
    let first = rig.view.transcript.search.selected;
    rig.key(KeyCode::Enter, KeyModifiers::NONE);
    rig.rows(60, 24);
    assert_ne!(
        rig.view.transcript.search.selected, first,
        "navigation still runs"
    );
}

#[test]
fn search_counts_matches_highlights_them_and_walks_with_enter() {
    let mut rig = Rig::new(0);
    rig.push("the cat sat");
    rig.push("no match here");
    rig.push("another cat and a Cat");
    rig.view.transcript.search.open();
    type_text(&mut rig, "cat");
    let buf = settle(&mut rig, 60, 12);
    let rows = rows_of(&buf);
    assert!(has(&rows, "1/3"), "{rows:?}");
    assert!(rows[1].contains("Loaded transcript"), "{rows:?}");
    let (x, y) = position_of(&rows, "the cat").unwrap_or_default();
    let on_match = &buf[(x + 4, y)];
    assert!(
        on_match.modifier.contains(Modifier::UNDERLINED),
        "matches are underlined"
    );
    assert!(
        on_match.modifier.contains(Modifier::REVERSED),
        "the current match is inverted"
    );
    assert!(!buf[(x, y)].modifier.contains(Modifier::UNDERLINED));
    // The band glows toward the accent in the middle of the match and is flat at its ends.
    let (left, middle, right) = (&buf[(x + 4, y)], &buf[(x + 5, y)], &buf[(x + 6, y)]);
    assert_eq!(left.bg, right.bg, "flat at both ends");
    assert_ne!(left.bg, middle.bg, "the middle glows");

    rig.key(KeyCode::Enter, KeyModifiers::NONE);
    let rows = rows_of(&settle(&mut rig, 60, 12));
    assert!(has(&rows, "2/3"), "{rows:?}");
    rig.key(KeyCode::Enter, KeyModifiers::SHIFT);
    let rows = rows_of(&settle(&mut rig, 60, 12));
    assert!(has(&rows, "1/3"), "{rows:?}");
    rig.key(KeyCode::Enter, KeyModifiers::SHIFT);
    let rows = rows_of(&settle(&mut rig, 60, 12));
    assert!(has(&rows, "3/3"), "previous wraps: {rows:?}");

    // Backspacing re-searches; no match says so; Escape closes and clears the marks.
    type_text(&mut rig, "zzz");
    let rows = rows_of(&settle(&mut rig, 60, 12));
    assert!(has(&rows, "No matches"), "{rows:?}");
    assert_eq!(
        rig.key(KeyCode::Esc, KeyModifiers::NONE),
        KeyOutcome::consumed()
    );
    assert!(!rig.view.transcript.search.open);
    let buf = rig.draw(60, 12);
    assert!(!has(&rows_of(&buf), "Loaded transcript"));
    assert!(!buf[(x + 4, y)].modifier.contains(Modifier::UNDERLINED));
}

#[test]
fn a_wide_character_match_gets_the_band_behind_every_character() {
    let mut rig = Rig::new(0);
    rig.push("before 日本語 after");
    rig.view.transcript.search.open();
    type_text(&mut rig, "日本");
    let buf = settle(&mut rig, 60, 12);
    let rows = rows_of(&buf);
    let (x, y) = position_of(&rows, "日本語").unwrap_or_default();
    let band = |x: u16| buf[(x, y)].bg;
    // Each wide character's first cell carries the band (the terminal paints both halves with it).
    assert!(
        matches!(band(x), ratatui::style::Color::Rgb(..)),
        "{rows:?}"
    );
    assert!(matches!(band(x + 2), ratatui::style::Color::Rgb(..)));
    assert!(
        !matches!(band(x + 4), ratatui::style::Color::Rgb(..)),
        "the band ends with the match"
    );
}

#[test]
fn search_reveals_a_match_far_from_the_view_clear_of_the_box() {
    let mut rig = Rig::new(80);
    rig.rows(60, 14);
    rig.view.transcript.search.open();
    type_text(&mut rig, "note 007");
    let buf = settle(&mut rig, 60, 14);
    let rows = rows_of(&buf);
    let found = position_of(&rows[4..], "note 007");
    assert!(
        found.is_some(),
        "the match scrolled into view below the box: {rows:?}"
    );
    assert!(has(&rows, "1/1"), "{rows:?}");
}

#[test]
fn search_buttons_navigate_and_the_box_fits_narrow_widths() {
    let mut rig = Rig::new(0);
    rig.push("cat one");
    rig.push("cat two");
    rig.view.transcript.search.open();
    type_text(&mut rig, "cat");
    for width in [80u16, 40, 24, 12] {
        let buf = settle(&mut rig, width, 10);
        let rows = rows_of(&buf);
        let box_rows = &rows[1..4];
        for row in box_rows {
            assert!(
                row.starts_with(['┌', '│', '└', ' ']) || row.trim().is_empty() || row.contains('│'),
                "{row:?}"
            );
        }
    }
    rig.draw(80, 10);
    let button = rig
        .view
        .interact
        .by_target(&Target::Custom {
            owner: CUSTOM_OWNER,
            id: CUSTOM_SEARCH_NEXT,
        })
        .map(|region| region.rect);
    let Some(button) = button else {
        panic!("the next button registers a region");
    };
    let hover = rig
        .view
        .interact
        .by_target(&Target::Custom {
            owner: CUSTOM_OWNER,
            id: CUSTOM_SEARCH_NEXT,
        })
        .map(|region| region.hover);
    assert_eq!(
        hover,
        Some(HoverStyle::Underline),
        "hover underlines through the registry"
    );
    let before = rig.view.transcript.search.selected;
    rig.pointer(&PointerEvent::Click {
        target: Target::Custom {
            owner: CUSTOM_OWNER,
            id: CUSTOM_SEARCH_NEXT,
        },
        pos: Position {
            x: button.x,
            y: button.y,
        },
    });
    settle(&mut rig, 80, 10);
    assert_ne!(rig.view.transcript.search.selected, before);
}

#[test]
fn a_paste_goes_into_the_search_query() {
    let mut rig = Rig::new(0);
    rig.push("pasted needle here");
    rig.view.transcript.search.open();
    handle_paste(&mut rig.view, "needle\nsecond line ignored");
    assert_eq!(rig.view.transcript.search.query, "needle");
    let rows = rows_of(&settle(&mut rig, 60, 8));
    assert!(has(&rows, "1/1"), "{rows:?}");
}

#[test]
fn the_search_command_opens_the_box_from_the_store() {
    let mut rig = Rig::new(3);
    reduce(
        &mut rig.store,
        Action::Transcript(TranscriptAction::OpenSearch),
    );
    rig.draw(60, 8);
    assert!(rig.view.transcript.search.open);
    rig.key(KeyCode::Esc, KeyModifiers::NONE);
    rig.draw(60, 8);
    assert!(!rig.view.transcript.search.open, "closing does not reopen");
}

#[test]
fn the_scrollbar_shows_after_a_scroll_hides_after_a_second_and_drags() {
    let mut rig = Rig::new(100);
    let now = rig.now;
    rig.view.transcript.scroll_to_bottom();
    let buf = rig.draw_at(40, 10, now);
    let column: Vec<String> = (0..10).map(|y| buf[(39, y)].symbol().to_string()).collect();
    assert!(column.contains(&"┃".to_string()), "{column:?}");
    assert!(column.contains(&"│".to_string()), "{column:?}");
    assert_eq!(column[9], "┃", "the thumb is at the bottom when following");
    let target = Target::Scrollbar {
        owner: ScrollOwner::Transcript,
    };
    assert!(rig.view.interact.by_target(&target).is_some());

    let buf = rig.draw_at(40, 10, now + Duration::from_millis(1_500));
    assert_ne!(buf[(39, 9)].symbol(), "┃", "hidden after a second");
    assert!(
        rig.view.interact.by_target(&target).is_none(),
        "hidden auto scrollbar must not shadow rightmost column clicks"
    );
    rig.view.pointer.position = Some(Position { x: 39, y: 9 });
    rig.view.pointer.hovered = Some(target.clone());
    let buf = rig.draw_at(40, 10, now + Duration::from_millis(1_550));
    assert!(
        rig.view.interact.by_target(&target).is_some(),
        "hovering col width-1 reveals and registers the scrollbar"
    );
    assert_eq!(
        buf[(39, 9)].symbol(),
        "█",
        "hovered: shown, with the active thumb"
    );

    // Drag the thumb to the top.
    let geometry = rig
        .view
        .transcript
        .scrollbar
        .unwrap_or_else(|| panic!("scrollbar geometry"));
    let grab_row = geometry.thumb_top;
    rig.pointer(&PointerEvent::DragStart {
        target: target.clone(),
        origin: Position { x: 39, y: grab_row },
        pos: Position { x: 39, y: 0 },
    });
    let rows = rows_of(&rig.draw_at(40, 10, now + Duration::from_millis(1_600)));
    assert!(has(&rows, "note 000"), "{rows:?}");
    rig.pointer(&PointerEvent::DragEnd {
        target,
        origin: Position { x: 39, y: grab_row },
        pos: Position { x: 39, y: 0 },
    });
    assert!(rig.view.transcript.scrollbar_grab.is_none());
}

#[test]
fn clicking_the_track_pages_toward_the_click() {
    let mut rig = Rig::new(100);
    // The scrollbar shows (a scroll just happened): a press on its track pages.
    rig.view.transcript.scroll_to_bottom();
    rig.rows(40, 10);
    let before = rig.view.transcript.top_row;
    rig.pointer(&PointerEvent::Click {
        target: Target::Scrollbar {
            owner: ScrollOwner::Transcript,
        },
        pos: Position { x: 39, y: 0 },
    });
    rig.rows(40, 10);
    assert!(rig.view.transcript.top_row < before);
    assert_eq!(
        before - rig.view.transcript.top_row,
        10 - usize::try_from(scroll::PAGE_OVERLAP).unwrap_or(0),
        "a page up minus PAGE_OVERLAP"
    );
}

fn mouse(rig: &mut Rig, kind: MouseEventKind, x: u16, y: u16, now: Instant) -> Vec<Action> {
    crate::app::input::handle_event(
        Event::Mouse(MouseEvent {
            kind,
            column: x,
            row: y,
            modifiers: KeyModifiers::NONE,
        }),
        &mut rig.view,
        &mut rig.timing,
        &rig.store,
        now,
    )
    .actions
}

fn click_at(rig: &mut Rig, x: u16, y: u16, now: Instant) -> Vec<Action> {
    let mut actions = mouse(rig, MouseEventKind::Down(MouseButton::Left), x, y, now);
    actions.extend(mouse(rig, MouseEventKind::Up(MouseButton::Left), x, y, now));
    actions
}

#[test]
fn a_real_double_click_on_text_selects_the_word_and_a_later_click_clears_it() {
    let mut rig = Rig::new(0);
    rig.push("open src/ui/transcript.rs now");
    for width in [60u16, 24] {
        rig.view.transcript.selection.clear();
        let rows = rig.rows(width, 6);
        let (x, y) = position_of(&rows, "ui/").unwrap_or_default();
        let now = rig.now + Duration::from_secs(u64::from(width));
        let mut actions = click_at(&mut rig, x, y, now);
        actions.extend(click_at(&mut rig, x, y, now));
        assert_eq!(
            copy_text(&actions).as_deref(),
            Some("src/ui/transcript.rs"),
            "width {width}: the mouse reaches the transcript as a double click"
        );
        rig.draw(width, 6);
        assert!(!rig.view.transcript.selection.is_empty());
        let third = click_at(&mut rig, x, y, now);
        let line = copy_text(&third).unwrap_or_default();
        assert!(
            line.contains("transcript.rs"),
            "a triple click takes the row: {line:?}"
        );
        click_at(&mut rig, x, y, now + Duration::from_secs(2));
        assert!(
            rig.view.transcript.selection.is_empty(),
            "a lone click clears it"
        );
    }
}

#[test]
fn a_press_on_a_hidden_scrollbar_column_is_a_press_on_the_text() {
    let mut rig = Rig::new(100);
    let rows = rig.rows(40, 10);
    assert!(!rig.view.transcript.scrollbar_visible);
    let before = rig.view.transcript.top_row;
    let target = Target::Scrollbar {
        owner: ScrollOwner::Transcript,
    };
    rig.pointer(&PointerEvent::Click {
        target: target.clone(),
        pos: Position { x: 39, y: 0 },
    });
    rig.rows(40, 10);
    assert_eq!(rig.view.transcript.top_row, before, "no page");
    assert!(rig.view.transcript.scroll.follow);
    // A drag from that column selects the text it crosses.
    let (_, y) = position_of(&rows, "note 099").unwrap_or_default();
    let origin = Position { x: 39, y };
    rig.pointer(&PointerEvent::DragStart {
        target: target.clone(),
        origin,
        pos: Position { x: 30, y },
    });
    assert!(rig.view.transcript.selection.dragging);
    rig.pointer(&PointerEvent::DragMove {
        target: target.clone(),
        origin,
        pos: Position { x: 0, y },
    });
    let actions = rig.pointer(&PointerEvent::DragEnd {
        target,
        origin,
        pos: Position { x: 0, y },
    });
    let text = copy_text(&actions).unwrap_or_default();
    assert!(text.contains("note 099"), "{text:?}");
}

#[test]
fn the_scrollbar_leaves_no_wide_character_cut_under_it() {
    for width in [40u16, 12] {
        let mut rig = Rig::new(0);
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, rig.now, 0.0);
        let body = Rect::new(0, 0, width, 6);
        let mut buf = Buffer::empty(body);
        // A wide character on the last two columns of every other row, an emoji on the rest.
        for y in 0..6u16 {
            let glyph = if y % 2 == 0 { "日" } else { "🦀" };
            buf.set_string(width - 2, y, glyph, Style::default());
        }
        rig.view.transcript.scroll_to_bottom();
        assert_eq!(
            paint_scrollbar(&ctx, body, &mut buf, &mut rig.view, 30, 24),
            Some(width - 1)
        );
        for y in 0..6u16 {
            assert_eq!(
                buf[(width - 2, y)].symbol(),
                " ",
                "width {width} row {y}: the cut character is blanked"
            );
            assert!(
                matches!(buf[(width - 1, y)].symbol(), "│" | "┃"),
                "width {width} row {y}: {:?}",
                buf[(width - 1, y)].symbol()
            );
        }
    }
}

#[test]
fn viewport_keys_work_while_the_search_box_is_open() {
    let mut rig = Rig::new(40);
    rig.rows(60, 10);
    rig.view.transcript.search.open();
    type_text(&mut rig, "note");
    settle(&mut rig, 60, 10);
    let caret = rig.view.transcript.search.cursor;
    assert!(matches!(
        rig.key(KeyCode::Home, KeyModifiers::CONTROL),
        KeyOutcome::Consumed(_)
    ));
    assert_eq!(
        rig.view.transcript.search.cursor, caret,
        "ctrl+home belongs to the viewport"
    );
    let rows = rig.rows(60, 10);
    assert!(has(&rows, "note 000"), "{rows:?}");
    // Plain Home still edits the query.
    rig.key(KeyCode::Home, KeyModifiers::NONE);
    assert_eq!(rig.view.transcript.search.cursor, 0);
}

#[test]
fn line_keys_scroll_one_row_when_bound_and_load_earlier_says_when_there_is_none() {
    let mut rig = Rig::new(60);
    let mut keys = std::collections::BTreeMap::new();
    keys.insert(cmd::LINE_UP.to_string(), vec!["ctrl+k".to_string()]);
    rig.store.keymap = crate::keymap::Keymap::for_host(None, &keys).into();
    let base = body_rows(&rig.rows(60, 12));
    rig.key(KeyCode::Char('k'), KeyModifiers::CONTROL);
    let moved = body_rows(&rig.rows(60, 12));
    for row in 0..9 {
        assert_eq!(
            moved[row + 1],
            base[row],
            "row {row} moved down by one line"
        );
    }
    let KeyOutcome::Consumed(actions) = rig.key(KeyCode::PageUp, KeyModifiers::ALT) else {
        panic!("load earlier is consumed");
    };
    assert!(matches!(
        actions.as_slice(),
        [Action::Transcript(TranscriptAction::Flash { text, .. })] if text == "No earlier messages to load"
    ));
}

#[test]
fn losing_focus_mid_drag_releases_the_frozen_layouts_at_the_next_draw() {
    let mut rig = Rig::new(0);
    let id = rig.push("alpha beta gamma");
    let rows = rig.rows(50, 8);
    let (x, y) = position_of(&rows, "alpha").unwrap_or_default();
    rig.pointer(&PointerEvent::DragStart {
        target: Target::Transcript,
        origin: Position { x, y },
        pos: Position { x: x + 2, y },
    });
    assert!(rig.view.transcript.selection.dragging);
    rig.store.transcript.update(&id, |cell| {
        cell.body = CellBody::Notice(Notice {
            level: NoticeLevel::Info,
            text: "changed after focus left".to_string(),
            status: false,
        });
    });
    rig.store.app.focused = false;
    let rows = rig.rows(50, 8);
    assert!(has(&rows, "changed after focus left"), "{rows:?}");
    assert!(rig.view.transcript.selection.is_empty());
}

#[test]
fn a_drag_held_below_the_end_stops_scrolling() {
    let mut rig = Rig::new(60);
    let rows = rig.rows(40, 10);
    let (x, y) = position_of(&rows, "note 058").unwrap_or_default();
    rig.pointer(&PointerEvent::DragStart {
        target: Target::Transcript,
        origin: Position { x, y },
        pos: Position { x: x + 1, y },
    });
    rig.pointer(&PointerEvent::DragMove {
        target: Target::Transcript,
        origin: Position { x, y },
        pos: Position { x: x + 1, y: 9 },
    });
    assert!(rig.view.transcript.auto_scroll.is_active());
    rig.draw(40, 10);
    assert!(
        !rig.view.transcript.auto_scroll.is_active(),
        "the end cannot move further"
    );
    assert!(
        rig.view.transcript.selection.dragging,
        "the drag itself goes on"
    );
}

#[test]
fn the_pill_names_every_bound_key_as_hints_print_them_and_none_when_unbound() {
    let mut rig = Rig::new(60);
    let mut keys = std::collections::BTreeMap::new();
    keys.insert(
        cmd::BOTTOM.to_string(),
        vec!["ctrl+end".to_string(), "alt+end".to_string()],
    );
    rig.store.keymap = crate::keymap::Keymap::for_host(Some("darwin"), &keys).into();
    rig.rows(100, 10);
    rig.view.transcript.scroll_lines(-6, &rig.store);
    let rows = rig.rows(100, 10);
    assert!(
        has(&rows, "Jump to latest message · ctrl+end/option+end "),
        "{rows:?}"
    );
    keys.insert(cmd::BOTTOM.to_string(), Vec::new());
    rig.store.keymap = crate::keymap::Keymap::for_host(None, &keys).into();
    let rows = rig.rows(100, 10);
    assert!(has(&rows, "Jump to latest message "), "{rows:?}");
    assert!(!has(&rows, "message ·"), "{rows:?}");
}

#[test]
fn rewrapped_rows_after_a_resize_are_not_new_output() {
    let mut rig = Rig::new(0);
    for index in 0..30 {
        rig.push(&format!("wrapping {index} {}", "word ".repeat(12)));
    }
    rig.rows(80, 10);
    rig.view.transcript.scroll.jump_to_top();
    rig.rows(80, 10);
    for width in [60u16, 40, 30, 40] {
        for _ in 0..2 {
            let rows = rig.rows(width, 10);
            assert!(!has(&rows, "New output"), "width {width}: {rows:?}");
        }
    }
    rig.push("fresh output");
    let rows = rig.rows(40, 10);
    assert!(
        has(&rows, "New output · "),
        "real growth still counts: {rows:?}"
    );
}

#[test]
fn an_idle_screen_requests_no_frame_once_everything_is_measured() {
    let mut rig = Rig::new(30);
    let area = Rect::new(0, 0, 60, 16);
    let draw = |rig: &mut Rig, now: Instant| -> DrawReport {
        let mut buf = Buffer::empty(area);
        render_root(
            &rig.store,
            &rig.theme,
            &mut rig.view,
            area,
            &mut buf,
            now,
            0.0,
        )
    };
    let now = rig.now;
    let still = draw(&mut rig, now);
    assert_eq!(
        still.next_frame_in, None,
        "a screen nobody scrolled is idle"
    );
    rig.view.transcript.scroll_lines(-4, &rig.store);
    let first = draw(&mut rig, now);
    assert!(
        first
            .next_frame_in
            .is_some_and(|delay| delay <= scroll::SCROLLBAR_HIDE),
        "only the scrollbar hide timer: {first:?}"
    );
    let later = draw(&mut rig, now + Duration::from_secs(2));
    assert_eq!(later.next_frame_in, None, "{later:?}");
}

#[test]
fn history_loads_once_when_scrolling_up_at_the_first_row() {
    let mut rig = Rig::new(40);
    rig.store.transcript.has_more_before = true;
    rig.store.transcript.history_before = Some("cursor-1".to_string());
    rig.rows(60, 10);
    rig.view.transcript.scroll.jump_to_top();
    let rows = rig.rows(60, 10);
    assert!(rows[0].contains("Earlier entries not shown"), "{rows:?}");
    assert!(rows[0].contains("scroll up or alt+pageup"), "{rows:?}");
    assert!(rig.view.transcript.at_top);
    let KeyOutcome::Consumed(actions) = rig.key(KeyCode::PageUp, KeyModifiers::NONE) else {
        panic!("page up is handled");
    };
    assert_eq!(
        actions,
        vec![Action::Send(crate::store::Outgoing::History {
            before: Some("cursor-1".to_string()),
            activity_before: None,
            limit: None
        })]
    );
    // The request goes out: while it is in flight nothing more is asked.
    for action in actions {
        crate::store::reduce(&mut rig.store, action);
    }
    let KeyOutcome::Consumed(again) = rig.key(KeyCode::PageUp, KeyModifiers::NONE) else {
        panic!("page up is handled");
    };
    assert!(
        again.is_empty(),
        "nothing is asked while a page is in flight"
    );
    // The answer ends the wait (here a failure): the next scroll asks again.
    let failed =
        serde_json::json!({ "type": "response", "id": "tui-1", "ok": false, "error": "x" });
    crate::store::reduce(
        &mut rig.store,
        Action::Host(crate::protocol::decode_host_line(&failed.to_string()).unwrap()),
    );
    let KeyOutcome::Consumed(next) = rig.key(KeyCode::PageUp, KeyModifiers::NONE) else {
        panic!("page up is handled");
    };
    assert_eq!(next.len(), 1);
    // The explicit key asks regardless of position.
    let outcome = rig.key(KeyCode::PageUp, KeyModifiers::ALT);
    assert!(matches!(outcome, KeyOutcome::Consumed(actions) if actions.len() == 1));
}

#[test]
fn losing_focus_drops_a_drag_and_held_back_wheel_lines() {
    let mut rig = Rig::new(30);
    let rows = rig.rows(40, 10);
    let (x, y) = position_of(&rows, "note 029").unwrap_or_default();
    rig.pointer(&PointerEvent::DragStart {
        target: Target::Transcript,
        origin: Position { x, y },
        pos: Position { x: x + 3, y },
    });
    assert!(rig.view.transcript.selection.dragging);
    for _ in 0..40 {
        rig.pointer(&PointerEvent::Scroll {
            target: Some(Target::Transcript),
            pos: Position { x: 3, y: 3 },
            dx: 0,
            dy: -1,
        });
    }
    assert!(rig.view.transcript.wheel.has_pending());
    focus_lost(&mut rig.view);
    assert!(rig.view.transcript.selection.is_empty());
    assert!(!rig.view.transcript.wheel.has_pending());
    assert!(!rig.view.transcript.auto_scroll.is_active());
}

#[test]
fn tiny_areas_with_every_overlay_never_panic() {
    let mut rig = Rig::new(20);
    rig.push("日本語 🦀 wide and long enough to wrap in a tiny area");
    rig.store.transcript.has_more_before = true;
    reduce(
        &mut rig.store,
        Action::Transcript(TranscriptAction::Flash {
            text: "Copied 3 lines · 1,204 chars".to_string(),
            ttl: Duration::from_millis(5_000),
        }),
    );
    rig.view.transcript.search.open();
    type_text(&mut rig, "wide");
    rig.view.transcript.scroll_lines(-3, &rig.store);
    for (width, height) in [
        (1, 1),
        (2, 1),
        (1, 5),
        (3, 2),
        (5, 3),
        (9, 4),
        (12, 6),
        (200, 3),
    ] {
        for _ in 0..3 {
            let buf = rig.draw(width, height);
            assert_eq!((buf.area.width, buf.area.height), (width, height));
        }
    }
    let mut empty = Rig::new(0);
    let buf = empty.draw(30, 5);
    assert!(rows_of(&buf).iter().all(|row| row.trim().is_empty()));
}

#[test]
fn point_at_maps_screen_rows_to_cells_and_clamps_outside() {
    let mut rig = Rig::new(10);
    let rows = rig.rows(40, 8);
    let (x, y) = position_of(&rows, "note 009").unwrap_or_default();
    let point = rig
        .view
        .transcript
        .point_at(Position { x, y }, false)
        .unwrap_or_else(|| panic!("a point"));
    assert_eq!(point.cell, CellId::Local(10));
    assert_eq!(
        rig.view
            .transcript
            .point_at(Position { x: 3, y: 99 }, false),
        None
    );
    let below = rig.view.transcript.point_at(Position { x: 3, y: 99 }, true);
    assert_eq!(below.map(|p| p.cell), Some(CellId::Local(10)));
    let above = rig.view.transcript.point_at(Position { x: 3, y: 0 }, true);
    assert!(above.is_some());
}

#[test]
#[ignore = "measurement, run explicitly"]
fn cold_frames_on_a_long_transcript() {
    let mut rig = Rig::new(20_000);
    rig.view.transcript.measure_budget = MeasureBudget {
        frame: Duration::ZERO,
        floor: Duration::ZERO,
    };
    rig.draw(80, 24);
    let mut times = Vec::new();
    for _ in 0..50 {
        let start = Instant::now();
        std::hint::black_box(rig.draw(80, 24));
        times.push(start.elapsed());
    }
    times.sort_unstable();
    eprintln!(
        "20k cells, cold frames median {:?}, p90 {:?}",
        times[25], times[44]
    );
}

#[test]
fn background_measurement_preserves_nearest_first_order_including_ties() {
    for count in 0usize..32 {
        let rig = Rig::new(count);
        let order: Vec<_> = (0..count).collect();
        let cells = VisibleCells {
            all: rig.store.transcript.cells(),
            order: &order,
        };
        let ctx = Ctx::new(&rig.store, &rig.theme, rig.now, 0.0);
        for top in 0..=count {
            let mut expected: Vec<_> = (0..count).collect();
            expected.sort_by_key(|index| index.abs_diff(top));
            let mut heights =
                measurement::Heights::new(cells, &rig.view.transcript.cache, &ctx, 80, 0);
            let mut visited = Vec::new();
            while let Some(index) = heights.next_unknown(top) {
                visited.push(index);
                heights.record(index, 1);
            }
            assert_eq!(visited, expected);
        }
    }
}

#[test]
fn v5_selection_text_cached_and_uncached_parity_copies_code_line_one() {
    let mut rig = Rig::new(0);
    let msg: crate::protocol::Message = serde_json::from_value(serde_json::json!({
        "id": "m-code",
        "role": "assistant",
        "text": "```rust\nlet first_line = 42;\nlet second_line = 99;\n```",
        "complete": true,
        "stopReason": "stop",
        "content": [{
            "type": "text",
            "id": "b1",
            "text": "```rust\nlet first_line = 42;\nlet second_line = 99;\n```"
        }]
    }))
    .unwrap();
    rig.store.transcript.upsert(
        CellId::Message("m-code".into()),
        crate::store::transcript::SortKey { order: 1, sub: 0 },
        crate::store::CellBody::Message(Box::new(msg)),
    );
    rig.draw(80, 20);
    let cell_id = CellId::Message("m-code".into());
    rig.view.transcript.selection.start(selection::Point {
        cell: cell_id.clone(),
        row: 0,
        col: 0,
    });
    rig.view.transcript.selection.extend(selection::Point {
        cell: cell_id,
        row: 10,
        col: 79,
    });
    let cached = rig
        .view
        .transcript
        .selection_text(&rig.store)
        .expect("cached selection");
    assert!(cached.contains("let first_line = 42;"), "got {cached:?}");
    assert!(!cached.contains("[copy]"), "got {cached:?}");
    // Evict layout cache and verify uncached fallback matches 100%.
    rig.view.transcript.cache = cache::LayoutCache::default();
    let uncached = rig
        .view
        .transcript
        .selection_text(&rig.store)
        .expect("uncached selection");
    assert_eq!(cached, uncached);
}

#[test]
fn v6_post_tool_streaming_preserves_parent_and_settled_segments() {
    let mut store = Store::new();
    let now = store.now;
    let msg: crate::protocol::Message = serde_json::from_value(serde_json::json!({
        "id": "m1",
        "role": "assistant",
        "text": "intro",
        "complete": false,
        "status": "streaming",
        "order": 1,
        "content": [
            { "type": "text", "id": "b0", "text": "intro" },
            { "type": "toolCall", "id": "tc1", "toolCallId": "c1", "name": "read", "arguments": {} },
            { "type": "text", "id": "b1", "text": "mid1" },
            { "type": "toolCall", "id": "tc2", "toolCallId": "c2", "name": "read", "arguments": {} },
            { "type": "text", "id": "b2", "text": "mid2" },
            { "type": "toolCall", "id": "tc3", "toolCallId": "c3", "name": "read", "arguments": {} },
            { "type": "text", "id": "b3", "text": "tail" }
        ]
    }))
    .unwrap();
    store.transcript.upsert(
        CellId::Message("m1".into()),
        crate::store::transcript::SortKey { order: 1, sub: 0 },
        crate::store::CellBody::Message(Box::new(msg)),
    );
    let parent_id = CellId::Message("m1".into());
    let seg1_id = CellId::Message(crate::store::segments::segment_id("m1", "c1"));
    let seg2_id = CellId::Message(crate::store::segments::segment_id("m1", "c2"));
    let seg3_id = CellId::Message(crate::store::segments::segment_id("m1", "c3"));
    let parent_rev_before = store.transcript.get(&parent_id).unwrap().rev;
    let seg1_rev_before = store.transcript.get(&seg1_id).unwrap().rev;
    let seg2_rev_before = store.transcript.get(&seg2_id).unwrap().rev;
    let seg3_rev_before = store.transcript.get(&seg3_id).unwrap().rev;

    for i in 0..100 {
        store
            .transcript
            .update_message(&parent_id, now, |m| -> Result<(), ()> {
                if let Some(crate::protocol::ContentBlock::Text(t)) =
                    m.content.as_mut().and_then(|c| c.last_mut())
                {
                    t.text.push_str(&format!(" d{i}"));
                }
                Ok(())
            })
            .unwrap()
            .unwrap();
    }
    assert_eq!(
        store.transcript.get(&parent_id).unwrap().rev,
        parent_rev_before,
        "parent.rev must not bump on post-tool tail deltas"
    );
    assert_eq!(
        store.transcript.get(&seg1_id).unwrap().rev,
        seg1_rev_before,
        "settled segment 1 must not bump"
    );
    assert_eq!(
        store.transcript.get(&seg2_id).unwrap().rev,
        seg2_rev_before,
        "settled segment 2 must not bump"
    );
    assert!(
        store.transcript.get(&seg3_id).unwrap().rev > seg3_rev_before,
        "active tail segment must bump"
    );
}

#[test]
fn v7_shrink_above_bottom_keeps_unfollowed_and_wheel_caps_fixed_and_alt() {
    // WheelLines::Fixed and ALT_WHEEL_MULTIPLIER are both capped by MAX_FRAME_LINES (24) before pending overflow.
    let mut wheel = scroll::WheelAccelerator::new(scroll::WheelLines::Fixed(20), false);
    let first = wheel.next_scaled(-1, 0.0, scroll::ALT_WHEEL_MULTIPLIER);
    assert_eq!(
        first, 24,
        "first frame lines must be capped at MAX_FRAME_LINES (24)"
    );
    assert!(wheel.has_pending());

    // Arrivals::track_cells accumulates while !heights.complete() (`exact == false`).
    let mut arrivals = scroll::Arrivals::default();
    arrivals.track_cells(false, 10, Some((CellId::Local(10), 1)), 50, false);
    arrivals.track_cells(false, 13, Some((CellId::Local(13), 1)), 50, false);
    assert_eq!(arrivals.arrived, 3);

    // Content shrinking above bottom while scrolled up does NOT snap `scroll.follow = true`.
    let mut rig = Rig::new(40);
    rig.draw(60, 10);
    rig.view.transcript.scroll.scroll(-15);
    rig.draw(60, 10);
    assert!(!rig.view.transcript.scroll.follow);
    for i in 15..40 {
        rig.store.transcript.remove(&CellId::Local(i));
    }
    rig.draw(60, 10);
    assert!(
        !rig.view.transcript.scroll.follow,
        "content shrink must not involuntarily snap scroll.follow = true"
    );
}

#[test]
fn v16_memory_bounds_search_live_window_and_requests() {
    // SearchState caps matches at MAX_SEARCH_MATCHES and displays "50,000+ matches".
    let mut search = search::SearchState::default();
    search.open();
    search.query = "a".to_string();
    let big_line = "a".repeat(2_000);
    let row = Arc::new(cells::RowText {
        text: vec![big_line],
        breaks: vec![crate::text::wrap::RowBreak::Hard],
        chrome_cols: vec![0],
        opaque: vec![false],
    });
    let ids: Vec<CellId> = (0..30).map(CellId::Local).collect();
    for id in &ids {
        search.process_with(id, (1, 80, 0, false, false), "a", || Arc::clone(&row));
    }
    search.finalize_from(0, ids.iter());
    assert!(search.matches.len() <= search::MAX_SEARCH_MATCHES);
    assert!(search.matches_capped);
    assert!(
        search.result_text(80).contains("50,000+ matches"),
        "got {:?}",
        search.result_text(80)
    );

    // TranscriptSlice::prune_live_window is gated on `can_prune` and bounds to MAX_LIVE_CELLS.
    let mut store = Store::new();
    for i in 0..(crate::store::transcript::MAX_LIVE_CELLS + 150) {
        let msg: crate::protocol::Message = serde_json::from_value(serde_json::json!({
            "id": format!("m{i}"),
            "role": "user",
            "text": format!("msg {i}"),
            "complete": true,
            "order": i as u64 + 1
        }))
        .unwrap();
        store.transcript.upsert(
            CellId::Message(format!("m{i}")),
            crate::store::transcript::SortKey {
                order: i as u64 + 1,
                sub: 0,
            },
            crate::store::CellBody::Message(Box::new(msg)),
        );
    }
    assert_eq!(store.transcript.prune_live_window(false), 0);
    assert_eq!(
        store.transcript.len(),
        crate::store::transcript::MAX_LIVE_CELLS + 150
    );
    let pruned = store.transcript.prune_live_window(true);
    assert_eq!(pruned, 150);
    assert_eq!(
        store.transcript.len(),
        crate::store::transcript::MAX_LIVE_CELLS
    );
    assert!(store.transcript.has_more_before);
    assert_eq!(store.transcript.history_before.as_deref(), Some("m150"));

    // Requests::issue bounds pending map.
    let mut reqs = crate::store::Requests::default();
    for _ in 0..700 {
        reqs.issue(crate::store::Purpose::SessionsList);
    }
    assert!(reqs.pending() <= 512);
}

#[test]
fn post_tool_segment_animates_writing_row_and_auto_scrollbar_passes_copy_click() {
    use ratatui::crossterm::event::{KeyModifiers, MouseButton, MouseEvent, MouseEventKind};

    let mut store = Store::new();
    store.session.streaming = true;
    store.session.meta.settings.interaction.scrollbar = "auto".into();
    store.session.meta.settings.output_pad = 0;
    let long_intro = (0..30)
        .map(|i| format!("before tool {i}"))
        .collect::<Vec<_>>()
        .join("\n");
    let msg: crate::protocol::Message = serde_json::from_value(serde_json::json!({
        "id": "m-seg",
        "role": "assistant",
        "text": "",
        "complete": false,
        "status": "streaming",
        "order": 1,
        "content": [
            { "type": "text", "id": "t0", "text": long_intro },
            { "type": "toolCall", "id": "call-1", "toolCallId": "call-1", "name": "read", "arguments": {} },
            { "type": "text", "id": "t1", "text": "```rust\nfn copy_me() {}\n```\nstreaming tail" }
        ]
    }))
    .unwrap();
    let tool: crate::protocol::Tool = serde_json::from_value(serde_json::json!({
        "toolCallId": "call-1",
        "toolName": "read",
        "status": "completed",
        "order": 1,
        "text": "ok"
    }))
    .unwrap();
    store.transcript.upsert(
        CellId::Message("m-seg".into()),
        crate::store::transcript::SortKey { order: 1, sub: 0 },
        CellBody::Message(Box::new(msg)),
    );
    store.transcript.upsert(
        CellId::Tool("call-1".into()),
        crate::store::transcript::SortKey { order: 1, sub: 1 },
        CellBody::Tool(Box::new(tool)),
    );

    let tail_id = CellId::Message("m-seg#after:call-1".into());
    let tail_cell = store
        .transcript
        .cells()
        .iter()
        .find(|c| c.id == tail_id)
        .expect("post-tool tail segment");
    let theme = Theme::default();
    let ctx = Ctx::new(&store, &theme, Instant::now(), 240.0);
    assert!(
        crate::ui::cells::animation(tail_cell, &ctx).is_some(),
        "post-tool streaming tail segment must animate Writing/Thinking shimmer"
    );

    // Follow the bottom where `m-seg#after:call-1` renders its fenced code block with `output_pad = 0`, placing
    // `[copy]` right on column `area.width - 1` while total transcript height > viewport so `"auto"` scrollbar exists.
    let mut view = ViewState::new();
    view.transcript.unlimited_measure_budget();
    let area = Rect::new(0, 0, 40, 16);
    let mut buf = Buffer::empty(area);
    crate::ui::render_root(
        &store,
        &theme,
        &mut view,
        area,
        &mut buf,
        Instant::now(),
        240.0,
    );
    let copy_reg = view
        .interact
        .regions()
        .iter()
        .find(|r| matches!(r.target, Target::CopyCode(_)))
        .expect("CopyCode region")
        .rect;
    assert_eq!(
        copy_reg.right(),
        area.right(),
        "CopyCode touches last column"
    );
    let col = area.right() - 1;
    let row = copy_reg.y;
    let now = Instant::now();
    let mut timing = crate::app::timing::InputTiming::default();
    crate::app::input::handle_event(
        ratatui::crossterm::event::Event::Mouse(MouseEvent {
            kind: MouseEventKind::Moved,
            column: col,
            row,
            modifiers: KeyModifiers::NONE,
        }),
        &mut view,
        &mut timing,
        &store,
        now,
    );
    crate::ui::render_root(&store, &theme, &mut view, area, &mut buf, now, 240.0);
    let _ = crate::app::input::handle_event(
        ratatui::crossterm::event::Event::Mouse(MouseEvent {
            kind: MouseEventKind::Down(MouseButton::Left),
            column: col,
            row,
            modifiers: KeyModifiers::NONE,
        }),
        &mut view,
        &mut timing,
        &store,
        now,
    );
    let up = crate::app::input::handle_event(
        ratatui::crossterm::event::Event::Mouse(MouseEvent {
            kind: MouseEventKind::Up(MouseButton::Left),
            column: col,
            row,
            modifiers: KeyModifiers::NONE,
        }),
        &mut view,
        &mut timing,
        &store,
        now,
    );
    assert!(
        up.actions.iter().any(|a| matches!(
            a,
            Action::Transcript(crate::store::TranscriptAction::CopySelection(code))
                if code.contains("fn copy_me()")
        )),
        "clicking [copy] on rightmost column in auto-scrollbar mode must copy code, got {:?}",
        up.actions
    );
}
