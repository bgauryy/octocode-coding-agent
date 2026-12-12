//! Regular mode's renderer: the terminal's main screen, no alternate screen. Rows that are done (`commits`) are written
//! once above the live rows and scroll into the terminal's own scrollback; only the live rows (the reply still
//! streaming, the editor, the footer) are redrawn, only the rows that changed, at the bottom of the output.
//!
//! Every move is relative to the row the cursor was left on, as `packages/tui/src/tui-main-screen.ts` does: the client
//! never asks the terminal where its cursor is, so the first frame starts on the shell's line and nothing on the
//! screen before it is overwritten. The live rows are kept to the screen's height, because a row that scrolled into
//! scrollback can no longer be reached. A resize replays everything (`replay`), as regular mode always did: the terminal
//! rewraps its rows its own way, so clear the screen and the scrollback and write the transcript again.
//!
//! Ratatui's `Viewport::Inline` with `insert_before` does not fit: it asks the terminal for the cursor position
//! through crossterm, which reads stdin beside this client's own input reader, and its height is fixed when it is made,
//! while the live rows here change height with every frame.

use std::fmt::Write as _;

use ratatui::backend::IntoCrossterm as _;
use ratatui::buffer::{Buffer, Cell, CellDiffOption};
use ratatui::crossterm::style::SetStyle;
use ratatui::layout::{Position, Rect};
use ratatui::style::{Color, Modifier, Style};
use unicode_width::UnicodeWidthStr;

use super::modes::ansi;

const HIDE_CURSOR: &str = "\x1b[?25l";
const SHOW_CURSOR: &str = "\x1b[?25h";
const BEGIN_SYNC: &str = "\x1b[?2026h";
const END_SYNC: &str = "\x1b[?2026l";
/// Reset the style, then erase to the end of the line in the default colours.
const END_ROW: &str = "\x1b[0m\x1b[K";
/// Erase everything below the cursor.
const ERASE_BELOW: &str = "\x1b[J";
/// Clear the screen, home, then clear the scrollback (the full redraw).
pub const CLEAR_ALL: &str = "\x1b[2J\x1b[H\x1b[3J";

/// Max commit rows/bytes kept inside one DEC 2026 sync block so normal single-cell commits never flash the live
/// region blank, while large replays still stream commits outside sync.
const SYNC_COMMIT_MAX_ROWS: usize = 32;
const SYNC_COMMIT_MAX_BYTES: usize = 8 * 1024;
/// Scratch buffer capacity retained between frames; larger peak replay buffers shrink back to this cap.
const SCRATCH_RETAIN_CAP: usize = 64 * 1024;

/// One frame of the live area: its encoded rows and where the cursor goes.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct Live {
    pub rows: Vec<String>,
    /// The cursor the focused input asked for, in live-row coordinates.
    pub cursor: Option<Position>,
}

/// The rows the terminal shows below the scrollback, and where the cursor is among them.
#[derive(Debug, Clone, Default)]
pub struct InlineScreen {
    /// The live rows on screen now, encoded; the first is the row the output continues on.
    rows: Vec<String>,
    /// The live row the terminal cursor was left on.
    cursor_row: usize,
    /// The cursor was shown at the last frame's caret.
    cursor: Option<Position>,
    /// Whether the cursor was left hidden on the last emitted frame.
    cursor_hidden: bool,
    /// Screen rows: the live area never takes more.
    height: u16,
    /// The bytes of the last frame's escape sequences, kept to build the next without growing again.
    scratch: String,
}

impl InlineScreen {
    pub fn new(height: u16) -> Self {
        Self {
            height: height.max(1),
            ..Self::default()
        }
    }

    /// The screen's height changed: the live area keeps to it from the next frame.
    pub fn set_height(&mut self, height: u16) {
        self.height = height.max(1);
    }

