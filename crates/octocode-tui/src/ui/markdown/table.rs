//! Tables: line-based, not the `Table` widget. A port of `packages/tui/src/components/markdown/table.ts`.
//! Column widths start at each column's longest unbroken word (up to 30 cells), the spare width is water-filled, and
//! row rules appear only when some cell wraps. Where the longest words cannot sit side by side each row becomes
//! `Header: value` records; where even one cell per column does not fit the table's source is wrapped instead.

use crate::ui::design::Stress as _;
use ratatui::style::Style;
use ratatui::text::Span;

use super::Cx;
use super::ast::Table;
use super::inline::{Flat, Row, flatten, wrap};
use crate::text::{WrapOptions, str_width, wrap_plain};
use crate::theme::{Token, glyphs};
use crate::ui::design::space;

/// A word up to this wide never breaks while the columns fit; longer ones wrap inside their cell.
const MAX_UNBROKEN_WORD_WIDTH: usize = 30;

fn longest_word(text: &str, cap: usize) -> usize {
    text.split_whitespace()
        .map(str_width)
        .max()
        .unwrap_or(0)
        .min(cap)
}

/// Shares the spare columns: each column starts at its longest word; a column whose remaining need fits an equal share
/// of the spare takes it whole (repeatedly); the long columns split the rest in proportion to what each still needs.
fn water_fill(min_widths: &[usize], natural: &[usize], available: usize) -> Vec<usize> {
    let mut widths = min_widths.to_vec();
    let need = |widths: &[usize], i: usize| natural[i].saturating_sub(widths[i]);
    let mut spare = available as f64 - widths.iter().sum::<usize>() as f64;
    let mut hungry: Vec<usize> = (0..widths.len())
        .filter(|i| need(&widths, *i) > 0)
        .collect();
    loop {
        if hungry.is_empty() {
            break;
        }
        let share = spare / hungry.len() as f64;
        let small: Vec<usize> = hungry
            .iter()
            .copied()
            .filter(|i| need(&widths, *i) as f64 <= share)
            .collect();
        if small.is_empty() {
            break;
        }
        for i in small {
            spare -= need(&widths, i) as f64;
            widths[i] = natural[i];
        }
        hungry.retain(|i| need(&widths, *i) > 0);
    }
    let total_need: f64 = hungry.iter().map(|i| need(&widths, *i) as f64).sum();
    if total_need > 0.0 {
        let grown: Vec<f64> = hungry
            .iter()
            .map(|i| {
                ((need(&widths, *i) as f64 / total_need) * spare)
                    .floor()
                    .max(0.0)
            })
            .collect();
        for (k, i) in hungry.iter().enumerate() {
            widths[*i] += grown[k] as usize;
        }
        let mut leftover = spare - grown.iter().sum::<f64>();
        let mut order = hungry.clone();
        order.sort_by_key(|i| natural[*i].saturating_sub(widths[*i]));
        for i in order {
            if leftover <= 0.0 {
                break;
            }
            widths[i] += 1;
            leftover -= 1.0;
        }
    }
    widths
}

/// Renders `table` at `width`.
pub fn render(cx: &Cx<'_>, table: &Table, width: u16, base: Style) -> Vec<Row> {
    let columns = table.header.len();
    if columns == 0 {
        return Vec::new();
    }
    let available = usize::from(width);
    let overhead = 3 * columns + 1;
    let for_cells = available as isize - overhead as isize;

    let header: Vec<Flat> = table
        .header
        .iter()
        .map(|cell| flatten(cx, cell, base))
        .collect();
    let body: Vec<Vec<Flat>> = table
        .rows
        .iter()
        .map(|row| row.iter().map(|cell| flatten(cx, cell, base)).collect())
        .collect();

    let mut natural = vec![0usize; columns];
    let mut min_words = vec![1usize; columns];
    let measure =
        |flat: &Flat, column: usize, natural: &mut Vec<usize>, min_words: &mut Vec<usize>| {
            let text = flat.text();
            natural[column] = natural[column].max(str_width(&text));
            min_words[column] = min_words[column].max(longest_word(&text, MAX_UNBROKEN_WORD_WIDTH));
        };
    for (i, cell) in header.iter().enumerate() {
        measure(cell, i, &mut natural, &mut min_words);
    }
    for row in &body {
        for (i, cell) in row.iter().enumerate().take(columns) {
            measure(cell, i, &mut natural, &mut min_words);
        }
    }

    let min_total: usize = min_words.iter().sum();
    if min_total as isize > for_cells && columns > 1 && available > space::INDENT {
        return stacked(cx, &header, &body, width, base);
    }
    if for_cells < columns as isize {
        return wrap_plain(&table.raw, base, width, &WrapOptions::default())
            .into_iter()
            .map(|line| Row {
                spans: line.spans,
                links: Vec::new(),
                ..Row::default()
            })
            .collect();
    }
    let for_cells = for_cells as usize;
    let min_columns = if min_total > for_cells {
        vec![for_cells]
    } else {
        min_words.clone()
    };
    let natural_total: usize = natural.iter().sum::<usize>() + overhead;
    let widths = if natural_total <= available {
        natural
    } else {
        let mut filled = water_fill(&min_columns, &natural, for_cells);
        filled.resize(columns, 0);
        filled
    };
    draw(&header, &body, &widths)
}

fn border(widths: &[usize], left: &str, mid: &str, right: &str) -> Row {
    let rule = glyphs::set().rule;
    let cells: Vec<String> = widths.iter().map(|w| rule.repeat(*w)).collect();
    Row::plain(
        format!(
            "{left}{rule}{}{rule}{right}",
            cells.join(&format!("{rule}{mid}{rule}"))
        ),
        Style::default(),
    )
}

