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

/// Estimated row positions: measured heights, an estimate for the rest. Drives the scrollbar and the jump label,
/// never the scroll itself.
#[derive(Debug, Clone, Default)]
pub struct Estimate {
    prefix: Vec<usize>,
    pub header: usize,
}

impl Estimate {
    /// `heights[i]` is the best known height of cell `i`; `gaps[i]` whether a blank row follows it.
    pub fn new(heights: &[usize], gaps: &[bool], header: usize) -> Self {
        let mut prefix = Vec::with_capacity(heights.len() + 1);
        let mut sum = 0usize;
        prefix.push(0);
        for (height, gap) in heights.iter().zip(gaps) {
            // A cell with no rows has no blank row after it (`span`).
            sum += if *height > 0 {
                height + usize::from(*gap)
            } else {
                0
            };
            prefix.push(sum);
        }
        Self { prefix, header }
    }

    fn count(&self) -> usize {
        self.prefix.len().saturating_sub(1)
    }

    /// The rows cell `idx` takes with its blank row, `0` for a cell with no rows (`new`).
    fn span(&self, idx: usize) -> usize {
        self.prefix[idx + 1] - self.prefix[idx]
    }

    /// Sets the height of cell `idx` (`gap`: a blank row follows it), moving only the prefix sums after it. Returns
    /// whether anything moved; an unknown `idx` changes nothing.
    pub fn patch(&mut self, idx: usize, height: usize, gap: bool) -> bool {
        if idx >= self.count() {
            return false;
        }
        let span = if height > 0 {
            height + usize::from(gap)
        } else {
            0
        };
        let old = self.span(idx);
        if span == old {
            return false;
        }
        for before in &mut self.prefix[idx + 1..] {
            *before = *before - old + span;
        }
        true
    }

    /// All rows: header, cells and the blanks between them.
    pub fn total(&self) -> usize {
        let cells = self.prefix.last().copied().unwrap_or(0);
        (self.header + cells).saturating_sub(usize::from(self.count() > 0))
    }

    /// The absolute row of `pos`.
    pub fn row_of(&self, pos: Pos) -> usize {
        let before = self
            .prefix
            .get(pos.idx.min(self.count()))
            .copied()
            .unwrap_or(0);
        let row = i64::try_from(self.header + before).unwrap_or(i64::MAX / 4) + pos.off;
        usize::try_from(row.max(0)).unwrap_or(0)
    }

    /// The position of absolute row `row`.
    pub fn pos_of(&self, row: usize) -> Pos {
        let count = self.count();
        if count == 0 || row < self.header {
            return Pos {
                idx: 0,
                off: -i64::try_from(self.header.saturating_sub(row)).unwrap_or(0),
            };
        }
        let x = row - self.header;
        let idx = self.prefix[..=count]
            .partition_point(|before| *before <= x)
            .saturating_sub(1)
            .min(count - 1);
        Pos {
            idx,
            off: i64::try_from(x - self.prefix[idx]).unwrap_or(0),
        }
    }
}

/// Scrollbar geometry of one frame.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ScrollbarGeometry {
    pub column: u16,
    pub track_top: u16,
    pub track_height: u16,
    pub thumb_top: u16,
    pub thumb_height: u16,
    pub max_scroll: usize,
}

/// The scrollbar of a viewport of `track_height` rows over `total` rows scrolled to `top`; `None` when everything
/// fits. Thumb height is proportional with a minimum of two rows (`layout/scrollbar.ts`).
pub fn scrollbar_geometry(
    column: u16,
    track_top: u16,
    track_height: u16,
    total: usize,
    top: usize,
) -> Option<ScrollbarGeometry> {
    let track = usize::from(track_height);
    if track == 0 || total <= track {
        return None;
    }
    let minimum = track.min(2);
    let proportional = (track * track + total / 2) / total;
    let thumb_height = minimum.max(track.min(proportional));
    let max_scroll = total - track;
    let max_thumb = track - thumb_height;
    let offset = (top.min(max_scroll) * max_thumb + max_scroll / 2)
        .checked_div(max_scroll)
        .unwrap_or(0);
    Some(ScrollbarGeometry {
        column,
        track_top,
        track_height,
        thumb_top: track_top + u16::try_from(offset).unwrap_or(0),
        thumb_height: u16::try_from(thumb_height).unwrap_or(track_height),
        max_scroll,
    })
}