    /// The bytes that write `commits` once, above the live area, then show `live`: only the rows that differ are
    /// written again. `None` when nothing changed. With `hide_cursor` the cursor still moves to the caret
    /// (where an IME composes) but stays hidden.
    pub fn frame(
        &mut self,
        commits: &[String],
        live: &Live,
        hide_cursor: bool,
        synchronized: bool,
    ) -> Option<Vec<u8>> {
        let keep = usize::from(self.height);
        let skip = live.rows.len().saturating_sub(keep);
        let rows = &live.rows[skip..];
        let cursor = live.cursor.and_then(|at| {
            let y = usize::from(at.y).checked_sub(skip)?;
            (y < rows.len()).then(|| Position::new(at.x, u16::try_from(y).unwrap_or(0)))
        });
        let first = if commits.is_empty() {
            self.rows
                .iter()
                .zip(rows)
                .position(|(old, new)| old != new)
                .unwrap_or_else(|| self.rows.len().min(rows.len()))
        } else {
            0
        };
        let unchanged = commits.is_empty() && first == rows.len() && self.rows.len() == rows.len();
        let want_hidden = cursor.is_none() || hide_cursor;
        if unchanged && cursor == self.cursor && want_hidden == self.cursor_hidden {
            return None;
        }
        let mut out = std::mem::take(&mut self.scratch);
        out.clear();
        // Large commits (e.g. a resize replay) are unbounded history: a synchronized update holds the terminal's
        // output back until it ends, so large bursts go between two small updates. Normal small commits stay inside
        // one sync block with the live redraw so the terminal never flashes the live region blank.
        let committing = !commits.is_empty();
        let mut commits = commits;
        let split_sync = synchronized
            && committing
            && (commits.len() > SYNC_COMMIT_MAX_ROWS
                || commits.iter().map(String::len).sum::<usize>() > SYNC_COMMIT_MAX_BYTES);
        if split_sync {
            out.push_str(BEGIN_SYNC);
            out.push_str(HIDE_CURSOR);
            out.push('\r');
            move_rows(&mut out, self.cursor_row, 0);
            out.push_str(ERASE_BELOW);
            out.push_str(END_SYNC);
            self.cursor_row = 0;
            for row in commits {
                out.push_str(row);
                out.push_str(END_ROW);
                out.push_str("\r\n");
            }
            commits = &[];
        }
        if synchronized {
            out.push_str(BEGIN_SYNC);
        }
        out.push_str(HIDE_CURSOR);
        out.push('\r');
        let spans = !committing && !rows.is_empty() && !self.rows.is_empty();
        if !unchanged && spans {
            self.write_spans(&mut out, rows);
        } else if !unchanged {
            // From the row the cursor is on to the first row to write: rows above the old last row exist on screen; a
            // row past it is made by a line feed, which scrolls at the bottom.
            let target = if first > 0 && first == self.rows.len() {
                first - 1
            } else {
                first
            };
            move_rows(&mut out, self.cursor_row, target);
            if target < first {
                out.push_str("\r\n");
            }
            for row in commits {
                out.push_str(row);
                out.push_str(END_ROW);
                out.push_str("\r\n");
            }
            for (index, row) in rows.iter().enumerate().skip(first) {
                if index > first {
                    out.push_str("\r\n");
                }
                out.push_str(row);
                out.push_str(END_ROW);
            }
            out.push_str(ERASE_BELOW);
            self.cursor_row = if first < rows.len() {
                rows.len() - 1
            } else if rows.is_empty() {
                // Only commits, or every live row gone: the cursor is on the row the output continues on.
                0
            } else {
                // A shrink to a prefix: the erase ran from the first removed row; step back onto the last kept one.
                move_rows(&mut out, first, rows.len() - 1);
                rows.len() - 1
            };
            self.rows = rows.to_vec();
        }
        if let Some(at) = cursor {
            move_rows(&mut out, self.cursor_row, usize::from(at.y));
            out.push('\r');
            if at.x > 0 {
                let _ = write!(out, "\x1b[{}C", at.x);
            }
            self.cursor_row = usize::from(at.y);
            if !hide_cursor {
                out.push_str(SHOW_CURSOR);
            }
        }
        self.cursor = cursor;
        self.cursor_hidden = want_hidden;
        if synchronized {
            out.push_str(END_SYNC);
        }
        let bytes = out.as_bytes().to_vec();
        out.clear();
        if out.capacity() > SCRATCH_RETAIN_CAP {
            out.shrink_to(SCRATCH_RETAIN_CAP);
        }
        self.scratch = out;
        Some(bytes)
    }

