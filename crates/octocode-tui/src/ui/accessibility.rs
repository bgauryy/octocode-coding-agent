//! Accessibility rules: the helpers components call, the text form of rich blocks, and the keyboard route of
//! every click target.
//!
//! The host decides (`host.settings.screenReader`, `reducedMotion`); this module only reads `Ctx`.
//!
//! - Screen-reader mode implies still motion, no hover paint or tooltip, words in place of glyphs (` working: `,
//!   `context N%`) and rich blocks as their plain `text`, cleaned of terminal controls.
//! - A pointer-only action is a defect: `keyboard_route` maps every `Target` kind to the commands (or the slash
//!   command) that do the same thing, `region_route` refines it by what the region accepts, and the audit tests check
//!   each route is bound in the default keymap, that every region a real draw registers (base screen, dialogs from
//!   the `ui.request` fixtures, pickers) has one, and that the keys send the frame the click sends.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;

use super::ViewState;
use super::component::Ctx;
#[cfg(test)]
use super::interact::{Accepts, Region, ScrollOwner, Target};
use super::rich::RichBlock;
#[cfg(test)]
use crate::keymap::cmd;
use crate::text::sanitize_terminal_text;
use crate::text::truncate;
use crate::text::wrap::wrap_text;
use crate::theme::Token;

/// Whether anything may move by itself: no reduced motion and no screen reader. Focus is not an accessibility rule:
/// without it decoration only slows (`glyphs::UNFOCUSED_DECOR`), which callers decide from
/// `ctx.focused`.
pub fn motion_allowed(ctx: &Ctx<'_>) -> bool {
    !ctx.reduced_motion && !ctx.screen_reader
}

/// Whether hover paints (row, card, thumb or button): never under a screen reader.
pub fn hover_allowed(ctx: &Ctx<'_>) -> bool {
    !ctx.screen_reader
}

/// Whether a tooltip may show: hover is allowed, the terminal has focus and the host enabled extras.
pub fn tooltip_allowed(ctx: &Ctx<'_>) -> bool {
    hover_allowed(ctx) && ctx.focused && ctx.store.session.meta.settings.extras
}

/// Whether rich blocks (table, chart, sparkline, gauge, canvas, tree, image) draw as their plain text projection.
pub fn rich_as_text(ctx: &Ctx<'_>) -> bool {
    ctx.screen_reader
}

/// The plain rows of `block` at `width`: its `text` without terminal controls (D14: the host's text is untrusted),
/// wrapped, one row per line; empty when `width` is 0 or the text is blank.
pub fn text_rows(block: &RichBlock, width: u16) -> Vec<String> {
    if width == 0 {
        return Vec::new();
    }
    let text = sanitize_terminal_text(block.text());
    let text = text.trim_end_matches('\n');
    if text.trim().is_empty() {
        return Vec::new();
    }
    wrap_text(text, usize::from(width))
}

/// Rows `block` takes at `width`: its text rows under a screen reader, its own height otherwise.
pub fn rich_height(ctx: &Ctx<'_>, block: &RichBlock, width: u16) -> u16 {
    if rich_as_text(ctx) {
        u16::try_from(text_rows(block, width).len()).unwrap_or(u16::MAX)
    } else {
        block.desired_height(ctx, width)
    }
}

/// Draws rows `first_row..first_row + area.height` of `block`: its text rows under a screen reader, the block
/// itself otherwise.
pub fn render_rich_rows(
    ctx: &Ctx<'_>,
    block: &RichBlock,
    area: Rect,
    first_row: u16,
    buf: &mut Buffer,
    view: &mut ViewState,
) {
    if !rich_as_text(ctx) {
        block.render_rows(ctx, area, first_row, buf, view);
        return;
    }
    let style = ctx.theme.style(Token::Muted);
    for (offset, row) in text_rows(block, area.width)
        .iter()
        .skip(usize::from(first_row))
        .take(usize::from(area.height))
        .enumerate()
    {
        let y = area.y.saturating_add(u16::try_from(offset).unwrap_or(0));
        buf.set_stringn(
            area.x,
            y,
            truncate(row, usize::from(area.width)).as_ref(),
            usize::from(area.width),
            style,
        );
    }
}

/// How a person without a pointer does what a click does (the audit below).
#[cfg(test)]
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Route {
    /// Any of these commands (`keymap::cmd` ids), each bound in the default keymap.
    Keys(&'static [&'static str]),
    /// A slash command that lists or does it.
    Slash(&'static str),
    /// The target only reports: it changes nothing a keyboard cannot already reach (a modal's blocker).
    Inert,
    /// No route is known (a `Custom` owner this module does not list).
    Missing,
}

