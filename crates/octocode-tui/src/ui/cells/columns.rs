//! Column helpers (`theme/columns.ts`): text laid out in columns for a width, shared by every surface that prints a
//! table or a label/value list as plain text (`notice.rs` cuts its `label  value` rows with it).
//!
//! A row is never wrapped: when the rows are wider than `width`, the widest column that may
//! flex is cut with an ellipsis (down to `CUT_FLOOR` cells) until they fit, and a row that is still too wide is cut at
//! the edge. Without a width nothing is cut. Widths are terminal cells (wide characters count two).

use crate::text::{pad_end, pad_start, str_width, truncate};

/// The narrowest a cut column gets: a few characters and the ellipsis.
pub const CUT_FLOOR: usize = 4;

/// Which side of a column the text sits on.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Align {
    Left,
    Right,
}

/// How to lay rows out.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ColumnsOptions {
    /// Terminal cells available to a row, indent included. `None`: rows keep their natural width.
    pub width: Option<usize>,
    /// Spaces between columns.
    pub gap: usize,
    /// Text before every row.
    pub indent: String,
    /// Columns padded on the left instead (numbers).
    pub right: Vec<usize>,
    /// Least width of each column, by index: rows printed apart can keep the same columns.
    pub min: Vec<usize>,
    /// Columns that may be cut to fit, by index. `None`: all of them.
    pub flex: Option<Vec<usize>>,
}

impl Default for ColumnsOptions {
    fn default() -> Self {
        Self {
            width: None,
            gap: 2,
            indent: String::new(),
            right: Vec::new(),
            min: Vec::new(),
            flex: None,
        }
    }
}

fn pad(text: &str, width: usize, align: Align) -> String {
    match align {
        Align::Left => pad_end(text, width),
        Align::Right => pad_start(text, width),
    }
}

/// `text` as exactly `width` cells: cut with an ellipsis when wider, padded when narrower.
pub fn fit_cell(text: &str, width: usize, align: Align) -> String {
    pad(&truncate(text, width), width, align)
}

fn natural_widths(rows: &[Vec<String>], min: &[usize]) -> Vec<usize> {
    let count = rows.iter().map(Vec::len).max().unwrap_or(0);
    (0..count)
        .map(|column| {
            rows.iter()
                .map(|row| row.get(column).map_or(0, |cell| str_width(cell)))
                .chain(std::iter::once(min.get(column).copied().unwrap_or(0)))
                .max()
                .unwrap_or(0)
        })
        .collect()
}

/// The width of each column after cutting the widest flexible one until the row fits `width`.
pub fn column_widths(rows: &[Vec<String>], options: &ColumnsOptions) -> Vec<usize> {
    let mut widths = natural_widths(rows, &options.min);
    let Some(width) = options.width else {
        return widths;
    };
    if widths.is_empty() {
        return widths;
    }
    let gaps = options.gap * (widths.len() - 1);
    let budget = width as isize - str_width(&options.indent) as isize - gaps as isize;
    let candidates: Vec<usize> = options
        .flex
        .clone()
        .unwrap_or_else(|| (0..widths.len()).collect())
        .into_iter()
        .filter(|column| *column < widths.len())
        .collect();
    let mut excess = widths.iter().sum::<usize>() as isize - budget;
    while excess > 0 {
        let mut widest: Option<usize> = None;
        for column in &candidates {
            let floor = widths[*column].min(CUT_FLOOR);
            if widths[*column] > floor && widest.is_none_or(|best| widths[*column] > widths[best]) {
                widest = Some(*column);
            }
        }
        let Some(widest) = widest else {
            break;
        };
        let floor = widths[widest].min(CUT_FLOOR);
        let cut = (excess as usize).min(widths[widest] - floor);
        widths[widest] -= cut;
        excess -= cut as isize;
    }
    widths
}