    /// Writes only the rows of `rows` that differ from the rows on screen, each where it is (a cursor move, the row,
    /// an erase to its end); rows past the old last one are made by line feeds, rows removed below are erased. The
    /// kept rows are updated in place. Both lists are not empty.
    fn write_spans(&mut self, out: &mut String, rows: &[String]) {
        let shared = self.rows.len().min(rows.len());
        for (index, row) in rows.iter().enumerate().take(shared) {
            if self.rows[index] == *row {
                continue;
            }
            move_rows(out, self.cursor_row, index);
            out.push('\r');
            out.push_str(row);
            out.push_str(END_ROW);
            self.cursor_row = index;
            self.rows[index].clone_from(row);
        }
        if rows.len() > self.rows.len() {
            move_rows(out, self.cursor_row, self.rows.len() - 1);
            for row in &rows[self.rows.len()..] {
                out.push_str("\r\n");
                out.push_str(row);
                out.push_str(END_ROW);
            }
            self.rows.extend_from_slice(&rows[self.rows.len()..]);
            self.cursor_row = rows.len() - 1;
        } else if rows.len() < self.rows.len() {
            move_rows(out, self.cursor_row, rows.len());
            out.push('\r');
            out.push_str(ERASE_BELOW);
            move_rows(out, rows.len(), rows.len() - 1);
            self.rows.truncate(rows.len());
            self.cursor_row = rows.len() - 1;
        }
    }

    /// The bytes that erase the live rows and leave the cursor where they started (exit, suspend, `$EDITOR`): the next
    /// frame draws them again from there.
    pub fn erase(&mut self) -> Vec<u8> {
        let mut out = String::from("\r");
        move_rows(&mut out, self.cursor_row, 0);
        out.push_str(ERASE_BELOW);
        self.forget();
        out.into_bytes()
    }

    /// The bytes that clear the screen and the scrollback before everything is written again at `height` rows.
    pub fn replay(&mut self, height: u16) -> Vec<u8> {
        self.forget();
        self.height = height.max(1);
        CLEAR_ALL.as_bytes().to_vec()
    }

    /// Nothing is on screen any more: the next frame starts on the cursor's row.
    pub fn forget(&mut self) {
        self.rows.clear();
        self.cursor_row = 0;
        self.cursor = None;
        self.cursor_hidden = false;
    }
}

/// Moves the cursor from live row `from` to live row `to` (both on screen).
fn move_rows(out: &mut String, from: usize, to: usize) {
    if to > from {
        let _ = write!(out, "\x1b[{}B", to - from);
    } else if from > to {
        let _ = write!(out, "\x1b[{}A", from - to);
    }
}

/// A cell that draws nothing: a space in the default style.
fn is_blank(cell: &Cell) -> bool {
    cell.symbol() == " "
        && cell.diff_option == CellDiffOption::None
        && matches!(cell.bg, Color::Reset)
        && !cell
            .modifier
            .intersects(Modifier::REVERSED | Modifier::UNDERLINED | Modifier::CROSSED_OUT)
}