/// The keyboard route of a click target: everything the pointer does has a key. Exhaustive on purpose: a new `Target` variant does
/// not compile until it has a route.
#[cfg(test)]
pub fn keyboard_route(target: &Target) -> Route {
    match target {
        Target::Blocker { .. } => Route::Inert,
        Target::Transcript => Route::Keys(&[cmd::PAGE_UP, cmd::PAGE_DOWN, cmd::TOP, cmd::BOTTOM]),
        Target::ToggleCell(_) | Target::BatchToggle(_) => Route::Keys(&[cmd::TOOLS_EXPAND]),
        // The keyboard copies a reply (`ctrl+x`) or the selected text.
        Target::CopyCode(_) => Route::Keys(&[cmd::MESSAGE_COPY, cmd::COPY]),
        Target::ThinkingToggle(..) => Route::Keys(&[cmd::THINKING_TOGGLE]),
        Target::JumpToBottom => Route::Keys(&[cmd::BOTTOM]),
        Target::Link { .. } | Target::Path { .. } => Route::Slash("/links"),
        Target::Editor => Route::Keys(&[
            cmd::CURSOR_LEFT,
            cmd::CURSOR_RIGHT,
            cmd::CURSOR_UP,
            cmd::CURSOR_DOWN,
        ]),
        Target::PopupItem(_) | Target::Popup => {
            Route::Keys(&[cmd::SELECT_UP, cmd::SELECT_DOWN, cmd::TAB])
        }
        Target::ListRow { .. } | Target::MenuItem(_) => {
            Route::Keys(&[cmd::SELECT_UP, cmd::SELECT_DOWN, cmd::SELECT_CONFIRM])
        }
        Target::Tab { .. } => Route::Keys(&[cmd::ASK_NEXT, cmd::ASK_PREVIOUS]),
        // A list or page body: the wheel moves the cursor one row, the keys page.
        Target::LayerBody { .. } => Route::Keys(&[
            cmd::SELECT_UP,
            cmd::SELECT_DOWN,
            cmd::SELECT_PAGE_UP,
            cmd::SELECT_PAGE_DOWN,
        ]),
        // The preview's tooltip names the route: Up in an empty editor opens the queue list; Alt+Up
        // restores the last message.
        Target::QueueItem(_) => Route::Keys(&[cmd::CURSOR_UP, cmd::MESSAGE_DEQUEUE]),
        // A click opens an agent's detail line; `/agents` lists the same agents with their detail.
        Target::WidgetLine { .. } => Route::Slash("/agents"),
        Target::Scrollbar {
            owner: ScrollOwner::Transcript,
        } => Route::Keys(&[
            cmd::PAGE_UP,
            cmd::PAGE_DOWN,
            cmd::HALF_PAGE_UP,
            cmd::HALF_PAGE_DOWN,
            cmd::TOP,
            cmd::BOTTOM,
        ]),
        Target::Custom { owner, id } => match (*owner, *id) {
            // The transcript's search box and its next and previous buttons.
            ("transcript", _) => {
                Route::Keys(&[cmd::SEARCH_NEXT, cmd::SEARCH_PREVIOUS, cmd::SEARCH])
            }
            // Footer clickable pills: model picker, running/unmerged agents, backlog, and `/status` overflow route.
            (super::footer::target::OWNER, super::footer::target::MODEL) => {
                Route::Keys(&[cmd::MODEL_SELECT])
            }
            (
                super::footer::target::OWNER,
                super::footer::target::RUNNING | super::footer::target::MERGE,
            ) => Route::Slash("/agents"),
            (super::footer::target::OWNER, super::footer::target::STATUS) => {
                Route::Slash("/status")
            }
            (super::footer::target::OWNER, super::footer::target::BACKLOG) => {
                Route::Slash("/backlog")
            }
            (super::footer::target::OWNER, super::footer::target::PERMISSION) => {
                Route::Keys(&[cmd::PERMISSION_CYCLE])
            }
            _ => Route::Missing,
        },
    }
}

