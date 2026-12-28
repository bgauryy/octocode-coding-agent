//! Drag selection in content coordinates (cell, row, column), word and line units for double and triple click, and
//! the text a selection copies. The copy confirmation texts are in `store/copy_text.rs`.
//!
//! Points name a cell and a row inside it, not a screen row, so a selection survives
//! scrolling, rewrap and history prepends; the layout cache freezes the selected cells' revisions while the drag
//! lasts. Copy reads the plain rows of the layouts that were drawn, drops the left padding every copied line shares
//! and the trailing blanks of each row.

use std::sync::Arc;

use unicode_segmentation::UnicodeSegmentation;

use crate::store::CellId;
use crate::text::slice_columns;
use crate::text::width::grapheme_width;
use crate::ui::cells::RowText;

/// A point in the content: column `col` of row `row` of a cell.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Point {
    pub cell: CellId,
    pub row: usize,
    pub col: u16,
}

/// What a selection extends by.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Granularity {
    #[default]
    Char,
    Word,
    Line,
}

/// The selection.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Selection {
    pub anchor: Option<Point>,
    pub head: Option<Point>,
    /// The pointer is down and moving.
    pub dragging: bool,
    pub granularity: Granularity,
    /// The head is an exclusive boundary (a word or line), not the last selected cell.
    pub boundary: bool,
}

/// A normalized selection: `end_col` is exclusive; positions are `(cell index, row)` in transcript order.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Range {
    pub start: (usize, usize, u16),
    pub end: (usize, usize, u16),
}

impl Selection {
    /// Starts a drag at `at`.
    pub fn start(&mut self, at: Point) {
        self.anchor = Some(at.clone());
        self.head = Some(at);
        self.dragging = true;
        self.granularity = Granularity::Char;
        self.boundary = false;
    }

    /// Moves the head while dragging.
    pub fn extend(&mut self, to: Point) {
        if self.dragging {
            self.head = Some(to);
        }
    }

    /// The pointer went up.
    pub fn finish(&mut self) {
        self.dragging = false;
    }

    pub fn clear(&mut self) {
        *self = Self::default();
    }

    /// Selects a unit directly (double and triple click): `start` to `end` exclusive on one row.
    pub fn select_unit(
        &mut self,
        cell: &CellId,
        row: usize,
        start: u16,
        end: u16,
        unit: Granularity,
    ) {
        self.anchor = Some(Point {
            cell: cell.clone(),
            row,
            col: start,
        });
        self.head = Some(Point {
            cell: cell.clone(),
            row,
            col: end,
        });
        self.dragging = false;
        self.granularity = unit;
        self.boundary = true;
    }

    /// Whether nothing is selected: no anchor, or the anchor is the head.
    pub fn is_empty(&self) -> bool {
        self.anchor == self.head || self.anchor.is_none()
    }

    /// The ordered range, given each cell's index in transcript order.
    pub fn range(&self, index_of: impl Fn(&CellId) -> Option<usize>) -> Option<Range> {
        if self.is_empty() {
            return None;
        }
        let anchor = self.anchor.as_ref()?;
        let head = self.head.as_ref()?;
        let a = (index_of(&anchor.cell)?, anchor.row, anchor.col);
        let h = (index_of(&head.cell)?, head.row, head.col);
        let (start, last) = if a <= h { (a, h) } else { (h, a) };
        // A dragged selection includes the cell under its last point; a unit's end is already exclusive.
        let end_col = if self.boundary {
            last.2
        } else {
            last.2.saturating_add(1)
        };
        Some(Range {
            start,
            end: (last.0, last.1, end_col),
        })
    }
}

impl Range {
    /// The selected columns `[start, end)` of row `row` of cell `idx` whose plain text is `text`; `None` when the
    /// row is outside the selection.
    pub fn columns(&self, idx: usize, row: usize, text: &str) -> Option<(u16, u16)> {
        if (idx, row) < (self.start.0, self.start.1) || (idx, row) > (self.end.0, self.end.1) {
            return None;
        }
        let width = u16::try_from(crate::text::str_width(text)).unwrap_or(u16::MAX);
        let mut start = 0;
        let mut end = width;
        if (idx, row) == (self.start.0, self.start.1) {
            start = cell_range(text, self.start.2).0.min(width);
        }
        if (idx, row) == (self.end.0, self.end.1) {
            end = if self.end.2 == 0 {
                0
            } else {
                // Snap the last selected cell to its grapheme end.
                cell_range(text, self.end.2 - 1).1.min(width)
            };
        }
        (end > start).then_some((start, end))
    }
}

