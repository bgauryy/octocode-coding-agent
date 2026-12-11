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

mod draw;
mod input;
mod paint;
pub(super) use draw::draw_cell_plain;
use draw::*;
pub use input::*;
use paint::*;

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
    /// Layout parameters when the current selection was valid; when width/expand/thinking/epoch change, the stale
    /// selection is cleared rather than highlighting misaligned rows.
    selection_layout: Option<(u16, u64, bool, bool)>,
    /// How many times the per-cell height vectors were rebuilt over every cell (a still frame rebuilds none).
    pub rebuilds: u64,
}

/// What the visible list, the gaps and the cells' heights depend on besides content: the transcript's shape
/// (`structure`, which a streamed delta leaves alone), which cells regular mode committed, the width, the layout epoch
/// (a theme or setting change) and the expand and thinking toggles.
#[derive(Debug, Clone, PartialEq, Eq)]
struct LayoutKey {
    structure: (u64, usize),
    committed: Option<usize>,
    width: u16,
    epoch: u64,
    expand_all: bool,
    thinking_hidden: bool,
}

/// `LayoutKey` and the rows above the first cell (the banner and the history row).
#[derive(Debug, Clone, PartialEq, Eq)]
struct MemoKey {
    layout: LayoutKey,
    header: i64,
}

/// The visible cells (indices into the transcript's cells), their measured heights, the blank rows between them and the
/// row prefix, ready to reuse by the next frame. `seq` is the transcript's content sequence they are current to:
/// later content changes patch single cells.
#[derive(Debug)]
struct FrameMemo {
    key: MemoKey,
    order: Vec<usize>,
    seq: u64,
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
            selection_layout: None,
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

    /// The text of the selection, from the retained layouts (laying out uncached/off-screen cells on demand at the
    /// viewport width so large selections keep tool cards, notices, rich blocks and wrapped row alignment).
    pub(crate) fn selection_text(&self, store: &Store) -> Option<String> {
        let transcript = &store.transcript;
        let range = self.selection.range(|id| transcript.index_of(id))?;
        let width = self.viewport.width.max(1);
        let fallback_theme = crate::theme::Theme::default();
        let fallback_ctx = Ctx {
            store,
            theme: &fallback_theme,
            now: store.now,
            wall_ms: 0.0,
            focused: true,
            reduced_motion: true,
            screen_reader: false,
        };
        let mut streams = cells::assistant::StreamCaches::default();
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
                None if self.viewport.width > 0 => {
                    let layout = cells::layout(cell, &fallback_ctx, width, &mut streams);
                    cells::text_rows(&layout)
                }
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
        ..RowText::default()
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

#[cfg(test)]
mod tests;
