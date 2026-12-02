//! The two-line footer under the editor.
//!
//! `fit.rs` is the pure fit algorithm, `parts.rs` builds the parts from
//! `host.footer.state`, `rows.rs` places them on two lines plus alert rows. The footer has no click behaviour in the
//! Node UI, so it registers no regions.

pub mod fit;
pub mod parts;
pub mod rows;

use std::time::Duration;

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;

use crate::theme::glyphs;
use crate::ui::ViewState;
use crate::ui::component::{Component, Ctx};

/// View state of the footer.
#[derive(Debug, Clone, Default)]
pub struct FooterView {
    /// Rows drawn last frame.
    pub rows: u16,
}

/// The footer component.
pub struct Footer;

impl Component for Footer {
    fn desired_height(&self, ctx: &Ctx<'_>, width: u16) -> u16 {
        u16::try_from(rows::footer_lines(ctx, width).len()).unwrap_or(2)
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        let lines = rows::footer_lines(ctx, area.width);
        view.footer.rows = u16::try_from(lines.len()).unwrap_or(0);
        for (index, line) in lines.iter().enumerate().take(usize::from(area.height)) {
            let y = area.y + u16::try_from(index).unwrap_or(0);
            buf.set_line(area.x, y, line, area.width);
        }
    }

    /// The running light steps up its green ramp every 200 ms (every 500 ms without focus, never with reduced
    /// motion), and a freshly done light settles for 450 ms; nothing else in the footer moves by itself, so an idle
    /// footer asks for no frame.
    fn next_frame_in(&self, ctx: &Ctx<'_>, _view: &ViewState) -> Option<Duration> {
        if ctx.reduced_motion {
            return None;
        }
        let footer = &ctx.store.session.footer.state;
        if let Some(activity) = &footer.activity
            && let Some(settle) =
                parts::settle_frame_in(activity, footer.activity_since, ctx.wall_ms, ctx.focused)
        {
            return Some(settle.max(Duration::from_millis(1)));
        }
        let running = match &footer.activity {
            Some(activity) => activity.state == "running",
            None => rows::derive_activity(ctx).state == "running",
        };
        if !running {
            return None;
        }
        let step = if ctx.focused {
            glyphs::SPINNER_INTERVAL
        } else {
            glyphs::SPINNER_INTERVAL.max(glyphs::UNFOCUSED_DECOR)
        };
        let step = step.as_secs_f64() * 1000.0;
        let into = ctx.wall_ms.rem_euclid(step);
        Some(Duration::from_secs_f64((step - into).max(1.0) / 1000.0))
    }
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
    fn a_running_light_steps_every_200ms_500ms_unfocused_and_never_reduced() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut store = Store::new();
        store.session.streaming = true;
        let ctx = Ctx::new(&store, &theme, Instant::now(), 150.0);
        let view = ViewState::new();
        let delay = Footer.next_frame_in(&ctx, &view);
        assert_eq!(delay, Some(Duration::from_millis(50)));
        let mut still = ctx;
        still.reduced_motion = true;
        assert_eq!(Footer.next_frame_in(&still, &view), None);
        let mut away = ctx;
        away.focused = false;
        assert_eq!(
            Footer.next_frame_in(&away, &view),
            Some(Duration::from_millis(350))
        );
        // The host's light decides once it sends one.
        store.session.footer.state.activity = Some(crate::protocol::ActivityLight {
            tone: "idle".to_string(),
            state: "pending".to_string(),
            label: "idle".to_string(),
        });
        let ctx = Ctx::new(&store, &theme, Instant::now(), 150.0);
        assert_eq!(Footer.next_frame_in(&ctx, &view), None);
    }

    #[test]
    fn the_running_light_ramps_without_focus_and_holds_with_reduced_motion() {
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
            assert_eq!(buf[(0, 1)].symbol(), "⏺");
            buf[(0, 1)].fg
        };
        // Steps of the green ramp differ (unfocused too); reduced motion holds one colour.
        assert_ne!(style_at(0.0, false, false), style_at(600.0, false, false));
        assert_eq!(style_at(0.0, true, true), style_at(600.0, true, true));
    }

    #[test]
    fn a_fresh_done_light_settles_from_the_host_time_then_holds_still() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut store = Store::new();
        store.session.footer.state.activity = Some(crate::protocol::ActivityLight {
            tone: "idle".to_string(),
            state: "done".to_string(),
            label: "done".to_string(),
        });
        store.session.footer.state.activity_since = Some(10_000.0);
        let view = ViewState::new();
        let at = |wall_ms: f64| Ctx::new(&store, &theme, Instant::now(), wall_ms);
        // Mid-settle it asks for the next step; once the 450 ms are over it asks for nothing.
        assert_eq!(
            Footer.next_frame_in(&at(10_100.0), &view),
            Some(Duration::from_millis(200))
        );
        assert_eq!(Footer.next_frame_in(&at(10_450.0), &view), None);
        let mut still = at(10_100.0);
        still.reduced_motion = true;
        assert_eq!(Footer.next_frame_in(&still, &view), None);
        // The light is brighter just after the change than once it settled.
        let light_fg = |wall_ms: f64| {
            let ctx = at(wall_ms);
            let area = Rect::new(0, 0, 80, Footer.desired_height(&ctx, 80));
            let mut buf = Buffer::empty(area);
            Footer.render(&ctx, area, &mut buf, &mut ViewState::new());
            buf[(0, 1)].fg
        };
        assert_ne!(light_fg(10_000.0), light_fg(11_000.0));
        // Without focus it still lands on its resting colour: one frame when the settle ends, none after.
        let mut away = at(10_100.0);
        away.focused = false;
        assert_eq!(
            Footer.next_frame_in(&away, &view),
            Some(Duration::from_millis(350))
        );
        let mut away = at(10_450.0);
        away.focused = false;
        assert_eq!(Footer.next_frame_in(&away, &view), None);
        // With no time from the host nothing settles.
        let mut untimed = Store::new();
        untimed.session.footer.state.activity = store.session.footer.state.activity.clone();
        let ctx = Ctx::new(&untimed, &theme, Instant::now(), 10_100.0);
        assert_eq!(Footer.next_frame_in(&ctx, &view), None);
    }
}
