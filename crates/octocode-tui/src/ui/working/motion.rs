//! The decoration clock: whether decoration moves, the spinner frame, the still mark, and the waits until a label or
//! frame next changes.

use super::*;

/// Whether decoration moves: reduced motion, a screen reader and an unfocused terminal freeze it to the still state
/// glyph, so a pane in the background redraws only when a shown clock turns.
pub(super) fn decor_moves(ctx: &Ctx<'_>) -> bool {
    crate::ui::accessibility::motion_allowed(ctx) && ctx.focused
}

/// How a spinner frame is painted.
#[derive(Debug, Clone, Copy)]
pub(super) enum SpinnerPaint {
    /// The brand ramp, out and back across the frames.
    Brand,
    /// One token.
    Tone(Token),
}

/// The step of a calm wait (on subagents or background work): twice the motion grid, so waiting reads as calm.
pub(super) const CALM_STEP: Duration =
    Duration::from_millis(2 * glyphs::MOTION_STEP.as_millis() as u64);

/// The family a run stage animates: smooth braille while the model thinks, a sparkle while it streams its reply, the
/// crisp orbit while tools run.
pub(super) fn stage_family(stage: Stage) -> Family {
    match stage {
        Stage::FirstToken => Family::Braille,
        Stage::Streaming => Family::Sparkle,
        Stage::Tools => Family::Orbit,
    }
}

/// The step of a row's spinner: the calm cadence while it only waits, else its family's.
pub(super) fn model_every(model: &Model) -> Duration {
    if model.calm {
        CALM_STEP
    } else {
        model.family.interval()
    }
}

/// The spinner frame of a row at its own cadence ([`model_every`]).
pub(super) fn model_spinner(ctx: &Ctx<'_>, paint: SpinnerPaint, model: &Model) -> Span<'static> {
    spinner_span_every(ctx, paint, model.family, model_every(model))
}

/// The spinner frame of the shared decoration clock (ASCII `|/-\` in an ASCII locale).
pub(super) fn spinner_span(ctx: &Ctx<'_>, paint: SpinnerPaint, family: Family) -> Span<'static> {
    spinner_span_every(ctx, paint, family, family.interval())
}

/// The spinner frame of `family` stepping every `step` on the shared decoration clock.
fn spinner_span_every(
    ctx: &Ctx<'_>,
    paint: SpinnerPaint,
    family: Family,
    step: Duration,
) -> Span<'static> {
    let frames = family.frames(glyphs::set());
    let count = frames.len().max(1);
    let every = glyphs::session_decor_every(ctx.focused, ctx.store.session.background_only(), step);
    let step = (ctx.wall_ms / every.as_secs_f64() / 1000.0).floor();
    let index = if step.is_finite() {
        step.rem_euclid(count as f64) as usize
    } else {
        0
    };
    let glyph = frames.get(index).copied().unwrap_or("");
    let style = match paint {
        SpinnerPaint::Brand => ctx.theme.brand_spinner_style(index, count),
        SpinnerPaint::Tone(token) => ctx.theme.style(token),
    };
    Span::styled(glyph.to_string(), style)
}

/// The still mark of reduced motion: the running light `◐` (ASCII `*`) in `token`.
pub(super) fn still_mark(ctx: &Ctx<'_>, token: Token) -> Span<'static> {
    Span::styled(
        glyphs::light(&UiState::Running).to_string(),
        ctx.theme.style(token),
    )
}

/// Time until the label of a clock counting up from `ms` changes: `format_duration` rounds to the second, so it
/// turns at each half second.
pub(super) fn rising_wait(ms: f64) -> Duration {
    let into = (ms + 500.0).rem_euclid(1000.0);
    glyphs::millis((1000.0 - into).max(1.0))
}

/// Snaps a 1 Hz clock wait to the next active motion grid tick while a spinner is active so the clock and spinner
/// share wakeups.
pub(super) fn snap_clock_to_motion(wall_ms: f64, wait: Duration, focused: bool) -> Duration {
    glyphs::snap_to_grid(
        wall_ms,
        wait,
        glyphs::decor_every(focused, glyphs::MOTION_STEP),
    )
}

/// Time until a countdown with `left` ms reaches the next whole second below it (where its `ceil` label turns).
pub(super) fn falling_wait(left: f64) -> Duration {
    let into = left.rem_euclid(1000.0);
    glyphs::millis(if into > 0.0 { into } else { 1000.0 })
}

/// The decoration cadence of a row: the spinner, `None` when it holds still.
pub(super) fn decor_cadence(ctx: &Ctx<'_>, model: &Model) -> Option<Duration> {
    if !decor_moves(ctx) {
        return None;
    }
    let moves = match model.kind {
        Kind::Working => working_animated(ctx),
        Kind::Compaction | Kind::Retry => !ctx.screen_reader,
        Kind::Phase => model.phase_mark == PhaseMark::Running,
        Kind::Offline => false,
    };
    let every = if model.kind == Kind::Working && ctx.store.status.working_frames.is_some() {
        custom_interval(ctx)
    } else {
        model_every(model)
    };
    moves.then(|| {
        glyphs::session_decor_every(ctx.focused, ctx.store.session.background_only(), every)
    })
}

/// The frame interval of a feature's own indicator (`setWorkingIndicator.intervalMs`, the spinner's 200 ms when it
/// gives none).
pub(super) fn custom_interval(ctx: &Ctx<'_>) -> Duration {
    ctx.store
        .status
        .working_interval
        .unwrap_or(glyphs::SPINNER_INTERVAL)
}
