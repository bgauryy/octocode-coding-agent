//! The footer fit algorithm: three zones per line (gap 2, centre zone centred), parts
//! with forms `text`, `middle`, `short`, `bare`, shrink by priority, cut with `…`, undo where room allows.
//!
//! Pure and width-exact: every part carries its forms as styled spans, steps are taken lowest
//! priority first until the line fits, then what is still too wide is cut (or dropped whole), then every step is undone
//! highest priority first where the room allows.

use ratatui::style::Style;
use ratatui::text::{Line, Span};
use unicode_segmentation::UnicodeSegmentation;

use crate::text::{grapheme_width, spans_width};

/// Spans of one form of a part.
pub type Spans = Vec<Span<'static>>;

/// One footer part: its forms, widest first (`text`, `middle`, `short`, `bare`), and the priorities that decide when
/// it steps to a narrower form or leaves the line (smallest first).
#[derive(Debug, Clone, PartialEq, Default)]
pub struct Part {
    pub text: Spans,
    pub middle: Option<Spans>,
    pub short: Option<Spans>,
    pub bare: Option<Spans>,
    /// The priority of the first step (to the next form, or out of the line when there is none).
    pub priority: u16,
    /// The priority of every later step. Default `priority`.
    pub later: Option<u16>,
    /// The order of the last pass, which cuts or drops what is left. Default the current step's priority.
    pub floor: Option<u16>,
    /// Never steps out of the line; only the last pass cuts it.
    pub keep: bool,
    /// This part has session details available through `/status`.
    pub details: bool,
    /// Shown in rows of its own when it does not fit: dropped whole rather than cut.
    pub spills: bool,
    /// The last pass drops it whole rather than cutting it (a cut figure would misread).
    pub whole: bool,
}

impl Part {
    pub fn new(text: Spans, priority: u16) -> Self {
        Self {
            text,
            priority,
            ..Self::default()
        }
    }

    /// A part with no content: it never shows.
    pub fn empty(priority: u16) -> Self {
        Self::new(Vec::new(), priority)
    }

    pub fn later(mut self, priority: u16) -> Self {
        self.later = Some(priority);
        self
    }

    pub fn floor(mut self, priority: u16) -> Self {
        self.floor = Some(priority);
        self
    }

    pub fn keep(mut self) -> Self {
        self.keep = true;
        self
    }

    pub fn details(mut self) -> Self {
        self.details = true;
        self
    }

    pub fn spills(mut self, spills: bool) -> Self {
        self.spills = spills;
        self
    }

    pub fn whole(mut self) -> Self {
        self.whole = true;
        self
    }

    pub fn middle(mut self, spans: Spans) -> Self {
        self.middle = Some(spans);
        self
    }

    pub fn short(mut self, spans: Spans) -> Self {
        self.short = Some(spans);
        self
    }

    pub fn bare(mut self, spans: Spans) -> Self {
        self.bare = Some(spans);
        self
    }

    /// Whether the part has nothing to show.
    pub fn is_empty(&self) -> bool {
        plain(&self.text).is_empty()
    }

    fn forms(&self) -> Vec<Spans> {
        let mut forms = vec![self.text.clone()];
        forms.extend(self.middle.clone());
        forms.extend(self.short.clone());
        forms.extend(self.bare.clone());
        forms
    }
}

/// The text of spans without styles.
pub fn plain(spans: &[Span<'_>]) -> String {
    spans.iter().map(|span| span.content.as_ref()).collect()
}

/// `spans` cut to at most `max` cells, ending in `…` (in `ellipsis` style) when anything was cut.
pub fn truncate_spans(spans: &[Span<'static>], max: usize, ellipsis: Style) -> Spans {
    if spans_width(spans) <= max {
        return spans.to_vec();
    }
    if max == 0 {
        return Vec::new();
    }
    let ell = crate::theme::glyphs::set().ellipsis;
    let ell_w = crate::text::str_width(ell);
    if max <= ell_w {
        let mut cut = String::new();
        let mut used = 0usize;
        for grapheme in ell.graphemes(true) {
            let width = grapheme_width(grapheme);
            if used + width > max {
                break;
            }
            cut.push_str(grapheme);
            used += width;
        }
        return if cut.is_empty() {
            Vec::new()
        } else {
            vec![Span::styled(cut, ellipsis)]
        };
    }
    let budget = max - ell_w;
    let mut used = 0usize;
    let mut out: Spans = Vec::new();
    'outer: for span in spans {
        let mut kept = String::new();
        for grapheme in span.content.graphemes(true) {
            let width = grapheme_width(grapheme);
            if used + width > budget {
                if !kept.is_empty() {
                    out.push(Span::styled(kept, span.style));
                }
                break 'outer;
            }
            kept.push_str(grapheme);
            used += width;
        }
        if !kept.is_empty() {
            out.push(Span::styled(kept, span.style));
        }
    }
    out.push(Span::styled(ell, ellipsis));
    out
}

fn spaces(count: usize) -> Span<'static> {
    Span::raw(" ".repeat(count))
}

