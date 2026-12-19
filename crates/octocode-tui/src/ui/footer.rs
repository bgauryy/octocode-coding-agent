//! The two-line footer under the editor.
//!
//! `fit.rs` is the pure fit algorithm, `parts.rs` builds the parts from
//! `host.footer.state`, `rows.rs` places them on two lines plus alert rows. The footer has no click behaviour,
//! so it registers no regions.

pub mod fit;
pub mod parts;
pub mod rows;
pub mod work;

use std::time::Duration;

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;

use crate::protocol::UiState;
use crate::theme::glyphs;
use crate::ui::ViewState;
use crate::ui::component::{Component, Ctx};

/// View state of the footer.
#[derive(Debug, Clone, Default)]
pub struct FooterView {
    /// Rows drawn last frame.
    pub rows: u16,
    /// Wall clock (ms) when the activity light last transitioned to `done` (drives the 450 ms settle).
    pub done_since_ms: Option<f64>,
    /// Previous activity light state for edge detection.
    pub last_light_state: Option<UiState>,
}

/// The footer component.
pub struct Footer;

impl Component for Footer {
    fn desired_height(&self, ctx: &Ctx<'_>, width: u16) -> u16 {
        u16::try_from(rows::footer_lines(ctx, width).len()).unwrap_or(2)
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        let light_state = ctx.store.session.light().state;
        if light_state == UiState::Done {
            if view
                .footer
                .last_light_state
                .as_ref()
                .is_some_and(|last| *last != UiState::Done)
            {
                view.footer.done_since_ms = Some(ctx.wall_ms);
            }
        } else {
            view.footer.done_since_ms = None;
        }
        view.footer.last_light_state = Some(light_state);
        let lines = rows::footer_lines_with_done(ctx, area.width, view.footer.done_since_ms);
        view.footer.rows = u16::try_from(lines.len()).unwrap_or(0);
        for (index, line) in lines.iter().enumerate().take(usize::from(area.height)) {
            let y = area.y + u16::try_from(index).unwrap_or(0);
            buf.set_line(area.x, y, line, area.width);
        }
    }

    /// The running light steps up its ramp every 200 ms (every 500 ms without focus, never with reduced
    /// motion or screen reader), and a freshly done light settles for 450 ms; nothing else in the footer moves by
    /// itself, so an idle footer asks for no frame.
    fn next_frame_in(&self, ctx: &Ctx<'_>, view: &ViewState) -> Option<Duration> {
        if ctx.reduced_motion || ctx.screen_reader {
            return None;
        }
        let state = ctx.store.session.light().state;
        if state == UiState::Running {
            let step = if ctx.focused {
                glyphs::SPINNER_INTERVAL
            } else {
                glyphs::SPINNER_INTERVAL.max(glyphs::UNFOCUSED_DECOR)
            };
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
    fn a_running_light_steps_every_120ms_500ms_unfocused_and_never_reduced() {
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
        assert_eq!(
            Footer.next_frame_in(&away, &view),
            Some(Duration::from_millis(350))
        );
        // The light follows the session's facts: once the run ends it asks for nothing.
        store.session.streaming = false;
        let ctx = Ctx::new(&store, &theme, Instant::now(), 150.0);
        assert_eq!(Footer.next_frame_in(&ctx, &view), None);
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
            let symbol = buf[(0, 1)].symbol().to_string();
            (symbol, buf[(0, 1)].fg)
        };
        // The phase circle steps (unfocused too) in one colour; reduced motion freezes on `◐`.
        assert_ne!(style_at(0.0, true, false).0, style_at(110.0, true, false).0);
        assert_eq!(style_at(0.0, true, false).1, style_at(110.0, true, false).1);
        assert_eq!(style_at(0.0, true, true), style_at(110.0, true, true));
        assert_eq!(style_at(110.0, true, true).0, "◐");
    }
}