impl ScrollbarGeometry {
    /// Whether row `y` is on the thumb.
    pub fn on_thumb(&self, y: u16) -> bool {
        y >= self.thumb_top && y < self.thumb_top + self.thumb_height
    }

    /// The scroll fraction (0 to 1) for a pointer at row `y` holding the thumb `grab` rows from its top.
    pub fn fraction_at(&self, y: u16, grab: u16) -> f64 {
        let max_thumb = self.track_height.saturating_sub(self.thumb_height);
        if max_thumb == 0 {
            return 0.0;
        }
        let wanted = i32::from(y) - i32::from(self.track_top) - i32::from(grab);
        let clamped = wanted.clamp(0, i32::from(max_thumb));
        f64::from(clamped) / f64::from(max_thumb)
    }
}

/// The percentage the jump label shows: how far down the content the top row is.
pub fn percent(top: usize, total: usize, viewport: usize) -> usize {
    let scrollable = total.saturating_sub(viewport).max(1);
    ((top as f64 / scrollable as f64) * 100.0)
        .round()
        .clamp(0.0, 100.0) as usize
}

/// The jump-to-latest label: `New output · ` only when rows arrived below, the bound key only when there is one.
pub fn pill_label(
    rows_below: usize,
    percent: usize,
    new_output: bool,
    key: Option<&str>,
) -> String {
    let arrived = if new_output { "New output · " } else { "" };
    let key = key
        .filter(|key| !key.is_empty())
        .map(|key| format!(" · {key}"))
        .unwrap_or_default();
    format!(" ↓ {arrived}{rows_below} rows below · {percent}% · Jump to latest message{key} ")
}

/// What a frame's row count was measured against: the layout inputs every height depends on (width, layout epoch,
/// expand-all, thinking hidden). `None` when some heights were estimates.
pub type ArrivalBasis = Option<(u16, u64, bool, bool)>;

/// Counts the rows that arrived below a reader who stayed put (the "New output" part of the label).
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Arrivals {
    last: Option<(usize, usize, ArrivalBasis)>,
    pub arrived: usize,
}

impl Arrivals {
    /// Called every frame: resets at the end, else counts growth while `top` held; never more than rows below.
    /// Growth counts only between two frames measured exactly against the same layout inputs: rows that change
    /// because the width changed or estimated heights got measured are not new output.
    pub fn track(
        &mut self,
        following: bool,
        top: usize,
        total: usize,
        viewport: usize,
        basis: ArrivalBasis,
    ) {
        if following {
            *self = Self::default();
            return;
        }
        if let Some((last_top, last_total, last_basis)) = self.last
            && last_top == top
            && basis.is_some()
            && last_basis == basis
        {
            self.arrived += total.saturating_sub(last_total);
        }
        let below = total.saturating_sub(top + viewport);
        self.arrived = self.arrived.min(below);
        self.last = Some((top, total, basis));
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Wheel
// ---------------------------------------------------------------------------------------------------------------

/// Lines per isolated wheel notch.
const NOTCH_LINES: f64 = 3.0;
const NOTCH_GAP_MS: f64 = 100.0;
const SAME_READ_MS: f64 = 1.0;
const FRAME_MS: f64 = 1000.0 / 60.0;
const MAX_FRAME_LINES: i64 = 24;
const MAX_PENDING_LINES: i64 = MAX_FRAME_LINES * 20;
/// Events closer than this are one physical notch: one line each.
pub const BURST_GAP_MS: f64 = 5.0;
const GESTURE_GAP_MS: f64 = 200.0;
const REFERENCE_GAP_MS: f64 = 100.0;
const MAX_AUTO_LINES: f64 = 12.0;
const FLICK_GAP_MS: f64 = 17.0;
const FLICK_RAMP_EVENTS: u32 = 3;
const FLICK_BASE_LINES: f64 = 1.5;
const FLICK_SUSTAIN_EVENTS: f64 = 60.0;
const MAX_FLICK_LINES: f64 = 8.0;

/// `fullscreenWheelScrollLines`: a fixed count or `auto`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WheelLines {
    Auto,
    Fixed(u32),
}

impl WheelLines {
    /// From the host setting (`"auto"` or a number).
    pub fn from_setting(value: &serde_json::Value) -> Self {
        match value.as_f64() {
            Some(lines) if lines.is_finite() => Self::Fixed(lines.max(1.0).floor() as u32),
            _ => Self::Auto,
        }
    }
}

/// Wheel events to line counts (`packages/tui/src/wheel-scroll.ts`): an isolated event moves three lines; faster
/// notches move more on terminals that do not accelerate; terminals that accelerate themselves get a flick
/// detector. The lines of one 60 Hz frame move at most 24 together, the rest waits for the next frame.
#[derive(Debug, Clone)]
pub struct WheelAccelerator {
    lines: WheelLines,
    /// `true` for per-notch terminals (the model name `accelerate` is the TypeScript flag's).
    accelerate: bool,
    last_time: f64,
    last_direction: i8,
    average_gap: Option<f64>,
    carry: f64,
    flick_run: u32,
    flick_gap: Option<f64>,
    read_gap: f64,
    read_events: u32,
    frame_start: f64,
    frame_lines: i64,
    pending: i64,
    pending_direction: i8,
}

impl WheelAccelerator {
    /// `per_line`: local macOS terminals (one OS-accelerated event per line); everything else is per notch.
    pub fn new(lines: WheelLines, per_line: bool) -> Self {
        Self {
            lines,
            accelerate: !per_line,
            last_time: f64::NEG_INFINITY,
            last_direction: 0,
            average_gap: None,
            carry: 0.0,
            flick_run: 0,
            flick_gap: None,
            read_gap: f64::INFINITY,
            read_events: 0,
            frame_start: f64::NEG_INFINITY,
            frame_lines: 0,
            pending: 0,
            pending_direction: 1,
        }
    }