/// One line per row: cells padded to their column (the last column is left as it is unless it is right-aligned),
/// joined by `gap` spaces, after `indent`, with trailing spaces removed.
pub fn column_rows(rows: &[Vec<String>], options: &ColumnsOptions) -> Vec<String> {
    let widths = column_widths(rows, options);
    let last = widths.len().saturating_sub(1);
    rows.iter()
        .map(|row| {
            let line = widths
                .iter()
                .enumerate()
                .map(|(column, column_width)| {
                    let cell = row.get(column).map_or("", String::as_str);
                    let align = if options.right.contains(&column) {
                        Align::Right
                    } else {
                        Align::Left
                    };
                    if column == last && align == Align::Left {
                        if str_width(cell) > *column_width {
                            truncate(cell, *column_width).into_owned()
                        } else {
                            cell.to_string()
                        }
                    } else {
                        fit_cell(cell, *column_width, align)
                    }
                })
                .collect::<Vec<_>>()
                .join(&" ".repeat(options.gap));
            let text = format!("{}{line}", options.indent).trim_end().to_string();
            match options.width {
                Some(width) => truncate(&text, width).into_owned(),
                None => text,
            }
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rows(data: &[&[&str]]) -> Vec<Vec<String>> {
        data.iter()
            .map(|row| row.iter().map(|cell| (*cell).to_string()).collect())
            .collect()
    }

    #[test]
    fn pads_columns_to_their_widest_cell_and_trims_the_end() {
        let table = rows(&[
            &["name", "kind", "size"],
            &["a", "file", "12"],
            &["longer", "dir", "3"],
        ]);
        let lines = column_rows(&table, &ColumnsOptions::default());
        assert_eq!(lines[0], "name    kind  size");
        assert_eq!(lines[1], "a       file  12");
        assert_eq!(lines[2], "longer  dir   3");
    }

    #[test]
    fn right_aligned_columns_pad_on_the_left() {
        let table = rows(&[&["a", "1"], &["b", "100"]]);
        let options = ColumnsOptions {
            right: vec![1],
            ..ColumnsOptions::default()
        };
        assert_eq!(column_rows(&table, &options), vec!["a    1", "b  100"]);
    }

    #[test]
    fn cuts_the_widest_column_until_the_rows_fit() {
        let table = rows(&[&["short", "a-very-long-description-here"], &["x", "y"]]);
        let options = ColumnsOptions {
            width: Some(20),
            ..ColumnsOptions::default()
        };
        let lines = column_rows(&table, &options);
        assert!(lines.iter().all(|line| str_width(line) <= 20), "{lines:?}");
        assert!(lines[0].starts_with("short  "));
        assert!(lines[0].ends_with('…'));
        // Without a width nothing is cut.
        assert!(column_rows(&table, &ColumnsOptions::default())[0].ends_with("here"));
    }

    #[test]
    fn a_cut_column_never_goes_below_the_floor() {
        let table = rows(&[&["abcdefgh", "ijklmnop"]]);
        let options = ColumnsOptions {
            width: Some(6),
            ..ColumnsOptions::default()
        };
        let widths = column_widths(&table, &options);
        assert_eq!(widths, vec![CUT_FLOOR, CUT_FLOOR]);
        // The row is still too wide, so it is cut at the edge.
        assert!(str_width(&column_rows(&table, &options)[0]) <= 6);
    }

    #[test]
    fn flex_limits_which_columns_are_cut() {
        let table = rows(&[&["abcdefghij", "klmnopqrst"]]);
        let options = ColumnsOptions {
            width: Some(16),
            flex: Some(vec![1]),
            ..ColumnsOptions::default()
        };
        assert_eq!(column_widths(&table, &options), vec![10, 4]);
    }

    #[test]
    fn wide_characters_count_two_cells() {
        let table = rows(&[&["日本語", "x"], &["ab", "y"]]);
        let lines = column_rows(&table, &ColumnsOptions::default());
        assert_eq!(lines[0], "日本語  x");
        assert_eq!(lines[1], "ab      y");
        assert_eq!(str_width(&fit_cell("日本語", 5, Align::Left)), 5);
    }

    #[test]
    fn tiny_widths_and_empty_rows_never_panic_and_never_overflow() {
        let table = rows(&[&["日本語のファイル", "🦑🦑🦑", "12"], &["a"]]);
        for width in [0usize, 1, 2, 3, 7, 11] {
            let options = ColumnsOptions {
                width: Some(width),
                indent: "    ".to_string(),
                right: vec![2],
                ..ColumnsOptions::default()
            };
            for line in column_rows(&table, &options) {
                assert!(str_width(&line) <= width, "{line:?} at {width}");
            }
        }
        assert!(column_rows(&[], &ColumnsOptions::default()).is_empty());
        assert!(
            column_widths(
                &[],
                &ColumnsOptions {
                    width: Some(3),
                    ..ColumnsOptions::default()
                }
            )
            .is_empty()
        );
        // A wide cut column pads to its width even when a wide character does not fit.
        assert_eq!(fit_cell("日本語", 4, Align::Left), "日… ");
        assert_eq!(fit_cell("日本語", 4, Align::Right), " 日…");
    }
}
