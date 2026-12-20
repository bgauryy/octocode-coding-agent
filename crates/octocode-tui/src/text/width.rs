//! Display width in terminal cells, measured per grapheme cluster exactly as ratatui's `Buffer::set_stringn` does,
//! so a width computed here matches what the buffer draws (East Asian wide = 2, combining marks = 0).

use ratatui::text::{Line, Span};
use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthStr;

/// Width of one grapheme cluster. Tabs count as one cell (callers expand tabs first, see `expand_tabs`).
pub fn grapheme_width(grapheme: &str) -> usize {
    if grapheme == "\t" {
        return 1;
    }
    grapheme.width()
}

/// The tab stop of transcript prose (tool rows, notices, diffs, Markdown): every third column.
pub const TAB_STOP: usize = 3;
/// The tab stop of raw program output (shell and tool bodies, ANSI text, wrapped rows): every fourth column.
pub const OUTPUT_TAB_STOP: usize = 4;

/// Width of a string in cells.
pub fn str_width(text: &str) -> usize {
    if text.is_ascii() {
        // No wide or combining characters. Tabs count as one until the caller expands them.
        return text
            .bytes()
            .filter(|&b| b == b'\t' || !b.is_ascii_control())
            .count();
    }
    text.graphemes(true).map(grapheme_width).sum()
}

/// Width of spans in cells.
pub fn spans_width(spans: &[Span<'_>]) -> usize {
    spans.iter().map(|span| str_width(&span.content)).sum()
}

/// Width of a styled line in cells.
pub fn line_width(line: &Line<'_>) -> usize {
    spans_width(&line.spans)
}

/// The part of `text` in columns `[start, end)`, whole graphemes only. With `start` 0 it clips to `end` columns with
/// no ellipsis.
pub fn slice_columns(text: &str, start: usize, end: usize) -> String {
    let mut column = 0;
    let mut out = String::new();
    for grapheme in text.graphemes(true) {
        let cell = grapheme_width(grapheme);
        if column >= start && column + cell <= end {
            out.push_str(grapheme);
        }
        column += cell;
    }
    out
}

/// `text` followed by spaces up to `width` cells.
pub fn pad_end(text: &str, width: usize) -> String {
    format!(
        "{text}{}",
        " ".repeat(width.saturating_sub(str_width(text)))
    )
}

/// `text` preceded by spaces up to `width` cells.
pub fn pad_start(text: &str, width: usize) -> String {
    format!(
        "{}{text}",
        " ".repeat(width.saturating_sub(str_width(text)))
    )
}

/// Replaces each tab with spaces up to the next multiple of `tab_width` columns.
pub fn expand_tabs(text: &str, tab_width: usize) -> std::borrow::Cow<'_, str> {
    // Standalone strings do not need a final column for the next span.
    if !text.contains('\t') {
        return std::borrow::Cow::Borrowed(text);
    }
    let mut column = 0usize;
    expand_tabs_from(text, tab_width, &mut column)
}

/// Replaces each tab with spaces up to the next multiple of `tab_width` columns, tracking `column` across multiple
/// spans on the same line (resetting `column` to 0 after newlines).
pub fn expand_tabs_from<'a>(
    text: &'a str,
    tab_width: usize,
    column: &mut usize,
) -> std::borrow::Cow<'a, str> {
    if !text.contains('\t') {
        for grapheme in text.graphemes(true) {
            if grapheme == "\n" || grapheme == "\r\n" {
                *column = 0;
            } else if grapheme != "\r" {
                *column += grapheme_width(grapheme);
            }
        }
        return std::borrow::Cow::Borrowed(text);
    }
    let tab_width = tab_width.max(1);
    let mut out = String::with_capacity(text.len() + 8);
    for grapheme in text.graphemes(true) {
        match grapheme {
            "\t" => {
                let spaces = tab_width - *column % tab_width;
                out.extend(std::iter::repeat_n(' ', spaces));
                *column += spaces;
            }
            "\n" | "\r\n" => {
                out.push_str(grapheme);
                *column = 0;
            }
            other => {
                out.push_str(other);
                if other != "\r" {
                    *column += grapheme_width(other);
                }
            }
        }
    }
    std::borrow::Cow::Owned(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::text::Span;

    #[test]
    fn measures_ascii_wide_and_combining() {
        assert_eq!(str_width("hello"), 5);
        assert_eq!(str_width("日本語"), 6);
        assert_eq!(str_width("e\u{301}"), 1);
        assert_eq!(str_width("🦀"), 2);
        assert_eq!(str_width(""), 0);
    }

    #[test]
    fn tabs_expand_to_the_next_stop_per_line() {
        assert_eq!(expand_tabs("\tx", TAB_STOP), "   x");
        assert_eq!(expand_tabs("ab\tc", 3), "ab c");
        assert_eq!(expand_tabs("abc\td", 3), "abc   d");
        assert_eq!(expand_tabs("界\tx", 3), "界 x");
        assert_eq!(expand_tabs("a\n\tb", 4), "a\n    b");
        assert_eq!(expand_tabs("a\t\tb", 1), "a  b");
        assert!(matches!(
            expand_tabs("plain", 3),
            std::borrow::Cow::Borrowed(_)
        ));
    }

    #[test]
    fn ascii_width_matches_unicode_width_with_one_cell_tabs() {
        for byte in 0..=127u8 {
            let ch = char::from(byte);
            let expected = if ch == '\t' {
                1
            } else {
                unicode_width::UnicodeWidthChar::width(ch).unwrap_or(0)
            };
            assert_eq!(str_width(&ch.to_string()), expected, "{ch:?}");
        }
    }

    #[test]
    fn measures_lines_across_spans() {
        let line = Line::from(vec![Span::raw("ab"), Span::raw("日")]);
        assert_eq!(line_width(&line), 4);
    }

    #[test]
    fn expands_tabs_to_stops() {
        assert_eq!(expand_tabs("a\tb", 4), "a   b");
        assert_eq!(expand_tabs("\tx\n\ty", 2), "  x\n  y");
        assert_eq!(expand_tabs("none", 4), "none");
    }
}
