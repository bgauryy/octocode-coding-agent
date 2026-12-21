//! The editor's text and cursor: grapheme-correct insertion, deletion and movement, word wrapping into visual
//! lines, visual-line movement with a sticky column, word movement and jump-to-character. Pure data and logic (no
//! ratatui), used by `store/editor.rs` and the view.
//!
//! Ports `packages/tui/src/components/editor/{movement,layout,word-wrap,editing,kill-yank}.ts`
//! and `word-navigation.ts`. The text is one `String` with `\n` line breaks; the cursor is a byte offset on a
//! grapheme boundary. A registered paste marker is one atomic unit: the cursor never lands inside it and one
//! Backspace removes it.

use std::ops::Range;
use std::sync::{Arc, Mutex, OnceLock};

use unicode_segmentation::UnicodeSegmentation;

use super::paste::marker_ranges;
use crate::text::{grapheme_width, str_width};

/// Spaces a tab becomes.
pub const TAB_WIDTH: usize = 4;

/// ASCII punctuation that splits a word-like segment (`PUNCTUATION_REGEX`).
const PUNCTUATION: &str = "(){}[]<>.,;:'\"!?+-=*/\\|&%^$#@~`";

/// `\r\n` and `\r` to `\n`, tabs to four spaces.
pub fn normalize(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\r' => {
                if chars.peek() == Some(&'\n') {
                    chars.next();
                }
                out.push('\n');
            }
            '\t' => out.push_str(&" ".repeat(TAB_WIDTH)),
            other => out.push(other),
        }
    }
    out
}

/// One wrapped row: a byte range of the text. `last` marks the final row of its logical line.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VisualLine {
    pub start: usize,
    pub end: usize,
    pub last: bool,
}

/// The row holding byte `offset`. The end of a logical line belongs to its last row.
pub fn locate(rows: &[VisualLine], offset: usize) -> usize {
    rows.iter()
        .position(|row| {
            offset >= row.start && (offset < row.end || (row.last && offset == row.end))
        })
        .unwrap_or(rows.len().saturating_sub(1))
}

#[derive(Debug, Default)]
struct LinesCache(Mutex<Option<(usize, Arc<Vec<VisualLine>>)>>);

impl Clone for LinesCache {
    fn clone(&self) -> Self {
        let cached = self
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        Self(Mutex::new(cached))
    }
}

/// Text plus a cursor (a byte offset on a grapheme boundary).
#[derive(Debug, Clone, Default)]
pub struct TextBuffer {
    text: String,
    cursor: usize,
    /// Ids of the registered pastes: their markers are atomic.
    markers: Vec<usize>,
    /// The column a run of vertical moves tries to keep (`preferredVisualCol`).
    preferred: Option<usize>,
    /// Where the cursor was before it snapped to the start of an atomic segment.
    snapped_from: Option<usize>,
    /// Bumps whenever `text` or `markers` mutates (cursor moves leave it untouched).
    text_rev: u64,
    /// Cached byte ranges of registered paste markers in `text`.
    marker_ranges_cache: OnceLock<Arc<[Range<usize>]>>,
    /// Cached wrapped visual lines at the most recent wrap width.
    lines_cache: LinesCache,
}

impl PartialEq for TextBuffer {
    fn eq(&self, other: &Self) -> bool {
        self.text == other.text
            && self.cursor == other.cursor
            && self.markers == other.markers
            && self.preferred == other.preferred
            && self.snapped_from == other.snapped_from
    }
}

impl Eq for TextBuffer {}

impl TextBuffer {
    pub fn new(text: impl Into<String>) -> Self {
        let text = normalize(&text.into());
        let cursor = text.len();
        let text_rev = u64::from(!text.is_empty());
        Self {
            text,
            cursor,
            text_rev,
            ..Self::default()
        }
    }

    pub fn text(&self) -> &str {
        &self.text
    }

    pub fn cursor(&self) -> usize {
        self.cursor
    }

    pub fn is_empty(&self) -> bool {
        self.text.is_empty()
    }

    /// Monotonic revision of `text` and `markers` (unchanged across cursor movements).
    pub fn text_rev(&self) -> u64 {
        self.text_rev
    }

    /// Sets which paste ids make atomic markers.
    pub fn set_markers(&mut self, ids: Vec<usize>) {
        if self.markers != ids {
            self.markers = ids;
            self.touch_text();
        }
    }

    fn ranges(&self) -> &[Range<usize>] {
        if self.markers.is_empty() {
            return &[];
        }
        self.marker_ranges_cache
            .get_or_init(|| Arc::from(marker_ranges(&self.text, &self.markers)))
    }

