//! The transcript viewport: cells in wire order, cached layouts, sticky-bottom scroll with an `(cell, row)` anchor,
//! interaction regions for the visible rows, rich blocks clipped by rows, drag selection with copy, search with
//! highlight, the jump-to-bottom pill, the scrollbar and the flash notices.
//!
//! Cost per frame is proportional to the viewport: the draw
//! measures only the cells a scroll walk crosses and the cells in view (the rest take an estimate, refined a few
//! per frame in the background), so one streaming cell rebuilds one layout however long the session is. Handlers
//! only record requests (scroll rows, a jump, a selection point); the next draw, where the layouts are known,
//! resolves them.

pub mod cache;
pub mod scroll;
pub mod search;
pub mod selection;

use std::sync::Arc;
use std::time::{Duration, Instant};

use ratatui::buffer::Buffer;
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
use ratatui::layout::{Position, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};

use crate::keymap::{KeyContext, KeyPlatform, cmd, format_key_text};
use crate::store::transcript::SortKey;
use crate::store::{Action, Cell, CellId, Store, TranscriptAction};
use crate::text::{str_width, truncate};
use crate::theme::Token;
use crate::ui::ViewState;
use crate::ui::cells::{self, CellLayout, RowText};
use crate::ui::component::{Component, Ctx, KeyOutcome};
use crate::ui::interact::{Accepts, HoverStyle, Region, ScrollOwner, Target};
use crate::ui::pointer::PointerEvent;
use crate::ui::rich::{RichBlock, link};

use scroll::{Anchor, Estimate, Jump, Pos, ScrollState};
use search::BoxStyles;
use selection::{Granularity, Point};

/// Time a frame spends measuring cells beyond the ones in view, to refine the scrollbar (the Node virtual layout's
/// `FRAME_BUDGET_MS`); the nearest cell is always measured, and a frame that is already over budget still gets
/// `MIN_MEASURE` so the backlog drains.
#[derive(Debug, Clone, Copy)]
struct MeasureBudget {
    frame: Duration,
    floor: Duration,
}

impl MeasureBudget {
    /// No limit: every cell is measured in the frame that needs it, whatever the machine's load. The test rigs start
    /// here so no test depends on the wall clock; one that tests the budget sets its own.
    #[cfg(test)]
    fn unlimited() -> Self {
        Self {
            frame: Duration::from_secs(3600),
            floor: Duration::from_secs(3600),
        }
    }
}

impl Default for MeasureBudget {
    fn default() -> Self {
        Self {
            frame: Duration::from_millis(6),
            floor: Duration::from_millis(2),
        }
    }
}

/// The owner string of the transcript's own `Target::Custom` regions.
const CUSTOM_OWNER: &str = "transcript";
const CUSTOM_SEARCH_PREVIOUS: u64 = 0;
const CUSTOM_SEARCH_NEXT: u64 = 1;
const CUSTOM_SEARCH_BOX: u64 = 2;

/// One cell in view: where its first row sits on screen (negative when scrolled partly off the top).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WindowCell {
    pub id: CellId,
    /// Index among the visible cells.
    pub idx: usize,
    pub y0: i64,
    pub height: usize,
}

/// View state of the transcript.
#[derive(Debug)]
pub struct TranscriptState {
    pub cache: cache::LayoutCache,
    pub scroll: ScrollState,
    pub selection: selection::Selection,
    pub search: search::SearchState,
    /// The body rect of the last draw.
    pub viewport: Rect,
    /// The scrollable range of the last draw (estimated rows).
    pub max_scroll: usize,
    /// Cells drawn in the last frame (for animation scheduling).
    pub visible_ids: Vec<CellId>,
    /// The cells in view, with their screen rows, for pointer hit tests.
    pub window: Vec<WindowCell>,
    pub wheel: scroll::WheelAccelerator,
    wheel_config: (scroll::WheelLines, bool),
    pub auto_scroll: scroll::AutoScroll,
    /// The scrollbar of the last draw.
    pub scrollbar: Option<scroll::ScrollbarGeometry>,
    scrollbar_until: Option<Instant>,
    scrollbar_poke: bool,
    /// Rows between the thumb top and the pointer while the thumb drags.
    scrollbar_grab: Option<u16>,
    arrivals: scroll::Arrivals,
    /// Estimated absolute top row and total rows of the last draw.
    pub top_row: usize,
    pub total_rows: usize,
    /// The view is at the first row (history can load).
    pub at_top: bool,
    /// The top row as `(visible cell, row in cell)`, where a search starts from.
    last_top: (usize, usize),
    base: Option<Instant>,
    /// How long one frame may measure cells that are not in view.
    measure_budget: MeasureBudget,
    /// The last pointer position of a selection drag (auto-scroll follows it).
    drag_pos: Option<Position>,
    /// The scrollbar showed in the last draw; a press on its hidden column is a press on the text (a hidden auto
    /// scrollbar only reveals itself on hover).
    scrollbar_visible: bool,
    /// The terminal had focus at the last draw: losing it drops the gestures in flight.
    focused_last: bool,
    /// The heights, gaps and row prefix of the last draw, kept while nothing they depend on changes.
    memo: Option<FrameMemo>,
    /// How many times the per-cell height vectors were rebuilt over every cell (a still frame rebuilds none).
    pub rebuilds: u64,
}

/// What the heights of the cells depend on: a cell change (the transcript stamp), the width, the layout epoch (a
/// theme or setting change), the expand and thinking toggles, and which cells are drawn at all.
#[derive(Debug, Clone, PartialEq, Eq)]
struct MemoKey {
    stamp: (u64, usize),
    count: usize,
    first_rev: Option<u64>,
    width: u16,
    epoch: u64,
    expand_all: bool,
    thinking_hidden: bool,
    header: i64,
}

/// Every cell's measured height with the blank rows between them, ready to reuse by the next frame.
#[derive(Debug)]
struct FrameMemo {
    key: MemoKey,
    known: Vec<Option<usize>>,
    gaps: Vec<bool>,
    estimate: Estimate,
}

impl Default for TranscriptState {
    fn default() -> Self {
        Self {
            cache: cache::LayoutCache::default(),
            scroll: ScrollState::default(),
            selection: selection::Selection::default(),
            search: search::SearchState::default(),
            viewport: Rect::default(),
            max_scroll: 0,
            visible_ids: Vec::new(),
            measure_budget: MeasureBudget::default(),
            window: Vec::new(),
            wheel: scroll::WheelAccelerator::new(scroll::WheelLines::Auto, false),
            wheel_config: (scroll::WheelLines::Auto, false),
            auto_scroll: scroll::AutoScroll::default(),
            scrollbar: None,
            scrollbar_until: None,
            scrollbar_poke: false,
            scrollbar_grab: None,
            arrivals: scroll::Arrivals::default(),
            top_row: 0,
            total_rows: 0,
            at_top: false,
            last_top: (0, 0),
            base: None,
            drag_pos: None,
            scrollbar_visible: false,
            focused_last: true,
            memo: None,
            rebuilds: 0,
        }
    }
}

#[cfg(test)]
impl TranscriptState {
    /// Removes the 6ms wall-clock measurement slice in unit tests that do not test time-sliced measurement.
    pub(crate) fn unlimited_measure_budget(&mut self) {
        self.measure_budget = MeasureBudget {
            frame: Duration::from_secs(60),
            floor: Duration::from_secs(60),
        };
    }
}

/// The next `history` request, when older items exist and none is in flight.
fn earlier_request(store: &Store) -> Vec<Action> {
    crate::store::history::next_request(&store.transcript)
        .map(Action::Send)
        .into_iter()
        .collect()
}

impl TranscriptState {
    pub fn scroll_to_bottom(&mut self) {
        self.scroll.jump_to_bottom();
        self.scrollbar_poke = true;
    }

    /// Scrolls by `rows` (negative = up).
    pub fn scroll_lines(&mut self, rows: i32, _store: &Store) {
        self.scroll.scroll(i64::from(rows));
        self.scrollbar_poke = true;
    }

