//! Colour effects: per-grapheme gradients (banner mark, brand spinner, selected row, rules), the brand ramp and the
//! state lights.
//!
//! Ports `createGradient` (`packages/common/src/terminal-design.ts`, 8 steps), the banner
//! ramp of `octocode/ui/chrome.ts` (`themeRamp`, 32 steps, glow x 0.78), `theme/status.ts` (`lightOf`, `stateLight`,
//! `stateMark`) and `theme/gradients.ts`. Everything degrades through `ColorMode`: no colour under `NO_COLOR`, nearest
//! palette colour in 256 and 16 colours. Node's `liveShimmer` has no port: its only user, the working status, is drawn
//! in the editor border, where Node paints the detail `muted`.
//!
//! Colours that do not change per frame are computed once: a `Gradient` holds its nine degraded steps, and the `Theme`
//! caches the static gradients and the brand spinner styles when it is built.
//!
//! Reduced motion: Node's lights read a clock that nothing configures, so they ignore reduced motion. Rust has
//! one clock and follows the stated intent: a still light in reduced motion. The
//! caller passes `reduced_motion` (`!motion_allowed(ctx)`; an unfocused terminal only slows) and the time
//! (`ctx.wall_ms`); `light_frame_in` / `mark_frame_in` say when the next frame is due, `None` when nothing moves.

use std::time::Duration;

use ratatui::style::{Color, Modifier, Style};
use ratatui::text::Span;
use unicode_segmentation::UnicodeSegmentation;

use super::color_mode::{ColorMode, degrade};
use super::oklab::{Rgb, mix_oklch};
use super::{Theme, Token};
use crate::protocol::UiState;
use crate::text::grapheme_width;

fn color_of(rgb: Rgb, mode: ColorMode) -> Color {
    degrade(Color::Rgb(rgb.0, rgb.1, rgb.2), mode)
}

/// JavaScript `Math.round` for non-negative values.
fn round_half_up(value: f32) -> f32 {
    (value + 0.5).floor()
}

/// A duration of `ms` milliseconds, at least 1 ms; NaN and negative values never panic.
fn millis(ms: f64) -> Duration {
    let whole = ms.ceil();
    if whole.is_finite() && whole >= 1.0 {
        Duration::from_millis(whole as u64)
    } else {
        Duration::from_millis(1)
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Gradients
// ---------------------------------------------------------------------------------------------------------------

/// The colour at `t` (0..=1) along evenly spaced `stops` (`along`: OKLCH mix between neighbouring stops).
pub fn gradient_at(stops: &[Rgb], t: f32) -> Option<Rgb> {
    match stops {
        [] => None,
        [only] => Some(*only),
        _ => {
            let scaled = t.clamp(0.0, 1.0) * (stops.len() - 1) as f32;
            let index = (scaled.floor() as usize).min(stops.len() - 2);
            Some(mix_oklch(
                stops[index],
                stops[index + 1],
                scaled - index as f32,
            ))
        }
    }
}

/// Which cell colour a gradient paints.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Layer {
    Foreground,
    Background,
}

/// How a gradient runs across the text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Shape {
    /// `from` at the left, `to` at the right.
    Linear,
    /// `from` at both ends, `to` in the middle.
    Center,
}

/// A static gradient quantised to 8 steps (`createGradient`): the colours are computed and degraded once, painting is
/// a table lookup per cell.
#[derive(Debug, Clone, PartialEq)]
pub struct Gradient {
    codes: [Rgb; Self::STEPS + 1],
    colors: [Color; Self::STEPS + 1],
    layer: Layer,
    shape: Shape,
}

impl Gradient {
    /// Colour steps a gradient is quantised to.
    pub const STEPS: usize = 8;

    /// `None` when the colours cannot blend: only truecolor and 256 colours can show a blend (`canBlendColors`).
    /// Callers pass `None` colours for palette-indexed tokens, which follow the terminal's own palette.
    pub fn new(from: Rgb, to: Rgb, mode: ColorMode, layer: Layer, shape: Shape) -> Option<Self> {
        if !mode.can_blend() {
            return None;
        }
        let mut codes = [from; Self::STEPS + 1];
        for (step, code) in codes.iter_mut().enumerate() {
            *code = match step {
                0 => from,
                Self::STEPS => to,
                _ => mix_oklch(from, to, step as f32 / Self::STEPS as f32),
            };
        }
        let colors = codes.map(|code| color_of(code, mode));
        Some(Self {
            codes,
            colors,
            layer,
            shape,
        })
    }

