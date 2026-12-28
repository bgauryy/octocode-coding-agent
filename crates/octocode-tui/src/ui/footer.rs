//! The two-line footer under the editor.
//!
//! `fit.rs` is the pure fit algorithm, `parts.rs` builds the parts from
//! `host.footer.state`, `rows.rs` places them on two lines plus alert rows.
//! Clickable regions are registered for the model pill, running agents/jobs, and `/status` route.

pub mod fit;
pub mod parts;
pub mod rows;
pub mod work;

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::text::Line;

use crate::protocol::ActivityLight;
use crate::text::{spans_width, str_width};
use crate::theme::glyphs;
use crate::ui::ViewState;
use crate::ui::component::{Component, Ctx};
use crate::ui::interact::{HoverStyle, InteractionRegistry, Region, Target};

/// `Target::Custom` owner and ids for clickable footer regions.
pub mod target {
    pub const OWNER: &str = "footer";
    pub const MODEL: u64 = 1;
    pub const RUNNING: u64 = 2;
    pub const STATUS: u64 = 3;
    pub const MERGE: u64 = 4;
    pub const BACKLOG: u64 = 5;
    pub const PERMISSION: u64 = 6;
}

/// View state of the footer.
#[derive(Debug, Clone, Default)]
pub struct FooterView {
    /// Rows drawn last frame.
    pub rows: u16,
    /// The lines `Footer::prepare` built for this frame and the width they fit; `render` takes them.
    prepared: Option<(u16, Vec<Line<'static>>)>,
    /// What other rows of this frame already list.
    listed: rows::Listed,
}

/// The footer component.
pub struct Footer;

impl Footer {
    /// Builds this frame's lines once for a terminal `terminal_height` rows tall and keeps them for `render`: the rows
    /// they take.
    pub fn prepare(
        ctx: &Ctx<'_>,
        width: u16,
        terminal_height: u16,
        listed: rows::Listed,
        view: &mut FooterView,
    ) -> u16 {
        let inner_width = if width > 4 { width - 2 } else { width };
        let light = ctx.store.session.light();
        let statuses = rows::footer_statuses(ctx, listed);
        let lines = rows::footer_lines_with_light(ctx, inner_width, light, &statuses);
        let lines = rows::rows_for_height(lines, &statuses, terminal_height);
        view.listed = listed;
        let height = u16::try_from(lines.len()).unwrap_or(u16::MAX);
        view.prepared = Some((width, lines));
        height
    }
}

impl Component for Footer {
    fn desired_height(&self, ctx: &Ctx<'_>, width: u16) -> u16 {
        let inner_width = if width > 4 { width - 2 } else { width };
        u16::try_from(rows::footer_lines(ctx, inner_width).len()).unwrap_or(2)
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        let pad = u16::from(area.width > 4);
        let inner = Rect::new(
            area.x + pad,
            area.y,
            area.width.saturating_sub(pad * 2),
            area.height,
        );
        let lines = match view.footer.prepared.take() {
            Some((width, lines)) if width == area.width => lines,
            _ => {
                let listed = view.footer.listed;
                Self::prepare(ctx, area.width, u16::MAX, listed, &mut view.footer);
                view.footer
                    .prepared
                    .take()
                    .map(|(_, lines)| lines)
                    .unwrap_or_default()
            }
        };
        view.footer.rows = u16::try_from(lines.len()).unwrap_or(0);
        for (index, line) in lines.iter().enumerate().take(usize::from(inner.height)) {
            let y = inner.y + u16::try_from(index).unwrap_or(0);
            buf.set_line(inner.x, y, line, inner.width);
        }
        let statuses = rows::footer_statuses(ctx, view.footer.listed);
        register_hits(ctx, inner, &lines, &statuses, &mut view.interact);
    }
}

fn find_span(line: &Line<'_>, mut pred: impl FnMut(&str) -> bool) -> Option<(usize, usize)> {
    let mut col = 0usize;
    for span in &line.spans {
        let text = span.content.as_ref();
        let w = str_width(text);
        if pred(text) {
            return Some((col, w));
        }
        col += w;
    }
    None
}

/// Registers clickable footer pills (model picker on line 2, active agents/jobs on line 1, `/status` overflow route).
fn register_hits(
    ctx: &Ctx<'_>,
    area: Rect,
    lines: &[Line<'_>],
    statuses: &[crate::protocol::StatusEntry],
    interact: &mut InteractionRegistry,
) {
    if area.width == 0 || area.height == 0 {
        return;
    }
    let mut add = |x: usize, y: usize, w: usize, id: u64, tip: &str| {
        if let (Ok(x), Ok(y), Ok(rw)) = (u16::try_from(x), u16::try_from(y), u16::try_from(w))
            && rw > 0
            && x < area.width
            && y < area.height
        {
            let rect = Rect::new(area.x + x, area.y + y, rw.min(area.width - x), 1);
            let target = Target::Custom {
                owner: target::OWNER,
                id,
            };
            interact.add(
                Region::new(rect, target)
                    .hover(HoverStyle::Underline)
                    .tooltip(tip),
            );
        }
    };
    let set = glyphs::set();
    if let Some(top) = lines.first()
        && let Some(chip) = ctx.store.session.footer.state.chip.as_ref()
        && !chip.mode.is_empty()
    {
        let icon = if chip.icon.is_empty() {
            String::new()
        } else {
            format!("{} ", chip.icon)
        };
        let full = parts::plain_row(&format!("{icon}permission: {}", chip.mode));
        let short = if chip.short.is_empty() {
            parts::plain_row(&format!("{icon}{}", chip.mode))
        } else {
            parts::plain_row(&chip.short)
        };
        let named = parts::plain_row(&format!("{icon}{}", chip.mode));
        if let Some((col, w)) = find_span(top, |t| {
            t == full || t == named || (!short.is_empty() && t == short)
        }) {
            add(
                col,
                0,
                w,
                target::PERMISSION,
                "Permission mode (/permissions)",
            );
        }
    }
    if let Some(top) = lines.first()
        && let Some(entry) = statuses
            .iter()
            .find(|entry| entry.key == rows::keys::RUNNING && !entry.text.is_empty())
    {
        let full = parts::plain_row(&entry.text);
        let short = rows::running_short(&full);
        if let Some((col, w)) = find_span(top, |t| !t.is_empty() && (t == full || t == short)) {
            add(col, 0, w, target::RUNNING, "Open agents (/agents)");
        }
    }
    if let Some(ready) = ctx
        .store
        .session
        .footer
        .state
        .agents
        .as_ref()
        .map(|agents| agents.merge_ready)
        .filter(|&ready| ready > 0)
    {
        let forms = work::merge_forms(ready, set);
        for (row_idx, line) in lines
            .iter()
            .enumerate()
            .take(usize::from(area.height).min(2))
        {
            if let Some((col, w)) = find_span(line, |t| forms.iter().any(|f| f == t)) {
                add(
                    col,
                    row_idx,
                    w,
                    target::MERGE,
                    "Review unmerged subagent branches (/agents)",
                );
                break;
            }
        }
    }
    if area.height >= 2
        && let Some(bottom) = lines.get(1)
        && !bottom.spans.is_empty()
    {
        let light = ctx.store.session.light();
        let pill_w = usize::from(model_pill_width(bottom, &light, set.sep, set.ellipsis));
        add(0, 1, pill_w, target::MODEL, "Switch model (/model)");
        if let Some(entry) = statuses
            .iter()
            .find(|entry| entry.key == rows::keys::BACKLOG && !entry.text.is_empty())
        {
            let full = parts::plain_row(&entry.text);
            let (mid, short) = rows::backlog_forms(&full);
            if let Some((col, w)) = find_span(bottom, |t| {
                !t.is_empty() && (t == full || Some(t) == mid || Some(t) == short)
            }) {
                add(col, 1, w, target::BACKLOG, "Open backlog (/backlog)");
            }
        }
    }
    for (row_idx, line) in lines
        .iter()
        .enumerate()
        .skip(1)
        .take(usize::from(area.height - 1))
    {
        if let Some((col, w)) = find_span(line, |t| t.contains("/status")) {
            add(col, row_idx, w, target::STATUS, "Session details (/status)");
        }
    }
}

/// Column width of `identity_part` at the start of Line 2 (`[(light, " ", (word, sep)?)?, model, effort?, ell?]`).
fn model_pill_width(line: &Line<'_>, light: &ActivityLight, sep: &str, ellipsis: &str) -> u16 {
    let spans = &line.spans;
    let has_word = spans.len() >= 5
        && spans[2].content.as_ref() == light.label
        && spans[3].content.as_ref() == sep;
    let mut end = match (parts::light_shows(light), has_word) {
        (false, _) => 1,
        (true, true) => 5,
        (true, false) => 3,
    };
    if spans.get(end).is_some_and(|s| s.content.starts_with(':')) {
        end += 1;
    }
    if spans
        .get(end)
        .is_some_and(|s| s.content.as_ref() == ellipsis)
    {
        end += 1;
    }
    u16::try_from(spans_width(&spans[..end.min(spans.len())])).unwrap_or(u16::MAX)
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use ratatui::buffer::Buffer;

    use super::*;
    use crate::store::Store;
    use crate::theme::{ColorMode, Theme};

    fn row(buf: &Buffer, y: u16) -> String {
        (0..buf.area.width)
            .map(|x| buf[(x, y)].symbol().to_string())
            .collect()
    }

    #[test]
    fn renders_two_lines_for_an_empty_store_at_any_width() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let store = Store::new();
        for width in [6u16, 20, 80] {
            let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
            let height = Footer.desired_height(&ctx, width);
            assert!(height >= 2);
            let area = Rect::new(0, 0, width, height);
            let mut buf = Buffer::empty(area);
            let mut view = ViewState::new();
            Footer.render(&ctx, area, &mut buf, &mut view);
            assert_eq!(view.footer.rows, height);
            assert!(row(&buf, 1).contains("no model") || width < 9, "{width}");
        }
    }

    /// The footer is static telemetry: only the task dock above the composer moves.
    #[test]
    fn the_footer_never_asks_for_a_frame_or_spins() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut store = Store::new();
        store.session.streaming = true;
        let glyph_at = |wall_ms: f64| {
            let ctx = Ctx::new(&store, &theme, Instant::now(), wall_ms);
            assert_eq!(Footer.next_frame_in(&ctx, &ViewState::new()), None);
            let area = Rect::new(0, 0, 80, Footer.desired_height(&ctx, 80));
            let mut buf = Buffer::empty(area);
            Footer.render(&ctx, area, &mut buf, &mut ViewState::new());
            buf[(1, 1)].symbol().to_string()
        };
        assert_eq!(glyph_at(0.0), glyph_at(120.0));
        assert_eq!(glyph_at(0.0), glyph_at(150.0));
    }

