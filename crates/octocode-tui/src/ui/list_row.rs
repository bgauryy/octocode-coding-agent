//! The one list row: the cursor column, the selection fill, the clickable region and the right-aligned badge that
//! the picker, page, list kit, popup and queue rows share.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};

use crate::text::{str_width, truncate_line};
use crate::theme::{Theme, Token, glyphs};
use crate::ui::design::selected_row_style;
use crate::ui::interact::{Accepts, HoverStyle, Region, Target};

/// Columns the cursor column takes: the mark and one space.
pub const CURSOR_WIDTH: usize = 2;

/// The cursor column text: the glyph set's cursor and a space on the selected row, blanks elsewhere.
pub fn cursor_text(selected: bool) -> String {
    if selected {
        format!("{} ", glyphs::set().cursor)
    } else {
        " ".repeat(CURSOR_WIDTH)
    }
}

/// The cursor column as a span, in the accent colour.
pub fn cursor(theme: &Theme, selected: bool) -> Span<'static> {
    Span::styled(cursor_text(selected), theme.style(Token::Accent))
}

/// Paints the selection on `rect`: the selected-row background, reversed without colour.
pub fn fill_selected(theme: &Theme, buf: &mut Buffer, rect: Rect) {
    buf.set_style(rect, selected_row_style(theme));
}

/// The pointer region of a list row: click, double click and hover with the hover background.
pub fn region(rect: Rect, target: Target) -> Region {
    Region::new(rect, target)
        .accepts(Accepts::CLICK | Accepts::DOUBLE | Accepts::HOVER)
        .hover(HoverStyle::Bg(Token::SelectedBg))
}

/// `head` with `badge` pushed to the right edge of `width`, two columns between them. The head is cut to make
/// room; a badge that cuts to nothing leaves the head alone.
pub fn with_badge(
    head: Vec<Span<'static>>,
    badge: Vec<Span<'static>>,
    width: usize,
) -> Line<'static> {
    let badge = truncate_line(&Line::from(badge), width.saturating_sub(5));
    let badge_width: usize = badge
        .spans
        .iter()
        .map(|span| str_width(&span.content))
        .sum();
    if badge_width == 0 {
        return truncate_line(&Line::from(head), width);
    }
    let room = width.saturating_sub(badge_width + 2);
    let head = truncate_line(&Line::from(head), room);
    let used: usize = head.spans.iter().map(|span| str_width(&span.content)).sum();
    let mut spans = head.spans;
    spans.push(Span::raw(" ".repeat(room.saturating_sub(used) + 2)));
    spans.extend(badge.spans);
    Line::from(spans)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn width(line: &Line<'_>) -> usize {
        line.spans.iter().map(|s| str_width(&s.content)).sum()
    }

    #[test]
    fn the_cursor_column_is_two_columns_either_way() {
        assert_eq!(str_width(&cursor_text(true)), CURSOR_WIDTH);
        assert_eq!(str_width(&cursor_text(false)), CURSOR_WIDTH);
        assert!(cursor_text(true).starts_with(glyphs::set().cursor));
    }

    #[test]
    fn a_badge_sits_at_the_right_edge() {
        let line = with_badge(vec![Span::raw("name")], vec![Span::raw("ok")], 20);
        assert_eq!(width(&line), 20);
        let text: String = line.spans.iter().map(|s| s.content.as_ref()).collect();
        assert!(text.starts_with("name") && text.ends_with("ok"));
    }

    #[test]
    fn an_empty_badge_leaves_the_head() {
        let line = with_badge(vec![Span::raw("name")], vec![Span::raw("")], 20);
        assert_eq!(width(&line), 4);
    }
}