    /// Rows a page moves: the viewport minus the overlap.
    fn page(&self, store: &Store) -> i64 {
        let height = if self.viewport.height > 0 {
            self.viewport.height
        } else {
            store.app.rows
        };
        (i64::from(height) - scroll::PAGE_OVERLAP).max(1)
    }

    fn millis(&mut self, now: Instant) -> f64 {
        let base = *self.base.get_or_insert(now);
        now.saturating_duration_since(base).as_secs_f64() * 1000.0
    }

    fn configure_wheel(&mut self, store: &Store) {
        let lines =
            scroll::WheelLines::from_setting(&store.session.meta.settings.wheel_scroll_lines);
        let per_line = store.session.meta.settings.interaction.wheel_model == "per-line";
        if self.wheel_config != (lines, per_line) {
            self.wheel = scroll::WheelAccelerator::new(lines, per_line);
            self.wheel_config = (lines, per_line);
        }
    }

    /// Moves the view by `rows` and, at the first row, asks for earlier history once.
    fn scroll_request(&mut self, rows: i64, store: &Store) -> Vec<Action> {
        self.scroll.scroll(rows);
        self.scrollbar_poke = true;
        if rows < 0 {
            self.earlier(store)
        } else {
            Vec::new()
        }
    }

    /// Asks the host for earlier history when the view is at its first row: both lists' cursors, and nothing while
    /// a request is in flight (`history::next_request`), so paging goes on when only activities are left.
    fn earlier(&self, store: &Store) -> Vec<Action> {
        if !self.at_top {
            return Vec::new();
        }
        earlier_request(store)
    }

    /// The content point under a screen position. With `clamp`, a position outside the cells (above, below, in a
    /// blank row) snaps to the nearest visible row.
    pub fn point_at(&self, pos: Position, clamp: bool) -> Option<Point> {
        let body = self.viewport;
        let y = i64::from(pos.y);
        let col = pos
            .x
            .saturating_sub(body.x)
            .min(body.width.saturating_sub(1));
        let top = i64::from(body.y);
        let bottom = i64::from(body.bottom());
        let row_at = |window: &WindowCell, row: i64, col: u16| -> Option<Point> {
            let row = usize::try_from(row.max(0))
                .ok()?
                .min(window.height.saturating_sub(1));
            (window.height > 0).then(|| Point {
                cell: window.id.clone(),
                row,
                col,
            })
        };
        for window in &self.window {
            let height = i64::try_from(window.height).unwrap_or(0);
            if y >= window.y0 && y < window.y0 + height && y >= top && y < bottom {
                return row_at(window, y - window.y0, col);
            }
        }
        if !clamp {
            return None;
        }
        let first = self.window.first()?;
        let last = self.window.last()?;
        if y < top.max(first.y0) {
            return row_at(first, top - first.y0, 0);
        }
        let last_end = last.y0 + i64::try_from(last.height).unwrap_or(0);
        if y >= last_end.min(bottom) {
            let row = (last_end.min(bottom) - 1) - last.y0;
            return row_at(last, row, body.width);
        }
        // A blank row between two cells: the start of the next one.
        let next = self
            .window
            .iter()
            .find(|window| window.y0 > y)
            .unwrap_or(last);
        row_at(next, 0, 0)
    }

    /// The plain rows of a cell, from its retained layout.
    fn rows_of(&mut self, id: &CellId) -> Option<Arc<RowText>> {
        self.cache.text_rows(id)
    }

    /// The text of the selection, from the retained layouts (the plain message text for a cell with none).
    fn selection_text(&self, store: &Store) -> Option<String> {
        let transcript = &store.transcript;
        let range = self.selection.range(|id| transcript.index_of(id))?;
        let mut rows: Vec<(usize, Arc<RowText>)> = Vec::new();
        for idx in range.start.0..=range.end.0 {
            let Some(cell) = transcript.cells().get(idx) else {
                continue;
            };
            if !cell.is_visible() {
                continue;
            }
            let plain = match self.cache.peek_layout(&cell.id) {
                Some(layout) => cells::text_rows(&layout),
                None => fallback_rows(cell),
            };
            rows.push((idx, Arc::new(plain)));
        }
        let text = selection::selected_text(&range, &rows);
        (!text.is_empty()).then_some(text)
    }

    /// The copy a finished selection triggers when `copyOnSelect` is on.
    fn copy_on_select(&self, store: &Store) -> Vec<Action> {
        if !store.session.meta.settings.copy_on_select {
            return Vec::new();
        }
        self.copy_action(store)
    }

    pub(crate) fn copy_action(&self, store: &Store) -> Vec<Action> {
        self.selection_text(store)
            .map(|text| vec![Action::Transcript(TranscriptAction::CopySelection(text))])
            .unwrap_or_default()
    }

    /// Whether `pos` is on the transcript body (not under the search box).
    fn contains(&self, pos: Position) -> bool {
        self.viewport.contains(pos)
    }
}

/// A cell's plain text when it has no retained layout.
fn fallback_rows(cell: &Cell) -> RowText {
    let text = cell.message().map_or("", |message| message.text.as_str());
    let rows: Vec<String> = text.lines().map(str::to_string).collect();
    RowText {
        opaque: vec![false; rows.len()],
        text: rows,
    }
}

/// The transcript component.
pub struct Transcript;

/// Finds visible cell `id` (sorted by `key`), or where it would sit.
fn find_cell(cells: &[&Cell], id: &CellId, key: SortKey) -> Result<usize, usize> {
    let start = cells.partition_point(|cell| cell.key < key);
    let mut at = start;
    while at < cells.len() && cells[at].key == key {
        if &cells[at].id == id {
            return Ok(at);
        }
        at += 1;
    }
    // Keys can change; fall back to a scan before giving up.
    cells.iter().position(|cell| &cell.id == id).ok_or(start)
}

fn is_user(cell: &Cell) -> bool {
    cell.message().is_some_and(|message| message.role == "user")
}

/// Applies the pending scroll requests to the position and returns `(position, bottom position)`.
fn resolve_scroll(
    scroll: &mut ScrollState,
    cells: &[&Cell],
    header: i64,
    viewport: i64,
    estimate: Option<&Estimate>,
    heights: scroll::Heights<'_>,
) -> (Pos, Pos) {
    let count = cells.len();
    let bottom = scroll::bottom(count, header, viewport, heights);
    if count == 0 {
        scroll.follow = true;
        scroll.anchor = None;
        scroll.pending = 0;
        scroll.jump = None;
        return (bottom, bottom);
    }
    let mut pos = match (&scroll.anchor, scroll.follow) {
        (Some(anchor), false) => match find_cell(cells, &anchor.id, anchor.key) {
            Ok(idx) => Pos {
                idx,
                off: anchor.offset,
            },
            Err(near) => Pos {
                idx: near.min(count - 1),
                off: 0,
            },
        },
        _ => bottom,
    };
    match scroll.jump.take() {
        Some(Jump::Top) => pos = scroll::top(header),
        Some(Jump::Bottom) => pos = bottom,
        Some(Jump::Fraction(fraction)) => {
            if let Some(estimate) = estimate {
                let range = estimate
                    .total()
                    .saturating_sub(usize::try_from(viewport).unwrap_or(0));
                let row = (fraction.clamp(0.0, 1.0) * range as f64).round() as usize;
                pos = estimate.pos_of(row);
            }
        }
        Some(Jump::Cell { id, row, lead }) => {
            if let Some(idx) = cells.iter().position(|cell| cell.id == id) {
                let at = Pos {
                    idx,
                    off: i64::try_from(row).unwrap_or(0),
                };
                pos = scroll::walk(
                    at,
                    -i64::try_from(lead).unwrap_or(0),
                    count,
                    header,
                    heights,
                );
            }
        }
        Some(Jump::PreviousPrompt) => {
            let before = pos.idx + usize::from(pos.off > 0);
            if let Some(idx) = (0..before.min(count))
                .rev()
                .find(|&idx| is_user(cells[idx]))
            {
                pos = Pos { idx, off: 0 };
            }
        }
        Some(Jump::NextPrompt) => {
            if let Some(idx) = ((pos.idx + 1)..count).find(|&idx| is_user(cells[idx])) {
                pos = Pos { idx, off: 0 };
            }
        }
        None => {}
    }
    if scroll.pending != 0 {
        pos = scroll::normalize(pos, count, header, heights);
        pos = scroll::walk(pos, scroll.pending, count, header, heights);
        scroll.pending = 0;
    }
    pos = scroll::normalize(pos, count, header, heights);
    if pos >= bottom {
        scroll.follow = true;
        scroll.anchor = None;
        return (bottom, bottom);
    }
    scroll.follow = false;
    scroll.anchor = Some(Anchor {
        id: cells[pos.idx].id.clone(),
        key: cells[pos.idx].key,
        offset: pos.off,
    });
    (pos, bottom)
}

