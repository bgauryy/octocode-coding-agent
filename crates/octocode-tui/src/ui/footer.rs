//! The two-line footer under the editor.
//!
//! `fit.rs` is the pure fit algorithm, `parts.rs` builds the parts from
//! `host.footer.state`, `rows.rs` places them on two lines plus alert rows.
//! Clickable regions are registered for the model pill, running agents/jobs, and `/status` route.

pub mod fit;
pub mod parts;
pub mod rows;
pub mod work;

use std::time::Duration;

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::text::Line;

use crate::protocol::{ActivityLight, LightTone, UiState};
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
}

/// View state of the footer.
#[derive(Debug, Clone, Default)]
pub struct FooterView {
    /// Rows drawn last frame.
    pub rows: u16,
    /// Wall clock (ms) when the activity light last transitioned to `done` (drives the 450 ms settle).
    pub done_since_ms: Option<f64>,
    /// Previous activity light state for edge detection.
    pub last_light_state: Option<UiState>,
    /// The lines `Footer::prepare` built for this frame and the width they fit; `render` takes them.
    prepared: Option<(u16, Vec<Line<'static>>)>,
}

/// The footer component.
pub struct Footer;

impl Footer {
    /// Builds this frame's lines once (noting the light's edge into `done`) and keeps them for `render`: the rows they
    /// take.
    pub fn prepare(ctx: &Ctx<'_>, width: u16, view: &mut FooterView) -> u16 {
        let inner_width = if width > 4 { width - 2 } else { width };
        let light = ctx.store.session.light();
        if light.state == UiState::Done {
            if view
                .last_light_state
                .as_ref()
                .is_some_and(|last| *last != UiState::Done)
            {
                view.done_since_ms = Some(ctx.wall_ms);
            }
        } else {
            view.done_since_ms = None;
        }
        view.last_light_state = Some(light.state.clone());
        let lines = rows::footer_lines_with_light(ctx, inner_width, light, view.done_since_ms);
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
                Self::prepare(ctx, area.width, &mut view.footer);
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
        register_hits(ctx, inner, &lines, &mut view.interact);
    }

    /// The running light steps up its ramp every 120 ms (every 600 ms while the session only waits on background work,
    /// and never without focus, with reduced motion or under a screen reader), and a freshly done light settles for
    /// 450 ms; nothing else in the footer moves by itself, so an idle or unfocused footer asks for no frame.
    fn next_frame_in(&self, ctx: &Ctx<'_>, view: &ViewState) -> Option<Duration> {
        if !ctx.focused || ctx.reduced_motion || ctx.screen_reader {
            return None;
        }
        let state = view
            .footer
            .last_light_state
            .clone()
            .unwrap_or_else(|| ctx.store.session.light().state);
        if state == UiState::Running {
            let step = glyphs::session_decor_every(
                ctx.focused,
                ctx.store.session.background_only(),
                glyphs::SPINNER_INTERVAL,
            );
            let step = step.as_secs_f64() * 1000.0;
            let into = ctx.wall_ms.rem_euclid(step);
            return Some(Duration::from_secs_f64((step - into).max(1.0) / 1000.0));
        }
        if state == UiState::Done && ctx.theme.mode != crate::theme::ColorMode::NoColor {
            let opts = crate::theme::effects::LightOptions {
                now_ms: ctx.wall_ms,
                since_ms: view.footer.done_since_ms,
                reduced_motion: ctx.reduced_motion,
            };
            return crate::ui::design::state_light_frame_in(&crate::protocol::UiState::Done, opts);
        }
        None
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
        && let Some(entry) = ctx
            .store
            .session
            .footer
            .statuses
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
        if let Some(entry) = ctx
            .store
            .session
            .footer
            .statuses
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

/// Column width of `identity_part` at the start of Line 2 (`[light, " ", (word, sep)?, model, ell?]`).
fn model_pill_width(line: &Line<'_>, light: &ActivityLight, sep: &str, ellipsis: &str) -> u16 {
    let spans = &line.spans;
    if spans.len() < 3 {
        return u16::try_from(spans_width(spans)).unwrap_or(u16::MAX);
    }
    let has_word = light.tone != LightTone::Idle
        && spans.len() >= 5
        && spans[2].content.as_ref() == light.label
        && spans[3].content.as_ref() == sep;
    let mut end = if has_word { 5 } else { 3 };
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

    #[test]
    fn an_idle_footer_asks_for_no_frame() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let store = Store::new();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        assert_eq!(Footer.next_frame_in(&ctx, &ViewState::new()), None);
    }

    #[test]
    fn a_running_light_steps_every_120ms_and_freezes_when_unfocused_or_reduced() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut store = Store::new();
        store.session.streaming = true;
        let ctx = Ctx::new(&store, &theme, Instant::now(), 150.0);
        let view = ViewState::new();
        let delay = Footer.next_frame_in(&ctx, &view);
        assert_eq!(delay, Some(Duration::from_millis(90)));
        let mut still = ctx;
        still.reduced_motion = true;
        assert_eq!(Footer.next_frame_in(&still, &view), None);
        let mut away = ctx;
        away.focused = false;
        assert_eq!(Footer.next_frame_in(&away, &view), None);
        // The light follows the session's facts: once the run ends it asks for nothing.
        store.session.streaming = false;
        let ctx = Ctx::new(&store, &theme, Instant::now(), 150.0);
        assert_eq!(Footer.next_frame_in(&ctx, &view), None);
    }

