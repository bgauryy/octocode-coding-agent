//! Colour effects: per-grapheme gradients (banner mark, brand spinner, selected row, rules), the brand ramp and the
//! state lights.
//!
//! Gradients are 8-step; the banner ramp has 32 steps with the glow at x 0.78. State lights and marks come from the
//! state; the selected row and rules use their own gradients. Everything degrades through `ColorMode`: no colour under
//! `NO_COLOR`, nearest palette colour in 256 and 16 colours. The working status has no shimmer: it is drawn in the
//! editor border with its detail `muted`.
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
use super::oklab::{Oklch, Rgb, mix_oklch, mix_oklch_lch, oklch_to_rgb, rgb_to_oklch};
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

/// The colour at `t` (0..=1) along evenly spaced OKLCH `stops`, without premature 8-bit rounding.
pub fn gradient_at_lch(stops: &[Oklch], t: f32) -> Option<Oklch> {
    match stops {
        [] => None,
        [only] => Some(*only),
        _ => {
            let scaled = t.clamp(0.0, 1.0) * (stops.len() - 1) as f32;
            let index = (scaled.floor() as usize).min(stops.len() - 2);
            Some(mix_oklch_lch(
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
        let width: usize = text.graphemes(true).map(grapheme_width).sum();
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
        for grapheme in text.graphemes(true) {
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
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BrandRamp {
    pub stops: [Rgb; 3],
    pub glow: Rgb,
    pub mode: ColorMode,
    stops_lch: [Oklch; 3],
    glow_lch: Oklch,
    blends: bool,
    fallback_stops: [Color; 3],
    fallback_glow: Color,
}

/// How much of `brandGlow` a full glow mixes in.
pub const BRAND_GLOW_FACTOR: f32 = 0.78;

impl BrandRamp {
    /// The theme's ramp (tokens a theme omits already fall back to `accent`, `borderAccent`, `mdLink`).
    /// Guarded by `Theme::blendable`: palette-indexed themes (`octocode-ansi`), `Ansi16` and `NoColor` use discrete
    /// theme token colours and emit zero `Color::Rgb` cells.
    pub fn from_theme(theme: &Theme) -> Self {
        let stops = [
            theme.concrete(Token::BrandStart),
            theme.concrete(Token::BrandMid),
            theme.concrete(Token::BrandEnd),
        ];
        let glow = theme.concrete(Token::BrandGlow);
        let blends = theme.blendable(Token::BrandStart).is_some()
            && theme.blendable(Token::BrandMid).is_some()
            && theme.blendable(Token::BrandEnd).is_some()
            && theme.blendable(Token::BrandGlow).is_some();
        Self {
            stops,
            glow,
            mode: theme.mode,
            stops_lch: stops.map(rgb_to_oklch),
            glow_lch: rgb_to_oklch(glow),
            blends,
            fallback_stops: [
                theme.color(Token::BrandStart),
                theme.color(Token::BrandMid),
                theme.color(Token::BrandEnd),
            ],
            fallback_glow: theme.color(Token::BrandGlow),
        }
    }

    /// Whether this ramp blends in OKLCH (false for `octocode-ansi`, `Ansi16`, and `NoColor`).
    pub const fn blends(&self) -> bool {
        self.blends
    }

    /// The ramp colour at `t` (0..1) with `glow` (0..1) toward `brandGlow`, mixed in float OKLCH and gamut-clipped once.
    pub fn color(&self, t: f32, glow: f32) -> Rgb {
        let along = gradient_at_lch(&self.stops_lch, t).unwrap_or(self.stops_lch[0]);
        let mixed = if glow > 0.0 {
            mix_oklch_lch(along, self.glow_lch, (glow * BRAND_GLOW_FACTOR).min(1.0))
        } else {
            along
        };
        oklch_to_rgb(mixed)
    }

    /// The bold glow style (pure `BrandGlow` colour, discrete palette token when `!self.blends`).
    pub fn glow_style(&self) -> Style {
        let color = if self.blends {
            color_of(self.glow, self.mode)
        } else {
            self.fallback_glow
        };
        let mut style = Style::default().add_modifier(Modifier::BOLD);
        if color != Color::Reset {
            style = style.fg(color);
        }
        style
    }

    /// The bold style of the ramp at `t`, emitting discrete palette colours (never `Color::Rgb`) when `!self.blends`.
    pub fn style(&self, t: f32, glow: f32) -> Style {
        let color = if self.blends {
            color_of(self.color(t, glow), self.mode)
        } else if glow > 0.5 {
            self.fallback_glow
        } else if t < 1.0 / 3.0 {
            self.fallback_stops[0]
        } else if t < 2.0 / 3.0 {
            self.fallback_stops[1]
        } else {
            self.fallback_stops[2]
        };
        let mut style = Style::default().add_modifier(Modifier::BOLD);
        if color != Color::Reset {
            style = style.fg(color);
        }
        style
    }

    /// The style of frame `index` of a `count`-frame spinner walking the ramp out and back along a smooth cosine
    /// curve with a soft crest glow toward `brandGlow`, so every family (`Braille`, `Orbit`, `Pulse`, `Sparkle`,
    /// `Phase`, `Snake`) loops with continuous velocity and zero jump.
    pub fn frame_style(&self, index: usize, count: usize) -> Style {
        if count <= 1 {
            return self.style(0.0, 0.0);
        }
        let phase = std::f32::consts::TAU * ((index % count) as f32 / count as f32);
        let t = 0.5 - 0.5 * phase.cos();
        let glow = ((t - 0.72) / 0.28).clamp(0.0, 1.0) * 0.24;
        self.style(t, glow)
    }
}

// ---------------------------------------------------------------------------------------------------------------
// State lights
// ---------------------------------------------------------------------------------------------------------------

/// How far the brightest settle step sits from `success` toward the bright green.
const RAMP_REACH: f32 = 0.55;
/// How far the brightest failure step sits from `error` toward its bright end.
const FLARE_REACH: f32 = 0.6;

/// `STATE_COLOR`, the one colour role of each state on every surface (lights and outcome marks): pending dim,
/// running accent, waiting the attention hue (warning), done success, failed error, stopped/cancelled muted.
pub fn state_token(state: &UiState) -> Token {
    super::state::spec(state).token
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

/// Whether a state flashes once when it is entered: the two outcomes that change what the user does next (`done`
/// glows toward a bright green, `failed` flares toward a bright red). A stopped call was the user's own choice and
/// stays quiet.
const fn flashes(state: &UiState) -> bool {
    matches!(
        super::state::spec(state).motion,
        super::state::Motion::Settle | super::state::Motion::Flare
    )
}

/// How far toward its bright end a light is drawn (0 = the role colour): a fresh `done` or `failed` light settles from
/// 1 to 0 over 450 ms. Nothing else breathes.
pub fn light_ramp(state: &UiState, options: LightOptions) -> f32 {
    if options.reduced_motion || !flashes(state) {
        return 0.0;
    }
    options.since_ms.map_or(0.0, |since| {
        super::glyphs::settle(options.now_ms, since, super::glyphs::FLASH)
    })
}

/// The glyph of a state's light: a running light steps the phase circle `◐◓◑◒` every `every` (pass
/// `glyphs::decor_every(focused, glyphs::PHASE_FRAME)` so unfocused 500 ms ticks step `0, 1, 2, 3` sequentially
/// without `500 / 120` aliasing); with reduced motion it freezes on `◐`. Waiting never animates.
pub fn light_glyph_at(state: &UiState, options: LightOptions, every: Duration) -> &'static str {
    let set = super::glyphs::set();
    match state {
        UiState::Running if !options.reduced_motion => {
            super::glyphs::Family::Phase.frame_every(options.now_ms, false, every)
        }
        _ => set.light(state),
    }
}

/// The glyph of a state's light: a running light steps the phase circle `◐◓◑◒` every 120 ms; with reduced motion it
/// freezes on `◐`. Waiting never animates.
#[cfg(test)]
pub fn light_glyph(state: &UiState, options: LightOptions) -> &'static str {
    light_glyph_at(state, options, super::glyphs::PHASE_FRAME)
}

/// Whether a light still moves: a running one on the clock, a fresh done or failed one until it has settled.
pub fn light_moves(state: &UiState, options: LightOptions) -> bool {
    if options.reduced_motion {
        return false;
    }
    match state {
        UiState::Running => true,
        state if flashes(state) => options
            .since_ms
            .is_some_and(|since| options.now_ms - since < super::glyphs::FLASH.as_millis() as f64),
        _ => false,
    }
}

/// When a light next changes (for `next_frame_in`): a running light at its next phase step, a settling done or failed
/// light every 240 ms (`MOTION.glowFrameMs`) and once more when the flash ends; `None` while it is still.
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

/// Whether a light still moves in `mode`: under `NO_COLOR`, colour-only settle flashes (`Done` / `Failed`) produce
/// identical cells on every frame and therefore request zero wakeups.
pub fn light_moves_in(state: &UiState, options: LightOptions, mode: ColorMode) -> bool {
    if mode == ColorMode::NoColor && flashes(state) {
        return false;
    }
    light_moves(state, options)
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

/// `token` mixed toward `toward` by `amount`, or the plain token style when nothing is mixed, palette-indexed, or colour is off.
fn glow(theme: &Theme, token: Token, toward: Rgb, amount: f32) -> Style {
    let Some(base) = theme.blendable(token) else {
        return theme.style(token);
    };
    if amount <= 0.0 {
        return theme.style(token);
    }
    let mixed = mix_oklch(base, toward, amount.min(1.0));
    Style::default().fg(color_of(mixed, theme.mode))
}

/// The bright end of the failure flare: the theme's own `Error` lifted toward white on a dark background, deepened on
/// a light one, so the hue (and a colorblind palette's choice) is kept.
pub fn bright_error(theme: &Theme) -> Rgb {
    let base = theme.concrete(Token::Error);
    match theme.appearance {
        super::Appearance::Dark => mix_oklch(base, Rgb(255, 255, 255), 0.5),
        super::Appearance::Light => mix_oklch(base, Rgb(0, 0, 0), 0.3),
    }
}

/// The style of a state's light (`stateLight`): its role colour; a fresh done light settles from bright green, a
/// fresh failed one from a bright red.
pub fn light_style(theme: &Theme, state: &UiState, options: LightOptions) -> Style {
    let ramp = light_ramp(state, options);
    let (toward, reach) = match state {
        UiState::Failed => (bright_error(theme), FLARE_REACH),
        _ => (bright_green(theme), RAMP_REACH),
    };
    glow(theme, state_token(state), toward, ramp * reach)
}

// ---------------------------------------------------------------------------------------------------------------
// Shimmer
// ---------------------------------------------------------------------------------------------------------------

/// `MOTION.shimmerFrameMs`: one cell of shimmer travel per step (about 8 Hz, under the 16 Hz decoration cap).
pub const SHIMMER_FRAME: Duration = super::glyphs::MOTION_STEP;
/// Cells from the shimmer's centre to where it fades out.
const SHIMMER_REACH: f32 = 3.0;
/// Resting cells after each pass, so the band reads as a sweep rather than a scroll.
const SHIMMER_REST: usize = 8;
/// How far toward its peak the brightest cell is mixed.
const SHIMMER_PEAK: f32 = 0.75;

/// The shimmer's step on the shared clock at `now_ms`.
pub fn shimmer_step(now_ms: f64) -> u64 {
    let step = (now_ms.max(0.0) / SHIMMER_FRAME.as_millis() as f64).floor();
    if step.is_finite() { step as u64 } else { 0 }
}

/// Whether a shimmer can be drawn in `mode`: only where colour blends (true colour and the 256-colour cube); a 16-colour
/// or colourless terminal keeps the plain text, which reads the same.
pub const fn shimmer_blends(mode: ColorMode) -> bool {
    matches!(mode, ColorMode::TrueColor | ColorMode::Ansi256)
}

/// Precomputes the 9 quantized shimmer colours (levels `0..=8`) from `base` toward `peak` in float OKLCH so
/// steady-state frames perform zero gamut bisections. Index `0` is `Color::Reset` (meaning keep `style` unchanged).
pub fn build_shimmer_lut(base: Rgb, peak: Rgb, mode: ColorMode) -> [Color; 9] {
    let from = rgb_to_oklch(base);
    let to = rgb_to_oklch(peak);
    std::array::from_fn(|level| {
        if level == 0 {
            Color::Reset
        } else {
            let amount = (level as f32 / 8.0) * SHIMMER_PEAK;
            color_of(oklch_to_rgb(mix_oklch_lch(from, to, amount)), mode)
        }
    })
}

/// Renders shimmer spans using a pre-baked 9-entry colour LUT (zero runtime OKLCH / gamut bisections).
pub fn shimmer_spans_with_lut(
    text: &str,
    style: Style,
    lut: &[Color; 9],
    step: u64,
) -> Vec<Span<'static>> {
    let width: usize = text.graphemes(true).map(grapheme_width).sum();
    let lead = SHIMMER_REACH.ceil() as usize;
    let period = (width + 2 * lead + SHIMMER_REST) as u64;
    let centre = (step % period.max(1)) as f32 - lead as f32;
    let paint = |level: u8| {
        let idx = usize::from(level).min(8);
        if idx == 0 || lut[idx] == Color::Reset {
            style
        } else {
            style.fg(lut[idx])
        }
    };
    let mut spans: Vec<Span<'static>> = Vec::new();
    let mut run = String::new();
    let mut run_level: Option<u8> = None;
    let mut cell = 0usize;
    for grapheme in text.graphemes(true) {
        let distance = (cell as f32 - centre).abs();
        cell += grapheme_width(grapheme);
        let linear = (1.0 - distance / SHIMMER_REACH).max(0.0);
        // Smoothstep, quantized to eighths so neighbouring cells share spans and a step repaints few colours.
        let eased = linear * linear * (3.0 - 2.0 * linear);
        let level = round_half_up(eased * 8.0) as u8;
        if run_level != Some(level) {
            if let Some(previous) = run_level
                && !run.is_empty()
            {
                spans.push(Span::styled(std::mem::take(&mut run), paint(previous)));
            }
            run_level = Some(level);
        }
        run.push_str(grapheme);
    }
    if let Some(level) = run_level
        && !run.is_empty()
    {
        spans.push(Span::styled(run, paint(level)));
    }
    spans
}

/// Shimmer spans backed by `theme`'s pre-baked `[Color; 9]` LUT (zero per-frame OKLCH math; plain `style` on
/// non-blendable themes such as `octocode-ansi`, `Ansi16`, and `NoColor`).
pub fn shimmer_spans_for_theme(
    theme: &Theme,
    text: &str,
    style: Style,
    step: u64,
) -> Vec<Span<'static>> {
    match theme.shimmer_colors() {
        Some(lut) => shimmer_spans_with_lut(text, style, lut, step),
        None => vec![Span::styled(text.to_string(), style)],
    }
}

/// `text` with a soft band of light sweeping left to right across it (`shimmer`, the active-label effect): cells near
/// the band's centre at `step` are mixed from `base` toward `peak` in OKLCH, the rest keep `style`. Modifiers of `style`
/// (italic, bold) hold on every cell; the text and its width never change. Spans are grouped by colour.
#[cfg(test)]
pub fn shimmer_spans(
    text: &str,
    style: Style,
    base: Rgb,
    peak: Rgb,
    mode: ColorMode,
    step: u64,
) -> Vec<Span<'static>> {
    if !shimmer_blends(mode) {
        return vec![Span::styled(text.to_string(), style)];
    }
    let lut = build_shimmer_lut(base, peak, mode);
    shimmer_spans_with_lut(text, style, &lut, step)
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
            .map(|step| light_glyph(&UiState::Running, at(step as f64 * 120.0, None)))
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
            // Once the 450 ms flash is over nothing asks for a frame.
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
        // A fresh failure flares once on the glow cadence; a stop (the user's own choice) never flashes.
        assert_eq!(
            light_frame_in(&UiState::Failed, at(1_000.0, Some(1_000.0))),
            Some(Duration::from_millis(240))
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
        let frames: Vec<&str> = [0.0, 120.0, 240.0, 360.0, 480.0]
            .iter()
            .map(|now| light_glyph(&UiState::Running, opts(*now, false)))
            .collect();
        assert_eq!(frames, ["◐", "◓", "◑", "◒", "◐"]);
        assert_eq!(light_glyph(&UiState::Running, opts(120.0, true)), "◐");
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
            Some(Duration::from_millis(70))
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

    #[test]
    fn a_fresh_failure_flares_toward_a_bright_red_and_settles_on_error() {
        let theme = Theme::default();
        let at = |now_ms: f64, reduced_motion: bool| LightOptions {
            now_ms,
            since_ms: Some(1_000.0),
            reduced_motion,
        };
        let error = theme.style(Token::Error);
        let fresh = light_style(&theme, &UiState::Failed, at(1_000.0, false));
        assert_ne!(fresh, error, "the flare starts bright");
        assert!(light_moves(&UiState::Failed, at(1_200.0, false)));
        assert_eq!(
            light_style(&theme, &UiState::Failed, at(1_450.0, false)),
            error
        );
        assert!(!light_moves(&UiState::Failed, at(1_450.0, false)));
        // Reduced motion, and a stop at any time: the plain role colour, never on the clock.
        assert_eq!(
            light_style(&theme, &UiState::Failed, at(1_000.0, true)),
            error
        );
        assert_eq!(light_frame_in(&UiState::Failed, at(1_000.0, true)), None);
        assert_eq!(
            light_style(&theme, &UiState::Stopped, at(1_000.0, false)),
            theme.style(Token::Muted)
        );
        assert!(!light_moves(&UiState::Stopped, at(1_000.0, false)));
        // The flare keeps the error hue: red, not white.
        let bright = bright_error(&theme);
        let base = theme.concrete(Token::Error);
        assert!(bright.0 >= base.0 && bright != base);
    }

    #[test]
    fn a_shimmer_sweeps_one_band_across_the_text_and_never_changes_it() {
        let base = Rgb(100, 100, 100);
        let peak = Rgb(200, 160, 255);
        let style = Style::default()
            .fg(Color::Rgb(100, 100, 100))
            .add_modifier(Modifier::ITALIC);
        let text = "Thinking…";
        let lit_cells = |step: u64| -> Vec<usize> {
            let spans = shimmer_spans(text, style, base, peak, ColorMode::TrueColor, step);
            assert_eq!(text_of(&spans), text, "step {step}");
            assert!(
                spans
                    .iter()
                    .all(|span| span.style.add_modifier.contains(Modifier::ITALIC))
            );
            let mut cells = Vec::new();
            let mut cell = 0;
            for span in &spans {
                let width = crate::text::str_width(&span.content);
                if span.style != style {
                    cells.extend(cell..cell + width);
                }
                cell += width;
            }
            cells
        };
        // The band enters from the left, crosses, then rests off the text before the next pass.
        let centres: Vec<Option<usize>> = (0..30)
            .map(|step| {
                let lit = lit_cells(step);
                (!lit.is_empty()).then(|| lit.iter().sum::<usize>() / lit.len())
            })
            .collect();
        assert!(centres.iter().any(Option::is_none), "a rest between passes");
        let moving: Vec<usize> = centres.iter().flatten().copied().collect();
        assert!(
            moving.windows(2).take(6).all(|pair| pair[1] >= pair[0]),
            "{centres:?}"
        );
        assert!(
            lit_cells(5).len() < crate::text::str_width(text),
            "a band, not a fill"
        );
        // Periodic on the shared clock.
        let period = (crate::text::str_width(text) + 6 + 8) as u64;
        assert_eq!(lit_cells(4), lit_cells(4 + period));
        // No blend without rich colour: one plain span.
        for mode in [ColorMode::Ansi16, ColorMode::NoColor] {
            let spans = shimmer_spans(text, style, base, peak, mode, 5);
            assert_eq!(spans, vec![Span::styled(text.to_string(), style)]);
        }
        // Wide characters keep their cells.
        let wide = shimmer_spans("考え中…", style, base, peak, ColorMode::TrueColor, 4);
        assert_eq!(text_of(&wide), "考え中…");
        assert_eq!(shimmer_step(0.0), 0);
        assert_eq!(shimmer_step(250.0), 2);
        assert_eq!(shimmer_step(f64::NAN), 0);
    }
}