/// Row `y` of `buf` as terminal bytes, without trailing blank cells: styles as SGR, a wide character's second column
/// skipped, OSC 8 links (kept in the cell symbols) as they are. Ends in the style it set; the caller resets.
pub fn encode_row(buf: &Buffer, y: u16) -> String {
    let area = buf.area;
    if y < area.top() || y >= area.bottom() {
        return String::new();
    }
    let end = (area.left()..area.right())
        .rev()
        .find(|&x| !is_blank(&buf[(x, y)]))
        .map_or(area.left(), |x| x + 1);
    let mut out = String::with_capacity(usize::from(end.saturating_sub(area.left())) * 2);
    let mut style: Option<Style> = None;
    let mut x = area.left();
    while x < end {
        let cell = &buf[(x, y)];
        let cell_style = cell.style();
        if style != Some(cell_style) {
            out.push_str("\x1b[0m");
            out.push_str(&ansi(SetStyle(cell_style.into_crossterm())));
            style = Some(cell_style);
        }
        let (symbol, width) = match cell.diff_option {
            // Covered by something drawn by an escape sequence (graphics): nothing of its own to write.
            CellDiffOption::Skip => (" ", 1),
            CellDiffOption::ForcedWidth(width) => (cell.symbol(), usize::from(width.get())),
            _ => (cell.symbol(), visible_width(cell.symbol())),
        };
        out.push_str(symbol);
        // A wide character covers the next columns: their cells hold nothing to write.
        let width = width.max(1);
        x = x.saturating_add(u16::try_from(width).unwrap_or(1));
    }
    out
}

/// The columns a cell symbol takes, ignoring an OSC 8 link around it.
fn visible_width(symbol: &str) -> usize {
    if !symbol.contains('\x1b') {
        return symbol.width();
    }
    let mut width = 0;
    let mut rest = symbol;
    while let Some(start) = rest.find("\x1b]") {
        width += rest[..start].width();
        let tail = &rest[start..];
        let end = tail.find("\x1b\\").map_or(tail.len(), |at| at + 2);
        rest = &tail[end..];
    }
    width + rest.width()
}

/// Every row of `area` in `buf`, encoded.
pub fn encode_rows(buf: &Buffer, area: Rect) -> Vec<String> {
    (area.top()..area.bottom())
        .map(|y| encode_row(buf, y))
        .collect()
}

/// Every row of `area` in `buf`, encoded, reusing `prev_rows` for rows whose cells match `prev` identically.
pub fn encode_rows_diff(
    buf: &Buffer,
    prev: Option<&Buffer>,
    prev_area: Rect,
    prev_rows: &mut Vec<String>,
    area: Rect,
) {
    let reusable = prev.filter(|p| {
        p.area == buf.area && prev_area == area && prev_rows.len() == usize::from(area.height)
    });
    prev_rows.resize_with(usize::from(area.height), String::new);
    for (row, y) in prev_rows.iter_mut().zip(area.top()..area.bottom()) {
        if reusable.is_none_or(|old| !rows_equal(buf, old, area.left()..area.right(), y)) {
            *row = encode_row(buf, y);
        }
    }
}

/// Whether row `y` of `a` and `b` has identical cells across `cols`.
fn rows_equal(a: &Buffer, b: &Buffer, cols: std::ops::Range<u16>, y: u16) -> bool {
    cols.into_iter().all(|x| a[(x, y)] == b[(x, y)])
}

#[cfg(test)]
pub mod tests {
    use std::num::NonZeroU16;

    use ratatui::style::Stylize as _;
    use ratatui::text::Line;

    use super::*;

    pub const COLS: u16 = 20;

    #[test]
    fn unchanged_live_rows_keep_their_storage_until_the_area_changes() {
        let area = Rect::new(0, 0, 8, 2);
        let old = Buffer::with_lines(["constant", "old"]);
        let new = Buffer::with_lines(["constant", "new"]);
        let mut rows = encode_rows(&old, area);
        let first = rows[0].as_ptr();
        encode_rows_diff(&new, Some(&old), area, &mut rows, area);
        assert_eq!(rows, encode_rows(&new, area));
        assert_eq!(rows[0].as_ptr(), first);
        let bottom = Rect::new(0, 1, 8, 1);
        encode_rows_diff(&new, Some(&new), area, &mut rows, bottom);
        assert_eq!(rows, encode_rows(&new, bottom));
    }

