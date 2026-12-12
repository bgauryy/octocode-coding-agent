//! `RichBlock::Table`: a grid for modals and ToolDisplay table blocks (not Markdown tables, which stay line-based).
//!
//! Cells wrap to their column (ratatui's `Row::height` truncates, so the block lays out
//! itself); column widths follow the content with a water-fill when the grid is wider than the area; columns align
//! left, center or right; the header is bold in the heading colour; `selected` highlights one data row (modal grids).

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use serde::Deserialize;

use crate::text::str_width;
use crate::text::wrap::wrap_text;
use crate::theme::Token;
use crate::ui::component::Ctx;
use crate::ui::design::space;

/// Column alignment.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Align {
    #[default]
    Left,
    Center,
    Right,
}

#[derive(Debug, Clone, PartialEq, Default, Deserialize)]
#[serde(default)]
pub struct TableBlock {
    pub text: String,
    pub header: Vec<String>,
    pub rows: Vec<Vec<String>>,
    pub align: Vec<Align>,
    /// A data row to highlight (modal grids).
    pub selected: Option<usize>,
}

/// A laid-out grid: column widths and the wrapped lines of every cell.
struct Grid {
    widths: Vec<u16>,
    /// Header row (when present) then data rows; each cell is its wrapped lines.
    rows: Vec<Vec<Vec<String>>>,
    has_header: bool,
}

fn cell(row: &[String], column: usize) -> &str {
    row.get(column).map_or("", String::as_str)
}

impl Grid {
    fn row_height(row: &[Vec<String>]) -> u16 {
        let lines = row.iter().map(Vec::len).max().unwrap_or(1).max(1);
        u16::try_from(lines).unwrap_or(u16::MAX)
    }

    fn height(&self) -> u16 {
        self.rows
            .iter()
            .map(|row| Self::row_height(row))
            .fold(0u16, u16::saturating_add)
    }
}

/// The widest line of `text`, and its longest word (the narrowest a column can wrap to without breaking words).
fn measure(text: &str) -> (usize, usize) {
    let mut widest = 0;
    let mut longest_word = 0;
    for line in text.lines() {
        widest = widest.max(str_width(line));
        for word in line.split_whitespace() {
            longest_word = longest_word.max(str_width(word));
        }
    }
    (widest, longest_word)
}

/// Column widths for `available` cells: natural widths when they fit, else a water-fill. Every column keeps at
/// least its longest word (capped) while that fits, and the surplus goes to the columns whose content is widest
/// first, so narrow columns stay whole.
fn water_fill(natural: &[usize], words: &[usize], available: usize) -> Vec<usize> {
    if natural.iter().sum::<usize>() <= available {
        return natural.to_vec();
    }
    let floors: Vec<usize> = natural
        .iter()
        .zip(words)
        .map(|(natural, word)| (*natural).min((*word).clamp(1, 12)))
        .collect();
    if floors.iter().sum::<usize>() >= available {
        // Not even the floors fit: shrink the widest columns until the sum is `available` (each at least 1).
        let mut widths = floors;
        while widths.iter().sum::<usize>() > available {
            let Some((index, _)) = widths
                .iter()
                .enumerate()
                .filter(|(_, width)| **width > 1)
                .max_by_key(|(_, width)| **width)
            else {
                break;
            };
            widths[index] -= 1;
        }
        return widths;
    }
    // The highest level `L` where sum(min(natural, max(L, floor))) fits (the sum grows with `L`: binary search,
    // so a cell holding a long log line costs no more than a short one).
    let total = |level: usize| -> usize {
        natural
            .iter()
            .zip(&floors)
            .map(|(natural, floor)| (*natural).min(level.max(*floor)))
            .sum()
    };
    let (mut best, mut high) = (1usize, natural.iter().copied().max().unwrap_or(1));
    while best < high {
        let middle = best + (high - best).div_ceil(2);
        if total(middle) <= available {
            best = middle;
        } else {
            high = middle - 1;
        }
    }
    let mut widths: Vec<usize> = natural
        .iter()
        .zip(&floors)
        .map(|(natural, floor)| (*natural).min(best.max(*floor)))
        .collect();
    // Hand the rounding remainder to the widest still-truncated columns.
    let mut spare = available.saturating_sub(widths.iter().sum());
    while spare > 0 {
        let Some(index) = (0..widths.len())
            .filter(|index| widths[*index] < natural[*index])
            .max_by_key(|index| natural[*index] - widths[*index])
        else {
            break;
        };
        widths[index] += 1;
        spare -= 1;
    }
    widths
}