    /// Lines for a wheel event in `direction` (-1 up, 1 down) at `now` ms: 0 once the frame's cap is reached.
    pub fn next(&mut self, direction: i8, now: f64) -> i64 {
        if let WheelLines::Fixed(lines) = self.lines {
            return i64::from(lines.max(1));
        }
        let gap = now - self.last_time;
        let same_read = direction == self.last_direction && gap < SAME_READ_MS;
        let pace;
        if same_read {
            self.read_events += 1;
            pace = self.read_gap.min(NOTCH_GAP_MS) / f64::from(self.read_events);
        } else {
            pace = gap / f64::from(self.read_events.max(1));
            self.read_gap = gap;
            self.read_events = 1;
        }
        let lines = if self.accelerate {
            self.notch(direction, now, gap)
        } else {
            self.flick(direction, now, gap, pace)
        };
        if direction != self.pending_direction {
            self.pending = 0;
        }
        self.pending_direction = direction;
        self.limit_frame(lines + self.pending, now)
    }

    /// Moves the lines the frame cap held back, as far as the frame at `now` allows.
    pub fn take_pending(&mut self, now: f64) -> (i8, i64) {
        let direction = self.pending_direction;
        (direction, self.limit_frame(self.pending, now))
    }

    /// Whether lines wait for a following frame.
    pub fn has_pending(&self) -> bool {
        self.pending > 0
    }

    /// Drops held-back lines (focus loss).
    pub fn clear_pending(&mut self) {
        self.pending = 0;
    }

    fn notch(&mut self, direction: i8, now: f64, gap: f64) -> i64 {
        let same_gesture = direction == self.last_direction && gap <= GESTURE_GAP_MS;
        self.last_time = now;
        self.last_direction = direction;
        if !same_gesture {
            self.average_gap = None;
            self.carry = 0.0;
            return NOTCH_LINES as i64;
        }
        if gap < BURST_GAP_MS {
            return 1;
        }
        let average = self
            .average_gap
            .map_or(gap, |previous| (previous + gap) / 2.0);
        self.average_gap = Some(average);
        let scale = (REFERENCE_GAP_MS / average).max(1.0);
        self.whole((NOTCH_LINES * scale).min(MAX_AUTO_LINES))
    }