/// Lays three zone texts in `width` columns: the left at column 0, the right ending at the last column, the centre in
/// the middle of the free space between them, at least `crate::ui::design::space::GAP` from each neighbour. A line that does not fit gets
/// the least gaps, so the caller sees by how much it overflows.
pub fn layout(left: Spans, centre: Spans, right: Spans, width: usize) -> Spans {
    let (left_width, centre_width, right_width) = (
        spans_width(&left),
        spans_width(&centre),
        spans_width(&right),
    );
    let mut out = left;
    if centre.is_empty() {
        if right.is_empty() {
            return out;
        }
        let least = if left_width > 0 {
            crate::ui::design::space::GAP
        } else {
            0
        };
        let gap = width.saturating_sub(left_width + right_width).max(least);
        out.push(spaces(gap));
        out.extend(right);
        return out;
    }
    let min_left = if left_width > 0 {
        crate::ui::design::space::GAP
    } else {
        0
    };
    let min_right = if right_width > 0 {
        crate::ui::design::space::GAP
    } else {
        0
    };
    let used = left_width + centre_width + right_width;
    let free = width.saturating_sub(used);
    if width < used || free < min_left + min_right {
        out.push(spaces(min_left));
        out.extend(centre);
        out.push(spaces(min_right));
        out.extend(right);
        return out;
    }
    // Nothing on the right: push the middle zone flush to the right edge so two-zone rows align cleanly.
    if right.is_empty() {
        out.push(spaces(free.max(min_left)));
        out.extend(centre);
        return out;
    }
    let mut gap_left = min_left.max(free / 2);
    if free - gap_left < min_right {
        gap_left = free - min_right;
    }
    let gap_right = free - gap_left;
    out.push(spaces(gap_left));
    out.extend(centre);
    out.push(spaces(gap_right));
    out.extend(right);
    out
}

/// What a fit produced.
#[derive(Debug, Clone, PartialEq)]
pub struct Fitted {
    pub line: Line<'static>,
    /// A `details` part is not shown in full.
    pub details_hidden: bool,
    /// A `details` part is shown shortened or cut.
    pub partly_hidden: bool,
    /// `details` parts out of the line whole, which another line may show instead.
    pub dropped: Vec<Part>,
}

struct Entry {
    part: Part,
    zone: usize,
    forms: Vec<Spans>,
    /// The form shown; `forms.len()` means out of the line.
    at: usize,
    cut: Option<Spans>,
}

impl Entry {
    fn shown(&self) -> Option<&Spans> {
        if self.at < self.forms.len() {
            Some(self.cut.as_ref().unwrap_or(&self.forms[self.at]))
        } else {
            None
        }
    }

    fn step_priority(&self, step: usize) -> u16 {
        if step == 0 {
            self.part.priority
        } else {
            self.part.later.unwrap_or(self.part.priority)
        }
    }

    /// Steps the shrink pass may take: to each narrower form, and out of the line unless `keep`.
    fn steps(&self) -> usize {
        self.forms.len() - usize::from(self.part.keep)
    }
}

fn render(entries: &[Entry], width: usize, dot: &Span<'static>) -> Spans {
    let mut zones: [Spans; 3] = [Vec::new(), Vec::new(), Vec::new()];
    for (zone, spans) in zones.iter_mut().enumerate() {
        let mut first = true;
        for entry in entries.iter().filter(|entry| entry.zone == zone) {
            let Some(shown) = entry.shown() else { continue };
            if !first {
                spans.push(dot.clone());
            }
            first = false;
            spans.extend(shown.iter().cloned());
        }
    }
    let [left, centre, right] = zones;
    layout(left, centre, right, width)
}

fn over(entries: &[Entry], width: usize, dot: &Span<'static>) -> isize {
    let total = spans_width(&render(entries, width, dot));
    isize::try_from(total).unwrap_or(isize::MAX) - isize::try_from(width).unwrap_or(isize::MAX)
}