/// The cells `[start, end)` of the grapheme at column `col`; a column past the text is its own cell.
pub fn cell_range(text: &str, col: u16) -> (u16, u16) {
    let mut at = 0u16;
    for grapheme in text.graphemes(true) {
        let width = u16::try_from(grapheme_width(grapheme)).unwrap_or(0);
        if width == 0 {
            continue;
        }
        let end = at.saturating_add(width);
        if col < end {
            return (at, end);
        }
        at = end;
    }
    (col, col.saturating_add(1))
}

/// Characters a double-click keeps whole across words, as a terminal selects paths and kebab-case names.
fn is_joiner(segment: &str) -> bool {
    segment == "/" || segment == "-"
}

/// The word under column `col`: `[start, end)` cells, joined across `/` and `-` between word segments.
pub fn word_at(text: &str, col: u16) -> Option<(u16, u16)> {
    struct Segment {
        start: u16,
        end: u16,
        selectable: bool,
        joiner: bool,
    }
    let mut segments: Vec<Segment> = Vec::new();
    let mut at = 0u16;
    for piece in text.split_word_bounds() {
        let width = u16::try_from(crate::text::str_width(piece)).unwrap_or(u16::MAX);
        let joiner = is_joiner(piece);
        let word_like = piece.chars().any(char::is_alphanumeric);
        let end = at.saturating_add(width);
        segments.push(Segment {
            start: at,
            end,
            selectable: word_like || joiner,
            joiner,
        });
        at = end;
    }
    let clicked = segments
        .iter()
        .position(|segment| col >= segment.start && col < segment.end)?;
    if !segments[clicked].selectable {
        return None;
    }
    let can_join = |left: &Segment, right: &Segment| {
        left.selectable && right.selectable && (left.joiner || right.joiner)
    };
    let mut first = clicked;
    while first > 0 && can_join(&segments[first - 1], &segments[first]) {
        first -= 1;
    }
    let mut last = clicked;
    while last + 1 < segments.len() && can_join(&segments[last], &segments[last + 1]) {
        last += 1;
    }
    Some((segments[first].start, segments[last].end))
}

/// One copied line and what dedenting / soft-wrap rejoining needs to know about its row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelectedLine {
    pub text: String,
    /// Leading spaces of the whole row after any decorative chrome: the padding its component drew.
    pub row_indent: usize,
    /// The column of the content (after chrome) the copied text starts at.
    pub start_col: usize,
    /// How this row relates to the previous row in the same cell (hard newline vs soft wrap).
    pub row_break: crate::text::RowBreak,
}

fn leading_spaces(text: &str) -> usize {
    text.len() - text.trim_start_matches(' ').len()
}

/// The lines without the left padding they all share, counted on each line's whole row, so relative indentation
/// (code, nested lists) stays.
pub fn dedent(lines: &[SelectedLine]) -> Vec<String> {
    let padding = lines
        .iter()
        .filter(|line| !line.text.is_empty())
        .map(|line| line.row_indent)
        .min();
    let Some(padding) = padding.filter(|padding| *padding > 0) else {
        return lines.iter().map(|line| line.text.clone()).collect();
    };
    lines
        .iter()
        .map(|line| {
            let strip = leading_spaces(&line.text).min(padding.saturating_sub(line.start_col));
            line.text[strip..].to_string()
        })
        .collect()
}

