//! Scroll position: sticky bottom (`follow`), an anchor `(cell id, row offset)` that survives rewrap, collapsed cells
//! above the viewport and prepended history, deferred requests (wheel, page, jump) resolved at draw time where the
//! layouts are known, the wheel accelerator, drag auto-scroll, scrollbar geometry and the jump-to-bottom label.
//!
//! Everything here is pure: the draw feeds in cell heights (measured lazily, so a walk
//! costs the cells it crosses, never the transcript) and gets positions back.

use std::time::{Duration, Instant};

use ratatui::layout::Position;

use crate::store::CellId;
use crate::store::transcript::SortKey;

/// Rows a page scroll keeps from the previous page (`PAGE_SCROLL_OVERLAP`).
pub const PAGE_OVERLAP: i64 = 4;
/// The wheel multiplier with Alt held (`ALT_WHEEL_SCROLL_MULTIPLIER`).
pub const ALT_WHEEL_MULTIPLIER: i64 = 5;
/// Auto scrollbar visibility after the last scroll.
pub const SCROLLBAR_HIDE: Duration = Duration::from_millis(1000);

/// The top row of the viewport, as a cell and a row offset into it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Anchor {
    pub id: CellId,
    /// The cell's sort key, to find it again by binary search.
    pub key: SortKey,
    pub offset: i64,
}

/// Where a deferred scroll goes.
#[derive(Debug, Clone, PartialEq)]
pub enum Jump {
    Top,
    Bottom,
    /// A fraction of the scrollable range (scrollbar drag).
    Fraction(f64),
    /// Row `row` of a cell, then `lead` rows up (search reveal).
    Cell {
        id: CellId,
        row: usize,
        lead: usize,
    },
    PreviousPrompt,
    NextPrompt,
}

/// The scroll state. Requests are recorded by key and pointer handlers and applied by the next draw.
#[derive(Debug, Clone, PartialEq)]
pub struct ScrollState {
    /// Stick to the newest row.
    pub follow: bool,
    /// The top row while not following.
    pub anchor: Option<Anchor>,
    /// Rows to move, down positive.
    pub pending: i64,
    pub jump: Option<Jump>,
}

impl Default for ScrollState {
    fn default() -> Self {
        Self {
            follow: true,
            anchor: None,
            pending: 0,
            jump: None,
        }
    }
}

impl ScrollState {
    /// Scrolls by `rows` (negative = up, toward older content).
    pub fn scroll(&mut self, rows: i64) {
        self.pending = self.pending.saturating_add(rows);
    }

    pub fn jump_to_bottom(&mut self) {
        self.pending = 0;
        self.jump = Some(Jump::Bottom);
    }

    pub fn jump_to_top(&mut self) {
        self.pending = 0;
        self.jump = Some(Jump::Top);
    }

    pub fn jump_to(&mut self, jump: Jump) {
        self.pending = 0;
        self.jump = Some(jump);
    }

    /// Whether a request is waiting for the next draw.
    #[cfg(test)]
    pub fn has_request(&self) -> bool {
        self.pending != 0 || self.jump.is_some()
    }
}

/// A position in the content: row `off` of cell `idx`. `off` is negative only above cell 0 (the history header).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub struct Pos {
    pub idx: usize,
    pub off: i64,
}

/// Reads the height of cell `idx`, measuring it when it is not known yet, and whether a blank row follows it when
/// rows follow (`cells::gap_after`).
pub type Heights<'a> = &'a mut dyn FnMut(usize) -> (usize, bool);

/// Rows cell `idx` takes with the blank row after it (the last cell has none, nor does a cell that draws no rows: a
/// reply that is only a tool call would leave a second blank row above the tool's card).
fn span(count: usize, idx: usize, heights: Heights<'_>) -> i64 {
    let (height, gap) = heights(idx);
    let height = i64::try_from(height).unwrap_or(i64::MAX / 4);
    if gap && idx + 1 < count && height > 0 {
        height + 1
    } else {
        height
    }
}

/// The topmost position: above cell 0, with the history header rows.
pub fn top(header: i64) -> Pos {
    Pos {
        idx: 0,
        off: -header,
    }
}

/// The position just past the last row.
pub fn end(count: usize, heights: Heights<'_>) -> Pos {
    if count == 0 {
        return Pos { idx: 0, off: 0 };
    }
    Pos {
        idx: count - 1,
        off: span(count, count - 1, heights),
    }
}

/// Keeps `pos` inside its cell: the row offset past a cell that shrank lands on its last row.
pub fn normalize(pos: Pos, count: usize, header: i64, heights: Heights<'_>) -> Pos {
    if count == 0 {
        return Pos { idx: 0, off: 0 };
    }
    let idx = pos.idx.min(count - 1);
    let lower = if idx == 0 { -header } else { 0 };
    let upper = (span(count, idx, heights) - 1).max(lower);
    Pos {
        idx,
        off: pos.off.clamp(lower, upper),
    }
}

/// Moves `pos` by `delta` rows (down positive), measuring the cells it crosses; stops at the top and at the end.
pub fn walk(mut pos: Pos, delta: i64, count: usize, header: i64, heights: Heights<'_>) -> Pos {
    if count == 0 {
        return Pos { idx: 0, off: 0 };
    }
    let mut remaining = delta;
    while remaining < 0 {
        let lower = if pos.idx == 0 { -header } else { 0 };
        if pos.off + remaining >= lower {
            pos.off += remaining;
            break;
        }
        remaining += pos.off - lower;
        pos.off = lower;
        if pos.idx == 0 {
            break;
        }
        pos.idx -= 1;
        pos.off = span(count, pos.idx, heights);
    }
    while remaining > 0 {
        let size = span(count, pos.idx, heights);
        if pos.off + remaining < size {
            pos.off += remaining;
            break;
        }
        remaining -= size - pos.off;
        if pos.idx + 1 >= count {
            pos.off = size;
            break;
        }
        pos.idx += 1;
        pos.off = 0;
    }
    pos
}

/// The top position when scrolled to the end: the last `viewport` rows are in view.
pub fn bottom(count: usize, header: i64, viewport: i64, heights: Heights<'_>) -> Pos {
    let last = end(count, heights);
    walk(last, -viewport.max(1), count, header, heights)
}

mod estimate;
pub use estimate::Estimate;
mod scrollbar;
pub use scrollbar::{Arrivals, ScrollbarGeometry, percent, pill_label, scrollbar_geometry};
mod wheel;
pub use wheel::{WHEEL_FRAME, WheelAccelerator, WheelLines};
mod auto_scroll;
pub use auto_scroll::{AUTO_SCROLL_INTERVAL, AutoScroll};

#[cfg(test)]
mod tests;