/// Fits the zones' parts into `width` columns in one pass over all of them.
pub fn fit_zones(zones: [Vec<Part>; 3], width: u16, dim: Style) -> Fitted {
    let width = usize::from(width);
    let dot = Span::styled(crate::theme::glyphs::set().sep, dim);
    let mut entries: Vec<Entry> = zones
        .into_iter()
        .enumerate()
        .flat_map(|(zone, parts)| {
            parts
                .into_iter()
                .filter(|part| !part.is_empty())
                .map(move |part| (zone, part))
        })
        .map(|(zone, part)| Entry {
            forms: part.forms(),
            part,
            zone,
            at: 0,
            cut: None,
        })
        .collect();

    // Shrink: the lowest priority steps first.
    while over(&entries, width, &dot) > 0 {
        let mut next: Option<usize> = None;
        for (index, entry) in entries.iter().enumerate() {
            if entry.at >= entry.steps() {
                continue;
            }
            let better = match next {
                None => true,
                Some(current) => {
                    entry.step_priority(entry.at)
                        < entries[current].step_priority(entries[current].at)
                }
            };
            if better {
                next = Some(index);
            }
        }
        let Some(index) = next else { break };
        entries[index].at += 1;
    }

    // Cut: what is still too wide is cut, or leaves whole.
    loop {
        let excess = over(&entries, width, &dot);
        let visible: Vec<usize> = (0..entries.len())
            .filter(|index| entries[*index].shown().is_some())
            .collect();
        if excess <= 0 || visible.len() <= 1 {
            break;
        }
        let rank = |index: &usize| {
            let entry = &entries[*index];
            entry
                .part
                .floor
                .unwrap_or_else(|| entry.step_priority(entry.at))
        };
        let mut order = visible;
        order.sort_by_key(rank);
        // Nothing is cut while an alert, which has rows of its own, can leave instead.
        let next = order
            .iter()
            .copied()
            .find(|index| entries[*index].part.spills)
            .unwrap_or(order[0]);
        let entry = &entries[next];
        let text = entry.shown().cloned().unwrap_or_default();
        let room = isize::try_from(spans_width(&text)).unwrap_or(isize::MAX) - excess;
        if room > 1 && !entry.part.spills && !entry.part.whole {
            let room = usize::try_from(room).unwrap_or(0);
            entries[next].cut = Some(truncate_spans(&text, room, dim));
        } else {
            entries[next].at = entries[next].forms.len();
        }
    }

    // Undo steps highest priority first; within one part the later (narrower) step comes back first.
    let mut undo: Vec<(usize, usize, u16)> = entries
        .iter()
        .enumerate()
        .flat_map(|(index, entry)| {
            (0..entry.forms.len()).map(move |step| (index, step, entry.step_priority(step)))
        })
        .collect();
    undo.sort_by(|a, b| b.2.cmp(&a.2).then(b.1.cmp(&a.1)));
    for (index, step, _) in undo {
        if entries[index].at != step + 1 || entries[index].cut.is_some() {
            continue;
        }
        entries[index].at = step;
        if over(&entries, width, &dot) > 0 {
            entries[index].at = step + 1;
        }
    }

    let rendered = render(&entries, width, &dot);
    let spans = truncate_spans(&rendered, width, dim);
    let line = Line::from(spans);
    let line_text = plain(&line.spans);
    let hidden: Vec<&Entry> = entries
        .iter()
        .filter(|entry| {
            entry.part.details
                && (entry.at != 0
                    || entry.cut.is_some()
                    || !line_text.contains(&plain(&entry.part.text)))
        })
        .collect();
    let dropped: Vec<Part> = hidden
        .iter()
        .filter(|entry| entry.shown().is_none())
        .map(|entry| entry.part.clone())
        .collect();
    Fitted {
        line,
        details_hidden: !hidden.is_empty(),
        partly_hidden: hidden.len() > dropped.len(),
        dropped,
    }
}

/// A two-zone line: `left` from column 0, `right` ending at the last column.
pub fn fit_line_two(left: Vec<Part>, right: Vec<Part>, width: u16, dim: Style) -> Fitted {
    fit_zones([left, Vec::new(), right], width, dim)
}

