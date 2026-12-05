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
    /// The scrollbar showed in the last draw; a press on its hidden column is a press on the text (the Node UI
    /// only reveals a hidden auto scrollbar on hover).
    scrollbar_visible: bool,
    /// The terminal had focus at the last draw: losing it drops the gestures in flight.
    focused_last: bool,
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
        }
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
        let gaps = super::cells::gaps(&cells);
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
        let (pos, known) = {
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

            let mut known: Vec<Option<usize>> = cells
                .iter()
                .map(|cell| st.cache.cached_height(cell, ctx, width))
                .collect();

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
            (pos, known)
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
            known[idx] = Some(height);
            draw_cell(ctx, view, &layout, y0, body, buf);
            screen_y = y0
                + i64::try_from(height).unwrap_or(0)
                + i64::from(idx + 1 < count && height > 0 && gaps[idx]);
            idx += 1;
            row_off = 0;
        }

        // ---- Metrics, background measuring ----------------------------------------------------------------
        let unknown: Vec<usize> = known
            .iter()
            .enumerate()
            .filter(|(_, height)| height.is_none())
            .map(|(idx, _)| idx)
            .collect();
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
        let basis = known.iter().all(Option::is_some).then_some((
            width,
            store.transcript.layout_epoch,
            store.transcript.expand_all,
            store.transcript.thinking_hidden,
        ));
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
        let estimate = Estimate::new(&heights, &gaps, usize::try_from(header).unwrap_or(0));
        let total = estimate.total();
        let top_row = estimate
            .row_of(pos)
            .min(total.saturating_sub(usize::from(body.height)));
        let following = view.transcript.scroll.follow;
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
        // Nothing to scroll: the Node UI still draws the column, with a thumb as long as the track.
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

/// A press on the column of a hidden scrollbar is a press on the text under it (the Node UI hit-tests a hidden auto
/// scrollbar only for hover), and so is the rest of a selection drag that began there.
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
mod tests {
    use super::*;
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
            rig.view.transcript.cache.len(),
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
        assert_eq!(rig.view.transcript.cache.len(), 5_000);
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
        let message: Result<crate::protocol::Message, _> =
            serde_json::from_value(serde_json::json!({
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

    fn backlog_line(rig: &mut Rig, id: &str, text: &str) {
        rig.activity(
            id,
            "custom",
            text,
            serde_json::json!({ "customType": "octocode-backlog-line" }),
        );
    }

    fn drawn(rows: &[String]) -> Vec<String> {
        let last = rows.iter().rposition(|row| !row.trim().is_empty());
        rows[..last.map_or(0, |last| last + 1)].to_vec()
    }

    #[test]
    fn system_activity_rows_stack_without_blank_rows() {
        let mut rig = Rig::new(0);
        backlog_line(&mut rig, "a1", "Backlog B1 done");
        rig.push("middle");
        backlog_line(&mut rig, "a2", "Backlog B2 done");
        let rows = drawn(&rig.rows(60, 12));
        assert_eq!(rows.len(), 3, "{rows:?}");
        assert!(rows.iter().all(|row| !row.trim().is_empty()), "{rows:?}");
        assert_eq!(rig.view.transcript.total_rows, 3);
    }

    #[test]
    fn identical_system_rows_collapse_with_a_count() {
        let mut rig = Rig::new(0);
        for index in 0..3 {
            backlog_line(&mut rig, &format!("r{index}"), "Backlog B1 claimed");
        }
        backlog_line(&mut rig, "other", "Backlog B2 done");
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
            serde_json::json!({ "customType": "octocode-backlog-line" }),
        );
        let rows = drawn(&rig.rows(60, 12));
        assert_eq!(rows.len(), 2, "{rows:?}");
        assert!(rows[1].contains("×2"), "{rows:?}");
    }

    #[test]
    fn a_collapsed_run_keeps_one_blank_row_before_the_next_message() {
        let mut rig = Rig::new(0);
        backlog_line(&mut rig, "r1", "Backlog B1 claimed");
        backlog_line(&mut rig, "r2", "Backlog B1 claimed");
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
        backlog_line(&mut rig, "a1", "Backlog B1 done");
        let rows = drawn(&rig.rows(60, 12));
        assert_eq!(rows.len(), 2, "{rows:?}");
    }

    /// The session of the 1.12.10 screenshot: a recall row, the ps warning, the compaction warning, three internal
    /// compaction notes, two backlog rows and a wake row drew 19 rows (each separated by a blank row).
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
        backlog_line(
            &mut rig,
            "b1",
            "Backlog B4 claimed · mouse modes were rewritten…",
        );
        backlog_line(&mut rig, "b2", "Backlog B5 claimed");
        rig.activity(
            "k1",
            "octocode-wake",
            "Session woke",
            serde_json::json!({ "events": [{ "kind": "timer", "label": "Timer fired" }] }),
        );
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
                ttl_ms: 1_000,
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
                ttl_ms: 4_000,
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
                    row.starts_with(['┌', '│', '└', ' '])
                        || row.trim().is_empty()
                        || row.contains('│'),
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
            rig.view.interact.by_target(&target).is_some(),
            "hover can reveal it"
        );
        rig.view.pointer.hovered = Some(target.clone());
        let buf = rig.draw_at(40, 10, now + Duration::from_millis(1_550));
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
        assert!(before - rig.view.transcript.top_row >= 9, "a page up");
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
                ttl_ms: 5_000,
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
}
