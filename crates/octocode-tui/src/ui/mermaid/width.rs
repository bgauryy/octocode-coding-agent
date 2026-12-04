//! Display width measured in grapheme clusters: a cluster is both the unit of measuring and of painting, so a box is
//! always sized for what is drawn into it.

use unicode_segmentation::UnicodeSegmentation;
use unicode_width::UnicodeWidthChar;

const VS16: char = '\u{fe0f}';

fn is_regional_indicator(c: char) -> bool {
    ('\u{1f1e6}'..='\u{1f1ff}').contains(&c)
}

/// Columns of one grapheme cluster: the widest code point wins; an emoji variation selector or a flag pair is 2.
pub(super) fn cluster_width(cluster: &str) -> usize {
    let mut width = 0;
    let mut vs16 = false;
    let mut regional = 0;
    for c in cluster.chars() {
        if c == VS16 {
            vs16 = true;
        }
        if is_regional_indicator(c) {
            regional += 1;
        }
        width = width.max(c.width().unwrap_or(1));
    }
    if vs16 || regional >= 2 { 2 } else { width }
}

/// Grapheme clusters paired with their display width.
pub(super) fn measured(s: &str) -> impl Iterator<Item = (&str, usize)> {
    s.graphemes(true).map(|g| (g, cluster_width(g)))
}

/// Display columns of a string.
pub(super) fn string_width(s: &str) -> usize {
    measured(s).map(|(_, w)| w).sum()
}
