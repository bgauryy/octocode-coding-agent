//! Word wrap for styled lines: breaks at whitespace, splits words longer than a row at grapheme boundaries, measures
//! with East-Asian width, keeps span styles, and prefixes every row with an indent (a hanging indent is
//! `initial_indent` for the first row and `subsequent_indent` for the rest). Whitespace at a soft break is dropped;
//! explicit `\n` inside a span forces a break.

use ratatui::style::Style;
use ratatui::text::{Line, Span};
use unicode_segmentation::UnicodeSegmentation;

use super::width::{expand_tabs_from, grapheme_width, spans_width};

/// How a visual row relates to the row immediately above it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum RowBreak {
    /// First row of a cell or preceded by an explicit newline (`\n`).
    #[default]
    Hard,
    /// Soft-wrapped at whitespace (rejoin with `" "` when copying).
    SoftSpace,
    /// Soft-wrapped mid-word with no dropped whitespace (rejoin with `""` when copying).
    SoftJoin,
}

/// Indents for wrapped rows.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct WrapOptions {
    /// Spans before the first row.
    pub initial_indent: Vec<Span<'static>>,
    /// Spans before every later row (a hanging indent).
    pub subsequent_indent: Vec<Span<'static>>,
}

impl WrapOptions {
    /// The same indent on every row.
    pub fn indent(indent: Span<'static>) -> Self {
        Self {
            initial_indent: vec![indent.clone()],
            subsequent_indent: vec![indent],
        }
    }

    /// A marker on the first row (`• `, `1. `, `⎿  `) and blank cells of the same width on later rows.
    #[cfg(test)]
    pub fn hanging(marker: Span<'static>) -> Self {
        let width = super::width::str_width(&marker.content);
        Self {
            initial_indent: vec![marker],
            subsequent_indent: vec![Span::raw(" ".repeat(width))],
        }
    }

    /// Explicit first-row and later-row indents.
    pub fn with(initial: Vec<Span<'static>>, subsequent: Vec<Span<'static>>) -> Self {
        Self {
            initial_indent: initial,
            subsequent_indent: subsequent,
        }
    }
}

#[derive(Clone, Copy)]
struct Item<'a> {
    text: &'a str,
    style: Style,
    width: usize,
    space: bool,
    newline: bool,
}

fn items_of<'a>(spans: &'a [Span<'a>], out: &mut Vec<Item<'a>>) {
    for span in spans {
        for grapheme in span.content.graphemes(true) {
            if grapheme == "\r" {
                continue;
            }
            let newline = grapheme == "\n" || grapheme == "\r\n";
            let space = !newline && grapheme.chars().all(char::is_whitespace);
            out.push(Item {
                text: grapheme,
                style: span.style,
                width: if newline { 0 } else { grapheme_width(grapheme) },
                space,
                newline,
            });
        }
    }
}