/// The keyboard route of a registered region: `keyboard_route` of its target, refined by what it accepts. A
/// clickable layer body is a dialog's input row (a press places the caret) or a tree (a press selects a row).
#[cfg(test)]
pub fn region_route(region: &Region) -> Route {
    match &region.target {
        Target::LayerBody { .. } if region.accepts.contains(Accepts::CLICK) => Route::Keys(&[
            cmd::SELECT_UP,
            cmd::SELECT_DOWN,
            cmd::CURSOR_LEFT,
            cmd::CURSOR_RIGHT,
        ]),
        target => keyboard_route(target),
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeSet;
    use std::time::{Duration, Instant};

    use ratatui::Terminal;
    use ratatui::backend::TestBackend;
    use ratatui::crossterm::event::{
        Event, KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind,
    };
    use ratatui::layout::Position;
    use serde_json::{Value, json};

    use super::*;
    use crate::app::{demo, input};
    use crate::protocol::{FooterContext, decode_host_line, encode_client_frame};
    use crate::store::{Action, CellId, Effect, OverlayAction, OverlayKind, Store, reduce};
    use crate::theme::Theme;
    use crate::ui::component::Component;
    use crate::ui::working::WorkingRow;
    use crate::ui::{DrawReport, draw};

    /// The wall clock of the application fixture (`startedAt` of its tool).
    const FIXTURE_WALL: f64 = 1_796_126_400_000.0;

    fn fixture(name: &str) -> Vec<Value> {
        let path = format!("{}/fixtures/wire/{name}", env!("CARGO_MANIFEST_DIR"));
        std::fs::read_to_string(&path)
            .unwrap_or_else(|error| panic!("{path}: {error}"))
            .lines()
            .filter(|line| !line.trim().is_empty())
            .map(|line| serde_json::from_str(line).unwrap())
            .collect()
    }

    fn host(frame: &Value) -> Action {
        Action::Host(decode_host_line(&frame.to_string()).unwrap())
    }

    /// The `ui.request` fixture line with this request id.
    fn ui_request(id: &str) -> Value {
        fixture("ui-request.ndjson")
            .into_iter()
            .find(|frame| frame["type"] == "ui.request" && frame["request"]["id"] == id)
            .unwrap_or_else(|| panic!("no ui.request {id}"))
    }

    /// The settings of the host's `host.meta` fixture that says screen reader, with the accessibility flags set (the
    /// host forces reduced motion on with a screen reader, so the reader frames carry both). They replace the store's
    /// settings the way a new `host.meta` does, leaving the rest of its meta as it is.
    fn settings(store: &mut Store, screen_reader: bool, extras: bool) {
        let frame = fixture("host.ndjson")
            .into_iter()
            .find(|frame| frame["type"] == "host.meta" && frame["settings"]["screenReader"] == true)
            .unwrap();
        let mut settings = frame["settings"].clone();
        settings["screenReader"] = json!(screen_reader);
        settings["reducedMotion"] = json!(screen_reader);
        settings["extras"] = json!(extras);
        // The host's rule: row hover except under a screen reader (or in a multiplexer).
        settings["hover"] = json!(!screen_reader);
        store.session.meta.settings = serde_json::from_value(settings).unwrap();
        store.transcript.invalidate_layout();
        assert_eq!(store.session.meta.settings.screen_reader, screen_reader);
    }

    fn demo_store() -> Store {
        let mut store = Store::new();
        store.app.demo = true;
        for action in demo::initial_actions() {
            reduce(&mut store, action);
        }
        store
    }

    fn with_reader(mut store: Store) -> Store {
        settings(&mut store, true, false);
        store
    }

    /// A run in progress: a streaming reply, a running tool and the working row (application fixture).
    fn busy_store() -> Store {
        let mut store = Store::new();
        for frame in fixture("application.ndjson").iter().take(7) {
            reduce(&mut store, host(frame));
        }
        assert!(store.session.streaming && store.status.working.is_some());
        store
    }

    fn rows_of(buf: &Buffer) -> Vec<String> {
        (0..buf.area.height)
            .map(|y| {
                let mut row = String::new();
                let mut skip = 0usize;
                for x in 0..buf.area.width {
                    if skip > 0 {
                        skip -= 1;
                        continue;
                    }
                    let symbol = buf[(x, y)].symbol();
                    skip = crate::text::str_width(symbol).saturating_sub(1);
                    row.push_str(symbol);
                }
                row.trim_end().to_string()
            })
            .collect()
    }

    /// Box drawing, block elements, the context gauge cells and Braille: what a chart, bar, sparkline or canvas
    /// draws and a screen reader reads as noise.
    fn is_graphic(ch: char) -> bool {
        matches!(ch, '\u{2500}'..='\u{259f}' | '\u{25b0}' | '\u{25b1}' | '\u{2800}'..='\u{28ff}')
    }

    struct Rig {
        store: Store,
        view: ViewState,
        timing: crate::app::timing::InputTiming,
        theme: Theme,
        terminal: Terminal<TestBackend>,
        effects: Vec<Effect>,
    }

    impl Rig {
        fn new(mut store: Store, width: u16, height: u16) -> Self {
            store.app.cols = width;
            store.app.rows = height;
            let mut view = ViewState::new();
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

        fn draw_at(&mut self, now: Instant, wall_ms: f64) -> DrawReport {
            let (store, theme, view) = (&self.store, &self.theme, &mut self.view);
            let mut report = DrawReport::default();
            self.terminal
                .draw(|frame| report = draw(frame, store, theme, view, now, wall_ms))
                .unwrap();
            report
        }

        fn draw(&mut self) -> DrawReport {
            self.draw_at(self.store.now, FIXTURE_WALL)
        }

        fn rows(&self) -> Vec<String> {
            rows_of(self.terminal.backend().buffer())
        }

        fn screen(&self) -> String {
            self.rows().join("\n")
        }

        fn buffer(&self) -> Buffer {
            self.terminal.backend().buffer().clone()
        }

        fn event(&mut self, event: Event, now: Instant) -> Vec<Action> {
            input::handle_event(event, &mut self.view, &mut self.timing, &self.store, now).actions
        }

        fn mouse(&mut self, kind: MouseEventKind, at: Position, now: Instant) -> Vec<Action> {
            self.event(
                Event::Mouse(MouseEvent {
                    kind,
                    column: at.x,
                    row: at.y,
                    modifiers: KeyModifiers::NONE,
                }),
                now,
            )
        }

        fn move_to(&mut self, at: Position, now: Instant) {
            self.mouse(MouseEventKind::Moved, at, now);
        }

        /// A left press and release on `at`: the actions the click produced.
        fn click(&mut self, at: Position, now: Instant) -> Vec<Action> {
            let mut actions = self.mouse(MouseEventKind::Down(MouseButton::Left), at, now);
            actions.extend(self.mouse(MouseEventKind::Up(MouseButton::Left), at, now));
            actions
        }

        fn key(&mut self, code: KeyCode, mods: KeyModifiers) -> Vec<Action> {
            self.event(Event::Key(KeyEvent::new(code, mods)), Instant::now())
        }

        fn apply(&mut self, actions: Vec<Action>) {
            for action in actions {
                self.effects.extend(reduce(&mut self.store, action));
            }
            self.view.layers.sync(&self.store);
        }

        /// The first region of `target`'s kind (by `matches`), as a point inside it.
        fn point_of(&self, wanted: impl Fn(&Target) -> bool) -> Position {
            let region = self
                .view
                .interact
                .regions()
                .iter()
                .find(|region| wanted(&region.target))
                .unwrap_or_else(|| panic!("no such region:\n{}", self.screen()));
            Position {
                x: region.rect.x + region.rect.width / 2,
                y: region.rect.y,
            }
        }

        /// Every client frame sent so far, as its wire line.
        fn sent(&self) -> Vec<String> {
            self.effects
                .iter()
                .filter_map(|effect| match effect {
                    Effect::Send(frame) => {
                        Some(encode_client_frame(frame).unwrap().trim_end().to_string())
                    }
                    _ => None,
                })
                .collect()
        }
    }

    fn decode(value: Value) -> RichBlock {
        serde_json::from_value(value).unwrap()
    }

    fn every_rich_block() -> Vec<RichBlock> {
        [
            json!({ "type": "table", "text": "name | size\nfoo | 3", "header": ["name", "size"], "rows": [["foo", "3"]] }),
            json!({ "type": "chart", "text": "latency: 1, 2, 3", "series": [{ "name": "s", "points": [[0, 1], [1, 2], [2, 3]] }] }),
            json!({ "type": "barChart", "text": "a: 2, b: 5", "horizontal": true, "groups": [{ "bars": [{ "label": "a", "value": 2 }, { "label": "b", "value": 5 }] }] }),
            json!({ "type": "sparkline", "text": "cpu: 1 2 3 8", "values": [1, 2, 3, 8] }),
            json!({ "type": "gauge", "text": "5h: 42%", "label": "5h", "ratio": 0.42 }),
            json!({ "type": "canvas", "text": "plot of a line", "shapes": [{ "shape": "line", "x1": 0, "y1": 0, "x2": 1, "y2": 1 }] }),
            json!({ "type": "tree", "text": "root\n  child", "nodes": [{ "label": "root", "children": [{ "label": "child" }] }] }),
        ]
        .into_iter()
        .map(decode)
        .collect()
    }

    #[test]
    fn the_helpers_follow_the_context() {
        let store = Store::new();
        let theme = Theme::default();
        let mut ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        ctx.focused = true;
        assert!(motion_allowed(&ctx) && hover_allowed(&ctx) && !rich_as_text(&ctx));
        assert!(!tooltip_allowed(&ctx), "tooltips need the host's extras");

        let mut reduced = ctx;
        reduced.reduced_motion = true;
        assert!(!motion_allowed(&reduced) && hover_allowed(&reduced));

        // Without focus decoration slows; it does not stop. Tooltips need focus.
        let mut unfocused = ctx;
        unfocused.focused = false;
        assert!(motion_allowed(&unfocused));

        let mut reader = ctx;
        reader.screen_reader = true;
        assert!(!motion_allowed(&reader) && !hover_allowed(&reader) && rich_as_text(&reader));
        assert!(!tooltip_allowed(&reader));

        let mut extras = Store::new();
        settings(&mut extras, false, true);
        let mut ctx = Ctx::new(&extras, &theme, Instant::now(), 0.0);
        ctx.focused = true;
        assert!(tooltip_allowed(&ctx));
        ctx.focused = false;
        assert!(!tooltip_allowed(&ctx));
        // The host's reader frame turns everything off through `Ctx::new`.
        let reader_store = with_reader(Store::new());
        let ctx = Ctx::new(&reader_store, &theme, Instant::now(), 0.0);
        assert!(!motion_allowed(&ctx) && !hover_allowed(&ctx) && rich_as_text(&ctx));
    }

    #[test]
    fn rich_blocks_are_their_text_under_a_screen_reader() {
        let plain_store = Store::new();
        let reader_store = with_reader(Store::new());
        let theme = Theme::default();
        let plain = Ctx::new(&plain_store, &theme, Instant::now(), 0.0);
        let reader = Ctx::new(&reader_store, &theme, Instant::now(), 0.0);
        for block in every_rich_block() {
            for width in [1u16, 6, 24, 80] {
                let expected = text_rows(&block, width);
                assert!(!expected.is_empty(), "{block:?}");
                assert_eq!(
                    usize::from(rich_height(&reader, &block, width)),
                    expected.len()
                );
                assert_eq!(
                    rich_height(&plain, &block, width),
                    block.desired_height(&plain, width)
                );

                let height = rich_height(&reader, &block, width);
                let area = Rect::new(0, 0, width, height);
                let mut buf = Buffer::empty(area);
                render_rich_rows(&reader, &block, area, 0, &mut buf, &mut ViewState::new());
                let drawn = rows_of(&buf);
                assert_eq!(drawn.len(), expected.len());
                for (row, want) in drawn.iter().zip(&expected) {
                    assert_eq!(row, want.trim_end(), "{block:?} at {width}");
                }
            }
        }
    }

    #[test]
    fn graphic_blocks_draw_words_not_glyphs_under_a_screen_reader() {
        // Sparkline, gauge, canvas (and chart, bar chart) render as text.
        let plain_store = Store::new();
        let reader_store = with_reader(Store::new());
        let theme = Theme::default();
        let plain = Ctx::new(&plain_store, &theme, Instant::now(), 0.0);
        let reader = Ctx::new(&reader_store, &theme, Instant::now(), 0.0);
        for block in every_rich_block() {
            if matches!(block, RichBlock::Table(_) | RichBlock::Tree(_)) {
                continue;
            }
            for width in [12u16, 40] {
                let height =
                    rich_height(&plain, &block, width).max(rich_height(&reader, &block, width));
                let area = Rect::new(0, 0, width, height);
                let mut drawn = Buffer::empty(area);
                render_rich_rows(&plain, &block, area, 0, &mut drawn, &mut ViewState::new());
                let mut spoken = Buffer::empty(area);
                render_rich_rows(&reader, &block, area, 0, &mut spoken, &mut ViewState::new());
                assert_ne!(
                    drawn, spoken,
                    "{block:?} at {width}: the reader form differs"
                );
                let rows = rows_of(&spoken);
                assert!(
                    !rows.iter().any(|row| row.chars().any(is_graphic)),
                    "{block:?} at {width}: {rows:?}"
                );
                let words: Vec<String> = rows.into_iter().filter(|row| !row.is_empty()).collect();
                assert_eq!(words, text_rows(&block, width), "{block:?} at {width}");
            }
        }
        // The plain forms that draw marks do draw them (the comparison above is not between two blanks).
        for block in every_rich_block().into_iter().filter(|block| {
            matches!(
                block,
                RichBlock::Sparkline(_) | RichBlock::Canvas(_) | RichBlock::Chart(_)
            )
        }) {
            let height = block.desired_height(&plain, 40);
            let area = Rect::new(0, 0, 40, height);
            let mut drawn = Buffer::empty(area);
            render_rich_rows(&plain, &block, area, 0, &mut drawn, &mut ViewState::new());
            assert!(
                rows_of(&drawn)
                    .iter()
                    .any(|row| row.chars().any(is_graphic)),
                "{block:?}: {:?}",
                rows_of(&drawn)
            );
        }
    }

    #[test]
    fn rich_text_rows_clip_by_row_offset_and_wide_characters() {
        let store = with_reader(Store::new());
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let block = decode(json!({
            "type": "table", "text": "漢字漢字漢字\nsecond\nthird",
            "header": ["a"], "rows": [["b"]]
        }));
        assert_eq!(
            text_rows(&block, 7),
            ["漢字漢", "字漢字", "second", "third"]
        );
        for width in [2u16, 5, 7] {
            let rows = text_rows(&block, width);
            assert!(
                rows.iter()
                    .all(|row| crate::text::str_width(row) <= usize::from(width))
            );
            let mut buf = Buffer::empty(Rect::new(0, 0, width, 2));
            render_rich_rows(
                &ctx,
                &block,
                Rect::new(0, 0, width, 2),
                1,
                &mut buf,
                &mut ViewState::new(),
            );
            let drawn = rows_of(&buf);
            assert_eq!(drawn[0], rows[1].trim_end());
            assert_eq!(drawn[1], rows[2].trim_end());
        }
        // Past the end draws nothing and does not panic.
        let mut buf = Buffer::empty(Rect::new(0, 0, 8, 2));
        render_rich_rows(
            &ctx,
            &block,
            Rect::new(0, 0, 8, 2),
            u16::MAX,
            &mut buf,
            &mut ViewState::new(),
        );
        assert!(rows_of(&buf).iter().all(String::is_empty));
        assert!(text_rows(&block, 0).is_empty());
    }

    #[test]
    fn rich_text_drops_terminal_controls() {
        // The host's text is untrusted (D14): a screen reader must not hear `[31m`, and no escape reaches a cell.
        let store = with_reader(Store::new());
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let block = decode(json!({
            "type": "sparkline", "text": "\u{1b}[31mcpu\u{1b}[0m: 1 2 3\r\n\u{1b}]8;;https://x.test\u{7}next\u{1b}]8;;\u{7}\u{7}",
            "values": [1, 2, 3]
        }));
        assert_eq!(text_rows(&block, 40), ["cpu: 1 2 3", "next"]);
        let area = Rect::new(0, 0, 40, 2);
        let mut buf = Buffer::empty(area);
        render_rich_rows(&ctx, &block, area, 0, &mut buf, &mut ViewState::new());
        assert_eq!(rows_of(&buf), ["cpu: 1 2 3", "next"]);
        assert!(
            buf.content()
                .iter()
                .all(|cell| !cell.symbol().contains('\u{1b}')),
            "no escape in a cell"
        );
    }

    #[test]
    fn an_idle_screen_requests_no_frame_under_a_screen_reader() {
        for (width, height) in [(100u16, 32u16), (60, 24), (34, 16), (20, 8), (8, 4)] {
            let mut rig = Rig::new(with_reader(demo_store()), width, height);
            rig.view.transcript.unlimited_measure_budget();
            let report = rig.draw();
            assert_eq!(report.next_frame_in, None, "{width}x{height}");
            let again = rig.draw_at(
                rig.store.now + Duration::from_secs(5),
                FIXTURE_WALL + 5_000.0,
            );
            assert_eq!(again.next_frame_in, None, "{width}x{height}");
        }
        // A fresh startup's banner reveal asks for frames, except under a screen reader.
        let meta = json!({ "type": "host.meta", "protocol": 2, "version": "1.3.0", "cwd": "/w", "sessionId": "s",
            "settings": {}, "startup": { "reason": "startup", "hasMessages": false } });
        for screen_reader in [false, true] {
            let mut store = Store::new();
            reduce(&mut store, host(&meta));
            settings(&mut store, screen_reader, false);
            let mut rig = Rig::new(store, 80, 24);
            let report = rig.draw();
            assert_eq!(
                report.next_frame_in.is_none(),
                screen_reader,
                "reader {screen_reader}"
            );
        }
    }

    #[test]
    fn a_busy_screen_holds_still_under_a_screen_reader() {
        // No shimmer or spinner motion; only the clocks may ask for a frame, when their label turns.
        for (width, height) in [(100u16, 32u16), (60, 20), (24, 10)] {
            for screen_reader in [false, true] {
                let mut store = busy_store();
                settings(&mut store, screen_reader, false);
                let base = store.now + Duration::from_secs(5);
                let mut rig = Rig::new(store, width, height);
                let mut screens = Vec::new();
                let mut frames = Vec::new();
                for step in 0..5u32 {
                    let report = rig.draw_at(
                        base + Duration::from_millis(u64::from(step) * 100),
                        FIXTURE_WALL + 5_000.0 + f64::from(step) * 100.0,
                    );
                    frames.push(report.next_frame_in);
                    screens.push(rig.buffer());
                }
                let still = screens.windows(2).all(|pair| pair[0] == pair[1]);
                let first = frames[0];
                let about = format!(
                    "{width}x{height} reader {screen_reader}: frames {frames:?}\n{}",
                    rig.screen()
                );
                if screen_reader {
                    assert!(still, "the reader's screen moved: {about}");
                    assert!(
                        first.is_none_or(|delay| delay >= Duration::from_millis(400)),
                        "a frame that soon is motion, not a clock: {about}"
                    );
                    assert!(
                        !rig.screen()
                            .chars()
                            .any(|ch| ('\u{2800}'..='\u{28ff}').contains(&ch))
                    );
                } else {
                    assert!(!still, "the spinner moves without a reader: {about}");
                    assert!(
                        first.is_some_and(|delay| delay <= crate::theme::glyphs::SPINNER_INTERVAL),
                        "the moving spinner asks for its frames: {about}"
                    );
                }
            }
        }
    }

    #[test]
    fn the_working_row_reads_working_at_every_width() {
        // ` working: ` replaces the spinner; the rest is the row the host composes.
        let mut store = busy_store();
        // Rows are drawn at set offsets from the start: the host's silence is not what they test.
        store.session.host_heard = None;
        settings(&mut store, true, false);
        // The working text `setWorkingMessage` (w1) carries; `store/wire.rs` does not reduce that request yet, so the
        // slice the row reads is set directly.
        assert_eq!(
            ui_request("w1")["request"]["message"],
            "Reading the codebase"
        );
        store.status.working_message = Some("Reading the codebase".to_string());
        let theme = Theme::default();
        let since = store.status.working.as_ref().unwrap().started;
        // The status draws in the editor's top border (`CustomEditor.renderTopBorder`); the working row has no rows.
        let draw = |store: &Store, width: u16, at: Duration| {
            let ctx = Ctx::new(store, &theme, since + at, FIXTURE_WALL);
            assert_eq!(WorkingRow.desired_height(&ctx, width), 0);
            let spans = crate::ui::working::top_border(
                &ctx,
                usize::from(width),
                0,
                ratatui::style::Style::default(),
            )
            .unwrap_or_default();
            let row: String = spans.iter().map(|span| span.content.as_ref()).collect();
            assert_eq!(crate::text::str_width(&row), usize::from(width), "{row:?}");
            row
        };
        let five = Duration::from_secs(5);
        let wide = draw(&store, 60, five);
        assert!(
            wide.starts_with("── working: Reading the codebase (5s) ─"),
            "{wide:?}"
        );
        assert!(!wide.contains("esc interrupt"), "{wide:?}");
        // Narrower: the status shortens (text first, the clock last), the rule keeps its width, nothing cuts a glyph.
        assert!(draw(&store, 40, five).contains("working: Reading the codebase (5s)"));
        assert!(draw(&store, 30, five).contains("working: "));
        for width in [1u16, 4, 9, 12, 14, 15] {
            let row = draw(&store, width, five);
            assert!(!row.is_empty(), "{width}");
        }
        // Holds still between clock turns.
        let rows: Vec<String> = [0u64, 130, 260, 390, 480]
            .iter()
            .map(|ms| draw(&store, 60, five + Duration::from_millis(*ms)))
            .collect();
        assert!(rows.windows(2).all(|pair| pair[0] == pair[1]), "{rows:?}");

        // Wide characters: clipped by cells, never mid-character.
        store.status.working_message = Some("漢字を読む".to_string());
        let wide = draw(&store, 60, five);
        assert!(wide.contains("working: 漢字を読む (5s)"), "{wide:?}");
        for width in [22u16, 21] {
            // `draw` asserts the row is exactly `width` cells: a wide glyph is never cut in half.
            draw(&store, width, five);
        }
    }

    #[test]
    fn the_footer_says_context_n_percent_without_a_gauge() {
        let context = || {
            Some(FooterContext {
                percent: Some(34.0),
                window: 271_000,
                compact_at: None,
            })
        };
        for width in [120u16, 80, 60, 40, 24] {
            let mut store = with_reader(demo_store());
            store.session.footer.state.context = context();
            let mut rig = Rig::new(store, width, 12);
            rig.draw();
            let footer = rig
                .rows()
                .into_iter()
                .rev()
                .take(3)
                .collect::<Vec<_>>()
                .join("\n");
            assert!(
                !footer.contains('▰') && !footer.contains('▱'),
                "{width}: {footer}"
            );
            if width >= 120 {
                assert!(footer.contains("context 34% of 271k"), "{footer}");
            } else if width >= 60 {
                assert!(footer.contains("34%"), "{width}: {footer}");
            }
        }

        let mut plain = demo_store();
        plain.session.footer.state.context = context();
        let mut rig = Rig::new(plain, 120, 12);
        rig.draw();
        assert!(
            rig.screen().contains("ctx 34%"),
            "the gauge draws without a reader\n{}",
            rig.screen()
        );
    }

    #[test]
    fn hover_paints_nothing_and_no_tooltip_shows_under_a_screen_reader() {
        let card = Target::ToggleCell(CellId::Tool("t2".to_string()));
        let queue = json!({ "type": "host.queue", "compacting": false, "items": [
            { "id": "q1", "mode": "steer", "text": "fix the test", "imageCount": 0, "source": "interactive", "carried": false },
            { "id": "q2", "mode": "followUp", "text": "then run lint", "imageCount": 0, "source": "interactive", "carried": false }] });
        for screen_reader in [false, true] {
            let mut store = demo_store();
            settings(&mut store, screen_reader, true);
            reduce(&mut store, host(&queue));
            let mut rig = Rig::new(store, 100, 60);
            let start = Instant::now();
            rig.draw_at(start, FIXTURE_WALL);
            let resting = rig.buffer();

            // A card: hover paint.
            let rect = rig.view.interact.by_target(&card).unwrap().rect;
            rig.move_to(
                Position {
                    x: rect.x + 1,
                    y: rect.y,
                },
                start,
            );
            rig.draw_at(start, FIXTURE_WALL);
            let hovered = rig.buffer();

            // A queue preview: the one base region with a tooltip; rest on it past the dwell.
            let preview = rig.point_of(|target| matches!(target, Target::QueueItem(0)));
            assert!(
                rig.view
                    .interact
                    .by_target(&Target::QueueItem(0))
                    .unwrap()
                    .tooltip
                    .is_some()
            );
            let later = start + Duration::from_secs(1);
            rig.move_to(preview, later);
            let report = rig.draw_at(later, FIXTURE_WALL);
            let pointed = rig.buffer();
            let dwelled_report = rig.draw_at(later + Duration::from_secs(2), FIXTURE_WALL);
            let dwelled = rig.buffer();
            if screen_reader {
                assert_eq!(resting, hovered, "no hover paint");
                assert_eq!(resting, pointed);
                assert_eq!(resting, dwelled, "no tooltip");
                assert_eq!(report.next_frame_in, None, "no frame for a tooltip's dwell");
                assert_eq!(dwelled_report.next_frame_in, None);
            } else {
                assert_ne!(resting, hovered, "hover paints with extras and no reader");
                assert!(
                    report.next_frame_in.is_some(),
                    "the dwell asks for its frame"
                );
                assert_ne!(pointed, dwelled, "the tooltip shows after the dwell");
                assert!(
                    rig.screen().contains("manages queued messages"),
                    "{}",
                    rig.screen()
                );
            }
        }
    }

    // --- keyboard routes -------------------------------------------------------------------------------------

    fn every_target() -> Vec<Target> {
        vec![
            Target::Blocker { layer: 1 },
            Target::Transcript,
            Target::ToggleCell(CellId::Tool("t".to_string())),
            Target::ThinkingToggle(CellId::Tool("t".to_string()), 0),
            Target::JumpToBottom,
            Target::Link {
                url: "https://example.com".to_string(),
            },
            Target::Path {
                path: "src/a.rs".to_string(),
                line: Some(3),
            },
            Target::Editor,
            Target::PopupItem(0),
            Target::Popup,
            Target::ListRow { layer: 1, index: 0 },
            Target::Tab { layer: 1, index: 0 },
            Target::LayerBody { layer: 1 },
            Target::QueueItem(0),
            Target::Scrollbar {
                owner: ScrollOwner::Transcript,
            },
            Target::MenuItem(0),
            Target::Custom {
                owner: "transcript",
                id: 0,
            },
            Target::Custom {
                owner: crate::ui::footer::target::OWNER,
                id: crate::ui::footer::target::MODEL,
            },
            Target::Custom {
                owner: crate::ui::footer::target::OWNER,
                id: crate::ui::footer::target::RUNNING,
            },
            Target::Custom {
                owner: crate::ui::footer::target::OWNER,
                id: crate::ui::footer::target::STATUS,
            },
            Target::Custom {
                owner: crate::ui::footer::target::OWNER,
                id: crate::ui::footer::target::MERGE,
            },
            Target::Custom {
                owner: crate::ui::footer::target::OWNER,
                id: crate::ui::footer::target::BACKLOG,
            },
        ]
    }

    /// Slash commands the host's table has.
    const SLASH_ROUTES: &[&str] = &["/agents", "/backlog", "/links", "/status"];

    #[test]
    fn every_target_kind_has_a_bound_keyboard_route() {
        let store = Store::new();
        for target in every_target() {
            match keyboard_route(&target) {
                Route::Keys(commands) => {
                    assert!(!commands.is_empty(), "{target:?}");
                    for command in commands {
                        assert!(
                            !store.keymap.keys(command).is_empty(),
                            "{target:?}: {command} has no default key"
                        );
                    }
                }
                Route::Slash(name) => assert!(SLASH_ROUTES.contains(&name), "{target:?}"),
                Route::Inert => assert!(matches!(target, Target::Blocker { .. })),
                Route::Missing => panic!("{target:?} has no keyboard route"),
            }
        }
        assert_eq!(
            keyboard_route(&Target::Custom {
                owner: "unlisted",
                id: 1
            }),
            Route::Missing
        );
    }

    #[test]
    fn the_rfc_click_targets_name_the_keys_it_lists() {
        let keymap = Store::new().keymap;
        let keys_of = |route: Route| match route {
            Route::Keys(commands) => commands
                .iter()
                .flat_map(|command| keymap.keys(command))
                .collect::<Vec<_>>(),
            other => panic!("{other:?}"),
        };
        let keys = |target: Target| keys_of(keyboard_route(&target));
        let card = keys(Target::ToggleCell(CellId::Tool("t".to_string())));
        assert!(card.contains(&"ctrl+o".to_string()), "{card:?}");
        let thinking = keys(Target::ThinkingToggle(CellId::Tool("t".to_string()), 0));
        assert!(thinking.contains(&"ctrl+t".to_string()), "{thinking:?}");
        let pill = keys(Target::JumpToBottom);
        assert!(pill.contains(&"ctrl+end".to_string()), "{pill:?}");
        let bar = keys(Target::Scrollbar {
            owner: ScrollOwner::Transcript,
        });
        for key in [
            "pageUp",
            "pageDown",
            "shift+pageUp",
            "ctrl+home",
            "ctrl+end",
        ] {
            assert!(
                bar.iter().any(|bound| bound.eq_ignore_ascii_case(key)),
                "{key} in {bar:?}"
            );
        }
        let search = keys(Target::Custom {
            owner: "transcript",
            id: 0,
        });
        assert!(search.contains(&"ctrl+g".to_string()), "{search:?}");
        let ask = keys(Target::Tab { layer: 1, index: 0 });
        assert!(ask.contains(&"tab".to_string()), "{ask:?}");
        let queue = keys(Target::QueueItem(0));
        assert!(
            queue.contains(&"up".to_string()) && queue.contains(&"alt+up".to_string()),
            "{queue:?}"
        );
        // A dialog's input row (a clickable body) places the caret: the arrows do the same.
        let input_row = keys_of(region_route(
            &Region::new(Rect::new(0, 0, 10, 1), Target::LayerBody { layer: 1 })
                .accepts(Accepts::CLICK),
        ));
        assert!(input_row.contains(&"left".to_string()), "{input_row:?}");
        let body = keys_of(region_route(
            &Region::scrollable(Rect::new(0, 0, 10, 5), Target::LayerBody { layer: 1 })
                .accepts(Accepts::SCROLL),
        ));
        assert!(
            body.iter().any(|key| key == "pageDown") && !body.contains(&"left".to_string()),
            "{body:?}"
        );
    }

    /// Checks every region drawn now has a bound route; returns the target kinds seen.
    fn audit_regions(rig: &Rig, seen: &mut BTreeSet<&'static str>) {
        for region in rig.view.interact.regions() {
            let route = region_route(region);
            match route {
                Route::Keys(commands) => assert!(
                    commands
                        .iter()
                        .any(|command| !rig.store.keymap.keys(command).is_empty()),
                    "{:?}: {commands:?} unbound",
                    region.target
                ),
                Route::Slash(name) => assert!(SLASH_ROUTES.contains(&name), "{:?}", region.target),
                Route::Inert => assert!(matches!(region.target, Target::Blocker { .. })),
                Route::Missing => {
                    panic!("{:?} is registered with no keyboard route", region.target)
                }
            }
            seen.insert(kind(&region.target));
        }
    }

    fn kind(target: &Target) -> &'static str {
        match target {
            Target::Blocker { .. } => "Blocker",
            Target::Transcript => "Transcript",
            Target::ToggleCell(_) => "ToggleCell",
            Target::BatchToggle(_) => "BatchToggle",
            Target::CopyCode(_) => "CopyCode",
            Target::ThinkingToggle(..) => "ThinkingToggle",
            Target::JumpToBottom => "JumpToBottom",
            Target::Link { .. } => "Link",
            Target::Path { .. } => "Path",
            Target::Editor => "Editor",
            Target::PopupItem(_) => "PopupItem",
            Target::Popup => "Popup",
            Target::ListRow { .. } => "ListRow",
            Target::Tab { .. } => "Tab",
            Target::LayerBody { .. } => "LayerBody",
            Target::QueueItem(_) => "QueueItem",
            Target::WidgetLine { .. } => "WidgetLine",
            Target::Scrollbar { .. } => "Scrollbar",
            Target::MenuItem(_) => "MenuItem",
            Target::Custom { .. } => "Custom",
        }
    }

    #[test]
    fn every_region_a_draw_registers_has_a_keyboard_route() {
        let mut seen = BTreeSet::new();
        let queue = json!({ "type": "host.queue", "compacting": false, "items": [{ "id": "q1", "mode": "steer", "text": "fix the test", "imageCount": 0, "source": "interactive", "carried": false }] });
        for (width, height) in [(100u16, 60u16), (60, 24), (34, 16)] {
            let mut store = demo_store();
            reduce(&mut store, host(&queue));
            let mut rig = Rig::new(store, width, height);
            rig.draw();
            audit_regions(&rig, &mut seen);
            // The popup's rows.
            for ch in "/".chars() {
                let actions = rig.key(KeyCode::Char(ch), KeyModifiers::NONE);
                rig.apply(actions);
            }
            rig.draw();
            audit_regions(&rig, &mut seen);
        }
        // Every dialog the host can open (`ui-request.ndjson`), and a two-question ask (tabs).
        let two = json!({ "type": "ui.request", "request": { "type": "extension_ui_request", "id": "d2", "method": "ask",
            "questions": [
                { "id": "lang", "type": "choice", "question": "Which language?", "options": [{ "id": "rs", "label": "Rust" }, { "id": "ts", "label": "TypeScript" }] },
                { "id": "why", "type": "text", "question": "Why?" }
            ] } });
        let mut dialogs: Vec<Action> = [
            "u1", "u2", "u3", "u4", "u5", "u6", "t1", "t2", "p1", "g1", "g2",
        ]
        .into_iter()
        .map(|id| host(&ui_request(id)))
        .collect();
        dialogs.push(host(&two));
        for kind in [
            OverlayKind::ModelPicker,
            OverlayKind::ThinkingPicker,
            OverlayKind::TreePicker,
            OverlayKind::ForkPicker,
            OverlayKind::SettingsPicker,
            OverlayKind::ThemePicker,
            OverlayKind::Hotkeys,
            OverlayKind::Commands { query: None },
            OverlayKind::QueueList,
            OverlayKind::Links,
        ] {
            dialogs.push(Action::Overlay(OverlayAction::Open(kind)));
        }
        for open in dialogs {
            for (width, height) in [(100u16, 40u16), (40, 16)] {
                let mut rig = Rig::new(demo_store(), width, height);
                rig.apply(vec![open.clone()]);
                rig.draw();
                audit_regions(&rig, &mut seen);
            }
        }
        for wanted in [
            "Blocker",
            "Transcript",
            "ToggleCell",
            "Link",
            "Editor",
            "PopupItem",
            "QueueItem",
            "ListRow",
            "Tab",
            "LayerBody",
        ] {
            assert!(
                seen.contains(wanted),
                "no {wanted} region was drawn: {seen:?}"
            );
        }
    }

    #[test]
    fn the_keyboard_does_what_a_click_on_a_card_does() {
        let mut rig = Rig::new(demo_store(), 100, 60);
        rig.draw();
        let id = CellId::Tool("t1".to_string());
        assert!(
            !rig.store
                .transcript
                .get(&id)
                .is_some_and(|cell| cell.toggled),
            "collapsed at first"
        );
        let collapsed = rig.screen();
        let actions = rig.key(KeyCode::Char('o'), KeyModifiers::CONTROL);
        rig.apply(actions);
        rig.draw();
        assert_ne!(rig.screen(), collapsed, "ctrl+o changes the cards");
    }

    #[test]
    fn the_keyboard_scrolls_the_transcript_as_the_bar_and_the_pill_do() {
        let mut rig = Rig::new(demo_store(), 60, 16);
        rig.draw();
        // The scrollbar (last column) shows while scrolling; the text is what must come back.
        let text = |rig: &Rig| {
            let full = rig.buffer();
            let mut buf = Buffer::empty(Rect::new(0, 0, 59, 16));
            for y in 0..16 {
                for x in 0..59 {
                    buf[(x, y)] = full[(x, y)].clone();
                }
            }
            rows_of(&buf).join("\n")
        };
        let bottom = text(&rig);
        let actions = rig.key(KeyCode::PageUp, KeyModifiers::NONE);
        rig.apply(actions);
        rig.draw();
        assert_ne!(
            text(&rig),
            bottom,
            "pageUp scrolls the transcript\n{bottom}"
        );
        // Scrolled up: the jump pill is a click target, and its keyboard route brings the same screen back.
        assert!(
            rig.view.interact.by_target(&Target::JumpToBottom).is_some(),
            "{}",
            rig.screen()
        );
        let actions = rig.key(KeyCode::End, KeyModifiers::CONTROL);
        rig.apply(actions);
        rig.draw();
        assert_eq!(text(&rig), bottom);
    }

    /// The `ui.response` lines a dialog sends when answered by `answer`, and whether it is still open.
    fn answer_dialog(id: &str, answer: impl Fn(&mut Rig)) -> (Vec<String>, bool) {
        let mut store = demo_store();
        reduce(&mut store, host(&ui_request(id)));
        let mut rig = Rig::new(store, 100, 40);
        rig.draw();
        answer(&mut rig);
        let frames = rig
            .sent()
            .into_iter()
            .filter(|line| line.contains("\"ui.response\""))
            .collect();
        (frames, rig.store.overlay.top().is_some())
    }

    fn list_row(index: usize) -> impl Fn(&Target) -> bool {
        move |target: &Target| matches!(target, Target::ListRow { index: at, .. } if *at == index)
    }

    /// Presses row `index` `times` times, a second apart (never a double click), drawing between presses.
    fn press_row(rig: &mut Rig, index: usize, times: u32, start: Instant) {
        for time in 0..times {
            rig.draw();
            let at = rig.point_of(list_row(index));
            let actions = rig.click(at, start + Duration::from_secs(u64::from(time)));
            rig.apply(actions);
        }
    }

    fn type_keys(rig: &mut Rig, codes: &[KeyCode]) {
        for code in codes {
            let actions = rig.key(*code, KeyModifiers::NONE);
            rig.apply(actions);
        }
    }

    #[test]
    fn the_keyboard_answers_a_dialog_with_the_frame_a_click_sends() {
        let start = Instant::now();
        // `select`: the second row. A press selects; a press on the selected row confirms.
        let clicked = answer_dialog("u1", |rig| press_row(rig, 1, 2, start));
        let typed = answer_dialog("u1", |rig| type_keys(rig, &[KeyCode::Down, KeyCode::Enter]));
        let want = r#"{"type":"ui.response","response":{"type":"extension_ui_response","id":"u1","value":"claude-y"}}"#;
        assert_eq!(clicked, (vec![want.to_string()], false));
        assert_eq!(typed, (vec![want.to_string()], false));

        // `confirm`: `No` first and a click never answers it (`clickMayConfirm`), so the keyboard is the route
        // for both answers, and a stray press on either row sends nothing.
        for index in [0, 1] {
            let (frames, open) = answer_dialog("u2", |rig| press_row(rig, index, 3, start));
            assert!(frames.is_empty() && open, "row {index}: {frames:?}");
        }
        let no = answer_dialog("u2", |rig| type_keys(rig, &[KeyCode::Enter]));
        let yes = answer_dialog("u2", |rig| type_keys(rig, &[KeyCode::Down, KeyCode::Enter]));
        let frame = |confirmed: bool| {
            format!(
                r#"{{"type":"ui.response","response":{{"type":"extension_ui_response","id":"u2","confirmed":{confirmed}}}}}"#
            )
        };
        assert_eq!(no, (vec![frame(false)], false));
        assert_eq!(yes, (vec![frame(true)], false));
    }
}
