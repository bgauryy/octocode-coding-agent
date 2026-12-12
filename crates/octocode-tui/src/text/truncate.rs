//! Truncation to a cell width with an ellipsis (`…`, one cell), grapheme- and width-correct.

use std::borrow::Cow;

use ratatui::text::{Line, Span};
use unicode_segmentation::UnicodeSegmentation;

use super::width::{grapheme_width, line_width, str_width};

/// The ellipsis every truncation uses: `…`, or `...` in an ASCII locale.
fn ellipsis() -> &'static str {
    crate::theme::glyphs::set().ellipsis
}

/// `text` cut to at most `max` cells, ending in `…` when anything was cut.
pub fn truncate(text: &str, max: usize) -> Cow<'_, str> {
    if str_width(text) <= max {
        return Cow::Borrowed(text);
    }
    if max == 0 {
        return Cow::Borrowed("");
    }
    let mark = ellipsis();
    let mark_width = str_width(mark);
    if max <= mark_width {
        return Cow::Owned(clip(mark, max));
    }
    let mut out = String::new();
    let mut used = 0usize;
    for grapheme in text.graphemes(true) {
        let width = grapheme_width(grapheme);
        if used + width + mark_width > max {
            break;
        }
        out.push_str(grapheme);
        used += width;
    }
    out.push_str(mark);
    Cow::Owned(out)
}

/// `text` cut to at most `max` cells with no ellipsis, whole graphemes only.
pub fn clip(text: &str, max: usize) -> String {
    let mut out = String::new();
    let mut used = 0usize;
    for grapheme in text.graphemes(true) {
        let width = grapheme_width(grapheme);
        if used + width > max {
            break;
        }
        out.push_str(grapheme);
        used += width;
    }
    out
}

/// A styled line cut to at most `max` cells; the ellipsis takes the style of the last kept span.
pub fn truncate_line(line: &Line<'_>, max: usize) -> Line<'static> {
    let mut out: Vec<Span<'static>> = Vec::new();
    if line_width(line) <= max {
        out.extend(
            line.spans
                .iter()
                .map(|span| Span::styled(span.content.to_string(), span.style)),
        );
    } else if max > 0 {
        let mark = ellipsis();
        let mark_width = str_width(mark);
        let mut used = 0usize;
        let mut last_style = line
            .spans
            .first()
            .map(|span| span.style)
            .unwrap_or_default();
        'spans: for span in &line.spans {
            let mut kept = String::new();
            for grapheme in span.content.graphemes(true) {
                let width = grapheme_width(grapheme);
                if used + width + mark_width > max {
                    if !kept.is_empty() {
                        out.push(Span::styled(kept, span.style));
                    }
                    last_style = span.style;
                    break 'spans;
                }
                kept.push_str(grapheme);
                used += width;
            }
            last_style = span.style;
            if !kept.is_empty() {
                out.push(Span::styled(kept, span.style));
            }
        }
        out.push(Span::styled(clip(mark, max), last_style));
    }
    let mut result = Line::from(out).style(line.style);
    result.alignment = line.alignment;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::style::{Color, Style};

    #[test]
    fn truncates_with_an_ellipsis() {
        assert_eq!(truncate("hello world", 20), "hello world");
        assert_eq!(truncate("hello world", 6), "hello…");
        assert_eq!(truncate("hello", 1), "…");
        assert_eq!(truncate("hello", 0), "");
    }

    #[test]
    fn clips_without_an_ellipsis() {
        assert_eq!(clip("hello", 3), "hel");
        assert_eq!(clip("hello", 9), "hello");
        assert_eq!(clip("日本語", 5), "日本");
    }

    #[test]
    fn respects_wide_graphemes() {
        let cut = truncate("日本語テキスト", 6);
        assert_eq!(cut, "日本…");
        assert!(str_width(&cut) <= 6);
    }

    #[test]
    fn truncates_styled_lines() {
        let red = Style::default().fg(Color::Red);
        let line = Line::from(vec![Span::raw("abc"), Span::styled("defgh", red)]);
        let cut = truncate_line(&line, 6);
        assert_eq!(line_width(&cut), 6);
        let text: String = cut.spans.iter().map(|span| span.content.as_ref()).collect();
        assert_eq!(text, "abcde…");
        assert_eq!(cut.spans.last().map(|span| span.style), Some(red));
    }
}