    /// A terminal with `rows` rows and a scrollback.
    pub fn terminal(rows: u16) -> vt100::Parser {
        let size = |value: u16| NonZeroU16::new(value).unwrap_or(NonZeroU16::MIN);
        vt100::Parser::new(size(rows), size(COLS), 1000)
    }

    /// Every line the terminal holds, scrollback first, without trailing blank lines.
    pub fn all_lines(parser: &mut vt100::Parser) -> Vec<String> {
        let cols = u16::from(parser.screen().size().1);
        parser.screen_mut().set_scrollback(usize::MAX);
        let held = parser.screen().scrollback();
        let mut lines = Vec::new();
        for offset in (1..=held).rev() {
            parser.screen_mut().set_scrollback(offset);
            lines.extend(parser.screen().rows(0, cols).next());
        }
        parser.screen_mut().set_scrollback(0);
        lines.extend(parser.screen().rows(0, cols));
        while lines.last().is_some_and(|line| line.trim().is_empty()) {
            lines.pop();
        }
        lines
            .iter()
            .map(|line| line.trim_end().to_string())
            .collect()
    }

    /// Lines in scrollback, above the screen.
    fn scrolled(parser: &mut vt100::Parser) -> usize {
        parser.screen_mut().set_scrollback(usize::MAX);
        let held = parser.screen().scrollback();
        parser.screen_mut().set_scrollback(0);
        held
    }

    fn strings(rows: &[&str]) -> Vec<String> {
        rows.iter().map(ToString::to_string).collect()
    }

    fn live(rows: &[&str]) -> Live {
        Live {
            rows: strings(rows),
            cursor: None,
        }
    }

    fn draw(
        parser: &mut vt100::Parser,
        screen: &mut InlineScreen,
        commits: &[&str],
        rows: &[&str],
    ) {
        if let Some(bytes) = screen.frame(&strings(commits), &live(rows), true, true) {
            parser.process(&bytes);
        }
    }

    #[test]
    fn committed_rows_reach_scrollback_once_and_live_rows_redraw_in_place() {
        let mut parser = terminal(6);
        parser.process(b"$ octocode\r\n");
        let mut screen = InlineScreen::new(6);
        draw(
            &mut parser,
            &mut screen,
            &[],
            &["thinking", "> ed", "footer"],
        );
        draw(
            &mut parser,
            &mut screen,
            &[],
            &["thinking", "> edit", "footer"],
        );
        draw(
            &mut parser,
            &mut screen,
            &["one", "two", "three", "four", "five"],
            &["> next", "footer"],
        );
        assert_eq!(
            all_lines(&mut parser),
            [
                "$ octocode",
                "one",
                "two",
                "three",
                "four",
                "five",
                "> next",
                "footer"
            ]
        );
        assert_eq!(
            scrolled(&mut parser),
            2,
            "the oldest rows went to scrollback"
        );
        assert!(!parser.screen().alternate_screen());
        // The live rows go on changing at the bottom; scrollback keeps what was committed.
        draw(&mut parser, &mut screen, &[], &["> next!", "footer 2"]);
        assert_eq!(
            all_lines(&mut parser),
            [
                "$ octocode",
                "one",
                "two",
                "three",
                "four",
                "five",
                "> next!",
                "footer 2"
            ]
        );
    }