/// Splits `items` (no newlines) into rows; each row is `(range into items, how this row broke from the previous)`.
fn break_rows(
    items: &[Item<'_>],
    first_avail: usize,
    rest_avail: usize,
) -> Vec<(std::ops::Range<usize>, RowBreak)> {
    let mut rows = Vec::new();
    let mut start = 0usize;
    let mut i = 0usize;
    let mut row_width = 0usize;
    let mut last_break: Option<usize> = None;
    let mut avail = first_avail;
    let mut next_break = RowBreak::Hard;
    let trim_end = |from: usize, mut end: usize| {
        while end > from && items[end - 1].space {
            end -= 1;
        }
        end
    };
    let skip_spaces = |mut at: usize| {
        while at < items.len() && items[at].space {
            at += 1;
        }
        at
    };
    while i < items.len() {
        let item = items[i];
        // When the first row's hanging indent leaves zero columns but later rows have room, break cleanly before
        // emitting a grapheme past `width`.
        if i == start && avail == 0 && rows.is_empty() && rest_avail > 0 {
            rows.push((start..start, next_break));
            avail = rest_avail;
            next_break = RowBreak::SoftJoin;
            continue;
        }
        if row_width + item.width <= avail || i == start {
            row_width += item.width;
            i += 1;
            if item.space && i < items.len() && !items[i].space {
                last_break = Some(i);
            }
            continue;
        }
        let kind = if item.space {
            rows.push((start..trim_end(start, i), next_break));
            i = skip_spaces(i);
            RowBreak::SoftSpace
        } else if let Some(at) = last_break.filter(|at| *at > start && *at <= i) {
            rows.push((start..trim_end(start, at), next_break));
            i = at;
            RowBreak::SoftSpace
        } else {
            rows.push((start..i, next_break));
            RowBreak::SoftJoin
        };
        next_break = kind;
        start = i;
        row_width = 0;
        last_break = None;
        avail = rest_avail;
    }
    if start < items.len() || rows.is_empty() {
        rows.push((start..items.len(), next_break));
    }
    rows
}

fn row_spans(items: &[Item<'_>]) -> Vec<Span<'static>> {
    let mut spans: Vec<Span<'static>> = Vec::new();
    let mut current = String::new();
    let mut style: Option<Style> = None;
    for item in items {
        if style != Some(item.style) {
            if let Some(previous) = style
                && !current.is_empty()
            {
                spans.push(Span::styled(std::mem::take(&mut current), previous));
            }
            style = Some(item.style);
        }
        current.push_str(item.text);
    }
    if let Some(previous) = style
        && !current.is_empty()
    {
        spans.push(Span::styled(current, previous));
    }
    spans
}

/// Wraps one styled line to `width` cells, indent included. Always returns at least one row.
pub fn wrap_line(line: &Line<'_>, width: u16, options: &WrapOptions) -> Vec<Line<'static>> {
    wrap_line_with_breaks(line, width, options)
        .into_iter()
        .map(|(row, _)| row)
        .collect()
}

/// Wraps one styled line to `width` cells and returns each row with its `RowBreak` (hard newline vs soft wrap).
pub fn wrap_line_with_breaks(
    line: &Line<'_>,
    width: u16,
    options: &WrapOptions,
) -> Vec<(Line<'static>, RowBreak)> {
    let width = usize::from(width);
    let first_indent = spans_width(&options.initial_indent);
    let rest_indent = spans_width(&options.subsequent_indent);
    // Most output rows already fit. Skip both the grapheme table and the second copy of every
    // item in that case. Keep the normal path for control characters, tabs and styled runs.
    if let [span] = line.spans.as_slice()
        && first_indent + span.content.len() <= width
        && span.content.bytes().all(|b| (b' '..=b'~').contains(&b))
    {
        let mut spans = options.initial_indent.clone();
        if !span.content.is_empty() {
            spans.push(Span::styled(span.content.to_string(), span.style));
        }
        let mut row = Line::from(spans).style(line.style);
        row.alignment = line.alignment;
        return vec![(row, RowBreak::Hard)];
    }
    let mut items = Vec::new();
    let expanded;
    if line.spans.iter().any(|span| span.content.contains('\t')) {
        let mut tab_col = 0usize;
        expanded = line
            .spans
            .iter()
            .map(|span| {
                Span::styled(
                    expand_tabs_from(&span.content, super::width::OUTPUT_TAB_STOP, &mut tab_col),
                    span.style,
                )
            })
            .collect::<Vec<_>>();
        items_of(&expanded, &mut items);
    } else {
        items_of(&line.spans, &mut items);
    }
    let first_avail = width.saturating_sub(first_indent);
    let rest_avail = width.saturating_sub(rest_indent);

    let mut out = Vec::new();
    for segment in items.split(|item| item.newline) {
        let first = out.is_empty();
        let rows = break_rows(
            segment,
            if first { first_avail } else { rest_avail },
            rest_avail,
        );
        for (range, row_break) in rows {
            let indent = if out.is_empty() {
                options.initial_indent.clone()
            } else {
                options.subsequent_indent.clone()
            };
            let mut spans = indent;
            spans.extend(row_spans(&segment[range]));
            let mut row = Line::from(spans).style(line.style);
            row.alignment = line.alignment;
            out.push((row, row_break));
        }
    }
    out
}

/// Wraps plain text (which may contain newlines) in one style.
pub fn wrap_plain(
    text: &str,
    style: Style,
    width: u16,
    options: &WrapOptions,
) -> Vec<Line<'static>> {
    wrap_line(
        &Line::from(Span::styled(text.to_string(), style)),
        width,
        options,
    )
}

/// Wraps plain text (which may contain newlines) and returns each row with its `RowBreak`.
pub fn wrap_plain_with_breaks(
    text: &str,
    style: Style,
    width: u16,
    options: &WrapOptions,
) -> Vec<(Line<'static>, RowBreak)> {
    wrap_line_with_breaks(
        &Line::from(Span::styled(text.to_string(), style)),
        width,
        options,
    )
}

/// Wraps plain text to rows of at most `width` cells; each `\n` starts a new row.
pub fn wrap_text(text: &str, width: usize) -> Vec<String> {
    let width = u16::try_from(width).unwrap_or(u16::MAX);
    wrap_plain(text, Style::default(), width, &WrapOptions::default())
        .into_iter()
        .map(|line| {
            line.spans
                .iter()
                .map(|span| span.content.as_ref())
                .collect::<String>()
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::text::width::{line_width, str_width};
    use ratatui::style::{Color, Modifier};

    fn plain(lines: &[Line<'static>]) -> Vec<String> {
        lines
            .iter()
            .map(|line| {
                line.spans
                    .iter()
                    .map(|span| span.content.as_ref())
                    .collect()
            })
            .collect()
    }

    #[test]
    fn fitting_ascii_matches_split_spans_with_indent_styles_and_trailing_spaces() {
        let options = WrapOptions::hanging(Span::raw("> "));
        let style = Style::default().fg(Color::Red);
        for text in [
            "",
            "  ",
            "abc  ",
            "line 00000: output",
            "x\ty",
            "a\rb",
            "\r\n",
        ] {
            let single = Line::from(Span::styled(text, style)).right_aligned();
            let split = Line::from(vec![Span::raw(""), Span::styled(text, style)]).right_aligned();
            for width in [0, 1, 2, 3, 5, 7, 20, 80] {
                assert_eq!(
                    wrap_line_with_breaks(&single, width, &options),
                    wrap_line_with_breaks(&split, width, &options),
                    "{text:?} at {width}"
                );
            }
        }
    }

    #[test]
    fn wraps_at_word_boundaries() {
        assert_eq!(
            wrap_text("the quick brown fox", 10),
            vec!["the quick", "brown fox"]
        );
        assert_eq!(wrap_text("a b c", 80), vec!["a b c"]);
    }

    #[test]
    fn splits_words_longer_than_a_row() {
        assert_eq!(wrap_text("abcdefghij", 4), vec!["abcd", "efgh", "ij"]);
        assert_eq!(wrap_text("ab abcdefgh", 4), vec!["ab", "abcd", "efgh"]);
    }

    #[test]
    fn keeps_explicit_newlines_and_empty_lines() {
        assert_eq!(wrap_text("one\n\ntwo", 10), vec!["one", "", "two"]);
        assert_eq!(wrap_text("", 10), vec![""]);
        assert_eq!(wrap_text("a\r\nb", 10), vec!["a", "b"]);
    }

    #[test]
    fn never_splits_a_wide_grapheme() {
        let rows = wrap_text("日本語のテキスト", 5);
        assert!(rows.iter().all(|row| str_width(row) <= 5), "{rows:?}");
        assert_eq!(rows.concat(), "日本語のテキスト");
    }

    #[test]
    fn keeps_combining_marks_with_their_base() {
        let rows = wrap_text("e\u{301}e\u{301}e\u{301}", 2);
        assert_eq!(rows, vec!["e\u{301}e\u{301}", "e\u{301}"]);
    }

    #[test]
    fn applies_a_hanging_indent() {
        let lines = wrap_plain(
            "one two three four",
            Style::default(),
            10,
            &WrapOptions::hanging(Span::raw("• ")),
        );
        assert_eq!(plain(&lines), vec!["• one two", "  three", "  four"]);
        assert!(lines.iter().all(|line| line_width(line) <= 10));
    }

    #[test]
    fn keeps_styles_across_breaks() {
        let bold = Style::default().add_modifier(Modifier::BOLD);
        let red = Style::default().fg(Color::Red);
        let line = Line::from(vec![
            Span::styled("bold words ", bold),
            Span::styled("red words", red),
        ]);
        let rows = wrap_line(&line, 10, &WrapOptions::default());
        assert_eq!(plain(&rows), vec!["bold words", "red words"]);
        assert_eq!(rows[0].spans[0].style, bold);
        assert_eq!(rows[1].spans[0].style, red);
    }

    #[test]
    fn survives_zero_and_tiny_widths() {
        assert_eq!(wrap_text("abc", 0).concat(), "abc");
        assert_eq!(wrap_text("日本", 1).concat(), "日本");
    }

    #[test]
    fn expands_tabs() {
        assert_eq!(wrap_text("a\tb", 20), vec!["a   b"]);
    }

    #[test]
    fn expands_tabs_across_multiple_spans_from_line_column() {
        let line = Line::from(vec![Span::raw("ab"), Span::raw("\tc")]);
        let rows = wrap_line(&line, 20, &WrapOptions::default());
        assert_eq!(plain(&rows), vec!["ab  c"]);
    }

    #[test]
    fn wrap_plain_with_breaks_distinguishes_hard_soft_space_and_soft_join() {
        let rows = wrap_plain_with_breaks(
            "hello world\nabcdefgh",
            Style::default(),
            6,
            &WrapOptions::default(),
        );
        let breaks: Vec<RowBreak> = rows.iter().map(|(_, b)| *b).collect();
        assert_eq!(
            breaks,
            vec![
                RowBreak::Hard,
                RowBreak::SoftSpace,
                RowBreak::Hard,
                RowBreak::SoftJoin
            ]
        );
    }

    #[test]
    fn breaks_cleanly_when_first_indent_fills_width_but_subsequent_indent_fits() {
        let opts = WrapOptions::with(vec![Span::raw("12345")], vec![Span::raw(" ")]);
        let rows = wrap_plain("abc", Style::default(), 5, &opts);
        assert!(rows.iter().all(|row| line_width(row) <= 5), "{rows:?}");
        assert_eq!(plain(&rows), vec!["12345", " abc"]);
    }
}