/// The text a selection copies. `cells` holds, in transcript order, each selected cell's index and plain rows
/// (cells the selection does not reach are ignored); a blank line stands for the row between two cells.
/// Leading decorative chrome columns (`RowText::chrome_cols`) are excluded while preserving visual column mapping,
/// and soft-wrapped continuation rows (`RowBreak::SoftSpace` / `SoftJoin`) are rejoined without spurious `\n`.
pub fn selected_text(range: &Range, cells: &[(usize, Arc<RowText>)]) -> String {
    let mut lines: Vec<SelectedLine> = Vec::new();
    let mut previous: Option<usize> = None;
    for (idx, rows) in cells {
        if *idx < range.start.0 || *idx > range.end.0 {
            continue;
        }
        let mut cell_lines: Vec<SelectedLine> = Vec::new();
        let mut pending_blanks: usize = 0;
        for (row, text) in rows.text.iter().enumerate() {
            if (*idx, row) < (range.start.0, range.start.1)
                || (*idx, row) > (range.end.0, range.end.1)
            {
                continue;
            }
            let Some((start, end)) = range.columns(*idx, row, text) else {
                // Interior empty rows (such as blank paragraph separators when output_pad == 0)
                // select 0 columns in `Range::columns`, so preserve them when flanked by content.
                if !cell_lines.is_empty()
                    && (*idx, row) > (range.start.0, range.start.1)
                    && (*idx, row) < (range.end.0, range.end.1)
                {
                    pending_blanks += 1;
                }
                continue;
            };
            let chrome = rows.chrome_cols.get(row).copied().unwrap_or(0);
            let effective_start = start.max(chrome);
            let piece = if effective_start >= end {
                String::new()
            } else {
                slice_columns(text, usize::from(effective_start), usize::from(end))
            };
            let trimmed = piece.trim_end().to_string();
            if trimmed.is_empty() {
                if !cell_lines.is_empty() {
                    pending_blanks += 1;
                }
                continue;
            }
            for _ in 0..pending_blanks {
                cell_lines.push(SelectedLine {
                    text: String::new(),
                    row_indent: 0,
                    start_col: 0,
                    row_break: crate::text::RowBreak::Hard,
                });
            }
            let had_blank_gap = pending_blanks > 0;
            pending_blanks = 0;
            let content_indent = if chrome == 0 {
                leading_spaces(text)
            } else {
                leading_spaces(&slice_columns(text, usize::from(chrome), usize::MAX))
            };
            let raw_break = rows
                .breaks
                .get(row)
                .copied()
                .unwrap_or(crate::text::RowBreak::Hard);
            // Only rejoin soft-wrapped rows when the previous row of the same cell was also included without a blank gap
            // and this row starts at the content origin (column <= chrome).
            let row_break = if !cell_lines.is_empty() && !had_blank_gap && start <= chrome {
                raw_break
            } else {
                crate::text::RowBreak::Hard
            };
            cell_lines.push(SelectedLine {
                text: trimmed,
                row_indent: content_indent,
                start_col: usize::from(effective_start.saturating_sub(chrome)),
                row_break,
            });
        }
        if cell_lines.is_empty() {
            continue;
        }
        if previous.is_some() {
            lines.push(SelectedLine {
                text: String::new(),
                row_indent: 0,
                start_col: 0,
                row_break: crate::text::RowBreak::Hard,
            });
        }
        previous = Some(*idx);
        lines.extend(cell_lines);
    }
    let dedented = dedent(&lines);
    let mut out = String::new();
    for (index, (line, meta)) in dedented.iter().zip(&lines).enumerate() {
        if index == 0 {
            out.push_str(line);
            continue;
        }
        match meta.row_break {
            crate::text::RowBreak::Hard => {
                out.push('\n');
                out.push_str(line);
            }
            crate::text::RowBreak::SoftSpace => {
                let piece = line.trim_start();
                if !out.is_empty() && !out.ends_with('\n') && !piece.is_empty() {
                    out.push(' ');
                }
                out.push_str(piece);
            }
            crate::text::RowBreak::SoftJoin => {
                out.push_str(line.trim_start());
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn id(name: &str) -> CellId {
        CellId::Message(name.to_string())
    }

    fn rows(lines: &[&str]) -> Arc<RowText> {
        Arc::new(RowText {
            text: lines.iter().map(|line| (*line).to_string()).collect(),
            opaque: vec![false; lines.len()],
            ..RowText::default()
        })
    }

    fn index(cell: &CellId) -> Option<usize> {
        match cell {
            CellId::Message(name) => name.parse().ok(),
            _ => None,
        }
    }

    fn point(cell: &str, row: usize, col: u16) -> Point {
        Point {
            cell: id(cell),
            row,
            col,
        }
    }

    #[test]
    fn a_click_without_movement_selects_nothing_and_a_drag_includes_the_last_cell() {
        let mut selection = Selection::default();
        selection.start(point("0", 1, 3));
        assert!(selection.is_empty());
        assert_eq!(selection.range(index), None);
        selection.extend(point("0", 1, 6));
        selection.finish();
        let range = selection.range(index);
        assert_eq!(
            range,
            Some(Range {
                start: (0, 1, 3),
                end: (0, 1, 7)
            })
        );
        selection.clear();
        assert!(selection.is_empty());
    }

    #[test]
    fn a_backward_drag_is_ordered() {
        let mut selection = Selection::default();
        selection.start(point("2", 4, 8));
        selection.extend(point("1", 0, 2));
        let range = selection.range(index);
        assert_eq!(
            range,
            Some(Range {
                start: (1, 0, 2),
                end: (2, 4, 9)
            })
        );
    }

    #[test]
    fn columns_cover_the_first_row_from_the_start_and_the_last_row_to_the_end() {
        let range = Range {
            start: (0, 0, 2),
            end: (0, 2, 3),
        };
        assert_eq!(range.columns(0, 0, "hello world"), Some((2, 11)));
        assert_eq!(range.columns(0, 1, "middle"), Some((0, 6)));
        assert_eq!(range.columns(0, 2, "abcdef"), Some((0, 3)));
        assert_eq!(range.columns(0, 3, "after"), None);
        assert_eq!(range.columns(0, 1, ""), None, "blank rows select nothing");
    }

    #[test]
    fn wide_characters_are_selected_whole() {
        let range = Range {
            start: (0, 0, 1),
            end: (0, 0, 2),
        };
        // `日` spans cells 0 and 1; a selection starting inside it takes the whole character.
        assert_eq!(range.columns(0, 0, "日本語"), Some((0, 2)));
        assert_eq!(slice_columns("日本語", 2, 6), "本語");
        assert_eq!(slice_columns("a🦀b", 1, 3), "🦀");
        assert_eq!(cell_range("a🦀b", 2), (1, 3));
        assert_eq!(cell_range("ab", 9), (9, 10));
    }

    #[test]
    fn a_double_click_selects_a_word_and_keeps_paths_and_kebab_names_whole() {
        assert_eq!(word_at("let alpha = 1;", 5), Some((4, 9)));
        assert_eq!(word_at("open src/ui/transcript.rs now", 8), Some((5, 25)));
        assert_eq!(word_at("a well-known case", 4), Some((2, 12)));
        assert_eq!(word_at("a  b", 2), None, "a space is no word");
        // Ideographs segment one by one (no dictionary), each whole.
        assert_eq!(word_at("日本語 text", 1), Some((0, 2)));
        assert_eq!(word_at("abc", 9), None);
    }

    #[test]
    fn a_unit_selection_ends_at_its_boundary() {
        let mut selection = Selection::default();
        selection.select_unit(&id("0"), 2, 4, 9, Granularity::Word);
        assert_eq!(
            selection.range(index),
            Some(Range {
                start: (0, 2, 4),
                end: (0, 2, 9)
            })
        );
        assert!(!selection.dragging);
    }

    #[test]
    fn copies_the_selected_rows_without_shared_left_padding_or_trailing_blanks() {
        let cell = rows(&["  fn main() {  ", "      body();", "  }"]);
        let range = Range {
            start: (0, 0, 0),
            end: (0, 2, 99),
        };
        let text = selected_text(&range, &[(0, cell)]);
        assert_eq!(text, "fn main() {\n    body();\n}");
    }

    #[test]
    fn a_selection_across_cells_has_a_blank_line_between_them() {
        let first = rows(&["first line", "second line"]);
        let second = rows(&["third"]);
        let range = Range {
            start: (0, 1, 0),
            end: (1, 0, 99),
        };
        let text = selected_text(&range, &[(0, first), (1, second)]);
        assert_eq!(text, "second line\n\nthird");
        // A cell outside the range is skipped.
        let text = selected_text(&range, &[(5, rows(&["elsewhere"]))]);
        assert_eq!(text, "");
    }

    #[test]
    fn dedent_keeps_relative_indentation_of_a_partial_first_line() {
        let lines = vec![
            SelectedLine {
                text: "tail of first".to_string(),
                row_indent: 2,
                start_col: 8,
                row_break: crate::text::RowBreak::Hard,
            },
            SelectedLine {
                text: "  nested".to_string(),
                row_indent: 4,
                start_col: 0,
                row_break: crate::text::RowBreak::Hard,
            },
        ];
        assert_eq!(dedent(&lines), vec!["tail of first", "nested"]);
    }

    #[test]
    fn rows_wider_than_the_column_type_do_not_overflow() {
        let long = "x".repeat(70_000);
        assert_eq!(cell_range(&long, 10), (10, 11));
        assert_eq!(slice_columns(&long, 0, 3), "xxx");
        assert_eq!(word_at(&format!("{long} tail"), 3), Some((0, u16::MAX)));
        let range = Range {
            start: (0, 0, 0),
            end: (0, 0, u16::MAX),
        };
        assert!(range.columns(0, 0, &long).is_some());
    }
}