    fn touch_text(&mut self) {
        self.text_rev = self.text_rev.wrapping_add(1);
        let _ = self.marker_ranges_cache.take();
        *self
            .lines_cache
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner) = None;
    }

    /// Forgets the sticky column (every edit and horizontal move does).
    fn touch(&mut self) {
        self.preferred = None;
        self.snapped_from = None;
    }

    /// Invalidates text/marker caches and forgets the sticky column after a text mutation.
    fn edited(&mut self) {
        self.touch_text();
        self.touch();
    }

    /// Replaces the text; the cursor goes to the end.
    pub fn set(&mut self, text: impl Into<String>) {
        self.text = normalize(&text.into());
        self.cursor = self.text.len();
        self.edited();
    }

    /// Restores text and cursor (undo).
    pub fn restore(&mut self, text: String, cursor: usize) {
        self.cursor = cursor.min(text.len());
        self.text = text;
        while !self.text.is_char_boundary(self.cursor) {
            self.cursor -= 1;
        }
        self.edited();
    }

    /// Takes the text, leaving the buffer empty.
    pub fn take(&mut self) -> String {
        self.cursor = 0;
        let taken = std::mem::take(&mut self.text);
        self.edited();
        taken
    }

    /// Inserts `value` at the cursor (line endings and tabs normalised).
    pub fn insert_str(&mut self, value: &str) {
        let value = normalize(value);
        self.text.insert_str(self.cursor, &value);
        self.cursor += value.len();
        self.edited();
    }

    pub fn insert_char(&mut self, ch: char) {
        match ch {
            '\t' | '\r' => self.insert_str(&ch.to_string()),
            _ => {
                self.text.insert(self.cursor, ch);
                self.cursor += ch.len_utf8();
                self.edited();
            }
        }
    }

    /// The previous grapheme boundary (a whole marker counts as one grapheme).
    fn prev_boundary(&self, from: usize) -> usize {
        let mut boundary = self.text[..from]
            .grapheme_indices(true)
            .next_back()
            .map_or(0, |(index, _)| index);
        for range in self.ranges() {
            if range.start < boundary && boundary < range.end {
                boundary = range.start;
            }
        }
        boundary
    }

    /// The next grapheme boundary (a whole marker counts as one grapheme).
    fn next_boundary(&self, from: usize) -> usize {
        let mut boundary = self.text[from..]
            .graphemes(true)
            .next()
            .map_or(from, |grapheme| from + grapheme.len());
        for range in self.ranges() {
            if range.start < boundary && boundary < range.end {
                boundary = range.end;
            }
        }
        boundary
    }

    /// The registered marker that ends at the cursor, with its paste id.
    pub fn marker_before_cursor(&self) -> Option<(Range<usize>, usize)> {
        let range = self
            .ranges()
            .iter()
            .find(|range| range.end == self.cursor)?
            .clone();
        let (id, _) = super::paste::parse_marker(&self.text[range.start..])?;
        Some((range, id))
    }

    /// Replaces `range` and puts the cursor at `cursor`.
    pub fn splice(&mut self, range: Range<usize>, value: &str, cursor: usize) {
        self.text.replace_range(range, value);
        self.cursor = cursor.min(self.text.len());
        while !self.text.is_char_boundary(self.cursor) {
            self.cursor -= 1;
        }
        self.edited();
    }

    /// Deletes the grapheme before the cursor (or the line break). Returns whether anything changed.
    pub fn backspace(&mut self) -> bool {
        if self.cursor == 0 {
            return false;
        }
        let start = self.prev_boundary(self.cursor);
        self.text.replace_range(start..self.cursor, "");
        self.cursor = start;
        self.edited();
        true
    }

    /// Deletes the grapheme after the cursor (or the line break).
    pub fn delete(&mut self) -> bool {
        if self.cursor >= self.text.len() {
            return false;
        }
        let end = self.next_boundary(self.cursor);
        self.text.replace_range(self.cursor..end, "");
        self.edited();
        true
    }

    pub fn move_left(&mut self) {
        self.cursor = self.prev_boundary(self.cursor);
        self.touch();
    }

    pub fn move_right(&mut self) {
        self.cursor = self.next_boundary(self.cursor);
        self.touch();
    }

    /// Byte offset where the cursor's logical line starts.
    pub fn line_start(&self) -> usize {
        self.text[..self.cursor]
            .rfind('\n')
            .map_or(0, |index| index + 1)
    }

    /// Byte offset where the cursor's logical line ends.
    pub fn line_end(&self) -> usize {
        self.text[self.cursor..]
            .find('\n')
            .map_or(self.text.len(), |index| self.cursor + index)
    }

    pub fn move_home(&mut self) {
        self.cursor = self.line_start();
        self.touch();
    }

    pub fn move_end(&mut self) {
        self.cursor = self.line_end();
        self.touch();
    }

    /// Puts the cursor at `offset`, snapped to the start of the grapheme or marker holding it.
    pub fn move_to(&mut self, offset: usize) {
        let mut offset = offset.min(self.text.len());
        while !self.text.is_char_boundary(offset) {
            offset -= 1;
        }
        if let Some(range) = self.atomic_around(offset) {
            offset = range.start;
        }
        self.cursor = offset;
        self.touch();
    }

    /// The grapheme or marker that strictly contains `offset` (the offset is inside it, not at its edge).
    fn atomic_around(&self, offset: usize) -> Option<Range<usize>> {
        if let Some(range) = self
            .ranges()
            .iter()
            .find(|r| r.start < offset && offset < r.end)
            .cloned()
        {
            return Some(range);
        }
        let start = self.text[..offset].rfind('\n').map_or(0, |index| index + 1);
        let end = self.text[offset..]
            .find('\n')
            .map_or(self.text.len(), |index| offset + index);
        for (index, grapheme) in self.text[start..end].grapheme_indices(true) {
            let from = start + index;
            let to = from + grapheme.len();
            if from < offset && offset < to {
                return Some(from..to);
            }
            if from >= offset {
                break;
            }
        }
        None
    }

    /// The unit the cursor sits on: a whole marker or one grapheme (empty at the end of the text).
    pub fn segment_at_cursor(&self) -> Range<usize> {
        if let Some(range) = self
            .ranges()
            .iter()
            .find(|r| r.start == self.cursor)
            .cloned()
        {
            return range;
        }
        if self.char_after().is_none_or(|ch| ch == '\n') {
            return self.cursor..self.cursor;
        }
        self.cursor..self.next_boundary(self.cursor)
    }

    /// The byte offset a click at display column `col` of `row` lands on (`handleEditorMouse`): the grapheme or
    /// marker under it; past the end of a wrapped (non-last) row, its last grapheme.
    pub fn click_offset(&self, row: &VisualLine, col: usize) -> usize {
        let ranges = self.ranges();
        let line = &self.text[row.start..row.end];
        let mut seen = 0;
        let mut last = row.start;
        for seg in segments(line, row.start, ranges) {
            last = seg.unit;
            if col < seen + seg.width {
                return seg.unit;
            }
            seen += seg.width;
        }
        if row.last || row.start == row.end {
            row.end
        } else {
            last
        }
    }

    // ---- words ---------------------------------------------------------------------------------------------

    /// Word segments of `from..to` (one logical line); a marker is one atomic segment.
    fn word_segments(&self, from: usize, to: usize) -> Vec<WordSeg> {
        let ranges = self.ranges();
        let mut out = Vec::new();
        let mut skip_until = 0;
        for (index, piece) in self.text[from..to].split_word_bound_indices() {
            let start = from + index;
            if start < skip_until {
                continue;
            }
            if let Some(range) = ranges.iter().find(|r| r.start <= start && start < r.end) {
                out.push(WordSeg {
                    start: range.start,
                    end: range.end,
                    atomic: true,
                    word_like: false,
                });
                skip_until = range.end;
                continue;
            }
            out.push(WordSeg {
                start,
                end: start + piece.len(),
                atomic: false,
                word_like: piece.chars().any(char::is_alphanumeric),
            });
        }
        out
    }

    fn is_blank(&self, seg: &WordSeg) -> bool {
        !seg.atomic
            && self.text[seg.start..seg.end]
                .chars()
                .all(char::is_whitespace)
    }

    /// Where Alt+Left would put the cursor on the current line (the cursor is past the line start). Targets are
    /// segment edges, never lengths subtracted from the cursor: a marker can complete around the cursor (typing the
    /// digit of `[paste #1 + lines]`), and its segment then reaches past the cursor.
    fn word_back_target(&self) -> usize {
        let line_start = self.line_start();
        let mut segs = self.word_segments(line_start, self.cursor);
        let mut target = self.cursor;
        while let Some(last) = segs.last() {
            if self.is_blank(last) {
                target = last.start;
                segs.pop();
            } else {
                break;
            }
        }
        let Some(last) = segs.last() else {
            return target;
        };
        if last.atomic {
            target = last.start;
        } else if last.word_like {
            let piece = &self.text[last.start..last.end];
            target = match piece
                .char_indices()
                .rfind(|(_, ch)| PUNCTUATION.contains(*ch))
            {
                Some((index, ch)) => last.start + index + ch.len_utf8(),
                None => last.start,
            };
        } else {
            while let Some(seg) = segs.last() {
                if !seg.atomic && !seg.word_like && !self.is_blank(seg) {
                    target = seg.start;
                    segs.pop();
                } else {
                    break;
                }
            }
        }
        target.min(self.cursor)
    }

    /// Where Alt+Right would put the cursor on the current line (the cursor is before the line end).
    fn word_forward_target(&self) -> usize {
        let line_end = self.line_end();
        let segs = self.word_segments(self.cursor, line_end);
        let mut target = self.cursor;
        let mut index = 0;
        while index < segs.len() && self.is_blank(&segs[index]) {
            target = segs[index].end;
            index += 1;
        }
        let Some(first) = segs.get(index) else {
            return target.clamp(self.cursor, line_end);
        };
        if first.atomic {
            target = first.end;
        } else if first.word_like {
            let piece = &self.text[first.start..first.end];
            target = first.start
                + piece
                    .char_indices()
                    .find(|(_, ch)| PUNCTUATION.contains(*ch))
                    .map_or(piece.len(), |(at, _)| at);
        } else {
            while let Some(seg) = segs.get(index) {
                if !seg.atomic && !seg.word_like && !self.is_blank(seg) {
                    target = seg.end;
                    index += 1;
                } else {
                    break;
                }
            }
        }
        target.clamp(self.cursor, line_end)
    }

    /// Alt+Left: the previous word; at a line start, the end of the previous line.
    pub fn move_word_left(&mut self) {
        if self.cursor == self.line_start() {
            if self.cursor > 0 {
                self.cursor -= 1;
            }
        } else {
            self.cursor = self.word_back_target();
        }
        self.touch();
    }

    /// Alt+Right: the next word; at a line end, the start of the next line.
    pub fn move_word_right(&mut self) {
        if self.cursor >= self.line_end() {
            if self.cursor < self.text.len() {
                self.cursor += 1;
            }
        } else {
            self.cursor = self.word_forward_target();
        }
        self.touch();
    }

    // ---- kills ---------------------------------------------------------------------------------------------

    /// Removes `start..end` and returns it; the cursor goes to `start`.
    fn cut(&mut self, start: usize, end: usize) -> String {
        let removed = self.text[start..end].to_string();
        self.text.replace_range(start..end, "");
        self.cursor = start;
        self.edited();
        removed
    }

    /// Ctrl+U: deletes to the line start; at the start, the line break before it.
    pub fn kill_to_line_start(&mut self) -> String {
        let start = self.line_start();
        if self.cursor > start {
            self.cut(start, self.cursor)
        } else if self.cursor > 0 {
            self.cut(self.cursor - 1, self.cursor)
        } else {
            String::new()
        }
    }

    /// Ctrl+K: deletes to the line end; at the end, the line break after it.
    pub fn kill_to_line_end(&mut self) -> String {
        let end = self.line_end();
        if self.cursor < end {
            self.cut(self.cursor, end)
        } else if end < self.text.len() {
            self.cut(end, end + 1)
        } else {
            String::new()
        }
    }

    /// Ctrl+W / Alt+Backspace: deletes the word before the cursor; at a line start, the line break.
    pub fn kill_word_back(&mut self) -> String {
        if self.cursor == self.line_start() {
            return if self.cursor > 0 {
                self.cut(self.cursor - 1, self.cursor)
            } else {
                String::new()
            };
        }
        let start = self.word_back_target();
        self.cut(start, self.cursor)
    }

    /// Alt+D: deletes the word after the cursor; at a line end, the line break.
    pub fn kill_word_forward(&mut self) -> String {
        if self.cursor >= self.line_end() {
            return if self.cursor < self.text.len() {
                self.cut(self.cursor, self.cursor + 1)
            } else {
                String::new()
            };
        }
        let end = self.word_forward_target();
        self.cut(self.cursor, end)
    }

    /// Replaces `start..end` (byte offsets, clamped) with `value`; the cursor follows the insertion.
    pub fn replace_range(&mut self, start: usize, end: usize, value: &str) {
        let end = end.min(self.text.len());
        let start = start.min(end);
        if !self.text.is_char_boundary(start) || !self.text.is_char_boundary(end) {
            return;
        }
        let value = normalize(value);
        self.text.replace_range(start..end, &value);
        self.cursor = start + value.len();
        self.edited();
    }

    /// Deletes `len` bytes before the cursor (yank-pop removes what it inserted).
    pub fn delete_before(&mut self, len: usize) {
        let start = self.cursor.saturating_sub(len);
        if self.text.is_char_boundary(start) {
            self.cut(start, self.cursor);
        }
    }

    // ---- logical lines -------------------------------------------------------------------------------------

    /// The cursor's logical line and the byte column within it.
    pub fn line_and_column(&self) -> (usize, usize) {
        let line = self.text[..self.cursor].matches('\n').count();
        (line, self.cursor - self.line_start())
    }

    /// The character before the cursor.
    pub fn char_before(&self) -> Option<char> {
        self.text[..self.cursor].chars().next_back()
    }

    /// The character at the cursor.
    pub fn char_after(&self) -> Option<char> {
        self.text[self.cursor..].chars().next()
    }

    // ---- visual lines ----------------------------------------------------------------------------------------

    /// The text wrapped to `width` columns, shared across repeated queries until `text` or `markers` mutates.
    pub fn visual_lines_arc(&self, width: usize) -> Arc<Vec<VisualLine>> {
        let mut cache = self
            .lines_cache
            .0
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((cached_width, rows)) = cache.as_ref()
            && *cached_width == width
        {
            return Arc::clone(rows);
        }
        let ranges = self.ranges();
        let mut rows = Vec::new();
        let mut offset = 0;
        for line in self.text.split('\n') {
            let chunks = wrap_line(line, offset, width, ranges);
            let count = chunks.len();
            for (index, chunk) in chunks.into_iter().enumerate() {
                rows.push(VisualLine {
                    start: chunk.start,
                    end: chunk.end,
                    last: index + 1 == count,
                });
            }
            offset += line.len() + 1;
        }
        let rows = Arc::new(rows);
        *cache = Some((width, Arc::clone(&rows)));
        rows
    }

    /// The text wrapped to `width` columns, one entry per visual row.
    pub fn visual_lines(&self, width: usize) -> Vec<VisualLine> {
        (*self.visual_lines_arc(width)).clone()
    }

    /// The cursor's row at `width` and its display column within the row.
    pub fn cursor_cell(&self, width: usize) -> (usize, usize) {
        let rows = self.visual_lines_arc(width);
        let row = locate(&rows, self.cursor);
        let column = rows.get(row).map_or(0, |vl| {
            str_width(&self.text[vl.start..self.cursor.clamp(vl.start, vl.end)])
        });
        (row, column)
    }

    /// Whether the cursor is on the first visual row at `width`.
    pub fn on_first_row(&self, width: usize) -> bool {
        locate(&self.visual_lines_arc(width), self.cursor) == 0
    }

    /// Whether the cursor is on the last visual row at `width`.
    pub fn on_last_row(&self, width: usize) -> bool {
        let rows = self.visual_lines_arc(width);
        locate(&rows, self.cursor) + 1 >= rows.len()
    }

    fn col_in(&self, row: &VisualLine, offset: usize) -> usize {
        str_width(&self.text[row.start..offset.clamp(row.start, row.end)])
    }

    fn len_of(&self, row: &VisualLine) -> usize {
        str_width(&self.text[row.start..row.end])
    }

    fn max_col_of(&self, row: &VisualLine) -> usize {
        if row.last {
            self.len_of(row)
        } else {
            let slice = &self.text[row.start..row.end];
            let last_width = slice.graphemes(true).next_back().map_or(0, grapheme_width);
            self.len_of(row).saturating_sub(last_width.max(1))
        }
    }

    fn offset_at(&self, row: &VisualLine, col: usize) -> usize {
        let slice = &self.text[row.start..row.end];
        let mut width = 0usize;
        for (at, grapheme) in slice.grapheme_indices(true) {
            let gw = grapheme_width(grapheme);
            if width + gw > col {
                return row.start + at;
            }
            width += gw;
        }
        row.end
    }

    /// Moves `delta` visual rows (`-1` up, `1` down) with the sticky column. Returns false when there is no such row.
    pub fn move_vertical(&mut self, delta: isize, width: usize) -> bool {
        let rows = self.visual_lines_arc(width);
        let current = locate(&rows, self.cursor);
        let Some(target) = current
            .checked_add_signed(delta)
            .filter(|row| *row < rows.len())
        else {
            return false;
        };
        self.move_to_visual_line(&rows, current, target);
        true
    }

    /// Page Up/Down: `pages` rows (negative up), clamped to the text.
    pub fn move_page(&mut self, rows_per_page: usize, up: bool, width: usize) {
        let rows = self.visual_lines_arc(width);
        let current = locate(&rows, self.cursor);
        let target = if up {
            current.saturating_sub(rows_per_page)
        } else {
            (current + rows_per_page).min(rows.len().saturating_sub(1))
        };
        self.move_to_visual_line(&rows, current, target);
    }

    fn move_to_visual_line(&mut self, rows: &[VisualLine], current: usize, target: usize) {
        let (Some(from), Some(to)) = (rows.get(current).copied(), rows.get(target).copied()) else {
            return;
        };
        // After a snap, resolve the pre-snap position against the row it belongs to.
        let current_col = match self.snapped_from {
            Some(offset) => {
                let row = rows[locate(rows, offset)];
                self.col_in(&row, offset)
            }
            None => self.col_in(&from, self.cursor),
        };
        let source_max = self.max_col_of(&from);
        let target_max = self.max_col_of(&to);
        let column = self.vertical_column(current_col, source_max, target_max);
        let offset = self.offset_at(&to, column);
        self.cursor = offset;

        // Never land inside a marker or a multi-code-point grapheme: snap to its start.
        if let Some(segment) = self.atomic_around(offset) {
            let continuation = segment.start < to.start;
            if continuation && target > current {
                // The segment began on a row already passed on the way down: land on the first row beyond it.
                let mut next = target + 1;
                while next < rows.len() && !rows[next - 1].last && rows[next].start < segment.end {
                    next += 1;
                }
                if next < rows.len() {
                    self.move_to_visual_line(rows, current, next);
                    return;
                }
            }
            self.snapped_from = Some(offset);
            self.cursor = segment.start;
            return;
        }
        self.snapped_from = None;
    }

    /// The sticky-column decision table of `movement.ts:94-141`.
    fn vertical_column(&mut self, current: usize, source_max: usize, target_max: usize) -> usize {
        let in_middle = current < source_max;
        let target_too_short = target_max < current;
        match self.preferred {
            Some(preferred) if !in_middle => {
                if target_too_short || target_max < preferred {
                    target_max
                } else {
                    self.preferred = None;
                    preferred
                }
            }
            _ => {
                if target_too_short {
                    self.preferred = Some(current);
                    target_max
                } else {
                    self.preferred = None;
                    current
                }
            }
        }
    }

    /// Jumps to the next (or previous) occurrence of `ch`, searching across lines; the cursor stays on no match.
    pub fn jump_to_char(&mut self, ch: char, forward: bool) -> bool {
        let found = if forward {
            let from = self.cursor + self.char_after().map_or(0, char::len_utf8);
            self.text[from..].find(ch).map(|at| from + at)
        } else {
            self.text[..self.cursor].rfind(ch)
        };
        match found {
            Some(at) => {
                self.cursor = at;
                self.touch();
                true
            }
            None => false,
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct WordSeg {
    start: usize,
    end: usize,
    atomic: bool,
    word_like: bool,
}

/// One grapheme (or one marker) of a line being wrapped.
struct Seg<'a> {
    /// Where `text` starts.
    start: usize,
    /// Where the cursor goes for this unit: the marker's start, which lies before `start` on a visual row that
    /// continues a marker wider than the row.
    unit: usize,
    text: &'a str,
    width: usize,
    marker: bool,
}

impl Seg<'_> {
    fn is_space(&self) -> bool {
        !self.marker && self.text.chars().next().is_some_and(char::is_whitespace)
    }

    fn is_cjk(&self) -> bool {
        !self.marker && self.text.chars().next().is_some_and(is_cjk_break)
    }
}