    fn flick(&mut self, direction: i8, now: f64, gap: f64, pace: f64) -> i64 {
        let same_direction = direction == self.last_direction;
        let dense = same_direction && pace <= FLICK_GAP_MS;
        self.last_time = now;
        self.last_direction = direction;
        if !dense {
            self.flick_run = 0;
            self.flick_gap = None;
            if !same_direction || gap >= NOTCH_GAP_MS {
                self.carry = 0.0;
            }
            let lines = (NOTCH_LINES * gap.min(NOTCH_GAP_MS)) / NOTCH_GAP_MS;
            if lines > 1.0 {
                return self.whole(lines);
            }
            self.carry = 0.0;
            return 1;
        }
        self.flick_run += 1;
        if self.flick_run == 1 {
            self.carry = 0.0;
        }
        let clamped = pace.max(1.0);
        let flick_gap = self
            .flick_gap
            .map_or(clamped, |previous| previous * 0.75 + clamped * 0.25);
        self.flick_gap = Some(flick_gap);
        if self.flick_run < FLICK_RAMP_EVENTS {
            return 1;
        }
        let velocity = FLICK_GAP_MS / flick_gap;
        let sustain =
            1.0 + ((f64::from(self.flick_run - FLICK_RAMP_EVENTS)) / FLICK_SUSTAIN_EVENTS).min(1.0);
        self.whole((FLICK_BASE_LINES * velocity * sustain).clamp(1.0, MAX_FLICK_LINES))
    }

    fn whole(&mut self, lines: f64) -> i64 {
        let total = lines + self.carry;
        let whole = total.floor();
        self.carry = total - whole;
        whole as i64
    }

    fn limit_frame(&mut self, lines: i64, now: f64) -> i64 {
        if now - self.frame_start >= FRAME_MS {
            self.frame_start = now;
            self.frame_lines = 0;
        }
        let allowed = lines.min(MAX_FRAME_LINES - self.frame_lines).max(0);
        self.frame_lines += allowed;
        self.pending = (lines - allowed).clamp(0, MAX_PENDING_LINES);
        allowed
    }
}

/// How often a frame of held-back wheel lines is due.
pub const WHEEL_FRAME: Duration = Duration::from_millis(17);

// ---------------------------------------------------------------------------------------------------------------
// Selection drag auto-scroll
// ---------------------------------------------------------------------------------------------------------------

/// Ticks of a drag held on or past the viewport's edge.
pub const AUTO_SCROLL_INTERVAL: Duration = Duration::from_millis(40);
const SPEED_UNIT_MS: u64 = 50;
const AUTO_SCROLL_RAMP_MS: u64 = 500;
const AUTO_SCROLL_MAX_LINES: u64 = 24;

/// Scrolls a selection drag held past the transcript edge: lines per tick grow with the distance past the edge and
/// with how long the drag is held (`selection-auto-scroll.ts`).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AutoScroll {
    pub pointer: Option<Position>,
    direction: i8,
    distance: u64,
    held_ms: u64,
    carry: u64,
    last: Option<Instant>,
}

impl AutoScroll {
    /// Follows a drag motion: starts, retargets or stops by where the pointer is relative to the visible rows.
    pub fn update(&mut self, pointer: Position, visible_top: u16, visible_bottom: u16) {
        let direction = if pointer.y <= visible_top {
            -1
        } else if pointer.y >= visible_bottom {
            1
        } else {
            0
        };
        if direction == 0 {
            self.stop();
            return;
        }
        if direction != self.direction {
            self.held_ms = 0;
            self.carry = SPEED_UNIT_MS;
        }
        self.pointer = Some(pointer);
        self.direction = direction;
        self.distance = if direction < 0 {
            u64::from(visible_top - pointer.y) + 1
        } else {
            u64::from(pointer.y - visible_bottom) + 1
        };
    }

    pub fn is_active(&self) -> bool {
        self.direction != 0
    }

    /// -1 while scrolling up, 1 down, 0 when stopped.
    pub fn direction(&self) -> i8 {
        self.direction
    }

    pub fn stop(&mut self) {
        *self = Self::default();
    }

    fn step(&self) -> u64 {
        AUTO_SCROLL_MAX_LINES.min(self.distance + self.held_ms / AUTO_SCROLL_RAMP_MS)
    }