/// The first and last column of non-blank cells in `[x0, x1)` of row `y`: where text ends.
fn text_end(buf: &Buffer, y: u16, x0: u16, x1: u16) -> u16 {
    let mut x = x1;
    while x > x0 {
        if buf
            .cell((x - 1, y))
            .is_some_and(|cell| cell.symbol() != " ")
        {
            return x;
        }
        x -= 1;
    }
    x0
}

/// Blanks `[x0, right)` of row `y` unless the text already there ends at least a cell before `text_col`: a label
/// drawn over text must not leave a cut word beside it (`compositeFlashLines`).
fn blank_if_cut(buf: &mut Buffer, y: u16, x0: u16, text_col: u16, text_width: u16, right: u16) {
    let covered = text_end(buf, y, x0, text_col.saturating_add(text_width).min(right));
    if covered > text_col.saturating_sub(1) {
        for x in x0..right {
            if let Some(cell) = buf.cell_mut((x, y)) {
                cell.reset();
            }
        }
    }
}

/// Draws one cell whose first row is screen row `y0` (negative when scrolled off).
pub(super) fn draw_cell(
    ctx: &Ctx<'_>,
    view: &mut ViewState,
    layout: &Arc<CellLayout>,
    y0: i64,
    body: Rect,
    buf: &mut Buffer,
) {
    let top = i64::from(body.y);
    let bottom = i64::from(body.bottom());
    let width = body.width;
    let osc8 = ctx.store.session.meta.terminal.hyperlinks;
    let screen = |row: usize| -> Option<u16> {
        let y = y0 + i64::try_from(row).ok()?;
        (y >= top && y < bottom).then(|| u16::try_from(y).unwrap_or(0))
    };
    for (row, line) in layout.lines.iter().enumerate() {
        if let Some(y) = screen(row) {
            buf.set_line(body.x, y, line, width);
        }
    }
    for placed in &layout.blocks {
        let start = y0 + i64::try_from(placed.row).unwrap_or(0);
        let end = start + i64::from(placed.height);
        let visible_start = start.max(top);
        let visible_end = end.min(bottom);
        if visible_start >= visible_end {
            continue;
        }
        let rect = Rect {
            x: body.x,
            y: u16::try_from(visible_start).unwrap_or(0),
            width,
            height: u16::try_from(visible_end - visible_start).unwrap_or(0),
        };
        let first_row = u16::try_from(visible_start - start).unwrap_or(0);
        // A screen reader reads the block's text projection.
        crate::ui::accessibility::render_rich_rows(ctx, &placed.block, rect, first_row, buf, view);
    }
    for region in &layout.regions {
        let Some(y) = screen(region.row) else {
            continue;
        };
        let x = body.x + region.col.min(width);
        let region_width = if region.width == 0 {
            width.saturating_sub(region.col)
        } else {
            region.width
        };
        let rect = Rect {
            x,
            y,
            width: region_width.min(body.right().saturating_sub(x)),
            height: 1,
        };
        if let Target::Link { url } = &region.target
            && osc8
        {
            link::set_link_span(buf, rect, url);
        }
        let mut entry = Region::new(rect, region.target.clone()).hover(region.hover);
        entry.tooltip.clone_from(&region.tooltip);
        view.interact.add(entry);
    }
}

/// Whether screen row `y` shows a row of an image block (the pill and flashes leave those rows alone).
fn is_image_row(state: &TranscriptState, y: u16) -> bool {
    let y = i64::from(y);
    state.window.iter().any(|window| {
        let height = i64::try_from(window.height).unwrap_or(0);
        if y < window.y0 || y >= window.y0 + height {
            return false;
        }
        let row = usize::try_from(y - window.y0).unwrap_or(0);
        state.cache.peek_layout(&window.id).is_some_and(|layout| {
            layout.blocks.iter().any(|placed| {
                matches!(*placed.block, RichBlock::Image(_))
                    && row >= placed.row
                    && row < placed.row + usize::from(placed.height)
            })
        })
    })
}