/// Han, Hiragana, Katakana, Hangul and Bopomofo allow a break between any two characters (`cjkBreakRegex`).
fn is_cjk_break(ch: char) -> bool {
    matches!(ch as u32,
        0x2E80..=0x2FDF | 0x3005..=0x3007 | 0x3021..=0x3029 | 0x3038..=0x303B
        | 0x3041..=0x3096 | 0x309D..=0x309F | 0x30A1..=0x30FA | 0x30FD..=0x30FF
        | 0x3105..=0x312F | 0x31A0..=0x31BF | 0x31F0..=0x31FF | 0x3400..=0x4DBF
        | 0x4E00..=0x9FFF | 0xA960..=0xA97F | 0xAC00..=0xD7FF | 0xF900..=0xFAFF
        | 0xFF66..=0xFF9F | 0x20000..=0x2FA1F)
}

/// The units of `line` (text starting at byte `base`): graphemes, and each registered marker whole. `line` may be one
/// visual row, which can hold only part of a marker wider than the row: that part is one unit, clipped to the row.
fn segments<'a>(line: &'a str, base: usize, ranges: &[Range<usize>]) -> Vec<Seg<'a>> {
    let line_end = base + line.len();
    let mut out = Vec::new();
    let mut covered = base;
    for (index, grapheme) in line.grapheme_indices(true) {
        let start = base + index;
        if start < covered {
            continue;
        }
        match ranges
            .iter()
            .find(|range| range.start <= start && start < range.end)
        {
            Some(range) => {
                let end = range.end.min(line_end);
                let text = &line[start - base..end - base];
                out.push(Seg {
                    start,
                    unit: range.start,
                    text,
                    width: str_width(text),
                    marker: true,
                });
                covered = end;
            }
            None => out.push(Seg {
                start,
                unit: start,
                text: grapheme,
                width: grapheme_width(grapheme),
                marker: false,
            }),
        }
    }
    out
}