    /// Lines earned since the last call (signed), whole ticks only.
    pub fn tick(&mut self, now: Instant) -> i64 {
        if !self.is_active() {
            return 0;
        }
        let Some(last) = self.last else {
            self.last = Some(now);
            self.carry = self.carry.max(SPEED_UNIT_MS);
            return self.take_whole();
        };
        let mut lines = 0;
        let mut at = last;
        let mut ticks = 0;
        while now.saturating_duration_since(at) >= AUTO_SCROLL_INTERVAL && ticks < 6 {
            at += AUTO_SCROLL_INTERVAL;
            ticks += 1;
            self.carry += self.step() * 40;
            self.held_ms += 40;
            lines += self.take_whole();
        }
        if ticks > 0 {
            // A stall does not queue a backlog of ticks.
            self.last = Some(if ticks == 6 { now } else { at });
        }
        lines
    }

    fn take_whole(&mut self) -> i64 {
        let whole = self.carry / SPEED_UNIT_MS;
        self.carry -= whole * SPEED_UNIT_MS;
        i64::from(self.direction) * i64::try_from(whole).unwrap_or(0)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn heights_of(values: &[usize]) -> impl FnMut(usize) -> (usize, bool) + '_ {
        move |idx| (values[idx], true)
    }

    #[test]
    fn scrolling_up_unsticks_and_a_jump_to_the_bottom_requests_follow() {
        let mut scroll = ScrollState::default();
        assert!(scroll.follow && !scroll.has_request());
        scroll.scroll(-5);
        scroll.scroll(2);
        assert_eq!(scroll.pending, -3);
        scroll.jump_to_bottom();
        assert_eq!(scroll.pending, 0);
        assert_eq!(scroll.jump, Some(Jump::Bottom));
    }

    #[test]
    fn walks_across_cells_with_their_separators() {
        // Cells of 3, 2 and 4 rows: spans 4, 3 and 4 (the last has no blank after it).
        let sizes = [3, 2, 4];
        let mut heights = heights_of(&sizes);
        let start = Pos { idx: 0, off: 0 };
        assert_eq!(walk(start, 3, 3, 0, &mut heights), Pos { idx: 0, off: 3 });
        assert_eq!(walk(start, 4, 3, 0, &mut heights), Pos { idx: 1, off: 0 });
        assert_eq!(walk(start, 8, 3, 0, &mut heights), Pos { idx: 2, off: 1 });
        // Past the end it stops at the end.
        assert_eq!(walk(start, 99, 3, 0, &mut heights), Pos { idx: 2, off: 4 });
        // And back up.
        let from = Pos { idx: 2, off: 1 };
        assert_eq!(walk(from, -2, 3, 0, &mut heights), Pos { idx: 1, off: 2 });
        assert_eq!(walk(from, -99, 3, 0, &mut heights), top(0));
    }

    #[test]
    fn the_history_header_adds_rows_above_the_first_cell() {
        let sizes = [2];
        let mut heights = heights_of(&sizes);
        let at = Pos { idx: 0, off: 1 };
        assert_eq!(walk(at, -9, 1, 1, &mut heights), Pos { idx: 0, off: -1 });
    }

    #[test]
    fn the_bottom_position_shows_the_last_rows_and_short_content_sits_at_the_top() {
        let sizes = [3, 2, 4];
        let mut heights = heights_of(&sizes);
        // 3+1+2+1+4 = 11 rows; a 5-row viewport starts at row 6 = cell 2 row 0 -> total 11 - 5.
        assert_eq!(bottom(3, 0, 5, &mut heights), Pos { idx: 1, off: 2 });
        assert_eq!(bottom(3, 0, 40, &mut heights), top(0));
    }

    #[test]
    fn normalizes_an_offset_past_a_cell_that_shrank() {
        let sizes = [3, 2];
        let mut heights = heights_of(&sizes);
        let pos = normalize(Pos { idx: 1, off: 9 }, 2, 0, &mut heights);
        assert_eq!(pos, Pos { idx: 1, off: 1 });
        let pos = normalize(Pos { idx: 7, off: 0 }, 2, 0, &mut heights);
        assert_eq!(pos.idx, 1);
    }

