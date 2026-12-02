//! Hyperlinks: OSC 8 written per cell during the component's own render (codex's method), plus the click region.
//!
//! Each visible link cell becomes `ESC]8;id=<id>;<url>ESC\` + symbol + `ESC]8;;ESC\` with
//! `CellDiffOption::ForcedWidth(cell width)`: every cell closes its own link, so nothing leaks across cut rows, a
//! modal drawn later overwrites the cells (no bleed-through), and the shared `id` makes a wrapped link highlight as
//! one. Never write OSC 8 after the draw. OSC 8 is emitted only when `host.meta.terminal.hyperlinks` is true;
//! otherwise links draw as `mdLink` underline. Clicks go through the interaction registry (`Target::Link`) and send
//! an `open` frame; the host owns opening.
//!
//! Helpers: `remap_wrapped` (link columns across wrapped rows), `href_suffix` (the
//! `text (href)` fallback), `link_at` (hover read-back from the painted buffer).

use ratatui::buffer::{Buffer, CellDiffOption};
use ratatui::layout::Rect;
use std::collections::hash_map::DefaultHasher;
use std::hash::{Hash, Hasher};
use std::num::NonZeroU16;
use unicode_width::UnicodeWidthStr;

use crate::ui::ViewState;
use crate::ui::interact::{HoverStyle, Region, Target};

/// The longest destination written into OSC 8.
pub const MAX_DESTINATION: usize = 8 * 1024;

/// A URL fit for OSC 8: parsable, `http`/`https`/`mailto`/`file`, no control characters, bounded.
pub fn destination(url: &str) -> Option<String> {
    if url.len() > MAX_DESTINATION || url.chars().any(char::is_control) {
        return None;
    }
    let parsed = url::Url::parse(url).ok()?;
    matches!(parsed.scheme(), "http" | "https" | "mailto" | "file").then(|| parsed.to_string())
}

/// A stable id for a link (so its wrapped rows highlight together).
pub fn link_id(url: &str) -> String {
    let mut hasher = DefaultHasher::new();
    url.hash(&mut hasher);
    format!("oc{:x}", hasher.finish())
}

/// Wraps every cell of `area` (one row or more) in OSC 8 for `url`. Returns false (and changes nothing) when the
/// URL is not a valid destination.
pub fn set_link_span(buf: &mut Buffer, area: Rect, url: &str) -> bool {
    let Some(destination) = destination(url) else {
        return false;
    };
    let id = link_id(&destination);
    let area = area.intersection(buf.area);
    for y in area.top()..area.bottom() {
        let mut x = area.left();
        while x < area.right() {
            let cell = &mut buf[(x, y)];
            let symbol = cell.symbol().to_string();
            // A cell already inside a link keeps its first destination; control characters never reach the
            // terminal inside an OSC 8 payload.
            if symbol.contains('\x1b') {
                x = x.saturating_add(1);
                continue;
            }
            let width = u16::try_from(symbol.width()).unwrap_or(1).max(1);
            cell.set_symbol(&format!(
                "\x1b]8;id={id};{destination}\x1b\\{symbol}\x1b]8;;\x1b\\"
            ));
            if let Some(forced) = NonZeroU16::new(width) {
                cell.diff_option = CellDiffOption::ForcedWidth(forced);
            }
            x = x.saturating_add(width);
        }
    }
    true
}

/// Registers a link's click region and, when the terminal supports it, writes its OSC 8 cells.
pub fn add_link(view: &mut ViewState, buf: &mut Buffer, area: Rect, url: &str, osc8: bool) {
    if destination(url).is_none() {
        return;
    }
    if osc8 {
        set_link_span(buf, area, url);
    }
    view.interact.add(
        Region::new(
            area,
            Target::Link {
                url: url.to_string(),
            },
        )
        .hover(HoverStyle::Underline)
        .tooltip(url.to_string()),
    );
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_destinations() {
        assert!(destination("https://example.com/a?b=1").is_some());
        assert!(destination("javascript:alert(1)").is_none());
        assert!(destination("https://exa\u{7}mple.com").is_none());
        assert!(destination("not a url").is_none());
    }

    #[test]
    fn wraps_each_cell_with_a_forced_width() {
        let mut buf = Buffer::empty(Rect::new(0, 0, 10, 1));
        buf.set_string(0, 0, "link", ratatui::style::Style::default());
        assert!(set_link_span(
            &mut buf,
            Rect::new(0, 0, 4, 1),
            "https://example.com"
        ));
        let cell = &buf[(0, 0)];
        assert!(cell.symbol().starts_with("\x1b]8;id=oc"));
        assert!(cell.symbol().ends_with("l\x1b]8;;\x1b\\"));
        assert_eq!(
            cell.diff_option,
            CellDiffOption::ForcedWidth(NonZeroU16::MIN)
        );
        assert_eq!(buf[(4, 0)].diff_option, CellDiffOption::None);
    }

    #[test]
    fn invalid_destinations_register_no_click_region() {
        let mut view = ViewState::new();
        let mut buf = Buffer::empty(Rect::new(0, 0, 10, 1));
        add_link(
            &mut view,
            &mut buf,
            Rect::new(0, 0, 4, 1),
            "javascript:x",
            true,
        );
        assert_eq!(view.interact.links().count(), 0);
        add_link(
            &mut view,
            &mut buf,
            Rect::new(0, 0, 4, 1),
            "https://e.co/",
            true,
        );
        assert_eq!(view.interact.links().count(), 1);
    }
}