    #[test]
    fn one_changed_row_in_a_tall_viewport_writes_that_row_only() {
        let rows: Vec<String> = (0..40)
            .map(|n| format!("row {n:02} {}", "x".repeat(10)))
            .collect();
        let mut screen = InlineScreen::new(40);
        let mut parser = terminal(40);
        let first = Live {
            rows: rows.clone(),
            cursor: None,
        };
        parser.process(&screen.frame(&[], &first, true, true).unwrap());
        for changed in [0, 17, 39] {
            let mut next = rows.clone();
            next[changed] = format!("row {changed:02} changed");
            let bytes = screen
                .frame(
                    &[],
                    &Live {
                        rows: next.clone(),
                        cursor: None,
                    },
                    true,
                    true,
                )
                .unwrap();
            assert!(bytes.len() < 120, "row {changed}: {} bytes", bytes.len());
            parser.process(&bytes);
            let mut expect = terminal(40);
            expect.process(
                next.iter()
                    .map(|row| format!("{row}\x1b[0m"))
                    .collect::<Vec<_>>()
                    .join("\r\n")
                    .as_bytes(),
            );
            assert_eq!(all_lines(&mut parser), all_lines(&mut expect));
            // Back to the first rows for the next case.
            let back = Live {
                rows: rows.clone(),
                cursor: None,
            };
            parser.process(&screen.frame(&[], &back, true, true).unwrap());
        }
    }

    /// Whatever changes between frames (a row, rows added, rows removed), the screen shows the live rows.
    #[test]
    fn span_writes_leave_the_screen_as_a_full_redraw_would() {
        let frames: [&[&str]; 8] = [
            &["a", "b", "c", "d"],
            &["a", "B", "c", "d"],
            &["a", "B", "c", "d", "e", "f"],
            &["z", "B", "c", "d", "e", "f"],
            &["z", "B", "longer row here", "d", "e", "f"],
            &["z", "B", "short", "d", "e", "f"],
            &["z", "B", "short"],
            &["y"],
        ];
        let mut parser = terminal(8);
        let mut screen = InlineScreen::new(8);
        for rows in frames {
            draw(&mut parser, &mut screen, &[], rows);
            assert_eq!(all_lines(&mut parser), rows);
        }
        // With the cursor in the middle of the rows the moves stay relative to it.
        let with_cursor = Live {
            rows: strings(&["y", "> text", "footer"]),
            cursor: Some(Position::new(3, 1)),
        };
        parser.process(&screen.frame(&[], &with_cursor, false, false).unwrap());
        let moved = Live {
            rows: strings(&["y2", "> text", "footer 2"]),
            cursor: Some(Position::new(3, 1)),
        };
        parser.process(&screen.frame(&[], &moved, false, false).unwrap());
        assert_eq!(all_lines(&mut parser), ["y2", "> text", "footer 2"]);
        assert_eq!(parser.screen().cursor_position(), (1, 3));
    }

    #[test]
    fn a_synchronized_update_never_holds_the_commits() {
        let commits: Vec<String> = (0..2000)
            .map(|n| format!("line {n} {}", "x".repeat(200)))
            .collect();
        let mut screen = InlineScreen::new(6);
        screen.frame(&[], &live(&["a", "b"]), true, true).unwrap();
        let bytes = screen
            .frame(&commits, &live(&["c", "d"]), true, true)
            .unwrap();
        let text = String::from_utf8(bytes).unwrap();
        let mut open = false;
        let mut longest = 0;
        let mut start = 0;
        for (at, _) in text.match_indices("\x1b[?2026") {
            if text[at..].starts_with(BEGIN_SYNC) {
                assert!(!open, "updates do not nest");
                open = true;
                start = at;
            } else {
                assert!(open, "an update ends only after it began");
                open = false;
                longest = longest.max(at - start);
            }
        }
        assert!(!open);
        assert!(text.len() > 400_000, "the commits are written");
        assert!(longest < 1_000, "the longest update held {longest} bytes");
    }

    #[test]
    fn small_commits_stay_in_one_sync_block_without_blank_flash() {
        let mut screen = InlineScreen::new(10);
        let current = live(&["editor", "footer"]);
        let _ = screen.frame(&[], &current, false, true);
        let commits = strings(&["done line 1", "done line 2"]);
        let bytes = screen.frame(&commits, &current, false, true).unwrap();
        let text = String::from_utf8(bytes).unwrap();
        assert_eq!(text.matches(BEGIN_SYNC).count(), 1);
        assert_eq!(text.matches(END_SYNC).count(), 1);
        assert!(text.contains("done line 1"));
        assert!(text.contains("editor"));
    }