impl Component for Transcript {
    fn desired_height(&self, _ctx: &Ctx<'_>, _width: u16) -> u16 {
        u16::MAX
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        if area.height == 0 || area.width == 0 {
            return;
        }
        let frame_start = Instant::now();
        let store = ctx.store;
        // An `always` scrollbar keeps its column: the cells lay out one column narrower (`ScrollView.getContentWidth`),
        // so it never covers text. `auto` draws over the last column while it shows.
        let always = store.session.meta.settings.interaction.scrollbar == "always";
        let body = if always && area.width > 1 {
            Rect {
                width: area.width - 1,
                ..area
            }
        } else {
            area
        };
        let width = body.width;
        // Regular mode: committed cells are in the terminal's scrollback, not here.
        let inline = view.inline.as_ref();
        let cells: Vec<&Cell> = store
            .transcript
            .visible()
            .filter(|cell| inline.is_none_or(|inline| !inline.is_committed(&cell.id)))
            .collect();
        let count = cells.len();
        let viewport = i64::from(body.height);
        // The banner is the first rows of the scroll content, above the history row and the first cell.
        let banner_rows = if super::banner::Banner::hidden(store)
            || inline.is_some_and(super::inline::InlineView::banner_committed)
        {
            0
        } else {
            i64::from(super::banner::Banner.desired_height(ctx, width))
        };
        // Regular mode: no history row; one blank row below the committed rows, as between cells.
        let earlier_row = if inline.is_some() {
            i64::from(
                inline.is_some_and(|inline| cells.first().is_some_and(|first| inline.leads(first))),
            )
        } else {
            i64::from(store.transcript.has_more_before)
        };
        let history_row = inline.is_none() && earlier_row == 1;
        let header = banner_rows + earlier_row;
        let now = ctx.now;
        let key = MemoKey {
            stamp: store.transcript.stamp(),
            count,
            first_rev: cells.first().map(|cell| cell.rev),
            width,
            epoch: store.transcript.layout_epoch,
            expand_all: store.transcript.expand_all,
            thinking_hidden: store.transcript.thinking_hidden,
            header,
        };
        // A drag freezes the layout cache (its heights are read at any revision): nothing is kept across it.
        let memo = view
            .transcript
            .memo
            .take()
            .filter(|memo| memo.key == key && !view.transcript.selection.dragging);

        // Text rows take clicks too: a click clears the selection, a double click selects a word, a triple click the
        // row, and a shift-click extends (cell regions drawn later sit on top of it).
        view.interact.add(
            Region::scrollable(area, Target::Transcript)
                .accepts(Accepts::SCROLL | Accepts::DRAG | Accepts::CLICK | Accepts::DOUBLE),
        );
        if !ctx.focused && view.transcript.focused_last {
            focus_lost(view);
        }
        view.transcript.focused_last = ctx.focused;

        // ---- Phase A: requests, search, scroll resolution -------------------------------------------------
        let mut wakes: Vec<Duration> = Vec::new();
        let (pos, known, gaps, kept) = {
            let st = &mut view.transcript;
            st.viewport = body;
            if store.transcript.search_seq != st.search.seen_seq {
                st.search.seen_seq = store.transcript.search_seq;
                st.search.open();
            }
            st.cache.begin_frame(st.selection.dragging);

            // Held-back wheel lines and drag auto-scroll move the view a frame at a time.
            if st.wheel.has_pending() {
                let ms = st.millis(now);
                let (direction, lines) = st.wheel.take_pending(ms);
                st.scroll.scroll(i64::from(direction) * lines);
                if st.wheel.has_pending() {
                    wakes.push(scroll::WHEEL_FRAME);
                }
            }
            if st.selection.dragging && st.auto_scroll.is_active() {
                let lines = st.auto_scroll.tick(now);
                st.scroll.scroll(lines);
                wakes.push(scroll::AUTO_SCROLL_INTERVAL);
            }

            let (mut known, gaps, kept) = match memo {
                Some(memo) => (memo.known, memo.gaps, Some(memo.estimate)),
                None => {
                    st.rebuilds += 1;
                    let known = cells
                        .iter()
                        .map(|cell| st.cache.cached_height(cell, ctx, width))
                        .collect();
                    (known, super::cells::gaps(&cells), None)
                }
            };

            if st.search.open && st.search.anchor_pending {
                st.search.anchor = Some(st.last_top);
                st.search.anchor_pending = false;
            }
            let settled = search::Settled {
                generation: st.search.generation(),
                stamp: store.transcript.stamp(),
                layout: (
                    width,
                    store.transcript.layout_epoch,
                    store.transcript.expand_all,
                    store.transcript.thinking_hidden,
                ),
            };
            if st.search.is_searching() && !st.search.is_settled(&settled) {
                let ids: Vec<&CellId> = cells.iter().map(|cell| &cell.id).collect();
                let mut fresh = 0usize;
                let mut cell_budget = search::CELLS_PER_FRAME;
                let mut byte_budget = i64::try_from(search::BYTES_PER_FRAME).unwrap_or(i64::MAX);
                for cell in &cells {
                    st.search.walked += 1;
                    let fingerprint = (
                        cell.rev,
                        width,
                        store.transcript.layout_epoch,
                        store.transcript.expand_all,
                        store.transcript.thinking_hidden,
                    );
                    if st.search.is_fresh(&cell.id, fingerprint) {
                        fresh += 1;
                        continue;
                    }
                    if cell_budget == 0 || byte_budget <= 0 {
                        continue;
                    }
                    st.cache.get(cell, ctx, width);
                    let Some(rows) = st.cache.text_rows(&cell.id) else {
                        continue;
                    };
                    let used = st.search.process(&cell.id, fingerprint, &rows);
                    cell_budget -= 1;
                    byte_budget -= i64::try_from(used.max(1)).unwrap_or(1);
                    fresh += 1;
                }
                if fresh >= count {
                    if st.search.finalize(&ids) {
                        st.reveal_search(body, viewport);
                    }
                    st.search.settled = Some(settled);
                } else {
                    st.search.set_progress(fresh, count);
                    wakes.push(Duration::ZERO);
                }
            }

            let estimate = matches!(st.scroll.jump, Some(Jump::Fraction(_))).then(|| {
                let average = average_height(&known);
                let heights: Vec<usize> = cells
                    .iter()
                    .zip(&known)
                    .map(|(cell, known)| {
                        known
                            .or_else(|| st.cache.estimate(&cell.id))
                            .unwrap_or(average)
                    })
                    .collect();
                Estimate::new(&heights, &gaps, usize::try_from(header).unwrap_or(0))
            });

            let cache = &mut st.cache;
            let mut measure = |idx: usize| -> (usize, bool) {
                let height = match known[idx] {
                    Some(height) => height,
                    None => {
                        let height = cache.height(cells[idx], ctx, width);
                        known[idx] = Some(height);
                        height
                    }
                };
                (height, gaps[idx])
            };
            let (pos, _bottom) = resolve_scroll(
                &mut st.scroll,
                &cells,
                header,
                viewport,
                estimate.as_ref(),
                &mut measure,
            );
            (pos, known, gaps, kept)
        };
        for wake in wakes {
            view.request_frame_in(wake);
        }
        let mut known = known;
        // With no cells nothing scrolls: the header (the banner) shows whole from the top.
        let pos = if count == 0 { scroll::top(header) } else { pos };

        // ---- Phase B: draw the cells in view --------------------------------------------------------------
        view.transcript.window.clear();
        view.transcript.visible_ids.clear();
        let body_top = i64::from(body.y);
        let body_bottom = i64::from(body.bottom());
        let mut screen_y = body_top;
        let mut banner_drawn = false;
        if pos.off < 0 {
            let rows = -pos.off;
            // The header's last `rows` rows show: the banner's tail, then the history row.
            let skipped = header - rows;
            if banner_rows > skipped {
                let skip = u16::try_from(skipped.max(0)).unwrap_or(0);
                let shown = u16::try_from(banner_rows - i64::from(skip)).unwrap_or(0);
                let banner_area = Rect {
                    height: shown.min(body.height),
                    ..body
                };
                super::banner::Banner::draw(ctx, banner_area, skip, buf, view);
                banner_drawn = true;
            }
            if history_row {
                let key = store.keymap.shortcut_text(cmd::LOAD_EARLIER);
                let key = if key == "unbound" {
                    String::new()
                } else {
                    format!(" or {key}")
                };
                let text = truncate(
                    &format!(" ↑ Earlier entries not shown · scroll up{key} to load earlier"),
                    usize::from(width),
                )
                .into_owned();
                let row = body_top + (header - 1 - skipped);
                if row < body_bottom {
                    buf.set_line(
                        body.x,
                        u16::try_from(row).unwrap_or(body.y),
                        &Line::from(Span::styled(text, ctx.theme.style(Token::Dim))),
                        width,
                    );
                }
            }
            screen_y += rows;
        }
        if banner_rows > 0 && !banner_drawn {
            super::banner::Banner::off_screen(ctx, view);
        }
        let mut changed = false;
        let mut idx = pos.idx;
        let mut row_off = pos.off.max(0);
        while idx < count && screen_y < body_bottom {
            let cell = cells[idx];
            let layout = view.transcript.cache.get(cell, ctx, width);
            let height = layout.height();
            let y0 = screen_y - row_off;
            view.transcript.window.push(WindowCell {
                id: cell.id.clone(),
                idx,
                y0,
                height,
            });
            view.transcript.visible_ids.push(cell.id.clone());
            if known[idx] != Some(height) {
                known[idx] = Some(height);
                changed = true;
            }
            draw_cell(ctx, view, &layout, y0, body, buf);
            screen_y = y0
                + i64::try_from(height).unwrap_or(0)
                + i64::from(idx + 1 < count && height > 0 && gaps[idx]);
            idx += 1;
            row_off = 0;
        }

        // ---- Metrics, background measuring ----------------------------------------------------------------
        // A frame that kept every height and measured nothing new has nothing to rebuild.
        let kept = kept.filter(|_| !changed);
        let unknown: Vec<usize> = if kept.is_some() {
            Vec::new()
        } else {
            known
                .iter()
                .enumerate()
                .filter(|(_, height)| height.is_none())
                .map(|(idx, _)| idx)
                .collect()
        };
        if !unknown.is_empty() {
            let mut order = unknown;
            order.sort_by_key(|index| index.abs_diff(pos.idx));
            let budget = view.transcript.measure_budget;
            let deadline = (frame_start + budget.frame).max(Instant::now() + budget.floor);
            for (done, index) in order.iter().enumerate() {
                if done > 0 && Instant::now() >= deadline {
                    break;
                }
                let height = view.transcript.cache.height(cells[*index], ctx, width);
                known[*index] = Some(height);
            }
            if known.iter().any(Option::is_none) {
                view.request_frame_in(Duration::ZERO);
            }
        }
        // Rows counted against estimates are not new output when the estimates get measured.
        let all_known = kept.is_some() || known.iter().all(Option::is_some);
        let basis = all_known.then_some((
            width,
            store.transcript.layout_epoch,
            store.transcript.expand_all,
            store.transcript.thinking_hidden,
        ));
        let estimate = match kept {
            Some(estimate) => estimate,
            None => {
                view.transcript.rebuilds += 1;
                let average = average_height(&known);
                let heights: Vec<usize> = cells
                    .iter()
                    .zip(&known)
                    .map(|(cell, known)| {
                        known
                            .or_else(|| view.transcript.cache.estimate(&cell.id))
                            .unwrap_or(average)
                    })
                    .collect();
                Estimate::new(&heights, &gaps, usize::try_from(header).unwrap_or(0))
            }
        };
        let total = estimate.total();
        let top_row = estimate
            .row_of(pos)
            .min(total.saturating_sub(usize::from(body.height)));
        let following = view.transcript.scroll.follow;
        // Estimates are worth keeping only when every height is measured (an estimate gets refined next frame).
        view.transcript.memo = all_known.then_some(FrameMemo {
            key,
            known,
            gaps,
            estimate,
        });
        {
            let st = &mut view.transcript;
            st.top_row = top_row;
            st.total_rows = total;
            st.max_scroll = total.saturating_sub(usize::from(body.height));
            st.at_top = pos == scroll::top(header);
            st.last_top = (pos.idx, usize::try_from(pos.off.max(0)).unwrap_or(0));
            st.arrivals
                .track(following, top_row, total, usize::from(body.height), basis);
            // A drag held past an end that cannot move further stops ticking until the pointer moves again.
            let direction = st.auto_scroll.direction();
            if (direction < 0 && st.at_top) || (direction > 0 && following) {
                st.auto_scroll.stop();
            }
        }
        if view.transcript.selection.dragging {
            follow_drag(view);
        }

        // ---- Phase C: overlays ----------------------------------------------------------------------------
        paint_selection(ctx, body, buf, view);
        paint_search_matches(ctx, body, buf, view);
        let scrollbar_column = paint_scrollbar(ctx, area, buf, view, total, top_row);
        paint_pill(
            ctx,
            body,
            buf,
            view,
            total,
            top_row,
            following,
            scrollbar_column,
        );
        paint_flashes(ctx, area, buf, view);
        paint_search_box(ctx, area, buf, view);

        // Cache bounds: layouts of cells far from the view go first; a selection's cells stay.
        let range = view
            .transcript
            .selection
            .range(|id| store.transcript.index_of(id));
        view.transcript.cache.trim(
            count,
            |id| {
                range.is_some_and(|range| {
                    store
                        .transcript
                        .index_of(id)
                        .is_some_and(|index| index >= range.start.0 && index <= range.end.0)
                })
            },
            |id| store.transcript.index_of(id).is_some(),
        );
    }