    /// The step (0..=8) of the cell at `cell` in a text of `width` cells.
    pub fn step_at(&self, cell: usize, width: usize) -> usize {
        let last = width.saturating_sub(1).max(1) as f32;
        let x = (cell as f32 / last).min(1.0);
        let position = match self.shape {
            Shape::Linear => x,
            Shape::Center => 1.0 - (2.0 * x - 1.0).abs(),
        };
        (round_half_up(position * Self::STEPS as f32) as usize).min(Self::STEPS)
    }

    /// `style` with the gradient's colour for the cell at `cell` of `width` cells (one cell of `spans`).
    pub fn style_at(&self, cell: usize, width: usize, style: Style) -> Style {
        let color = self.colors[self.step_at(cell, width)];
        match self.layer {
            Layer::Foreground => style.fg(color),
            Layer::Background => style.bg(color),
        }
    }

    /// The sRGB colour of a step.
    #[cfg(test)]
    pub fn step_color(&self, step: usize) -> Rgb {
        self.codes[step.min(Self::STEPS)]
    }

    /// `text` painted cell by cell on top of `style`. Runs of one step share a span.
    pub fn spans(&self, text: &str, style: Style) -> Vec<Span<'static>> {
        let graphemes: Vec<&str> = text.graphemes(true).collect();
        let width: usize = graphemes.iter().map(|g| grapheme_width(g)).sum();
        let paint = |step: usize| {
            let color = self.colors[step.min(Self::STEPS)];
            match self.layer {
                Layer::Foreground => style.fg(color),
                Layer::Background => style.bg(color),
            }
        };
        let mut spans: Vec<Span<'static>> = Vec::new();
        let mut run = String::new();
        let mut run_step: Option<usize> = None;
        let mut cell = 0usize;
        for grapheme in graphemes {
            let step = self.step_at(cell, width);
            cell += grapheme_width(grapheme);
            if run_step != Some(step) {
                if let Some(previous) = run_step
                    && !run.is_empty()
                {
                    spans.push(Span::styled(std::mem::take(&mut run), paint(previous)));
                }
                run_step = Some(step);
            }
            run.push_str(grapheme);
        }
        if let Some(step) = run_step
            && !run.is_empty()
        {
            spans.push(Span::styled(run, paint(step)));
        }
        spans
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Brand ramp
// ---------------------------------------------------------------------------------------------------------------

/// The brand ramp: `brandStart` -> `brandMid` -> `brandEnd` (bold), with an optional glow toward `brandGlow` for the
/// typing frontier and the shimmer wave (`themeRamp`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct BrandRamp {
    pub stops: [Rgb; 3],
    pub glow: Rgb,
    pub mode: ColorMode,
}

/// How much of `brandGlow` a full glow mixes in.
pub const BRAND_GLOW_FACTOR: f32 = 0.78;

impl BrandRamp {
    /// The theme's ramp (tokens a theme omits already fall back to `accent`, `borderAccent`, `mdLink`).
    pub fn from_theme(theme: &Theme) -> Self {
        Self {
            stops: [
                theme.concrete(Token::BrandStart),
                theme.concrete(Token::BrandMid),
                theme.concrete(Token::BrandEnd),
            ],
            glow: theme.concrete(Token::BrandGlow),
            mode: theme.mode,
        }
    }

    /// The ramp colour at `t` (0..1) with `glow` (0..1) toward `brandGlow`.
    pub fn color(&self, t: f32, glow: f32) -> Rgb {
        let along = gradient_at(&self.stops, t).unwrap_or(self.stops[0]);
        if glow > 0.0 {
            mix_oklch(along, self.glow, (glow * BRAND_GLOW_FACTOR).min(1.0))
        } else {
            along
        }
    }

    /// The bold style of the ramp at `t`.
    pub fn style(&self, t: f32, glow: f32) -> Style {
        Style::default()
            .fg(color_of(self.color(t, glow), self.mode))
            .add_modifier(Modifier::BOLD)
    }

    /// The style of frame `index` of a `count`-frame spinner walking the ramp out and back, so the colour loops
    /// without a jump (`spinnerFrames`): `t = 1 - |1 - 2 i / n|`.
    pub fn frame_style(&self, index: usize, count: usize) -> Style {
        if count == 0 {
            return self.style(0.0, 0.0);
        }
        let t = 1.0 - (1.0 - (2.0 * (index % count) as f32) / count as f32).abs();
        self.style(t, 0.0)
    }
}

