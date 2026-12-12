//! The scrollbar column: a track with a thumb, painted into the last column of an area.

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;

use crate::text::str_width;
use crate::theme::{Theme, Token, glyphs};

/// Draws the scrollbar at `column` over the rows of `body`. `thumb_at` says which rows are on the thumb; `keep`
/// says which rows stay whole (image rows). A wide character the column cuts is blanked: a terminal would
/// otherwise draw it over the glyph, and the diff skips the cell it covers.
pub fn paint_column(
    theme: &Theme,
    body: Rect,
    buf: &mut Buffer,
    column: u16,
    glyph: &str,
    thumb_at: impl Fn(u16) -> bool,
    keep: impl Fn(u16) -> bool,
) {
    let track = theme.style(Token::ScrollbarTrack);
    let thumb = theme.style(Token::ScrollbarThumb);
    let track_glyph = glyphs::set().border_v;
    for y in body.y..body.bottom() {
        if keep(y) {
            continue;
        }
        if column > body.x
            && let Some(cell) = buf.cell_mut((column - 1, y))
            && str_width(cell.symbol()) > 1
        {
            cell.set_symbol(" ");
        }
        if let Some(cell) = buf.cell_mut((column, y)) {
            cell.reset();
            if thumb_at(y) {
                cell.set_symbol(glyph).set_style(thumb);
            } else {
                cell.set_symbol(track_glyph).set_style(track);
            }
        }
    }
}