    fn next_frame_in(&self, ctx: &Ctx<'_>, view: &ViewState) -> Option<Duration> {
        view.transcript
            .visible_ids
            .iter()
            .filter_map(|id| ctx.store.transcript.get(id))
            .filter_map(|cell| cells::animation(cell, ctx).map(|(_, next)| next))
            .min()
    }
}

fn average_height(known: &[Option<usize>]) -> usize {
    let (sum, seen) = known
        .iter()
        .flatten()
        .fold((0usize, 0usize), |(sum, seen), height| {
            (sum + height, seen + 1)
        });
    sum.checked_div(seen).map_or(3, |average| average.max(1))
}

impl TranscriptState {
    /// Scrolls so the selected match is in view, clear of the box, when it is not already.
    fn reveal_search(&mut self, body: Rect, viewport: i64) {
        let Some((found, matched)) = self.search.selected_match() else {
            return;
        };
        let (Some(first), Some(last)) = (matched.segs.first(), matched.segs.last()) else {
            return;
        };
        let covered_end = i64::from(search::box_rect(body).bottom() - body.y);
        let top = i64::from(body.y);
        let bottom = i64::from(body.bottom());
        let mut visible = false;
        if let Some(window) = self.window.iter().find(|window| window.id == found.id) {
            let first_y = window.y0 + i64::try_from(first.row).unwrap_or(0);
            let last_y = window.y0 + i64::try_from(last.row).unwrap_or(0);
            visible = first_y >= top + covered_end && last_y < bottom;
        }
        if !visible {
            let lead = (viewport / 3).max(covered_end);
            self.scroll.jump_to(Jump::Cell {
                id: found.id.clone(),
                row: first.row,
                lead: usize::try_from(lead).unwrap_or(0),
            });
        }
    }
}

/// Reverse video over the selected columns of the rows in view.
fn paint_selection(ctx: &Ctx<'_>, body: Rect, buf: &mut Buffer, view: &mut ViewState) {
    let store = ctx.store;
    let st = &mut view.transcript;
    let Some(range) = st.selection.range(|id| store.transcript.index_of(id)) else {
        return;
    };
    let top = i64::from(body.y);
    let bottom = i64::from(body.bottom());
    let windows = st.window.clone();
    for window in &windows {
        let Some(store_idx) = store.transcript.index_of(&window.id) else {
            continue;
        };
        if store_idx < range.start.0 || store_idx > range.end.0 {
            continue;
        }
        let Some(rows) = st.rows_of(&window.id) else {
            continue;
        };
        for (row, text) in rows.text.iter().enumerate() {
            let y = window.y0 + i64::try_from(row).unwrap_or(0);
            if y < top || y >= bottom {
                continue;
            }
            let Some((start, end)) = range.columns(store_idx, row, text) else {
                continue;
            };
            let x = body.x.saturating_add(start);
            let width = end
                .saturating_sub(start)
                .min(body.right().saturating_sub(x));
            if width == 0 {
                continue;
            }
            buf.set_style(
                Rect {
                    x,
                    y: u16::try_from(y).unwrap_or(0),
                    width,
                    height: 1,
                },
                Style::default().add_modifier(Modifier::REVERSED),
            );
        }
    }
}

/// Underlines the matches in view; the current one is bold and reversed.
fn paint_search_matches(ctx: &Ctx<'_>, body: Rect, buf: &mut Buffer, view: &mut ViewState) {
    let st = &view.transcript;
    if !st.search.open || !st.search.is_searching() {
        return;
    }
    let matched = Style::default()
        .fg(ctx.theme.fg(Token::SearchMatchText))
        .bg(ctx.theme.bg(Token::SearchMatchBg))
        .add_modifier(Modifier::UNDERLINED);
    let current_style = Modifier::BOLD | Modifier::REVERSED;
    // The band glows toward the accent in the middle of a match (`searchMatchText`); flat when it cannot blend.
    let gradient = ctx.theme.search_match_gradient();
    let current = st
        .search
        .selected_match()
        .map(|(found, _)| (found.id.clone(), found.inner));
    let top = i64::from(body.y);
    let bottom = i64::from(body.bottom());
    for window in &st.window {
        for (inner, found) in st.search.cell_matches(&window.id).iter().enumerate() {
            let is_current = current
                .as_ref()
                .is_some_and(|(id, index)| *id == window.id && *index == inner);
            for seg in &found.segs {
                let y = window.y0 + i64::try_from(seg.row).unwrap_or(0);
                if y < top || y >= bottom {
                    continue;
                }
                let x = body.x.saturating_add(seg.start);
                let width = seg
                    .end
                    .saturating_sub(seg.start)
                    .min(body.right().saturating_sub(x));
                if width == 0 {
                    continue;
                }
                let y = u16::try_from(y).unwrap_or(0);
                for offset in 0..width {
                    let style = gradient.map_or(matched, |gradient| {
                        gradient.style_at(usize::from(offset), usize::from(width), matched)
                    });
                    let style = if is_current {
                        style.add_modifier(current_style)
                    } else {
                        style
                    };
                    buf.set_style(
                        Rect {
                            x: x + offset,
                            y,
                            width: 1,
                            height: 1,
                        },
                        style,
                    );
                }
            }
        }
    }
}