    #[test]
    fn an_unchanged_frame_writes_nothing() {
        let mut screen = InlineScreen::new(6);
        assert!(screen.frame(&[], &live(&["a", "b"]), true, false).is_some());
        assert!(screen.frame(&[], &live(&["a", "b"]), true, false).is_none());
    }

    #[test]
    fn a_shrinking_live_area_erases_the_rows_it_left() {
        let mut parser = terminal(8);
        let mut screen = InlineScreen::new(8);
        draw(
            &mut parser,
            &mut screen,
            &[],
            &["popup 1", "popup 2", "> edit", "footer"],
        );
        draw(&mut parser, &mut screen, &[], &["popup 1"]);
        assert_eq!(all_lines(&mut parser), ["popup 1"]);
        // Growing again appends below the kept row.
        draw(&mut parser, &mut screen, &[], &["popup 1", "> edit"]);
        assert_eq!(all_lines(&mut parser), ["popup 1", "> edit"]);
    }

    #[test]
    fn a_live_area_taller_than_the_screen_keeps_its_bottom_rows() {
        let mut parser = terminal(3);
        let mut screen = InlineScreen::new(3);
        draw(&mut parser, &mut screen, &[], &["a", "b", "c", "d", "e"]);
        assert_eq!(all_lines(&mut parser), ["c", "d", "e"]);
        // Nothing went to scrollback that a later frame could not reach.
        assert_eq!(scrolled(&mut parser), 0);
        draw(&mut parser, &mut screen, &[], &["x"]);
        assert_eq!(all_lines(&mut parser), ["x"]);
    }

    #[test]
    fn the_cursor_sits_at_the_caret_and_the_next_frame_starts_from_there() {
        let mut parser = terminal(6);
        let mut screen = InlineScreen::new(6);
        let frame = Live {
            rows: strings(&["reply", "> abc", "footer"]),
            cursor: Some(Position::new(5, 1)),
        };
        let bytes = screen.frame(&[], &frame, false, false).unwrap_or_default();
        parser.process(&bytes);
        assert_eq!(parser.screen().cursor_position(), (1, 5));
        assert!(!parser.screen().hide_cursor());
        draw(&mut parser, &mut screen, &["reply"], &["> abc", "footer"]);
        assert_eq!(all_lines(&mut parser), ["reply", "> abc", "footer"]);
    }

    #[test]
    fn erasing_clears_the_live_rows_and_the_next_frame_draws_them_again_in_place() {
        let mut parser = terminal(6);
        parser.process(b"$ octocode\r\n");
        let mut screen = InlineScreen::new(6);
        draw(&mut parser, &mut screen, &["done"], &["> edit", "footer"]);
        parser.process(&screen.erase());
        assert_eq!(all_lines(&mut parser), ["$ octocode", "done"]);
        assert_eq!(parser.screen().cursor_position(), (2, 0));
        draw(&mut parser, &mut screen, &[], &["> edit", "footer"]);
        assert_eq!(
            all_lines(&mut parser),
            ["$ octocode", "done", "> edit", "footer"]
        );
    }

    #[test]
    fn exit_commits_the_rest_and_leaves_the_cursor_on_a_fresh_line() {
        let mut parser = terminal(6);
        let mut screen = InlineScreen::new(6);
        draw(
            &mut parser,
            &mut screen,
            &["done"],
            &["half a reply", "> edit", "footer"],
        );
        let bytes = screen
            .frame(&strings(&["half a reply"]), &Live::default(), true, false)
            .unwrap_or_default();
        parser.process(&bytes);
        assert_eq!(all_lines(&mut parser), ["done", "half a reply"]);
        assert_eq!(parser.screen().cursor_position(), (2, 0));
    }