/// Display width of a fitted line.
#[cfg(test)]
pub fn fitted_width(fitted: &Fitted) -> usize {
    crate::text::line_width(&fitted.line)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ui::design::Stress as _;

    fn spans(text: &str) -> Spans {
        vec![Span::raw(text.to_string())]
    }

    fn part(text: &str, priority: u16) -> Part {
        Part::new(spans(text), priority)
    }

    fn text(fitted: &Fitted) -> String {
        plain(&fitted.line.spans)
    }

    #[test]
    fn fits_at_several_widths() {
        for width in [4u16, 9, 20, 40, 60, 80, 120] {
            let zones = [
                vec![part("~/code/repo", 95), part("⎇ main", 60)],
                vec![part("ctx 34%", 94)],
                vec![part("Σ ≈$1.24", 97)],
            ];
            let fitted = fit_zones(zones, width, Style::default());
            assert!(
                fitted_width(&fitted) <= usize::from(width),
                "{width}: {:?}",
                text(&fitted)
            );
        }
    }

    #[test]
    fn zones_sit_at_the_edges_with_the_centre_centred() {
        let fitted = fit_zones(
            [
                vec![part("left", 1)],
                vec![part("mid", 1)],
                vec![part("right", 1)],
            ],
            31,
            Style::default(),
        );
        let line = text(&fitted);
        assert_eq!(line.chars().count(), 31);
        assert!(line.starts_with("left"));
        assert!(line.ends_with("right"));
        // free = 31 - 4 - 3 - 5 = 19; the centre starts after 4 + 9 columns.
        assert_eq!(line.find("mid"), Some(13));
    }

    #[test]
    fn lowest_priority_part_leaves_first() {
        let zones = [
            vec![part("aaaaaaaa", 90)],
            vec![],
            vec![part("bbbbbbbb", 10), part("cccccccc", 50)],
        ];
        let fitted = fit_zones(zones, 24, Style::default());
        let line = text(&fitted);
        assert!(line.contains("aaaaaaaa"));
        assert!(line.contains("cccccccc"));
        assert!(!line.contains("bbbbbbbb"), "{line:?}");
    }

    #[test]
    fn parts_step_to_narrower_forms_before_leaving() {
        let wide = Part::new(spans("permission: manual · shift+tab"), 52)
            .middle(spans("manual · shift+tab"))
            .short(spans("manual"))
            .keep();
        let fitted = fit_zones(
            [vec![part("~/repo", 95), wide], vec![], vec![]],
            24,
            Style::default(),
        );
        let line = text(&fitted);
        assert!(line.contains("~/repo"), "{line:?}");
        assert!(line.contains("manual"), "{line:?}");
        assert!(!line.contains("permission"), "{line:?}");
    }

    #[test]
    fn a_dropped_part_returns_when_room_allows() {
        let zones = [vec![part("one", 10), part("two", 20)], vec![], vec![]];
        let fitted = fit_zones(zones, 20, Style::default());
        assert_eq!(text(&fitted), "one · two");
    }

    #[test]
    fn kept_parts_are_cut_with_an_ellipsis() {
        let zones = [
            vec![part("/very/long/working/directory", 90).keep()],
            vec![],
            vec![],
        ];
        let fitted = fit_zones(zones, 12, Style::default());
        assert_eq!(text(&fitted), "/very/long/…");
        assert_eq!(fitted_width(&fitted), 12);
    }

    #[test]
    fn whole_parts_are_dropped_not_cut() {
        let zones = [
            vec![part("location", 95).keep()],
            vec![part("ctx 42% of 271k", 94).keep().whole()],
            vec![],
        ];
        let fitted = fit_zones(zones, 14, Style::default());
        let line = text(&fitted);
        assert!(!line.contains("ctx 4…"), "{line:?}");
    }

    #[test]
    fn dropped_details_are_reported() {
        let zones = [
            vec![part("location", 95).keep()],
            vec![],
            vec![part("2 agents · 1 bash", 40).details()],
        ];
        let fitted = fit_zones(zones, 12, Style::default());
        assert!(fitted.details_hidden);
        assert_eq!(fitted.dropped.len(), 1);
        assert!(!fitted.partly_hidden);
    }

    #[test]
    fn wide_characters_are_counted_in_cells() {
        let zones = [
            vec![part("日本語のパス/プロジェクト", 90).keep()],
            vec![],
            vec![part("🦀 ok", 10)],
        ];
        for width in [6u16, 10, 16, 30] {
            let fitted = fit_zones(zones.clone(), width, Style::default());
            assert!(fitted_width(&fitted) <= usize::from(width), "{width}");
        }
    }

    #[test]
    fn truncate_spans_keeps_styles() {
        let styled = vec![Span::styled(
            "abcdef",
            Style::default().emphasize(crate::ui::design::Emphasis::Strong),
        )];
        let cut = truncate_spans(&styled, 4, Style::default());
        assert_eq!(plain(&cut), "abc…");
        assert_eq!(
            cut[0].style,
            Style::default().emphasize(crate::ui::design::Emphasis::Strong)
        );
    }

    #[test]
    fn ascii_truncate_spans_never_overflows_max() {
        crate::theme::glyphs::with_ascii(|| {
            let dim = Style::default();
            let input = spans("abcdefghij");
            for max in 0..=10 {
                let cut = truncate_spans(&input, max, dim);
                assert!(
                    spans_width(&cut) <= max,
                    "max={max} overflowed: {:?} (w={})",
                    plain(&cut),
                    spans_width(&cut)
                );
            }
            assert_eq!(plain(&truncate_spans(&input, 6, dim)), "abc...");
            assert_eq!(plain(&truncate_spans(&input, 3, dim)), "...");
            assert_eq!(plain(&truncate_spans(&input, 2, dim)), "..");
        });
    }
}