/// The scrollbar in the last column of `body` (the whole transcript area): `│` track, `┃` thumb (`█` while hovered
/// or dragged); `auto` shows it for a second after the view moves, `always` keeps it, `hidden` never draws it.
/// Registers its region so hover reveals it and a press pages or drags. Returns its column when it is drawn.
fn paint_scrollbar(
    ctx: &Ctx<'_>,
    body: Rect,
    buf: &mut Buffer,
    view: &mut ViewState,
    total: usize,
    top: usize,
) -> Option<u16> {
    let column = body.right().saturating_sub(1);
    let mode = ctx
        .store
        .session
        .meta
        .settings
        .interaction
        .scrollbar
        .as_str();
    let geometry = if mode == "hidden" {
        None
    } else {
        scroll::scrollbar_geometry(column, body.y, body.height, total, top)
    };
    let st = &mut view.transcript;
    st.scrollbar = geometry;
    st.scrollbar_visible = false;
    if mode == "hidden" {
        return None;
    }
    if mode == "always" && geometry.is_none() {
        // Nothing to scroll: the column is still drawn, with a thumb as long as the track.
        paint_scrollbar_column(ctx, body, buf, view, column, "┃", |_| true);
        view.transcript.scrollbar_visible = true;
        return Some(column);
    }
    if st.scrollbar_poke {
        st.scrollbar_poke = false;
        st.scrollbar_until = Some(ctx.now + scroll::SCROLLBAR_HIDE);
    }
    let geometry = geometry?;
    let region_rect = Rect {
        x: column,
        y: body.y,
        width: 1,
        height: body.height,
    };
    let scrollbar_target = Target::Scrollbar {
        owner: ScrollOwner::Transcript,
    };
    let active = view.pointer.hovered.as_ref() == Some(&scrollbar_target)
        || view.transcript.scrollbar_grab.is_some();
    let st = &mut view.transcript;
    let remaining = st
        .scrollbar_until
        .map(|until| until.saturating_duration_since(ctx.now))
        .filter(|left| !left.is_zero());
    let visible = active || mode == "always" || remaining.is_some();
    if !active
        && mode != "always"
        && let Some(left) = remaining
    {
        view.request_frame_in(left);
    }
    view.interact.add(
        Region::new(region_rect, scrollbar_target)
            .accepts(Accepts::CLICK | Accepts::DRAG | Accepts::HOVER),
    );
    if !visible {
        return None;
    }
    view.transcript.scrollbar_visible = true;
    let glyph = if active { "█" } else { "┃" };
    paint_scrollbar_column(ctx, body, buf, view, column, glyph, |y| {
        geometry.on_thumb(y)
    });
    Some(column)
}

/// Draws the scrollbar column: `thumb` says which rows are on the thumb.
fn paint_scrollbar_column(
    ctx: &Ctx<'_>,
    body: Rect,
    buf: &mut Buffer,
    view: &ViewState,
    column: u16,
    glyph: &str,
    thumb_at: impl Fn(u16) -> bool,
) {
    let track = ctx.theme.style(Token::ScrollbarTrack);
    let thumb = ctx.theme.style(Token::ScrollbarThumb);
    for y in body.y..body.bottom() {
        // Image rows stay whole (`replaceScrollbarCell` leaves image lines alone).
        if is_image_row(&view.transcript, y) {
            continue;
        }
        // A wide character the column cuts is blanked (`cutScrollbarCell` pads it): a terminal would otherwise
        // draw it over the glyph, and the diff skips the cell it covers.
        if column > body.x
            && let Some(cell) = buf.cell_mut((column - 1, y))
            && str_width(cell.symbol()) > 1
        {
            cell.set_symbol(" ");
        }
        if let Some(cell) = buf.cell_mut((column, y)) {
            cell.reset();
            if thumb_at(y) {
                cell.set_symbol(glyph).set_style(thumb);
            } else {
                cell.set_symbol("│").set_style(track);
            }
        }
    }
}

/// The jump-to-latest label on the last row, centred, when the view left the end.
fn paint_pill(
    ctx: &Ctx<'_>,
    body: Rect,
    buf: &mut Buffer,
    view: &mut ViewState,
    total: usize,
    top: usize,
    following: bool,
    scrollbar_column: Option<u16>,
) {
    if following || body.height == 0 {
        return;
    }
    let row = body.bottom() - 1;
    if is_image_row(&view.transcript, row) {
        return;
    }
    let viewport = usize::from(body.height);
    let rows_below = total.saturating_sub(top + viewport);
    let percent = scroll::percent(top, total, viewport);
    // `keyText("tui.altScreen.bottom")`: every bound key as hints print them, nothing when unbound.
    let key = ctx.store.keymap.shortcut_text(cmd::BOTTOM);
    let key = (key != "unbound").then_some(key);
    let label = scroll::pill_label(
        rows_below,
        percent,
        view.transcript.arrivals.arrived > 0,
        key.as_deref(),
    );
    let label = truncate(&label, usize::from(body.width)).into_owned();
    let label_width = u16::try_from(str_width(&label)).unwrap_or(0);
    let column = body.x + (body.width.saturating_sub(label_width)) / 2;
    let right_edge = scrollbar_column.unwrap_or(body.right());
    let available = usize::from(right_edge.saturating_sub(column));
    let text = truncate(&label, available).into_owned();
    let text_width = u16::try_from(str_width(&text)).unwrap_or(0);
    if text_width == 0 {
        return;
    }
    blank_if_cut(buf, row, body.x, column, text_width, right_edge);
    let style = Style::default()
        .bg(ctx.theme.bg(Token::SelectedBg))
        .fg(ctx.theme.fg(Token::Text));
    buf.set_stringn(column, row, &text, usize::from(text_width), style);
    view.interact.add(Region::new(
        Rect {
            x: column,
            y: row,
            width: text_width,
            height: 1,
        },
        Target::JumpToBottom,
    ));
}

/// Flash notices right-aligned over the top rows, oldest first, in reverse video.
fn paint_flashes(ctx: &Ctx<'_>, body: Rect, buf: &mut Buffer, view: &mut ViewState) {
    let live: Vec<_> = ctx.store.transcript.live_flashes(ctx.now).collect();
    for (index, flash) in live.iter().enumerate() {
        let Ok(offset) = u16::try_from(index) else {
            break;
        };
        if offset >= body.height {
            break;
        }
        let y = body.y + offset;
        view.request_frame_in(flash.expires().saturating_duration_since(ctx.now));
        // `truncateToWidth(" message ", width, "")`.
        let text = crate::text::clip(&format!(" {} ", flash.text), usize::from(body.width));
        let text_width = u16::try_from(str_width(&text)).unwrap_or(0);
        if text_width == 0 {
            continue;
        }
        let column = body.right().saturating_sub(text_width);
        // An image row keeps its image beside the flash; a text row the flash would cut is blanked.
        if !is_image_row(&view.transcript, y) {
            blank_if_cut(buf, y, body.x, column, text_width, body.right());
        }
        buf.set_stringn(
            column,
            y,
            &text,
            usize::from(text_width),
            Style::default().add_modifier(Modifier::REVERSED),
        );
    }
}