    #[test]
    fn a_replay_clears_the_screen_and_the_scrollback() {
        let mut parser = terminal(3);
        let mut screen = InlineScreen::new(3);
        draw(&mut parser, &mut screen, &["a", "b", "c", "d"], &["> edit"]);
        assert!(scrolled(&mut parser) > 0);
        parser.process(&screen.replay(4));
        draw(&mut parser, &mut screen, &["a", "b"], &["> wider"]);
        assert_eq!(all_lines(&mut parser), ["a", "b", "> wider"]);
        assert_eq!(scrolled(&mut parser), 0);
    }

    #[test]
    fn a_row_keeps_its_styles_and_wide_characters_and_drops_trailing_blanks() {
        // The encoder caches colour globally. Exercise both policies in isolated processes
        // without changing the environment or style settings of other tests.
        const CHILD: &str = "OCTOCODE_TEST_ROW_COLORS";
        let Ok(force) = std::env::var(CHILD) else {
            for force in ["0", "1"] {
                let output = std::process::Command::new(std::env::current_exe().expect("test binary"))
                    .args(["--exact", "terminal::inline::tests::a_row_keeps_its_styles_and_wide_characters_and_drops_trailing_blanks","--nocapture"])
                    .env(CHILD, force)
                    .env("NO_COLOR", "1")
                    .env("FORCE_COLOR", force)
                    .output().expect("run encoder fixture");
                assert!(
                    output.status.success(),
                    "{}",
                    String::from_utf8_lossy(&output.stderr)
                );
                assert!(String::from_utf8_lossy(&output.stdout).contains("1 passed"));
            }
            return;
        };
        crate::terminal::configure_colors();
        let mut buf = Buffer::empty(Rect::new(0, 0, COLS, 1));
        buf.set_line(
            0,
            0,
            &Line::from(vec!["ok ".bold(), "日本".red(), " x".into()]),
            COLS,
        );
        let row = encode_row(&buf, 0);
        let mut parser = terminal(2);
        parser.process(row.as_bytes());
        assert_eq!(all_lines(&mut parser), ["ok 日本 x"]);
        let screen = parser.screen();
        assert!(screen.cell(0, 0).is_some_and(vt100::Cell::bold));
        assert_eq!(
            screen.cell(0, 3).map(vt100::Cell::fgcolor),
            Some(if force == "1" {
                vt100::Color::Idx(1)
            } else {
                vt100::Color::Default
            })
        );
        assert_eq!(screen.cell(0, 8).map(vt100::Cell::contents), Some("x"));
        assert!(!row.ends_with(' '), "trailing blanks are not written");
    }

    #[test]
    fn hide_cursor_flip_on_unchanged_frame_emits_hide_and_show() {
        let mut screen = InlineScreen::new(4);
        let live = Live {
            rows: vec!["> hi".to_string()],
            cursor: Some(Position::new(4, 0)),
        };
        let first = screen
            .frame(&[], &live, false, false)
            .expect("initial draw");
        assert!(String::from_utf8_lossy(&first).contains(SHOW_CURSOR));
        // Unchanged frame with same hide_cursor produces None.
        assert!(screen.frame(&[], &live, false, false).is_none());
        // Flipping hide_cursor false -> true must emit HIDE_CURSOR without SHOW_CURSOR.
        let hidden = screen
            .frame(&[], &live, true, false)
            .expect("hide cursor frame");
        let hidden_str = String::from_utf8_lossy(&hidden);
        assert!(hidden_str.contains(HIDE_CURSOR));
        assert!(!hidden_str.contains(SHOW_CURSOR));
        // Flipping back true -> false emits SHOW_CURSOR again.
        let shown = screen
            .frame(&[], &live, false, false)
            .expect("show cursor frame");
        assert!(String::from_utf8_lossy(&shown).contains(SHOW_CURSOR));
    }
}