impl TableBlock {
    fn columns(&self) -> usize {
        self.rows
            .iter()
            .map(Vec::len)
            .chain(std::iter::once(self.header.len()))
            .max()
            .unwrap_or(0)
    }

    fn grid(&self, width: u16) -> Grid {
        let columns = self.columns();
        let has_header = !self.header.is_empty();
        let all: Vec<&[String]> = if has_header {
            std::iter::once(self.header.as_slice())
                .chain(self.rows.iter().map(Vec::as_slice))
                .collect()
        } else {
            self.rows.iter().map(Vec::as_slice).collect()
        };
        let mut natural = vec![1usize; columns];
        let mut words = vec![1usize; columns];
        for row in &all {
            for column in 0..columns {
                let (widest, word) = measure(cell(row, column));
                natural[column] = natural[column].max(widest);
                words[column] = words[column].max(word);
            }
        }
        let gaps = space::GAP * columns.saturating_sub(1);
        let available = usize::from(width).saturating_sub(gaps).max(columns);
        let widths = water_fill(&natural, &words, available);
        let rows = all
            .iter()
            .map(|row| {
                (0..columns)
                    .map(|column| {
                        let text = cell(row, column);
                        let limit = widths[column].max(1);
                        let lines = wrap_text(text, limit);
                        if lines.is_empty() {
                            vec![String::new()]
                        } else {
                            lines
                        }
                    })
                    .collect()
            })
            .collect();
        Grid {
            widths: widths
                .into_iter()
                .map(|width| u16::try_from(width).unwrap_or(u16::MAX))
                .collect(),
            rows,
            has_header,
        }
    }

    /// Wrapped row heights summed: header plus data rows at `width`.
    pub fn desired_height(&self, width: u16) -> u16 {
        if self.columns() == 0 {
            return 0;
        }
        self.grid(width).height()
    }

    fn alignment(&self, column: usize) -> Align {
        self.align.get(column).copied().unwrap_or_default()
    }