/// Word-wraps one logical `line` (starting at byte `base` of the text) to `max` columns. Breaks fall after
/// whitespace, between CJK characters, or inside a word that is wider than the row.
pub fn wrap_line(
    line: &str,
    base: usize,
    max: usize,
    ranges: &[Range<usize>],
) -> Vec<Range<usize>> {
    let line_end = base + line.len();
    if line.is_empty() || max == 0 || str_width(line) <= max {
        let whole = base..line_end;
        return vec![whole];
    }
    let segs = segments(line, base, ranges);
    let mut chunks: Vec<Range<usize>> = Vec::new();
    let mut width = 0usize;
    let mut chunk_start = base;
    let mut opportunity: Option<(usize, usize)> = None;
    for (index, seg) in segs.iter().enumerate() {
        if width + seg.width > max {
            match opportunity {
                Some((at, at_width)) if width - at_width + seg.width <= max => {
                    chunks.push(chunk_start..at);
                    chunk_start = at;
                    width -= at_width;
                }
                _ if chunk_start < seg.start => {
                    chunks.push(chunk_start..seg.start);
                    chunk_start = seg.start;
                    width = 0;
                }
                _ => {}
            }
            opportunity = None;
        }
        if seg.width > max {
            // One unit wider than a row (a marker in a narrow terminal): split it visually only.
            let pieces = split_wide(seg.text, max);
            let last = pieces.len().saturating_sub(1);
            for piece in pieces.iter().take(last) {
                chunks.push(seg.start + piece.start..seg.start + piece.end);
            }
            if let Some(piece) = pieces.last() {
                chunk_start = seg.start + piece.start;
                width = str_width(&seg.text[piece.clone()]);
            }
            opportunity = None;
            continue;
        }
        width += seg.width;
        if let Some(next) = segs.get(index + 1) {
            // A break after whitespace that precedes a word, or between any two CJK characters.
            let after_space = seg.is_space() && (next.marker || !next.is_space());
            let between_cjk =
                !seg.is_space() && !next.is_space() && (seg.is_cjk() || next.is_cjk());
            if after_space || between_cjk {
                opportunity = Some((next.start, width));
            }
        }
    }
    chunks.push(chunk_start..line_end);
    chunks
}