    #[test]
    fn prepared_lines_are_drawn_once_and_match_the_height() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let store = Store::new();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut view = ViewState::new();
        let height = Footer::prepare(&ctx, 40, 24, rows::Listed::default(), &mut view.footer);
        assert_eq!(height, Footer.desired_height(&ctx, 40));
        let area = Rect::new(0, 0, 40, height);
        let mut buf = Buffer::empty(area);
        Footer.render(&ctx, area, &mut buf, &mut view);
        assert_eq!(view.footer.rows, height);
        assert!(
            view.footer.prepared.is_none(),
            "render takes the prepared lines"
        );
        assert!(row(&buf, 1).contains("no model"));
    }

    #[test]
    fn registers_clickable_model_running_and_status_regions() {
        let theme = Theme::octocode_dark(ColorMode::NoColor);
        let mut store = Store::new();
        store.session.footer.state.model = Some("claude-sonnet".to_string());
        store.session.footer.state.thinking = Some("high".to_string());
        store.session.footer.state.agents = Some(crate::protocol::FooterAgents {
            merge_ready: 2,
            ..crate::protocol::FooterAgents::default()
        });
        store
            .session
            .footer
            .statuses
            .push(crate::protocol::StatusEntry {
                key: rows::keys::RUNNING.to_string(),
                text: "2 agents · 1 bash".to_string(),
                tone: Some(crate::protocol::StatusTone::Accent),
            });
        store
            .session
            .footer
            .statuses
            .push(crate::protocol::StatusEntry {
                key: rows::keys::BACKLOG.to_string(),
                text: "tasks: 4 active · 5 todo".to_string(),
                tone: Some(crate::protocol::StatusTone::Muted),
            });
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut view = ViewState::new();
        let area = Rect::new(0, 10, 100, Footer.desired_height(&ctx, 100));
        let mut buf = Buffer::empty(area);
        Footer.render(&ctx, area, &mut buf, &mut view);
        let model = Target::Custom {
            owner: target::OWNER,
            id: target::MODEL,
        };
        let running = Target::Custom {
            owner: target::OWNER,
            id: target::RUNNING,
        };
        let merge = Target::Custom {
            owner: target::OWNER,
            id: target::MERGE,
        };
        let backlog = Target::Custom {
            owner: target::OWNER,
            id: target::BACKLOG,
        };
        let m_rect = view
            .interact
            .regions_for(&model)
            .next()
            .expect("model hit")
            .rect;
        assert_eq!((m_rect.x, m_rect.y), (1, 11));
        assert!(m_rect.width >= "claude-sonnet:high".len() as u16);
        let r_rect = view
            .interact
            .regions_for(&running)
            .next()
            .expect("running hit")
            .rect;
        assert_eq!(r_rect.y, 10);
        let merge_rect = view
            .interact
            .regions_for(&merge)
            .next()
            .expect("merge hit")
            .rect;
        assert_eq!(merge_rect.y, 10);
        let backlog_rect = view
            .interact
            .regions_for(&backlog)
            .next()
            .expect("backlog hit")
            .rect;
        assert_eq!(backlog_rect.y, 11);
    }

    #[test]
    fn permission_chip_hit_registers_at_wide_and_compact_widths() {
        let theme = Theme::octocode_dark(ColorMode::NoColor);
        let mut store = Store::new();
        store.session.meta.cwd = "/repo".to_string();
        store.session.footer.state.chip = Some(crate::protocol::PermissionChip {
            icon: String::new(),
            mode: "workspace".to_string(),
            short: "ws".to_string(),
            key: "shift+tab".to_string(),
            counters: String::new(),
            tone: "accent".to_string(),
        });
        let perm = Target::Custom {
            owner: target::OWNER,
            id: target::PERMISSION,
        };
        for width in [120u16, 42u16] {
            let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
            let mut view = ViewState::new();
            let area = Rect::new(0, 5, width, Footer.desired_height(&ctx, width));
            let mut buf = Buffer::empty(area);
            Footer.render(&ctx, area, &mut buf, &mut view);
            let rect = view
                .interact
                .regions_for(&perm)
                .next()
                .unwrap_or_else(|| panic!("permission hit missing at width {width}"))
                .rect;
            assert_eq!(rect.y, 5);
            assert!(rect.width >= 2);
        }
    }
}