    #[test]
    fn a_joined_pair_has_no_blank_row_between_in_estimate_and_walk() {
        let estimate = Estimate::new(&[3, 2, 4], &[false, true, true], 0);
        assert_eq!(estimate.total(), 3 + 2 + 1 + 4);
        assert_eq!(estimate.row_of(Pos { idx: 1, off: 0 }), 3);
        let sizes = [3, 2, 4];
        let mut heights = |idx: usize| (sizes[idx], idx != 0);
        let pos = walk(Pos { idx: 0, off: 0 }, 3, 3, 0, &mut heights);
        assert_eq!(pos, Pos { idx: 1, off: 0 });
        assert_eq!(end(3, &mut heights), Pos { idx: 2, off: 4 });
    }

    #[test]
    fn patching_one_height_equals_rebuilding_the_estimate() {
        let gaps = [true, false, true, true];
        let mut heights = [3usize, 2, 4, 1];
        let mut estimate = Estimate::new(&heights, &gaps, 1);
        for (idx, height) in [(1usize, 5usize), (3, 0), (0, 0), (2, 7), (2, 7)] {
            let moved = estimate.patch(idx, height, gaps[idx]);
            assert_eq!(moved, heights[idx] != height, "cell {idx} to {height}");
            heights[idx] = height;
            let rebuilt = Estimate::new(&heights, &gaps, 1);
            assert_eq!(estimate.prefix, rebuilt.prefix);
            assert_eq!(estimate.total(), rebuilt.total());
        }
        assert!(
            !estimate.patch(9, 1, true),
            "an unknown cell changes nothing"
        );
    }

    #[test]
    fn estimates_rows_and_converts_both_ways() {
        let estimate = Estimate::new(&[3, 2, 4], &[true; 3], 1);
        assert_eq!(estimate.total(), 1 + 3 + 1 + 2 + 1 + 4);
        let pos = Pos { idx: 1, off: 1 };
        let row = estimate.row_of(pos);
        assert_eq!(row, 1 + 4 + 1);
        assert_eq!(estimate.pos_of(row), pos);
        assert_eq!(estimate.pos_of(0), Pos { idx: 0, off: -1 });
        assert_eq!(estimate.pos_of(1), Pos { idx: 0, off: 0 });
    }

    #[test]
    fn scrollbar_thumb_is_proportional_with_a_two_row_minimum() {
        let geometry = scrollbar_geometry(79, 0, 20, 400, 0);
        assert_eq!(geometry.map(|g| g.thumb_height), Some(2));
        assert_eq!(geometry.map(|g| g.thumb_top), Some(0));
        let geometry = scrollbar_geometry(79, 2, 20, 40, 20);
        let Some(geometry) = geometry else {
            panic!("scrollable");
        };
        assert_eq!(geometry.thumb_height, 10);
        assert_eq!(geometry.thumb_top, 2 + 10, "scrolled to the end");
        assert_eq!(scrollbar_geometry(79, 0, 20, 20, 0), None);
        assert!(geometry.on_thumb(13));
        assert!(!geometry.on_thumb(5));
        assert_eq!(geometry.fraction_at(2, 0), 0.0);
        assert_eq!(geometry.fraction_at(21, 0), 1.0);
        assert!((geometry.fraction_at(7, 0) - 0.5).abs() < 1e-9);
        assert!((geometry.fraction_at(9, 2) - 0.5).abs() < 1e-9);
    }

    #[test]
    fn the_pill_label_carries_arrivals_and_the_bound_key_only_when_present() {
        assert_eq!(
            pill_label(42, 17, false, Some("ctrl+end")),
            " ↓ 42 rows below · 17% · Jump to latest message · ctrl+end "
        );
        assert_eq!(
            pill_label(3, 100, true, None),
            " ↓ New output · 3 rows below · 100% · Jump to latest message "
        );
        assert_eq!(percent(50, 150, 50), 50);
        assert_eq!(percent(0, 10, 20), 0);
    }