/// Splits a unit wider than `max` into rows (relative ranges).
fn split_wide(text: &str, max: usize) -> Vec<Range<usize>> {
    if text.graphemes(true).count() > 1 {
        return wrap_line(text, 0, max, &[]);
    }
    let mut pieces = Vec::new();
    let mut start = 0;
    let mut width = 0;
    for (index, ch) in text.char_indices() {
        let ch_width = str_width(ch.encode_utf8(&mut [0; 4]));
        if width + ch_width > max && index > start {
            pieces.push(start..index);
            start = index;
            width = 0;
        }
        width += ch_width;
    }
    pieces.push(start..text.len());
    pieces
}

#[cfg(test)]
mod tests {
    use super::*;

    fn buffer(text: &str, cursor: usize) -> TextBuffer {
        let mut buffer = TextBuffer::new(text);
        buffer.cursor = cursor;
        buffer
    }

    fn rows(buffer: &TextBuffer, width: usize) -> Vec<String> {
        buffer
            .visual_lines(width)
            .iter()
            .map(|vl| buffer.text()[vl.start..vl.end].to_string())
            .collect()
    }

    #[test]
    fn edits_by_grapheme() {
        let mut buffer = TextBuffer::new("hi 🦀!");
        buffer.move_left();
        assert!(buffer.backspace());
        assert_eq!(buffer.text(), "hi !");
        let mut combined = TextBuffer::new("e\u{301}");
        assert!(combined.backspace());
        assert_eq!(combined.text(), "");
        let mut family = TextBuffer::new("a👨‍👩‍👧b");
        family.move_left();
        assert!(family.backspace());
        assert_eq!(family.text(), "ab");
    }

