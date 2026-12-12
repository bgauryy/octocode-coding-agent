//! The progress bar: filled and unfilled cells for a share of a width.

use crate::text::usage_cells;
use crate::theme::glyphs;

/// The filled and unfilled halves of a `cells`-wide bar showing `percent`; any use fills at least one cell.
pub fn split(percent: f64, cells: usize) -> (String, String) {
    let set = glyphs::set();
    let filled = usage_cells(percent, cells);
    (
        set.bar_full.repeat(filled),
        set.bar_empty.repeat(cells - filled),
    )
}