/// `│ a │ b │` from per-column wrapped lines at `index`, padding each to its column width.
fn compose(cells: &[Vec<Row>], index: usize, widths: &[usize], bold: bool) -> Row {
    let mut row = Row::default();
    let mut col = 0u16;
    let push_plain = |row: &mut Row, col: &mut u16, text: &str| {
        row.spans.push(Span::raw(text.to_string()));
        *col = col.saturating_add(u16::try_from(str_width(text)).unwrap_or(0));
    };
    push_plain(&mut row, &mut col, &format!("{} ", glyphs::set().border_v));
    for (column, width) in widths.iter().enumerate() {
        if column > 0 {
            push_plain(&mut row, &mut col, &format!(" {} ", glyphs::set().border_v));
        }
        let cell = cells.get(column).and_then(|lines| lines.get(index));
        let mut used = 0usize;
        if let Some(cell) = cell {
            for span in &cell.spans {
                let mut span = span.clone();
                if bold {
                    span.style = span.style.emphasize(crate::ui::design::Emphasis::Strong);
                }
                row.spans.push(span);
            }
            for link in &cell.links {
                let mut link = link.clone();
                link.col = link.col.saturating_add(col);
                row.links.push(link);
            }
            used = cell.width();
        }
        let pad = width.saturating_sub(used);
        if pad > 0 {
            row.spans.push(Span::raw(" ".repeat(pad)));
        }
        col = col.saturating_add(u16::try_from(*width).unwrap_or(u16::MAX));
    }
    push_plain(&mut row, &mut col, &format!(" {}", glyphs::set().border_v));
    row
}

fn draw(header: &[Flat], body: &[Vec<Flat>], widths: &[usize]) -> Vec<Row> {
    let set = glyphs::set();
    let mut rows = vec![border(widths, set.grid_tl, set.grid_tt, set.grid_tr)];
    let wrap_cell = |flat: &Flat, column: usize| {
        wrap(
            flat,
            u16::try_from(widths[column].max(1)).unwrap_or(u16::MAX),
        )
    };
    let header_cells: Vec<Vec<Row>> = header
        .iter()
        .enumerate()
        .map(|(i, cell)| wrap_cell(cell, i))
        .collect();
    let header_lines = header_cells.iter().map(Vec::len).max().unwrap_or(1);
    for index in 0..header_lines {
        rows.push(compose(&header_cells, index, widths, true));
    }
    let separator = border(widths, set.grid_ml, set.grid_mm, set.grid_mr);
    rows.push(separator.clone());
    let body_cells: Vec<Vec<Vec<Row>>> = body
        .iter()
        .map(|row| {
            (0..widths.len())
                .map(|i| {
                    row.get(i)
                        .map_or_else(|| vec![Row::default()], |cell| wrap_cell(cell, i))
                })
                .collect()
        })
        .collect();
    // Rules between rows are only needed to tell wrapped rows apart.
    let separate = body_cells
        .iter()
        .any(|row| row.iter().any(|cell| cell.len() > 1));
    for (row_index, row) in body_cells.iter().enumerate() {
        let lines = row.iter().map(Vec::len).max().unwrap_or(1);
        for index in 0..lines {
            rows.push(compose(row, index, widths, false));
        }
        if separate && row_index + 1 < body_cells.len() {
            rows.push(separator.clone());
        }
    }
    rows.push(border(widths, set.grid_bl, set.grid_bt, set.grid_br));
    rows
}

/// One record per row: `Header: value`, the value wrapping under a short indent, records split by a rule.
fn stacked(cx: &Cx<'_>, header: &[Flat], body: &[Vec<Flat>], width: u16, base: Style) -> Vec<Row> {
    let rule = Row::plain(
        glyphs::set().rule.repeat(usize::from(width).min(40)),
        cx.theme.style(Token::MdHr),
    );
    let inner = width.saturating_sub(space::INDENT as u16).max(1);
    let indent = [Span::raw(" ".repeat(space::INDENT))];
    let mut rows = Vec::new();
    for (row_index, row) in body.iter().enumerate() {
        if row_index > 0 {
            rows.push(rule.clone());
        }
        for (column, cell) in row.iter().enumerate() {
            let mut record = Flat {
                links: cell.links.clone(),
                ..Flat::default()
            };
            let label = header.get(column).map(Flat::text).unwrap_or_default();
            record.pieces.push(super::inline::Piece {
                text: format!("{label}:"),
                style: base.emphasize(crate::ui::design::Emphasis::Strong),
                link: None,
            });
            record.pieces.push(super::inline::Piece {
                text: " ".into(),
                style: base,
                link: None,
            });
            record.pieces.extend(cell.pieces.iter().cloned());
            for (index, line) in wrap(&record, inner).into_iter().enumerate() {
                rows.push(if index == 0 {
                    line
                } else {
                    line.prefixed(&indent)
                });
            }
        }
    }
    rows
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn water_fill_gives_short_columns_their_full_need() {
        // A short column (needs 3) and a long one (needs 40) share 30: the short one is whole.
        let widths = water_fill(&[2, 5], &[5, 45], 30);
        assert_eq!(widths[0], 5);
        assert_eq!(widths.iter().sum::<usize>(), 30);
    }

    #[test]
    fn water_fill_splits_the_rest_in_proportion() {
        let widths = water_fill(&[4, 4], &[40, 80], 60);
        assert_eq!(widths.iter().sum::<usize>(), 60);
        assert!(widths[1] > widths[0]);
    }

    #[test]
    fn water_fill_with_nothing_hungry_keeps_the_minimums() {
        assert_eq!(water_fill(&[3, 4], &[3, 4], 20), vec![3, 4]);
    }
}