    #[test]
    fn normalises_line_endings_and_tabs() {
        let mut buffer = TextBuffer::default();
        buffer.insert_str("a\r\nb\rc\td");
        assert_eq!(buffer.text(), "a\nb\nc    d");
        buffer.insert_char('\t');
        assert!(buffer.text().ends_with("d    "));
    }

    #[test]
    fn kills_words_lines_and_line_breaks() {
        let mut buffer = TextBuffer::new("one two three");
        assert_eq!(buffer.kill_word_back(), "three");
        assert_eq!(buffer.text(), "one two ");
        assert_eq!(buffer.kill_to_line_start(), "one two ");
        assert_eq!(buffer.text(), "");
        let mut joined = buffer_at("ab\ncd", 3);
        assert_eq!(joined.kill_to_line_start(), "\n");
        assert_eq!(joined.text(), "abcd");
        assert_eq!(joined.cursor(), 2);
        let mut forward = buffer_at("ab\ncd", 2);
        assert_eq!(forward.kill_to_line_end(), "\n");
        assert_eq!(forward.text(), "abcd");
        let mut word = buffer_at("foo bar baz", 4);
        assert_eq!(word.kill_word_forward(), "bar");
        assert_eq!(word.text(), "foo  baz");
    }

    fn buffer_at(text: &str, cursor: usize) -> TextBuffer {
        buffer(text, cursor)
    }