    #[test]
    fn a_light_waiting_only_on_background_work_steps_every_600ms() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut store = Store::new();
        store.session.phase = Some(crate::protocol::Phase::Waiting(
            crate::protocol::PhaseWaiting {
                agents: 1,
                bash: 0,
                external: 0,
                queued: 0,
                names: None,
                words: None,
            },
        ));
        let view = ViewState::new();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 150.0);
        assert!(store.session.background_only());
        assert_eq!(
            Footer.next_frame_in(&ctx, &view),
            Some(Duration::from_millis(450))
        );
        // A reply streaming in the foreground keeps the crisp motion step.
        store.session.streaming = true;
        let ctx = Ctx::new(&store, &theme, Instant::now(), 150.0);
        assert!(!store.session.background_only());
        assert_eq!(
            Footer.next_frame_in(&ctx, &view),
            Some(Duration::from_millis(90))
        );
    }

    #[test]
    fn prepared_lines_are_drawn_once_and_match_the_height() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let store = Store::new();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut view = ViewState::new();
        let height = Footer::prepare(&ctx, 40, &mut view.footer);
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
    fn the_running_light_steps_and_holds_with_reduced_motion() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut store = Store::new();
        store.session.streaming = true;
        let style_at = |wall_ms: f64, focused: bool, reduced: bool| {
            let mut ctx = Ctx::new(&store, &theme, Instant::now(), wall_ms);
            ctx.focused = focused;
            ctx.reduced_motion = reduced;
            let area = Rect::new(0, 0, 80, Footer.desired_height(&ctx, 80));
            let mut buf = Buffer::empty(area);
            Footer.render(&ctx, area, &mut buf, &mut ViewState::new());
            let symbol = buf[(1, 1)].symbol().to_string();
            (symbol, buf[(1, 1)].fg)
        };
        // The phase circle steps (unfocused too) in one colour; reduced motion freezes on `◐`.
        assert_ne!(style_at(0.0, true, false).0, style_at(120.0, true, false).0);
        assert_eq!(style_at(0.0, true, false).1, style_at(120.0, true, false).1);
        assert_eq!(style_at(0.0, true, true), style_at(120.0, true, true));
        assert_eq!(style_at(120.0, true, true).0, "◐");
    }

    /// Driven from the session's own facts: a run that ends flashes the green `●` once and then holds it.
    #[test]
    fn a_run_that_finishes_settles_a_done_light() {
        use crate::protocol::{NoFields, Phase};
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut store = Store::new();
        store.session.streaming = true;
        let mut view = ViewState::new();
        let draw = |store: &Store, view: &mut ViewState, wall: f64| {
            let ctx = Ctx::new(store, &theme, Instant::now(), wall);
            let area = Rect::new(0, 0, 80, Footer.desired_height(&ctx, 80));
            let mut buf = Buffer::empty(area);
            Footer.render(&ctx, area, &mut buf, view);
            (
                buf[(1, 1)].symbol().to_string(),
                Footer.next_frame_in(&ctx, view),
            )
        };
        draw(&store, &mut view, 1000.0);
        store.session.streaming = false;
        store.session.phase = Some(Phase::Done(NoFields {}));
        let (symbol, next) = draw(&store, &mut view, 2000.0);
        assert_eq!(symbol, "●");
        assert_eq!(view.footer.done_since_ms, Some(2000.0));
        assert!(next.is_some(), "the settle asks for frames");
        let (symbol, next) = draw(&store, &mut view, 3000.0);
        assert_eq!(symbol, "●");
        assert_eq!(next, None, "after the settle the footer is still");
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
}