// ---------------------------------------------------------------------------------------------------------------
// State lights
// ---------------------------------------------------------------------------------------------------------------

/// How far the brightest settle step sits from `success` toward the bright green.
const RAMP_REACH: f32 = 0.55;

/// `STATE_COLOR`, the one colour role of each state on every surface (lights and outcome marks): pending dim,
/// running accent, waiting the attention hue (warning), done success, failed error, stopped/cancelled muted.
pub fn state_token(state: &UiState) -> Token {
    match state {
        UiState::Pending | UiState::Other(_) => Token::Dim,
        UiState::Running => Token::Accent,
        UiState::Waiting => Token::Warning,
        UiState::Done => Token::Success,
        UiState::Failed => Token::Error,
        UiState::Stopped => Token::Muted,
    }
}

/// What a surface needs to draw a state's light.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct LightOptions {
    /// Frame time in milliseconds (`ctx.wall_ms`).
    pub now_ms: f64,
    /// When the state was entered (same clock): a `done` light settles from bright to its green once after it.
    pub since_ms: Option<f64>,
    pub reduced_motion: bool,
}

/// How far toward the bright green a light is drawn (0 = the role colour): a fresh `done` light settles from 1 to 0
/// over 450 ms. Nothing else breathes.
pub fn light_ramp(state: &UiState, options: LightOptions) -> f32 {
    if options.reduced_motion {
        return 0.0;
    }
    match state {
        UiState::Done => options.since_ms.map_or(0.0, |since| {
            super::glyphs::settle(options.now_ms, since, super::glyphs::FLASH)
        }),
        _ => 0.0,
    }
}

/// The glyph of a state's light: a running light steps the phase circle `◐◓◑◒` every 110 ms; with reduced motion it
/// freezes on `◐`. Waiting never animates.
pub fn light_glyph(state: &UiState, options: LightOptions) -> &'static str {
    let set = super::glyphs::set();
    match state {
        UiState::Running if !options.reduced_motion => {
            super::glyphs::Family::Phase.frame(options.now_ms, false)
        }
        _ => set.light(state),
    }
}

/// Whether a light still moves: a running one on the clock, a fresh done one until it has settled.
pub fn light_moves(state: &UiState, options: LightOptions) -> bool {
    if options.reduced_motion {
        return false;
    }
    match state {
        UiState::Running => true,
        UiState::Done => options
            .since_ms
            .is_some_and(|since| options.now_ms - since < super::glyphs::FLASH.as_millis() as f64),
        _ => false,
    }
}

/// When a light next changes (for `next_frame_in`): a running light at its next phase step, a settling done light
/// every 200 ms (`MOTION.glowFrameMs`) and once more when the flash ends; `None` while it is still.
pub fn light_frame_in(state: &UiState, options: LightOptions) -> Option<Duration> {
    if !light_moves(state, options) {
        return None;
    }
    match state {
        UiState::Running => super::glyphs::Family::Phase.frame_in(options.now_ms, false),
        _ => {
            let since = options.since_ms.unwrap_or(options.now_ms);
            let left = super::glyphs::FLASH.as_millis() as f64 - (options.now_ms - since);
            Some(millis(
                left.min(super::glyphs::GLOW_FRAME.as_millis() as f64),
            ))
        }
    }
}

/// The bright end of the success ramp, derived from the theme's own `Success` hue in OKLCH so colorblind themes
/// (where `Success` is blue) glow brighter in their own palette rather than shifting green.
pub fn bright_green(theme: &Theme) -> Rgb {
    let base = theme.concrete(Token::Success);
    let target = match theme.appearance {
        super::Appearance::Dark => Rgb(255, 255, 255),
        super::Appearance::Light => Rgb(0, 150, 60),
    };
    match theme.appearance {
        super::Appearance::Dark => mix_oklch(base, target, 0.55),
        // On light themes, deepen/intensify the theme's own success hue without overriding colorblind palettes.
        super::Appearance::Light => {
            let lch = super::oklab::rgb_to_oklch(base);
            // Green hues sit around 125..=170° in OKLCH; preserve hue for non-green (colorblind) palettes.
            if (120.0..=175.0).contains(&lch.h) {
                mix_oklch(base, target, 0.55)
            } else {
                mix_oklch(base, Rgb(0, 0, 0), 0.25)
            }
        }
    }
}