    #[test]
    fn moves_by_word_with_punctuation_boundaries() {
        let mut buffer = buffer_at("foo.bar baz", 11);
        buffer.move_word_left();
        assert_eq!(buffer.cursor(), 8);
        buffer.move_word_left();
        assert_eq!(buffer.cursor(), 4);
        buffer.move_word_right();
        assert_eq!(buffer.cursor(), 7);
        let mut lines = buffer_at("ab\ncd", 3);
        lines.move_word_left();
        assert_eq!(lines.cursor(), 2);
        lines.move_word_right();
        assert_eq!(lines.cursor(), 3);
    }

    #[test]
    fn wraps_at_word_boundaries_and_falls_back_to_characters() {
        let buffer = TextBuffer::new("hello big world");
        // A word that does not fit moves down whole; the space stays at the end of the row above.
        assert_eq!(rows(&buffer, 9), vec!["hello ", "big world"]);
        assert_eq!(rows(&buffer, 10), vec!["hello big ", "world"]);
        let long = TextBuffer::new("abcdefghij");
        assert_eq!(rows(&long, 4), vec!["abcd", "efgh", "ij"]);
        let wide = TextBuffer::new("你好世界朋友");
        assert_eq!(rows(&wide, 6), vec!["你好世", "界朋友"]);
        let empty = TextBuffer::default();
        assert_eq!(empty.visual_lines(10).len(), 1);
        let multi = TextBuffer::new("a\n\nb");
        assert_eq!(rows(&multi, 10), vec!["a", "", "b"]);
    }

    #[test]
    fn moves_between_visual_lines_with_a_sticky_column() {
        let mut buffer = buffer_at("abcdef\nab\nabcdef", 5);
        assert!(buffer.move_vertical(1, 20));
        assert_eq!(buffer.cursor(), 9);
        assert!(buffer.move_vertical(1, 20));
        // The remembered column 5 comes back on the longer line.
        assert_eq!(buffer.cursor(), 10 + 5);
        assert!(!buffer.move_vertical(1, 20));
        assert!(buffer.move_vertical(-1, 20));
        assert!(buffer.move_vertical(-1, 20));
        assert_eq!(buffer.cursor(), 5);
        // A wrapped line is several rows.
        let mut wrapped = buffer_at("abcdefgh", 6);
        assert!(wrapped.move_vertical(-1, 4));
        assert_eq!(wrapped.cursor(), 2);
        assert!(wrapped.on_first_row(4));
        assert!(!wrapped.on_last_row(4));
    }

    #[test]
    fn pages_by_rows() {
        let text = (0..20)
            .map(|n| n.to_string())
            .collect::<Vec<_>>()
            .join("\n");
        let mut buffer = buffer_at(&text, 0);
        buffer.move_page(5, false, 20);
        assert_eq!(buffer.line_and_column().0, 5);
        buffer.move_page(50, true, 20);
        assert_eq!(buffer.cursor(), 0);
    }

    #[test]
    fn markers_are_atomic() {
        let mut buffer = buffer_at("a [paste #1 +20 lines] b", 22);
        buffer.set_markers(vec![1]);
        buffer.move_left();
        assert_eq!(buffer.cursor(), 2);
        buffer.move_right();
        assert_eq!(buffer.cursor(), 22);
        assert!(buffer.marker_before_cursor().is_some());
        assert!(buffer.backspace());
        assert_eq!(buffer.text(), "a  b");
        let mut word = buffer_at("a [paste #1 +20 lines] b", 22);
        word.set_markers(vec![1]);
        word.move_word_left();
        assert_eq!(word.cursor(), 2);
        // An unregistered marker is plain text.
        let mut plain = buffer_at("[paste #9]", 10);
        plain.move_left();
        assert_eq!(plain.cursor(), 9);
        // A marker wider than the row wraps visually but stays one unit.
        let mut narrow = buffer_at("[paste #1 +20 lines]", 20);
        narrow.set_markers(vec![1]);
        assert!(narrow.visual_lines(8).len() > 1);
        narrow.move_left();
        assert_eq!(narrow.cursor(), 0);
    }