    #[test]
    fn arrivals_count_growth_below_a_reader_who_stayed_put() {
        let basis = Some((80, 0, false, false));
        let mut arrivals = Arrivals::default();
        arrivals.track(false, 10, 100, 20, basis);
        assert_eq!(arrivals.arrived, 0);
        arrivals.track(false, 10, 105, 20, basis);
        assert_eq!(arrivals.arrived, 5);
        // The reader moved: growth is not new output.
        arrivals.track(false, 12, 110, 20, basis);
        assert_eq!(arrivals.arrived, 5);
        arrivals.track(true, 90, 110, 20, basis);
        assert_eq!(arrivals.arrived, 0);
    }

    #[test]
    fn rows_from_a_resize_or_measured_estimates_are_not_new_output() {
        let mut arrivals = Arrivals::default();
        arrivals.track(false, 0, 100, 20, Some((80, 0, false, false)));
        // A narrower width rewraps everything below: more rows, none new.
        arrivals.track(false, 0, 140, 20, Some((40, 0, false, false)));
        assert_eq!(arrivals.arrived, 0);
        // Estimated heights get measured: still nothing new.
        arrivals.track(false, 0, 150, 20, None);
        arrivals.track(false, 0, 160, 20, Some((40, 0, false, false)));
        assert_eq!(arrivals.arrived, 0);
        // Then real growth counts again.
        arrivals.track(false, 0, 163, 20, Some((40, 0, false, false)));
        assert_eq!(arrivals.arrived, 3);
    }

    #[test]
    fn an_isolated_wheel_notch_moves_three_lines_and_a_fixed_setting_wins() {
        let mut wheel = WheelAccelerator::new(WheelLines::Auto, false);
        assert_eq!(wheel.next(1, 1_000.0), 3);
        assert_eq!(
            wheel.next(1, 1_500.0),
            3,
            "a slow second notch is isolated too"
        );
        let mut fixed = WheelAccelerator::new(WheelLines::Fixed(7), false);
        assert_eq!(fixed.next(-1, 0.0), 7);
        assert_eq!(
            WheelLines::from_setting(&serde_json::json!(4)),
            WheelLines::Fixed(4)
        );
        assert_eq!(
            WheelLines::from_setting(&serde_json::json!("auto")),
            WheelLines::Auto
        );
    }

    #[test]
    fn faster_notches_move_more_and_the_frame_caps_at_24_lines() {
        let mut wheel = WheelAccelerator::new(WheelLines::Auto, false);
        assert_eq!(wheel.next(1, 1_000.0), 3);
        // 25 ms apart: four times a notch, at most 12.
        assert_eq!(wheel.next(1, 1_025.0), 12);
        let mut total = 0;
        for index in 0..10 {
            total += wheel.next(1, 2_000.0 + f64::from(index) * 20.0);
        }
        assert!(total > 0);
        let mut flood = WheelAccelerator::new(WheelLines::Auto, false);
        let moved: i64 = (0..40).map(|_| flood.next(1, 5_000.0)).sum();
        assert!(
            moved <= MAX_FRAME_LINES,
            "one frame moves at most 24: {moved}"
        );
        assert!(flood.has_pending());
        let (direction, later) = flood.take_pending(5_000.0 + 20.0);
        assert_eq!(direction, 1);
        assert!(later > 0 && later <= MAX_FRAME_LINES);
    }

    #[test]
    fn a_direction_change_drops_held_back_lines() {
        let mut wheel = WheelAccelerator::new(WheelLines::Auto, false);
        for _ in 0..40 {
            wheel.next(1, 5_000.0);
        }
        assert!(wheel.has_pending());
        wheel.next(-1, 5_300.0);
        assert!(!wheel.has_pending() || wheel.pending_direction == -1);
    }

    #[test]
    fn auto_scroll_ramps_with_distance_and_hold_time() {
        let mut auto = AutoScroll::default();
        auto.update(Position { x: 5, y: 30 }, 0, 20);
        assert!(auto.is_active());
        let start = Instant::now();
        let first = auto.tick(start);
        assert_eq!(first, 1, "the first tick moves a line at once");
        let later = auto.tick(start + Duration::from_millis(400));
        assert!(later > 0, "ticks accumulate: {later}");
        auto.update(Position { x: 5, y: 10 }, 0, 20);
        assert!(!auto.is_active());
        assert_eq!(auto.tick(start + Duration::from_secs(5)), 0);
    }
}