/// `token` mixed toward `toward` by `amount`, or the plain token style when nothing is mixed.
fn glow(theme: &Theme, token: Token, toward: Rgb, amount: f32) -> Style {
    if amount <= 0.0 {
        return theme.style(token);
    }
    let mixed = mix_oklch(theme.concrete(token), toward, amount.min(1.0));
    Style::default().fg(color_of(mixed, theme.mode))
}

/// The style of a state's light (`stateLight`): its role colour; a fresh done light settles from bright green.
pub fn light_style(theme: &Theme, state: &UiState, options: LightOptions) -> Style {
    let ramp = light_ramp(state, options);
    glow(
        theme,
        state_token(state),
        bright_green(theme),
        ramp * RAMP_REACH,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::buffer::Buffer;
    use ratatui::layout::Rect;
    use ratatui::text::Line;
    use ratatui::widgets::Widget;

    fn text_of(spans: &[Span<'_>]) -> String {
        spans.iter().map(|span| span.content.as_ref()).collect()
    }

    /// The symbols a line of `spans` draws into a one-row buffer of `width` cells.
    fn drawn(spans: Vec<Span<'static>>, width: u16) -> Buffer {
        let area = Rect::new(0, 0, width, 1);
        let mut buffer = Buffer::empty(area);
        Line::from(spans).render(area, &mut buffer);
        buffer
    }

    fn symbols(buffer: &Buffer) -> Vec<String> {
        let area = buffer.area;
        (0..area.width)
            .map(|x| buffer[(x, 0)].symbol().to_string())
            .collect()
    }

    fn rgb_fg(span: &Span<'_>) -> Option<(u8, u8, u8)> {
        match span.style.fg {
            Some(Color::Rgb(r, g, b)) => Some((r, g, b)),
            _ => None,
        }
    }

    #[test]
    fn a_finished_light_freezes_to_its_final_mark_and_never_moves_again() {
        let set = super::super::glyphs::set();
        let at = |now_ms: f64, since_ms: Option<f64>| LightOptions {
            now_ms,
            since_ms,
            reduced_motion: false,
        };
        // While it runs the light steps through the phase circle.
        let running: Vec<&str> = (0..4)
            .map(|step| light_glyph(&UiState::Running, at(step as f64 * 110.0, None)))
            .collect();
        assert_eq!(running, set.phase);
        // The row finishes at t = 1000 ms: the frame is replaced in place by the outcome mark, at every later time.
        for state in [UiState::Done, UiState::Failed, UiState::Stopped] {
            let mark = set.light(&state);
            assert!(!set.phase.contains(&mark), "{state:?}");
            for now in [1_000.0, 1_110.0, 1_450.0, 60_000.0, 3_600_000.0] {
                assert_eq!(
                    light_glyph(&state, at(now, Some(1_000.0))),
                    mark,
                    "{state:?} at {now}"
                );
            }
            // Once the 450 ms flash is over (a failed or stopped light never flashes) nothing asks for a frame.
            assert_eq!(
                light_frame_in(&state, at(2_000.0, Some(1_000.0))),
                None,
                "{state:?}"
            );
            assert!(
                !light_moves(&state, at(2_000.0, Some(1_000.0))),
                "{state:?}"
            );
        }
        assert_eq!(
            light_frame_in(&UiState::Failed, at(1_000.0, Some(1_000.0))),
            None
        );
        assert_eq!(
            light_frame_in(&UiState::Stopped, at(1_000.0, Some(1_000.0))),
            None
        );
        // A stopped row stays Muted, not red.
        assert_eq!(state_token(&UiState::Stopped), Token::Muted);
    }

    #[test]
    fn lights_stay_distinct_without_colour() {
        let theme = Theme::octocode_dark(ColorMode::NoColor);
        let options = LightOptions {
            now_ms: 0.0,
            since_ms: None,
            reduced_motion: true,
        };
        let states = [
            UiState::Pending,
            UiState::Running,
            UiState::Waiting,
            UiState::Done,
            UiState::Failed,
            UiState::Stopped,
        ];
        let marks: Vec<&str> = states
            .iter()
            .map(|state| light_glyph(state, options))
            .collect();
        let mut unique = marks.clone();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(
            unique.len(),
            states.len(),
            "shape alone tells the states apart"
        );
        for state in &states {
            assert_eq!(
                light_style(&theme, state, options)
                    .fg
                    .unwrap_or(Color::Reset),
                Color::Reset
            );
        }
    }

    #[test]
    fn a_static_gradient_has_nine_steps_and_only_blends_in_rich_colour() {
        let from = Rgb(0, 0, 0);
        let to = Rgb(255, 255, 255);
        for mode in [ColorMode::Ansi16, ColorMode::NoColor] {
            assert!(Gradient::new(from, to, mode, Layer::Foreground, Shape::Linear).is_none());
        }
        let Some(linear) = Gradient::new(
            from,
            to,
            ColorMode::TrueColor,
            Layer::Foreground,
            Shape::Linear,
        ) else {
            panic!("truecolor gradients blend");
        };
        assert_eq!(linear.step_color(0), from);
        assert_eq!(linear.step_color(8), to);
        assert_eq!(linear.step_color(99), to);
        assert_eq!(linear.step_at(0, 9), 0);
        assert_eq!(linear.step_at(4, 9), 4);
        assert_eq!(linear.step_at(8, 9), 8);
        // A cell past the end never indexes past the last step.
        assert_eq!(linear.step_at(50, 9), 8);
        let spans = linear.spans("abcdefghi", Style::default());
        assert_eq!(text_of(&spans), "abcdefghi");
        // `createGradient({from: #000, to: #fff})("abcdefghi")` in the TypeScript source.
        let greys: Vec<u8> = spans
            .iter()
            .filter_map(|span| rgb_fg(span).map(|(r, _, _)| r))
            .collect();
        assert_eq!(greys, vec![0, 6, 34, 65, 99, 135, 174, 214, 255]);
        // 256 colours: the steps are palette indices.
        let Some(rich) = Gradient::new(
            from,
            to,
            ColorMode::Ansi256,
            Layer::Foreground,
            Shape::Linear,
        ) else {
            panic!("256 colours blend");
        };
        assert!(
            rich.spans("abcdefghi", Style::default())
                .iter()
                .all(|span| matches!(span.style.fg, Some(Color::Indexed(_))))
        );
    }

    #[test]
    fn a_centre_gradient_is_symmetric_and_paints_the_background_layer() {
        let Some(centre) = Gradient::new(
            Rgb(10, 10, 10),
            Rgb(200, 200, 200),
            ColorMode::TrueColor,
            Layer::Background,
            Shape::Center,
        ) else {
            panic!("truecolor gradients blend");
        };
        assert_eq!(centre.step_at(0, 9), 0);
        assert_eq!(centre.step_at(4, 9), 8);
        assert_eq!(centre.step_at(8, 9), 0);
        assert_eq!(centre.step_at(2, 9), centre.step_at(6, 9));
        let spans = centre.spans("abcdefghi", Style::default());
        assert!(
            spans
                .iter()
                .all(|span| span.style.bg.is_some() && span.style.fg.is_none())
        );
        // A single cell and an empty text do not divide by zero.
        assert_eq!(centre.spans("a", Style::default()).len(), 1);
        assert!(centre.spans("", Style::default()).is_empty());
    }

    #[test]
    fn a_centre_gradient_steps_by_cells_across_wide_characters() {
        // `createGradient({..., shape: "center"})("日本a")`: 日 at cell 0, 本 at cell 2 (the middle), a at cell 4.
        let Some(centre) = Gradient::new(
            Rgb(0, 0, 0),
            Rgb(255, 255, 255),
            ColorMode::TrueColor,
            Layer::Foreground,
            Shape::Center,
        ) else {
            panic!("truecolor gradients blend");
        };
        let spans = centre.spans("日本a", Style::default());
        let colours: Vec<_> = spans.iter().filter_map(rgb_fg).collect();
        assert_eq!(colours, vec![(0, 0, 0), (255, 255, 255), (0, 0, 0)]);
        assert_eq!(text_of(&spans), "日本a");
    }

    #[test]
    fn a_gradient_draws_the_text_unchanged_at_narrow_and_wide_widths() {
        let Some(gradient) = Gradient::new(
            Rgb(0xC0, 0x84, 0xFC),
            Rgb(0x22, 0xD3, 0xEE),
            ColorMode::TrueColor,
            Layer::Foreground,
            Shape::Linear,
        ) else {
            panic!("truecolor gradients blend");
        };
        for text in ["a selected row", "🦑 日本語 row", ""] {
            for width in [1u16, 2, 5, 30] {
                let painted = drawn(gradient.spans(text, Style::default()), width);
                let plain = drawn(vec![Span::raw(text.to_string())], width);
                assert_eq!(symbols(&painted), symbols(&plain), "{text:?} at {width}");
            }
        }
        // The colour ramps along the cells: the first and the last drawn cell differ.
        let buffer = drawn(gradient.spans("abcdefghij", Style::default()), 10);
        assert_eq!(buffer[(0, 0)].fg, Color::Rgb(0xC0, 0x84, 0xFC));
        assert_eq!(buffer[(9, 0)].fg, Color::Rgb(0x22, 0xD3, 0xEE));
    }

    #[test]
    fn the_brand_ramp_runs_start_mid_end_with_a_glow() {
        let theme = Theme::default();
        let ramp = BrandRamp::from_theme(&theme);
        assert_eq!(ramp.color(0.0, 0.0), theme.concrete(Token::BrandStart));
        assert_eq!(ramp.color(1.0, 0.0), theme.concrete(Token::BrandEnd));
        assert_eq!(ramp.color(0.5, 0.0), theme.concrete(Token::BrandMid));
        let glowing = ramp.color(0.0, 1.0);
        assert_ne!(glowing, ramp.color(0.0, 0.0));
        assert_eq!(
            glowing,
            mix_oklch(ramp.color(0.0, 0.0), theme.concrete(Token::BrandGlow), 0.78)
        );
        assert!(ramp.style(0.3, 0.0).add_modifier.contains(Modifier::BOLD));
    }

    #[test]
    fn state_lights_use_one_colour_role_per_state() {
        assert_eq!(state_token(&UiState::Running), Token::Accent);
        assert_eq!(state_token(&UiState::Done), Token::Success);
        assert_eq!(state_token(&UiState::Waiting), Token::Warning);
        assert_eq!(state_token(&UiState::Failed), Token::Error);
        assert_eq!(state_token(&UiState::Stopped), Token::Muted);
        assert_eq!(state_token(&UiState::Pending), Token::Dim);
    }

    #[test]
    fn a_running_light_steps_the_phase_circle_and_freezes_still() {
        let opts = |now_ms: f64, reduced_motion: bool| LightOptions {
            now_ms,
            since_ms: None,
            reduced_motion,
        };
        let frames: Vec<&str> = [0.0, 110.0, 220.0, 330.0, 440.0]
            .iter()
            .map(|now| light_glyph(&UiState::Running, opts(*now, false)))
            .collect();
        assert_eq!(frames, ["◐", "◓", "◑", "◒", "◐"]);
        assert_eq!(light_glyph(&UiState::Running, opts(110.0, true)), "◐");
        assert!(light_moves(&UiState::Running, opts(0.0, false)));
        assert!(!light_moves(&UiState::Running, opts(0.0, true)));
        // Waiting on the user never animates and never changes colour.
        assert!(!light_moves(&UiState::Waiting, opts(0.0, false)));
        assert_eq!(light_glyph(&UiState::Waiting, opts(110.0, false)), "◇");
        let theme = Theme::default();
        assert_eq!(
            light_style(&theme, &UiState::Running, opts(330.0, false)),
            theme.style(Token::Accent)
        );
        assert_eq!(
            light_frame_in(&UiState::Running, opts(50.0, false)),
            Some(Duration::from_millis(60))
        );
    }

    #[test]
    fn the_bright_green_follows_the_appearance_and_preserves_colorblind_hue() {
        let dark = Theme::default();
        let dark_base = super::super::oklab::rgb_to_oklch(dark.concrete(Token::Success));
        let dark_glow = super::super::oklab::rgb_to_oklch(bright_green(&dark));
        assert!(
            dark_glow.l > dark_base.l,
            "dark success glow should be lighter than base"
        );
        let Some(light) = Theme::builtin("octocode-light", ColorMode::TrueColor) else {
            panic!("the light theme loads");
        };
        assert_ne!(bright_green(&light), bright_green(&dark));
        let Some(cb) = Theme::builtin("octocode-colorblind", ColorMode::TrueColor) else {
            panic!("the colorblind theme loads");
        };
        let cb_base = super::super::oklab::rgb_to_oklch(cb.concrete(Token::Success));
        let cb_glow = super::super::oklab::rgb_to_oklch(bright_green(&cb));
        let hue_diff = (cb_glow.h - cb_base.h)
            .abs()
            .min(360.0 - (cb_glow.h - cb_base.h).abs());
        assert!(
            hue_diff < 15.0,
            "colorblind success glow must preserve its blue hue (diff={hue_diff})"
        );
    }
}