    #[test]
    fn word_moves_and_kills_survive_a_marker_completed_around_the_cursor() {
        // Typing the `4` of `[paste #1 + lines]` completes a registered marker with the cursor inside it.
        let text = "[paste #1 +4 lines] tail";
        let inside = "[paste #1 +4".len();
        let marker = "[paste #1 +4 lines]".len();
        let mut back = buffer_at(text, inside);
        back.set_markers(vec![1]);
        back.move_word_left();
        assert_eq!(back.cursor(), 0);
        let mut forward = buffer_at(text, inside);
        forward.set_markers(vec![1]);
        forward.move_word_right();
        assert_eq!(forward.cursor(), marker);
        let mut kill = buffer_at(text, inside);
        kill.set_markers(vec![1]);
        assert_eq!(kill.kill_word_back(), "[paste #1 +4");
        assert_eq!(kill.text(), " lines] tail");
        let mut kill_forward = buffer_at(text, inside);
        kill_forward.set_markers(vec![1]);
        assert_eq!(kill_forward.kill_word_forward(), " lines]");
        // At the very end of the text as well.
        let mut end = buffer_at("[paste #1 +4 lines]", inside);
        end.set_markers(vec![1]);
        end.move_word_right();
        assert_eq!(end.cursor(), marker);
    }

    #[test]
    fn clicks_on_the_rows_of_a_split_marker_land_on_its_start() {
        let mut buffer = buffer_at("[paste #1 +20 lines]z", 0);
        buffer.set_markers(vec![1]);
        let rows = buffer.visual_lines(8);
        assert!(rows.len() > 2, "{rows:?}");
        for row in &rows[..rows.len() - 1] {
            assert_eq!(buffer.click_offset(row, 0), 0);
            assert_eq!(buffer.click_offset(row, 3), 0);
        }
        // The last row: the end of the marker, then `z`.
        let last = rows[rows.len() - 1];
        let shown = &buffer.text()[last.start..last.end];
        let z_column = str_width(&shown[..shown.len() - 1]);
        assert_eq!(
            buffer.click_offset(&last, z_column),
            buffer.text().len() - 1
        );
        assert_eq!(buffer.click_offset(&last, 0), 0);
    }

    #[test]
    fn a_vertical_move_never_lands_inside_a_grapheme() {
        let mut buffer = buffer_at("ab\n👨‍👩‍👧x", 1);
        assert!(buffer.move_vertical(1, 20));
        let at = buffer.cursor();
        assert!(buffer.text().is_char_boundary(at));
        assert_eq!(buffer.text()[at..].graphemes(true).next(), Some("👨‍👩‍👧"));
    }

    #[test]
    fn jumps_to_characters_across_lines() {
        let mut buffer = buffer_at("ab\ncd\nxe", 0);
        assert!(buffer.jump_to_char('e', true));
        assert_eq!(buffer.cursor(), 7);
        assert!(buffer.jump_to_char('c', false));
        assert_eq!(buffer.cursor(), 3);
        assert!(!buffer.jump_to_char('z', true));
        assert_eq!(buffer.cursor(), 3);
    }

    #[test]
    fn clicks_snap_to_graphemes() {
        let mut buffer = buffer_at("a🦀b", 0);
        buffer.move_to(2);
        assert_eq!(buffer.cursor(), 1);
        buffer.move_to(99);
        assert_eq!(buffer.cursor(), buffer.text().len());
    }

    #[test]
    fn cursor_cell_counts_display_columns() {
        let buffer = buffer_at("你好ab", 6);
        assert_eq!(buffer.cursor_cell(20), (0, 4));
        let wrapped = buffer_at("abcdefgh", 6);
        assert_eq!(wrapped.cursor_cell(4), (1, 2));
    }

    #[test]
    fn vertical_moves_preserve_display_column_across_cjk_and_emoji_rows() {
        let text = "你好世界\nabcdefghijkl";
        // End of "你好世界" is byte 12, display column 8.
        let mut buffer = buffer_at(text, "你好世界".len());
        assert_eq!(buffer.cursor_cell(40), (0, 8));
        assert!(buffer.move_vertical(1, 40));
        assert_eq!(buffer.cursor_cell(40), (1, 8));
        assert_eq!(buffer.char_after(), Some('i'));
        // Moving back up returns to display column 8 (end of "你好世界").
        assert!(buffer.move_vertical(-1, 40));
        assert_eq!(buffer.cursor_cell(40), (0, 8));

        // Emoji row (4 wide emojis = 8 display columns) -> ASCII row lands on col 8 ('i').
        let emoji_text = "😀😁😂😃\nabcdefghijkl";
        let mut emoji_buf = buffer_at(emoji_text, "😀😁😂😃".len());
        assert_eq!(emoji_buf.cursor_cell(40), (0, 8));
        assert!(emoji_buf.move_vertical(1, 40));
        assert_eq!(emoji_buf.cursor_cell(40), (1, 8));
        assert_eq!(emoji_buf.char_after(), Some('i'));
    }

    #[test]
    fn text_rev_and_caches_ignore_cursor_moves_and_preserve_value_equality() {
        let mut a = TextBuffer::new("a [paste #1 +20 lines] b");
        a.set_markers(vec![1]);
        let rev0 = a.text_rev();
        let rows0 = a.visual_lines_arc(12);
        a.move_home();
        a.move_right();
        a.move_right();
        assert_eq!(a.text_rev(), rev0);
        assert!(Arc::ptr_eq(&rows0, &a.visual_lines_arc(12)));

        // Reaching the same text, cursor, and markers via a different edit sequence preserves PartialEq.
        let mut b = TextBuffer::default();
        b.insert_str("a [paste #1 +20 lines] bx");
        b.backspace();
        b.set_markers(vec![1]);
        b.move_home();
        b.move_right();
        b.move_right();
        assert_ne!(a.text_rev(), b.text_rev());
        assert_eq!(a, b);
    }
}