    pub fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer) {
        if self.columns() == 0 || area.width == 0 || area.height == 0 {
            return;
        }
        let grid = self.grid(area.width);
        let body = ctx.theme.style(Token::Text);
        let header_style = ctx.theme.bold(Token::MdHeading);
        let mut y = area.y;
        for (index, row) in grid.rows.iter().enumerate() {
            let height = Grid::row_height(row);
            let is_header = grid.has_header && index == 0;
            let data_index = index.saturating_sub(usize::from(grid.has_header));
            let highlighted = !is_header && self.selected == Some(data_index);
            let mut style = if is_header { header_style } else { body };
            if highlighted {
                style = style.patch(crate::ui::design::selected_row_style(ctx.theme));
            }
            for line in 0..height {
                let row_y = y.saturating_add(line);
                if row_y >= area.bottom() {
                    return;
                }
                if highlighted {
                    for x in area.left()..area.right() {
                        buf[(x, row_y)].set_style(style);
                    }
                }
                let mut x = area.x;
                for (column, cell) in row.iter().enumerate() {
                    let column_width = grid.widths[column];
                    let text = cell.get(usize::from(line)).map_or("", String::as_str);
                    let pad = usize::from(column_width).saturating_sub(str_width(text));
                    let (left, _right) = match self.alignment(column) {
                        Align::Left => (0, pad),
                        Align::Right => (pad, 0),
                        Align::Center => (pad / 2, pad - pad / 2),
                    };
                    let start = x.saturating_add(u16::try_from(left).unwrap_or(0));
                    if start < area.right() {
                        buf.set_stringn(
                            start,
                            row_y,
                            text,
                            usize::from(area.right() - start).min(usize::from(column_width)),
                            style,
                        );
                    }
                    x = x
                        .saturating_add(column_width)
                        .saturating_add(space::GAP as u16);
                }
            }
            y = y.saturating_add(height);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::Store;
    use crate::theme::Theme;
    use std::time::Instant;

    fn rows(buf: &Buffer) -> Vec<String> {
        (0..buf.area.height)
            .map(|y| {
                let mut line = String::new();
                let mut x = 0;
                while x < buf.area.width {
                    let symbol = buf[(x, y)].symbol();
                    x += u16::try_from(str_width(symbol)).unwrap_or(1).max(1);
                    line.push_str(symbol);
                }
                line.trim_end().to_string()
            })
            .collect()
    }

    fn table(header: &[&str], data: &[&[&str]], align: Vec<Align>) -> TableBlock {
        TableBlock {
            text: String::new(),
            header: header.iter().map(ToString::to_string).collect(),
            rows: data
                .iter()
                .map(|row| row.iter().map(ToString::to_string).collect())
                .collect(),
            align,
            selected: None,
        }
    }

    fn draw(block: &TableBlock, width: u16) -> Buffer {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let height = block.desired_height(width);
        let mut buf = Buffer::empty(Rect::new(0, 0, width, height.max(1)));
        block.render(&ctx, Rect::new(0, 0, width, height), &mut buf);
        buf
    }

    #[test]
    fn natural_widths_align_columns() {
        let block = table(
            &["name", "n"],
            &[&["alpha", "1"], &["be", "22"]],
            vec![Align::Left, Align::Right],
        );
        assert_eq!(block.desired_height(40), 3);
        assert_eq!(
            rows(&draw(&block, 40)),
            vec!["name    n", "alpha   1", "be     22"]
        );
    }

    #[test]
    fn wraps_cells_and_grows_the_row_height() {
        let block = table(&["a", "b"], &[&["one two three four", "x"]], vec![]);
        let wide = block.desired_height(40);
        let narrow = block.desired_height(12);
        assert_eq!(wide, 2);
        assert!(narrow > wide, "{narrow} > {wide}");
        let lines = rows(&draw(&block, 12));
        assert_eq!(lines.len(), usize::from(narrow));
        assert!(lines.iter().all(|line| str_width(line) <= 12), "{lines:?}");
    }

    #[test]
    fn narrow_columns_stay_whole_while_wide_ones_shrink() {
        let natural = [3usize, 40];
        let words = [3usize, 6];
        let widths = water_fill(&natural, &words, 20);
        assert_eq!(widths[0], 3);
        assert_eq!(widths.iter().sum::<usize>(), 20);
    }

    #[test]
    fn extreme_narrowness_never_exceeds_the_area() {
        let block = table(
            &["alpha", "beta", "gamma"],
            &[&["aaaaaaaa", "bbbbbbbb", "cccccccc"]],
            vec![],
        );
        for width in [3u16, 5, 9] {
            let buf = draw(&block, width);
            assert!(
                rows(&buf)
                    .iter()
                    .all(|line| str_width(line) <= usize::from(width))
            );
        }
    }

    #[test]
    fn centers_and_handles_wide_characters() {
        let block = table(&["列"], &[&["日本語"], &["a"]], vec![Align::Center]);
        let lines = rows(&draw(&block, 20));
        assert_eq!(lines[1], "日本語");
        assert_eq!(lines[2], "  a");
        assert_eq!(lines[0], "  列");
    }

    #[test]
    fn highlights_the_selected_row() {
        let mut block = table(&["a"], &[&["x"], &["y"]], vec![]);
        block.selected = Some(1);
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut buf = Buffer::empty(Rect::new(0, 0, 6, 3));
        block.render(&ctx, Rect::new(0, 0, 6, 3), &mut buf);
        assert_eq!(buf[(5, 2)].bg, theme.bg(Token::SelectedBg));
        assert_ne!(buf[(5, 1)].bg, theme.bg(Token::SelectedBg));
    }

    #[test]
    fn wide_characters_and_long_cells_at_narrow_widths() {
        let long = "x".repeat(20_000);
        let block = table(
            &["名前", "note"],
            &[&["日本語🙂", long.as_str()], &["a", "b"]],
            vec![Align::Right, Align::Center],
        );
        for width in [4u16, 7, 16, 60] {
            let height = block.desired_height(width);
            let buf = draw(&block, width);
            assert_eq!(buf.area.height, height.max(1));
            for line in rows(&buf) {
                assert!(str_width(&line) <= usize::from(width), "{width}: {line:?}");
            }
            // The short row is still there, whole, at the bottom.
            let last = rows(&buf).pop().unwrap_or_default();
            assert!(
                last.contains('a') && last.contains('b'),
                "{width}: {last:?}"
            );
        }
        // The long column takes the room; the wide-character column keeps its longest word.
        let widths = water_fill(&[8, 20_000], &[8, 20_000], 40);
        assert_eq!(widths, vec![8, 32]);
    }

    #[test]
    fn empty_table_has_no_height() {
        assert_eq!(TableBlock::default().desired_height(30), 0);
    }
}