/// The search box with its button regions.
fn paint_search_box(ctx: &Ctx<'_>, body: Rect, buf: &mut Buffer, view: &mut ViewState) {
    if !view.transcript.search.open || body.height == 0 {
        return;
    }
    let rect = search::box_rect(body);
    if rect.width == 0 || rect.height == 0 {
        return;
    }
    // The first bound key as hints print it; the box capitalizes each part (`Shift+Enter`, `Option+N` on macOS).
    let keymap = &ctx.store.keymap;
    let platform = KeyPlatform::from_host(ctx.store.session.meta.platform.as_deref());
    let key_text = |command: &str| {
        keymap
            .keys(command)
            .first()
            .map(|key| format_key_text(key, platform))
    };
    let previous = key_text(cmd::SEARCH_PREVIOUS);
    let next = key_text(cmd::SEARCH_NEXT);
    let st = &view.transcript;
    let result = st
        .search
        .result_text(usize::from(rect.width.saturating_sub(2)));
    let styles = BoxStyles {
        base: ctx.theme.style(Token::Text),
        dim: ctx.theme.style(Token::Dim),
        hovered: ctx
            .theme
            .style(Token::Text)
            .add_modifier(Modifier::UNDERLINED),
    };
    let render = search::render_box(
        rect.width,
        &st.search.query,
        st.search.cursor,
        &result,
        previous.as_deref(),
        next.as_deref(),
        // Hover underlines a button through its region's `HoverStyle`, after the draw.
        None,
        styles,
    );
    for (offset, line) in render.lines.iter().enumerate() {
        let Ok(offset) = u16::try_from(offset) else {
            break;
        };
        if offset >= rect.height {
            break;
        }
        buf.set_line(rect.x, rect.y + offset, line, rect.width);
    }
    view.interact.add(
        Region::new(
            rect,
            Target::Custom {
                owner: CUSTOM_OWNER,
                id: CUSTOM_SEARCH_BOX,
            },
        )
        .accepts(Accepts::CLICK | Accepts::DRAG),
    );
    if rect.height >= 3 {
        for (span, id) in [
            (render.buttons.previous, CUSTOM_SEARCH_PREVIOUS),
            (render.buttons.next, CUSTOM_SEARCH_NEXT),
        ] {
            if let Some((start, end)) = span {
                view.interact.add(
                    Region::new(
                        Rect {
                            x: rect.x + start,
                            y: rect.y + 2,
                            width: end.saturating_sub(start),
                            height: 1,
                        },
                        Target::Custom {
                            owner: CUSTOM_OWNER,
                            id,
                        },
                    )
                    .hover(HoverStyle::Underline),
                );
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Input
// ---------------------------------------------------------------------------------------------------------------

/// Transcript keys: search typing and navigation while the box is open, else scrolling, jumps, search and copy.
pub fn handle_key(view: &mut ViewState, key: &KeyEvent, store: &Store) -> KeyOutcome {
    let command = store.keymap.command(KeyContext::Transcript, key);
    let st = &mut view.transcript;
    if st.search.open {
        match command {
            Some(cmd::SEARCH_CLOSE | cmd::SEARCH) => {
                st.search.close();
                return KeyOutcome::consumed();
            }
            Some(cmd::SEARCH_NEXT) => {
                st.search.navigate(1);
                return KeyOutcome::consumed();
            }
            Some(cmd::SEARCH_PREVIOUS) => {
                st.search.navigate(-1);
                return KeyOutcome::consumed();
            }
            _ => {}
        }
        // Viewport keys act before the query input (`handleViewportKeys` runs before the focused input):
        // ctrl+home still jumps to the top while the box is open.
        if !command.is_some_and(is_viewport_command) && st.search.edit(key) {
            return KeyOutcome::consumed();
        }
    }
    // Escape drops a visible selection before it reaches the app; not while the button is still down.
    if key.code == KeyCode::Esc
        && key.modifiers.is_empty()
        && !st.selection.dragging
        && !st.selection.is_empty()
    {
        st.selection.clear();
        return KeyOutcome::consumed();
    }
    let Some(command) = command else {
        return KeyOutcome::Pass;
    };
    let page = st.page(store);
    let half = page_half(st);
    let actions = match command {
        cmd::PAGE_UP => st.scroll_request(-page, store),
        cmd::PAGE_DOWN => st.scroll_request(page, store),
        cmd::HALF_PAGE_UP => st.scroll_request(-half, store),
        cmd::HALF_PAGE_DOWN => st.scroll_request(half, store),
        cmd::LINE_UP => st.scroll_request(-1, store),
        cmd::LINE_DOWN => st.scroll_request(1, store),
        cmd::TOP => {
            st.scroll.jump_to_top();
            st.scrollbar_poke = true;
            st.earlier(store)
        }
        cmd::BOTTOM => {
            st.scroll_to_bottom();
            Vec::new()
        }
        cmd::PREVIOUS_PROMPT => {
            st.scroll.jump_to(Jump::PreviousPrompt);
            st.scrollbar_poke = true;
            Vec::new()
        }
        cmd::NEXT_PROMPT => {
            st.scroll.jump_to(Jump::NextPrompt);
            st.scrollbar_poke = true;
            Vec::new()
        }
        cmd::SEARCH => {
            st.search.open();
            Vec::new()
        }
        // With copy-on-select the selection is already copied; Ctrl+C then keeps its interrupt meaning.
        cmd::COPY if !st.selection.is_empty() && !store.session.meta.settings.copy_on_select => {
            st.copy_action(store)
        }
        cmd::LOAD_EARLIER if store.transcript.has_more_before => earlier_request(store),
        // `loadEarlierFromKey` with nothing before the first cell.
        cmd::LOAD_EARLIER => vec![Action::Transcript(TranscriptAction::Flash {
            text: "No earlier messages to load".to_string(),
            ttl_ms: 1_000,
        })],
        _ => return KeyOutcome::Pass,
    };
    KeyOutcome::Consumed(actions)
}

/// Commands that move the viewport: they win over the search box's input keys.
fn is_viewport_command(command: &str) -> bool {
    matches!(
        command,
        cmd::PAGE_UP
            | cmd::PAGE_DOWN
            | cmd::HALF_PAGE_UP
            | cmd::HALF_PAGE_DOWN
            | cmd::LINE_UP
            | cmd::LINE_DOWN
            | cmd::PREVIOUS_PROMPT
            | cmd::NEXT_PROMPT
            | cmd::TOP
            | cmd::BOTTOM
            | cmd::LOAD_EARLIER
    )
}

fn page_half(state: &TranscriptState) -> i64 {
    (i64::from(state.viewport.height) / 2).max(1)
}

/// A bracketed paste while the search box is open goes into its query.
pub fn handle_paste(view: &mut ViewState, text: &str) -> Vec<Action> {
    let first_line = text.lines().next().unwrap_or("");
    view.transcript.search.insert(first_line);
    Vec::new()
}

/// Targets whose rows are transcript text (a drag over them selects).
fn is_transcript_target(target: &Target) -> bool {
    matches!(
        target,
        Target::Transcript
            | Target::ToggleCell(_)
            | Target::ThinkingToggle(..)
            | Target::Link { .. }
            | Target::Path { .. }
    )
}

/// Pointer events the transcript owns: wheel, jump pill, scrollbar, search box, selection. `None` leaves the event
/// to the other routes (a click on a card's toggle, a link).
pub fn handle_pointer(
    view: &mut ViewState,
    event: &PointerEvent,
    store: &Store,
) -> Option<Vec<Action>> {
    if let Some(on_text) = hidden_scrollbar_as_text(&view.transcript, event) {
        return handle_pointer(view, &on_text, store);
    }
    // Alt multiplies the wheel by five, Shift extends a selection: the modifiers of the latest mouse event.
    let alt = view.pointer.modifiers.contains(KeyModifiers::ALT);
    let shift = view.pointer.modifiers.contains(KeyModifiers::SHIFT);
    match event {
        PointerEvent::Scroll {
            target: Some(Target::Transcript),
            dy,
            ..
        } => {
            let st = &mut view.transcript;
            if *dy == 0 {
                // Horizontal wheel does nothing in the transcript.
                return Some(Vec::new());
            }
            st.configure_wheel(store);
            let direction: i8 = if *dy < 0 { -1 } else { 1 };
            let ms = st.millis(store.now);
            let mut lines = st.wheel.next(direction, ms);
            if alt {
                lines *= scroll::ALT_WHEEL_MULTIPLIER;
            }
            Some(st.scroll_request(i64::from(direction) * lines, store))
        }
        PointerEvent::Click {
            target: Target::JumpToBottom,
            ..
        } => {
            view.transcript.scroll_to_bottom();
            Some(Vec::new())
        }
        PointerEvent::Click {
            target: Target::Scrollbar { .. },
            pos,
        } => {
            let st = &mut view.transcript;
            if let Some(geometry) = st.scrollbar
                && !geometry.on_thumb(pos.y)
            {
                let direction = if pos.y < geometry.thumb_top { -1 } else { 1 };
                return Some(
                    st.scroll_request(direction * i64::from(geometry.track_height), store),
                );
            }
            Some(Vec::new())
        }
        PointerEvent::DragStart {
            target: Target::Scrollbar { .. },
            origin,
            pos,
        } => {
            let st = &mut view.transcript;
            let Some(geometry) = st.scrollbar else {
                return Some(Vec::new());
            };
            if geometry.on_thumb(origin.y) {
                let grab = origin.y - geometry.thumb_top;
                st.scrollbar_grab = Some(grab);
                st.scroll
                    .jump_to(Jump::Fraction(geometry.fraction_at(pos.y, grab)));
                st.scrollbar_poke = true;
                st.selection.clear();
            }
            Some(Vec::new())
        }
        PointerEvent::DragMove {
            target: Target::Scrollbar { .. },
            pos,
            ..
        } => {
            let st = &mut view.transcript;
            if let (Some(grab), Some(geometry)) = (st.scrollbar_grab, st.scrollbar) {
                st.scroll
                    .jump_to(Jump::Fraction(geometry.fraction_at(pos.y, grab)));
                st.scrollbar_poke = true;
            }
            Some(Vec::new())
        }
        PointerEvent::DragEnd {
            target: Target::Scrollbar { .. },
            ..
        } => {
            view.transcript.scrollbar_grab = None;
            Some(Vec::new())
        }
        PointerEvent::Click {
            target: Target::Custom { owner, id },
            ..
        } if *owner == CUSTOM_OWNER => {
            let search = &mut view.transcript.search;
            match *id {
                CUSTOM_SEARCH_PREVIOUS => search.navigate(-1),
                CUSTOM_SEARCH_NEXT => search.navigate(1),
                _ => {}
            }
            Some(Vec::new())
        }
        PointerEvent::Click {
            target: Target::Transcript,
            pos,
        } if shift && view.transcript.selection.anchor.is_some() => {
            let st = &mut view.transcript;
            if let Some(head) = st.point_at(*pos, true) {
                st.selection.dragging = true;
                st.selection.extend(head);
                st.selection.finish();
            }
            Some(st.copy_on_select(store))
        }
        PointerEvent::Click { target, .. } if is_transcript_target(target) => {
            // A click on text clears the selection; a toggle or link still acts (the other routes).
            view.transcript.selection.clear();
            matches!(target, Target::Transcript).then(Vec::new)
        }
        PointerEvent::DoubleClick {
            target: Target::Transcript,
            pos,
        } => Some(select_unit(view, store, *pos, Granularity::Word)),
        PointerEvent::TripleClick {
            target: Target::Transcript,
            pos,
        } => Some(select_unit(view, store, *pos, Granularity::Line)),
        PointerEvent::DragStart {
            target,
            origin,
            pos,
        } if is_transcript_target(target) && view.transcript.contains(*origin) => {
            let st = &mut view.transcript;
            let start = st.point_at(*origin, false)?;
            st.selection.start(start);
            if let Some(head) = st.point_at(*pos, true) {
                st.selection.extend(head);
            }
            st.drag_pos = Some(*pos);
            update_auto_scroll(st, *pos);
            Some(Vec::new())
        }
        PointerEvent::DragMove { target, pos, .. }
            if is_transcript_target(target) && view.transcript.selection.dragging =>
        {
            let st = &mut view.transcript;
            if let Some(head) = st.point_at(*pos, true) {
                st.selection.extend(head);
            }
            st.drag_pos = Some(*pos);
            update_auto_scroll(st, *pos);
            Some(Vec::new())
        }
        PointerEvent::DragEnd { target, pos, .. }
            if is_transcript_target(target) && view.transcript.selection.dragging =>
        {
            let st = &mut view.transcript;
            if let Some(head) = st.point_at(*pos, true) {
                st.selection.extend(head);
            }
            st.selection.finish();
            st.auto_scroll.stop();
            st.drag_pos = None;
            Some(st.copy_on_select(store))
        }
        _ => None,
    }
}

/// A press on the column of a hidden scrollbar is a press on the text under it (a hidden auto
/// scrollbar answers only to hover), and so is the rest of a selection drag that began there.
fn hidden_scrollbar_as_text(st: &TranscriptState, event: &PointerEvent) -> Option<PointerEvent> {
    let Some(Target::Scrollbar {
        owner: ScrollOwner::Transcript,
    }) = event.target()
    else {
        return None;
    };
    if st.scrollbar_grab.is_some() {
        return None;
    }
    let target = Target::Transcript;
    match *event {
        PointerEvent::Click { pos, .. } if !st.scrollbar_visible => {
            Some(PointerEvent::Click { target, pos })
        }
        PointerEvent::DoubleClick { pos, .. } if !st.scrollbar_visible => {
            Some(PointerEvent::DoubleClick { target, pos })
        }
        PointerEvent::TripleClick { pos, .. } if !st.scrollbar_visible => {
            Some(PointerEvent::TripleClick { target, pos })
        }
        PointerEvent::DragStart { origin, pos, .. } if !st.scrollbar_visible => {
            Some(PointerEvent::DragStart {
                target,
                origin,
                pos,
            })
        }
        PointerEvent::DragMove { origin, pos, .. } if st.selection.dragging => {
            Some(PointerEvent::DragMove {
                target,
                origin,
                pos,
            })
        }
        PointerEvent::DragEnd { origin, pos, .. } if st.selection.dragging => {
            Some(PointerEvent::DragEnd {
                target,
                origin,
                pos,
            })
        }
        _ => None,
    }
}

fn update_auto_scroll(st: &mut TranscriptState, pos: Position) {
    let top = st.viewport.y;
    let bottom = st.viewport.bottom().saturating_sub(1);
    st.auto_scroll.update(pos, top, bottom);
}

/// Double click selects the word under the pointer, triple click its row.
fn select_unit(
    view: &mut ViewState,
    store: &Store,
    pos: Position,
    unit: Granularity,
) -> Vec<Action> {
    let st = &mut view.transcript;
    let Some(point) = st.point_at(pos, false) else {
        return Vec::new();
    };
    let Some(rows) = st.rows_of(&point.cell) else {
        return Vec::new();
    };
    let Some(text) = rows.text.get(point.row) else {
        return Vec::new();
    };
    let range = match unit {
        Granularity::Word => selection::word_at(text, point.col),
        Granularity::Line => {
            let width = u16::try_from(str_width(text)).unwrap_or(0);
            (width > 0).then_some((0, width))
        }
        Granularity::Char => None,
    };
    let Some((start, end)) = range else {
        return Vec::new();
    };
    st.selection
        .select_unit(&point.cell, point.row, start, end, unit);
    st.copy_on_select(store)
}

/// Extends an active selection to the last pointer position after the view scrolled under it.
pub fn follow_drag(view: &mut ViewState) {
    let st = &mut view.transcript;
    if !st.selection.dragging {
        return;
    }
    if let Some(pos) = st.drag_pos
        && let Some(head) = st.point_at(pos, true)
    {
        st.selection.extend(head);
    }
}

/// Terminal focus left: drops a drag in progress, held-back wheel lines and the drag auto-scroll. The
/// input router calls it on `FocusLost`.
pub fn focus_lost(view: &mut ViewState) {
    let st = &mut view.transcript;
    st.wheel.clear_pending();
    st.auto_scroll.stop();
    st.scrollbar_grab = None;
    st.drag_pos = None;
    if st.selection.dragging {
        st.selection.clear();
    }
}

/// Drag on the transcript: selection (kept for the route in `layers.rs`; `handle_pointer` takes these first).
pub fn handle_drag(view: &mut ViewState, event: &PointerEvent, store: &Store) -> Vec<Action> {
    handle_pointer(view, event, store).unwrap_or_default()
}

#[cfg(test)]
mod tests;
