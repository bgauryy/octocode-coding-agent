//! The working status in the editor's top border: `── <spinner> <detail> (<elapsed>) ──────` (`CustomEditor.
//! renderTopBorder` with `embedWorkingStatus`), spinner alone when narrow, with the ` ↑ N more ` overflow label.
//! The phase line keeps a row of its own above the editor (Node mounts it as an `aboveEditor` widget,
//! `phase-line-view.ts`), and the border keeps its label meanwhile.
//!
//! One status per state (`status-indicator.ts`): the working indicator, the
//! retry countdown, the offline retry row, the compaction line and the phase line (`phase-line-view.ts`) while the
//! session waits on agents, bash, a wake or a timer with no run of its own. The working spinner walks the brand ramp
//! (`Theme::brand_spinner_style`); a feature's frames (`setWorkingIndicator`) replace it. Decoration (the spinner)
//! freezes with reduced motion (the still `◐`) and steps every 500 ms without focus; the second counters tick either
//! way. An idle screen requests no frame.

use std::time::Duration;

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::Style;
use ratatui::text::{Line, Span};

use crate::keymap::cmd;
use crate::protocol::{Phase, PhaseScheduled, SessionStatus, UiState};
use crate::store::status::{CompactionInfo, CompactionReason};
use crate::store::transcript::Stage;
use crate::text::{
    clip, format_duration, format_tokens, spans_width, str_width, truncate, truncate_line,
};
use crate::theme::Token;
use crate::theme::glyphs::{self, Family};
use crate::ui::ViewState;
use crate::ui::component::{Component, Ctx};
use crate::ui::footer::parts::plain_row;
use crate::ui::modals::list_kit::key_text;

/// `WORKING_LINE_MAX`: the working line's budget.
const WORKING_LINE_MAX: usize = 240;
/// Silence from the host, during a run, that reads as a busy host (its beat is about a second).
const HOST_QUIET: Duration = Duration::from_secs(2);
/// `CHARS_PER_TOKEN` of the compaction progress estimate.
const CHARS_PER_TOKEN: f64 = 2.5;
/// Which indicator a row is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Kind {
    Working,
    Retry,
    Offline,
    Compaction,
    Phase,
}

/// The mark of a phase row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PhaseMark {
    /// Running work: the brand spinner, or the still accent light.
    Running,
    /// Nothing runs: the amber needs-you light.
    Waiting,
}

/// What the row shows this frame.
#[derive(Debug, Clone, PartialEq)]
struct Model {
    kind: Kind,
    /// The detail (the activity line, the retry text, the phase words) without its suffix, on one row.
    detail: String,
    /// The run clock, for the working row.
    elapsed: Option<Duration>,
    /// A countdown deadline (ms since the epoch): the row changes each second until it passes.
    until: Option<f64>,
    /// Whether the cancel hint closes the message (retry, compaction).
    cancel_hint: bool,
    phase_mark: PhaseMark,
    /// The spinner family of this indicator.
    family: Family,
}

/// Milliseconds as a `Duration`: zero for a negative or non-finite value, the longest one for a value too large.
fn ms_duration(ms: f64) -> Duration {
    if ms.is_nan() || ms <= 0.0 {
        return Duration::ZERO;
    }
    Duration::try_from_secs_f64(ms / 1000.0).unwrap_or(Duration::MAX)
}

/// `seconds()` of a countdown: `ceil((until - now) / 1000)`, 0 once passed.
fn countdown_seconds(until: f64, wall_ms: f64) -> u64 {
    if until <= wall_ms {
        0
    } else {
        ((until - wall_ms) / 1000.0).ceil() as u64
    }
}

fn compaction_label(info: Option<&CompactionInfo>) -> String {
    let ellipsis = crate::theme::glyphs::set().ellipsis;
    match info.map(|info| info.reason).unwrap_or_default() {
        CompactionReason::Manual => format!("Compacting context{ellipsis}"),
        CompactionReason::Threshold => format!("Auto-compacting{ellipsis}"),
        CompactionReason::Overflow => {
            format!("Context overflow detected, Auto-compacting{ellipsis}")
        }
    }
}

/// `Compacting context… 1m05s · ~3.2k tokens received`.
fn compaction_message(info: Option<&CompactionInfo>) -> String {
    let label = compaction_label(info);
    let Some(info) = info.filter(|info| info.elapsed_ms > 0.0 || info.received_chars > 0) else {
        return label;
    };
    let received = if info.received_chars > 0 {
        format!(
            "{}~{} tokens received",
            crate::theme::glyphs::set().sep,
            format_tokens((info.received_chars as f64 / CHARS_PER_TOKEN).ceil() as u64)
        )
    } else {
        String::new()
    };
    format!(
        "{label} {}{received}",
        format_duration(ms_duration(info.elapsed_ms))
    )
}

/// The mark of a pending phase: a timer waits (amber), work and a resume run.
fn phase_mark(phase: &Phase) -> PhaseMark {
    match phase {
        Phase::Scheduled(_) => PhaseMark::Waiting,
        _ => PhaseMark::Running,
    }
}

/// The row to show now, if any. Every text from the host is put on one row without terminal controls.
fn model(ctx: &Ctx<'_>) -> Option<Model> {
    let mut shown = raw_model(ctx)?;
    shown.detail = plain_row(&shown.detail);
    Some(shown)
}

/// How long the host has been silent, once that is longer than its beat can explain (`host.tick` comes about every
/// second during a run): the host is busy, the client is not frozen.
fn host_quiet(ctx: &Ctx<'_>) -> Option<Duration> {
    let quiet = ctx
        .now
        .saturating_duration_since(ctx.store.session.host_heard?);
    (quiet > HOST_QUIET).then(|| Duration::from_secs(quiet.as_secs()))
}

fn raw_model(ctx: &Ctx<'_>) -> Option<Model> {
    let store = ctx.store;
    let session = &store.session;
    let working = store.status.working.as_ref();
    let elapsed = working.map(|working| working.elapsed(ctx.now, ctx.wall_ms));
    let base = Model {
        kind: Kind::Working,
        detail: String::new(),
        elapsed,
        until: None,
        cancel_hint: false,
        phase_mark: PhaseMark::Running,
        family: stage_family(store.transcript.stage()),
    };
    match &session.status {
        SessionStatus::Compacting => {
            return Some(Model {
                kind: Kind::Compaction,
                family: Family::Snake,
                detail: compaction_message(store.status.compaction.as_ref()),
                elapsed: None,
                cancel_hint: true,
                ..base
            });
        }
        SessionStatus::Retrying => {
            let detail = session.status_detail.clone().unwrap_or_default();
            let seconds = session
                .status_until
                .map_or(0, |until| countdown_seconds(until, ctx.wall_ms));
            let retry = session.status_retry.as_ref();
            let kind = retry.map_or("", |retry| retry.kind.as_str());
            // The host names the retry; a host that sends no label is shown as it wrote the detail.
            let detail = retry
                .and_then(|retry| retry.label.clone())
                .unwrap_or(detail);
            if kind == "offline" {
                let again = if seconds > 0 {
                    format!("trying again in {seconds}s")
                } else {
                    format!("trying again{}", crate::theme::glyphs::set().ellipsis)
                };
                return Some(Model {
                    kind: Kind::Offline,
                    detail: format!("{detail} - {again}"),
                    elapsed: None,
                    until: session.status_until,
                    cancel_hint: true,
                    ..base
                });
            }
            if kind == "cooldown" {
                // A rate-limit cool-down replaces the working detail while it lasts.
                let counted = if seconds > 0 {
                    format!("{detail} ({seconds}s)")
                } else {
                    detail
                };
                return Some(Model {
                    detail: counted,
                    until: session.status_until,
                    ..base
                });
            }
            let label = if detail.is_empty() {
                "Retrying".to_string()
            } else {
                detail
            };
            let ellipsis = crate::theme::glyphs::set().ellipsis;
            let counted = if seconds > 0 {
                format!("{label} in {seconds}s{ellipsis}")
            } else {
                format!("{label}{ellipsis}")
            };
            return Some(Model {
                kind: Kind::Retry,
                family: Family::Pulse,
                detail: counted,
                elapsed: None,
                until: session.status_until,
                cancel_hint: true,
                ..base
            });
        }
        SessionStatus::Idle | SessionStatus::Stalled | SessionStatus::Other(_) => {}
    }
    if session.streaming {
        let stalled = session.status == SessionStatus::Stalled;
        let detail = if stalled {
            session
                .status_detail
                .clone()
                .unwrap_or_else(|| "Model not answering".to_string())
        } else if let Some(message) = &store.status.working_message {
            message.clone()
        } else if let Some(awaiting) = &session.awaiting {
            match awaiting.title.as_deref().filter(|title| !title.is_empty()) {
                Some(title) => format!("Waiting for you: {title}"),
                None => "Waiting for you".to_string(),
            }
        } else {
            session
                .phase
                .as_ref()
                .and_then(Phase::words)
                .unwrap_or("Working")
                .to_string()
        };
        let detail = match host_quiet(ctx) {
            Some(quiet) => format!(
                "{detail}{}host busy {}",
                crate::theme::glyphs::set().sep,
                format_duration(quiet)
            ),
            None => detail,
        };
        return Some(Model {
            detail: clip(&detail, WORKING_LINE_MAX),
            until: if stalled { session.status_until } else { None },
            ..base
        });
    }
    // No run of its own: the phase line while the session waits on work, a wake or a timer.
    let phase = session.phase.as_ref().filter(|phase| phase.is_pending())?;
    let words = phase.words()?;
    let mark = phase_mark(phase);
    let left = match phase {
        // The host's words carry no countdown: the clock is Rust's own.
        Phase::Scheduled(PhaseScheduled {
            due_at: Some(due), ..
        }) => format!(
            "{}in {}",
            crate::theme::glyphs::set().sep,
            format_duration(ms_duration(due - ctx.wall_ms))
        ),
        _ => String::new(),
    };
    let clock = if let Some(started) = session.wait_started_at {
        format!(
            " ({})",
            format_duration(ctx.now.saturating_duration_since(started))
        )
    } else {
        session
            .job_started_at
            .map(|started| format!(" ({})", format_duration(ms_duration(ctx.wall_ms - started))))
            .unwrap_or_default()
    };
    Some(Model {
        kind: Kind::Phase,
        family: Family::Snake,
        detail: format!("{words}{left}{clock}"),
        elapsed: None,
        phase_mark: mark,
        ..base
    })
}

// ---------------------------------------------------------------------------------------------------------------
// Decoration
// ---------------------------------------------------------------------------------------------------------------

/// Whether decoration moves: reduced motion (and a screen reader) freezes it; an unfocused terminal only slows it.
fn decor_moves(ctx: &Ctx<'_>) -> bool {
    crate::ui::accessibility::motion_allowed(ctx)
}

/// How a spinner frame is painted.
#[derive(Debug, Clone, Copy)]
enum SpinnerPaint {
    /// The brand ramp, out and back across the frames.
    Brand,
    /// One token.
    Tone(Token),
}

/// The family a run stage animates: a pulse before the first token, a sparkle while the reply streams, braille
/// while tools run.
fn stage_family(stage: Stage) -> Family {
    match stage {
        Stage::FirstToken => Family::Pulse,
        Stage::Streaming => Family::Sparkle,
        Stage::Tools => Family::Braille,
    }
}

/// The spinner frame of the shared decoration clock (ASCII `|/-\` in an ASCII locale).
fn spinner_span(ctx: &Ctx<'_>, paint: SpinnerPaint, family: Family) -> Span<'static> {
    let frames = family.frames(glyphs::set());
    let count = frames.len().max(1);
    let step = (ctx.wall_ms / family.interval().as_secs_f64() / 1000.0).floor();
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
fn still_mark(ctx: &Ctx<'_>, token: Token) -> Span<'static> {
    Span::styled(
        glyphs::light(&UiState::Running).to_string(),
        ctx.theme.style(token),
    )
}

/// The working indicator's age: how long the run has lasted (the spinner stays hidden for its first 200 ms).
fn age(model: &Model) -> Duration {
    model.elapsed.unwrap_or(glyphs::SPINNER_DELAY)
}

/// Whether the working indicator animates (`Loader.isAnimated`): more than one frame, no reduced motion, no screen
/// reader.
fn working_animated(ctx: &Ctx<'_>) -> bool {
    let count = ctx
        .store
        .status
        .working_frames
        .as_ref()
        .map_or(glyphs::set().spinner.len(), Vec::len);
    count > 1 && decor_moves(ctx) && !ctx.screen_reader
}

/// The spinner cell: blank while hidden (it still reserves its width), the frame, or the still mark.
fn mark_span(ctx: &Ctx<'_>, model: &Model) -> Span<'static> {
    let set = glyphs::set();
    let moving = decor_moves(ctx);
    match model.kind {
        Kind::Offline => Span::styled(
            format!(
                "{} {}",
                set.light(&UiState::Failed),
                glyphs::problem_mark(ctx.store.session.meta.settings.emoji_marks)
            ),
            ctx.theme.style(Token::Error),
        ),
        Kind::Phase => match model.phase_mark {
            PhaseMark::Waiting => Span::styled(
                set.light(&UiState::Waiting).to_string(),
                ctx.theme.style(Token::Warning),
            ),
            PhaseMark::Running if moving => spinner_span(ctx, SpinnerPaint::Brand, model.family),
            PhaseMark::Running => Span::styled(
                set.light(&UiState::Running).to_string(),
                ctx.theme.style(Token::Accent),
            ),
        },
        Kind::Working => {
            // A feature's frames, drawn as given (on one row); an empty list hides the indicator.
            if let Some(frames) = ctx.store.status.working_frames.as_deref() {
                let frame = glyphs::loader_indicator(
                    Some(frames),
                    ctx.wall_ms,
                    custom_interval(ctx),
                    age(model),
                    glyphs::SPINNER_DELAY,
                    !moving,
                    ctx.screen_reader,
                );
                let frame = plain_row(frame);
                return Span::raw(if frame.is_empty() {
                    " ".to_string()
                } else {
                    frame
                });
            }
            if working_animated(ctx) && age(model) < glyphs::SPINNER_DELAY {
                return Span::raw(" ");
            }
            if moving {
                spinner_span(ctx, SpinnerPaint::Brand, model.family)
            } else {
                still_mark(ctx, Token::Accent)
            }
        }
        Kind::Compaction => {
            if moving {
                spinner_span(ctx, SpinnerPaint::Tone(Token::Accent), model.family)
            } else {
                still_mark(ctx, Token::Accent)
            }
        }
        Kind::Retry => {
            if moving {
                spinner_span(ctx, SpinnerPaint::Tone(Token::Muted), model.family)
            } else {
                still_mark(ctx, Token::Muted)
            }
        }
    }
}

/// The detail painted `muted`, as Node's status in the editor border is (`StatusIndicator.renderInBorder`).
fn paint_detail(ctx: &Ctx<'_>, detail: &str) -> Vec<Span<'static>> {
    vec![Span::styled(
        detail.to_string(),
        ctx.theme.style(Token::Muted),
    )]
}

/// The key hint spans: the key dim, its verb muted; nothing when the interrupt key is unbound.
fn hint_spans(ctx: &Ctx<'_>, verb: &str) -> Vec<Span<'static>> {
    let key = key_text(ctx.store, cmd::INTERRUPT);
    if key.is_empty() {
        return Vec::new();
    }
    vec![
        Span::styled(key, ctx.theme.style(Token::Dim)),
        Span::styled(format!(" {verb}"), ctx.theme.style(Token::Muted)),
    ]
}

/// Composes the status at `width`: `<spinner> <detail> (<elapsed>)` (`renderInBorder`: no leading space, no interrupt
/// hint, a muted detail). The clock sits right after the detail, so a narrow status clips the detail, never the time.
fn compose(ctx: &Ctx<'_>, model: &Model, width: usize) -> Line<'static> {
    let theme = ctx.theme;
    let prefix: Vec<Span<'static>> = match model.kind {
        // A screen reader hears words, not a glyph.
        Kind::Working if ctx.screen_reader => {
            vec![Span::styled("working: ", theme.style(Token::Muted))]
        }
        Kind::Retry | Kind::Offline | Kind::Compaction if ctx.screen_reader => Vec::new(),
        _ => vec![mark_span(ctx, model), Span::raw(" ")],
    };
    let prefix_width = spans_width(&prefix);
    match model.kind {
        Kind::Working => {
            let suffix_spans = model
                .elapsed
                .map(|elapsed| {
                    vec![Span::styled(
                        format!(" ({})", format_duration(elapsed)),
                        theme.style(Token::Dim),
                    )]
                })
                .unwrap_or_default();
            let room = width.saturating_sub(prefix_width + spans_width(&suffix_spans));
            let detail = if str_width(&model.detail) <= room {
                model.detail.clone()
            } else {
                truncate(&model.detail, room).into_owned()
            };
            let mut spans = prefix;
            spans.extend(paint_detail(ctx, &detail));
            spans.extend(suffix_spans);
            truncate_line(&Line::from(spans), width)
        }
        Kind::Phase => {
            let mut spans = prefix;
            spans.push(Span::styled(
                model.detail.clone(),
                theme.style(Token::Muted),
            ));
            truncate_line(&Line::from(spans), width)
        }
        Kind::Retry | Kind::Offline | Kind::Compaction => {
            let muted = theme.style(Token::Muted);
            let mut spans = prefix;
            spans.push(Span::styled(model.detail.clone(), muted));
            let cancel = hint_spans(ctx, "cancel");
            if model.cancel_hint && !cancel.is_empty() {
                spans.push(Span::styled(glyphs::set().sep.to_string(), muted));
                spans.extend(cancel);
            }
            truncate_line(&Line::from(spans), width)
        }
    }
}

/// The turn summary line the host composed (`turnLineText`, the `octocode-turn` activity's text): dim, or warning while
/// items stay open.
pub fn turn_line(ctx: &Ctx<'_>, text: &str, open_items: bool, width: usize) -> Line<'static> {
    let token = if open_items {
        Token::Warning
    } else {
        Token::Dim
    };
    let line = Line::from(vec![
        Span::raw(" "),
        Span::styled(plain_row(text), ctx.theme.style(token)),
    ]);
    truncate_line(&line, width)
}

/// Whether the row draws at all.
fn shown(ctx: &Ctx<'_>) -> Option<Model> {
    model(ctx)
}

/// Time until the label of a clock counting up from `ms` changes: `format_duration` rounds to the second, so it
/// turns at each half second.
fn rising_wait(ms: f64) -> Duration {
    let into = (ms + 500.0).rem_euclid(1000.0);
    glyphs::millis((1000.0 - into).max(1.0))
}

/// Time until a countdown with `left` ms reaches the next whole second below it (where its `ceil` label turns).
fn falling_wait(left: f64) -> Duration {
    let into = left.rem_euclid(1000.0);
    glyphs::millis(if into > 0.0 { into } else { 1000.0 })
}

/// The decoration cadence of a row: the spinner, `None` when it holds still.
fn decor_cadence(ctx: &Ctx<'_>, model: &Model) -> Option<Duration> {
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
        model.family.interval()
    };
    moves.then(|| glyphs::decor_every(ctx.focused, every))
}

/// The frame interval of a feature's own indicator (`setWorkingIndicator.intervalMs`, the spinner's 200 ms when it
/// gives none).
fn custom_interval(ctx: &Ctx<'_>) -> Duration {
    ctx.store
        .status
        .working_interval
        .unwrap_or(glyphs::SPINNER_INTERVAL)
}

/// The status the editor's top border holds: every indicator but the phase line.
fn border_model(ctx: &Ctx<'_>) -> Option<Model> {
    shown(ctx).filter(|model| model.kind != Kind::Phase)
}

/// The phase line, drawn on its own row above the editor (`phaseLine`, an `aboveEditor` widget).
fn phase_model(ctx: &Ctx<'_>) -> Option<Model> {
    shown(ctx).filter(|model| model.kind == Kind::Phase)
}

/// Whether a status indicator shows: the editor's top border holds it instead of a label.
pub fn is_active(ctx: &Ctx<'_>) -> bool {
    border_model(ctx).is_some()
}

/// The status without its trailing spaces (`trimEnd`).
fn trimmed(mut line: Line<'static>) -> Line<'static> {
    while let Some(last) = line.spans.last_mut() {
        let kept = last.content.trim_end().len();
        if kept == last.content.len() {
            break;
        }
        if kept == 0 {
            line.spans.pop();
        } else {
            last.content = last.content[..kept].to_string().into();
            break;
        }
    }
    line
}

/// `rule` repeated `count` times.
fn dashes(count: usize, rule: Style) -> Span<'static> {
    Span::styled(glyphs::set().rule.repeat(count), rule)
}

/// The editor's top rule of `width` columns with the status set into it, `hidden` rows scrolled off above
/// (`CustomEditor.renderTopBorder`). `None` when no status shows, or it has no width: the plain rule draws.
pub fn top_border(
    ctx: &Ctx<'_>,
    width: usize,
    hidden: usize,
    rule: Style,
) -> Option<Vec<Span<'static>>> {
    let model = border_model(ctx)?;
    if width == 0 {
        return None;
    }
    let spinner = || {
        let mark = mark_span(ctx, &model);
        trimmed(truncate_line(&Line::from(mark), width))
    };
    let mut status = trimmed(compose(ctx, &model, width.saturating_sub(5).max(1)));
    let mut status_width = status.width();
    if status_width == 0 {
        return None;
    }
    let overflow =
        (hidden > 0).then(|| format!(" {} {hidden} more ", crate::theme::glyphs::set().arrow_up));
    let overflow_width = overflow.as_deref().map_or(0, str_width);
    let overflow_start = (isize::try_from(width).unwrap_or(0)
        - isize::try_from(overflow_width).unwrap_or(0))
    .div_euclid(2);
    let fits = |status_width: usize| {
        overflow.is_some()
            && overflow_width + 2 <= width
            && overflow_start - isize::try_from(3 + status_width + 1).unwrap_or(0) >= 1
    };
    if overflow.is_some() && !fits(status_width) {
        status = spinner();
        status_width = status.width();
    }
    let mut spans = vec![dashes(2, rule), Span::styled(" ", rule)];
    if let Some(label) = overflow.as_deref().filter(|_| fits(status_width)) {
        let start = usize::try_from(overflow_start).unwrap_or(0);
        spans.extend(status.spans);
        spans.push(Span::styled(" ", rule));
        spans.push(dashes(start - (3 + status_width + 1), rule));
        spans.push(Span::styled(label.to_string(), rule));
        spans.push(dashes(width - start - overflow_width, rule));
    } else if width >= status_width + 5 {
        spans.extend(status.spans);
        spans.push(Span::styled(" ", rule));
        spans.push(dashes(width - status_width - 4, rule));
    } else {
        let status = spinner();
        let status_width = status.width();
        let prefix = 3.min(width.saturating_sub(status_width));
        spans = vec![dashes(prefix, rule)];
        spans.extend(status.spans);
        spans.push(dashes(width.saturating_sub(prefix + status_width), rule));
    }
    Some(spans)
}

/// The status's frame clock, and the phase line's row. The other statuses draw in the editor's top border
/// ([`top_border`]) and take no rows here.
pub struct WorkingRow;

impl Component for WorkingRow {
    fn desired_height(&self, ctx: &Ctx<'_>, _width: u16) -> u16 {
        if phase_model(ctx).is_some() { 2 } else { 0 }
    }

    /// The phase line after a blank row: ` <mark> <words> (<job clock>)`.
    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, _view: &mut ViewState) {
        let Some(model) = phase_model(ctx) else {
            return;
        };
        if area.height < 2 || area.width == 0 {
            return;
        }
        let mut spans = vec![Span::raw(" ")];
        spans.extend(compose(ctx, &model, usize::from(area.width) - 1).spans);
        buf.set_line(area.x, area.y + 1, &Line::from(spans), area.width);
    }

    /// Decoration steps on its cadence (every 500 ms without focus, never with reduced motion); the run clock, the
    /// countdowns and the phase line's clock tick each second whether or not the terminal has focus.
    fn next_frame_in(&self, ctx: &Ctx<'_>, _view: &ViewState) -> Option<Duration> {
        let model = shown(ctx)?;
        let mut next: Option<Duration> = None;
        let mut want = |delay: Duration| {
            next = Some(next.map_or(delay, |current| current.min(delay)));
        };
        if let Some(every) = decor_cadence(ctx, &model) {
            want(glyphs::next_step(ctx.wall_ms, every));
        }
        if model.kind == Kind::Working
            && working_animated(ctx)
            && let Some(left) = glyphs::SPINNER_DELAY.checked_sub(age(&model))
            && !left.is_zero()
        {
            // The spinner appears when its delay ends.
            want(left);
        }
        if let Some(elapsed) = model.elapsed {
            want(rising_wait(elapsed.as_secs_f64() * 1000.0));
        }
        if let Some(until) = model.until.filter(|until| *until > ctx.wall_ms) {
            want(falling_wait(until - ctx.wall_ms));
        }
        if model.kind == Kind::Phase {
            let session = &ctx.store.session;
            if let Some(started) = session.wait_started_at {
                let elapsed_ms = ctx.now.saturating_duration_since(started).as_secs_f64() * 1000.0;
                want(rising_wait(elapsed_ms));
            } else if let Some(started) = session
                .job_started_at
                .filter(|started| *started <= ctx.wall_ms)
            {
                want(rising_wait(ctx.wall_ms - started));
            }
            if let Some(Phase::Scheduled(scheduled)) = &session.phase
                && let Some(due) = scheduled.due_at.filter(|due| *due > ctx.wall_ms + 500.0)
            {
                // `in 5m` rounds to the second too: it turns half a second before each whole one.
                want(falling_wait(due - ctx.wall_ms - 500.0));
            }
        }
        next
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::*;
    use crate::protocol::{PhaseNames, PhaseWaiting, PhaseWorking, SessionRetry};
    use crate::store::Store;
    use crate::store::status::Working;
    use crate::theme::{ColorMode, Theme};

    fn theme() -> Theme {
        Theme::octocode_dark(ColorMode::TrueColor)
    }

    /// A store streaming since `started`, drawn at `started + elapsed`.
    fn working_store(elapsed_secs: u64) -> (Store, Instant) {
        let mut store = Store::new();
        let started = Instant::now();
        store.session.streaming = true;
        store.status.working = Some(Working {
            run_id: None,
            started,
            started_wall: None,
        });
        (store, started + Duration::from_secs(elapsed_secs))
    }

    /// The status line `compose` makes at `width`, with the row's trailing blanks cut.
    fn status_text(ctx: &Ctx<'_>, width: u16) -> String {
        let Some(model) = shown(ctx) else {
            return String::new();
        };
        let line = compose(ctx, &model, usize::from(width));
        line.spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect::<String>()
            .trim_end()
            .to_string()
    }

    /// `[row 0, the status]` at `width` (row 0 is the blank gap the embedded status no longer has), and the rows the
    /// component takes. The text is `compose`'s, so the phase line reads without its row's leading space.
    fn draw(
        store: &Store,
        now: Instant,
        width: u16,
        wall_ms: f64,
        reduce: bool,
    ) -> (Vec<String>, u16) {
        let theme = theme();
        let mut ctx = Ctx::new(store, &theme, now, wall_ms);
        ctx.reduced_motion = reduce;
        (
            vec![String::new(), status_text(&ctx, width)],
            WorkingRow.desired_height(&ctx, width),
        )
    }

    #[test]
    fn the_status_has_spinner_detail_and_clock_without_a_row_of_its_own() {
        let (mut store, now) = working_store(12);
        store.session.phase = Some(Phase::Working(PhaseWorking {
            activity: Some("Reading src/app.ts".to_string()),
            words: Some("Reading src/app.ts".to_string()),
        }));
        let (rows, height) = draw(&store, now, 80, 400.0, false);
        assert_eq!(height, 0, "the border holds the status");
        assert_eq!(rows[1], "• Reading src/app.ts (12s)");
    }

    /// Node paints the detail in the border `muted` (`StatusIndicator.renderInBorder`), never with the shimmer band its
    /// own-row form had: one muted run, also at the moment a band would light the text's middle.
    #[test]
    fn the_detail_in_the_border_is_muted_while_the_spinner_turns() {
        let (mut store, now) = working_store(12);
        store.session.phase = Some(Phase::Working(PhaseWorking {
            activity: Some("Reading src/app.ts".to_string()),
            words: Some("Reading src/app.ts".to_string()),
        }));
        let theme = theme();
        for wall_ms in [0.0, 400.0, 1000.0, 1600.0] {
            let ctx = Ctx::new(&store, &theme, now, wall_ms);
            let spans = top_border(&ctx, 80, 0, Style::default()).unwrap_or_default();
            let detail: Vec<_> = spans
                .iter()
                .filter(|span| span.content.contains("Reading"))
                .collect();
            assert_eq!(detail.len(), 1, "one run at {wall_ms} ms: {spans:?}");
            assert!(detail[0].content.contains("Reading src/app.ts"));
            assert_eq!(detail[0].style.fg, theme.style(Token::Muted).fg);
        }
    }

    #[test]
    fn the_spinner_is_hidden_for_the_first_200ms_but_keeps_its_cell() {
        let (store, _) = working_store(0);
        let started = store
            .status
            .working
            .as_ref()
            .map(|w| w.started)
            .unwrap_or_else(Instant::now);
        let (rows, _) = draw(&store, started + Duration::from_millis(100), 60, 0.0, false);
        assert_eq!(rows[1], "  Working (0s)");
    }

    #[test]
    fn reduced_motion_shows_the_still_mark_and_no_focus_slows_the_spinner() {
        let (store, now) = working_store(3);
        let (rows, _) = draw(&store, now, 60, 400.0, true);
        assert_eq!(rows[1], "◐ Working (3s)");
        let theme = theme();
        let mut ctx = Ctx::new(&store, &theme, now, 400.0);
        ctx.focused = false;
        let view = ViewState::new();
        // Unfocused, decoration steps on the 500 ms grid (next at 500), the clock still ticks.
        assert_eq!(
            WorkingRow.next_frame_in(&ctx, &view),
            Some(Duration::from_millis(100))
        );
        assert!(
            status_text(&ctx, 60).starts_with("• "),
            "{:?}",
            status_text(&ctx, 60)
        );
        // Unfocused and reduced: only the clock asks for a frame, at its next turn.
        let mut still = ctx;
        still.reduced_motion = true;
        assert_eq!(
            WorkingRow.next_frame_in(&still, &view),
            Some(Duration::from_millis(500))
        );
    }

    #[test]
    fn frames_follow_the_decoration_clock_and_the_clock_turns_each_second() {
        let (store, now) = working_store(3);
        let theme = theme();
        let ctx = Ctx::new(&store, &theme, now, 1_050.0);
        let delay = WorkingRow.next_frame_in(&ctx, &ViewState::new());
        // 70 ms to the next pulse frame (140 ms steps).
        assert_eq!(delay, Some(Duration::from_millis(70)));
        let mut reduced = ctx;
        reduced.reduced_motion = true;
        // `3s` turns to `4s` at 3.5 s: the clock rounds to the second.
        let delay = WorkingRow.next_frame_in(&reduced, &ViewState::new());
        assert_eq!(delay, Some(Duration::from_millis(500)));
        let (rows, _) = draw(&store, now + Duration::from_millis(499), 60, 0.0, true);
        assert!(rows[1].contains("(3s"), "{:?}", rows[1]);
        let (rows, _) = draw(&store, now + Duration::from_millis(500), 60, 0.0, true);
        assert!(rows[1].contains("(4s"), "{:?}", rows[1]);
    }

    #[test]
    fn countdowns_wake_when_their_label_turns() {
        let mut store = Store::new();
        store.session.status = SessionStatus::Retrying;
        store.session.status_detail = Some("Retry 2 of 5".to_string());
        store.session.status_retry = Some(SessionRetry {
            kind: "attempt".to_string(),
            attempt: Some(9),
            max: Some(9),
            label: Some("Retrying (2/5)".to_string()),
        });
        store.session.status_until = Some(7_000.0);
        let theme = theme();
        let mut ctx = Ctx::new(&store, &theme, Instant::now(), 800.0);
        ctx.reduced_motion = true;
        // 6.2 s left reads `7s` until 6 s are left, 200 ms from now.
        assert_eq!(
            WorkingRow.next_frame_in(&ctx, &ViewState::new()),
            Some(Duration::from_millis(200))
        );
        let (rows, _) = draw(&store, Instant::now(), 80, 800.0, true);
        assert!(rows[1].contains("in 7s"), "{:?}", rows[1]);
        let (rows, _) = draw(&store, Instant::now(), 80, 1_000.0, true);
        assert!(rows[1].contains("in 6s"), "{:?}", rows[1]);
        // Passed: nothing more to count.
        ctx.wall_ms = 9_000.0;
        assert_eq!(WorkingRow.next_frame_in(&ctx, &ViewState::new()), None);
    }

    #[test]
    fn a_quiet_host_during_a_run_reads_as_busy_not_as_a_frozen_client() {
        let (mut store, now) = working_store(12);
        let started = now - Duration::from_secs(12);
        // Heard from a moment ago: the plain row.
        store.session.host_heard = Some(now - Duration::from_secs(1));
        let (rows, _) = draw(&store, now, 80, 0.0, false);
        assert!(!rows[1].contains("host busy"), "{rows:?}");
        // Nothing for 12 s while working.
        store.session.host_heard = Some(started);
        let (rows, _) = draw(&store, now, 80, 0.0, false);
        assert!(rows[1].contains("host busy 12s"), "{rows:?}");
        // Never heard (no host yet): nothing to claim.
        store.session.host_heard = None;
        let (rows, _) = draw(&store, now, 80, 0.0, false);
        assert!(!rows[1].contains("host busy"), "{rows:?}");
        // Idle sessions show no row, so no label.
        store.session.streaming = false;
        store.session.host_heard = Some(started);
        let (rows, _) = draw(&store, now, 80, 0.0, false);
        assert!(!rows[1].contains("host busy"), "{rows:?}");
    }

    #[test]
    fn feature_frames_follow_the_loader_rules() {
        let (mut store, now) = working_store(3);
        store.status.working_frames =
            Some(vec!["\u{1b}[31m◐\u{1b}[0m".to_string(), "◓".to_string()]);
        let (rows, _) = draw(&store, now, 60, 0.0, false);
        assert_eq!(rows[1], "◐ Working (3s)");
        let (rows, _) = draw(&store, now, 60, 200.0, false);
        assert_eq!(rows[1], "◓ Working (3s)");
        // Reduced motion: the first frame, held.
        let (rows, _) = draw(&store, now, 60, 200.0, true);
        assert_eq!(rows[1], "◐ Working (3s)");
        // No frames hide the indicator, and nothing but the clock asks for frames.
        store.status.working_frames = Some(Vec::new());
        let (rows, _) = draw(&store, now, 60, 0.0, false);
        assert_eq!(rows[1], "  Working (3s)");
        let theme = theme();
        let ctx = Ctx::new(&store, &theme, now, 50.0);
        assert_eq!(
            WorkingRow.next_frame_in(&ctx, &ViewState::new()),
            Some(Duration::from_millis(500))
        );
        // One frame is still too.
        store.status.working_frames = Some(vec!["*".to_string()]);
        let ctx = Ctx::new(&store, &theme, now, 50.0);
        assert_eq!(
            WorkingRow.next_frame_in(&ctx, &ViewState::new()),
            Some(Duration::from_millis(500))
        );
    }

    #[test]
    fn host_text_is_put_on_one_row_without_controls() {
        let (mut store, now) = working_store(3);
        store.session.phase = Some(Phase::Working(PhaseWorking {
            activity: None,
            words: Some("Reading \u{1b}[31ma.ts\u{1b}[0m\nthen b.ts".to_string()),
        }));
        let (rows, _) = draw(&store, now, 80, 0.0, true);
        assert_eq!(rows[1], "◐ Reading a.ts then b.ts (3s)");
    }

    #[test]
    fn an_unbound_interrupt_key_drops_the_hint() {
        let (mut store, now) = working_store(3);
        let overrides = std::iter::once((cmd::INTERRUPT.to_string(), Vec::new())).collect();
        store.keymap = std::sync::Arc::new(crate::keymap::Keymap::with_overrides(&overrides));
        let (rows, _) = draw(&store, now, 60, 0.0, true);
        assert_eq!(rows[1], "◐ Working (3s)");
        store.session.status = SessionStatus::Compacting;
        let (rows, _) = draw(&store, now, 60, 0.0, true);
        assert_eq!(rows[1], "◐ Compacting context…");
    }

    #[test]
    fn screen_reader_rows_other_than_working_carry_no_mark() {
        let mut store = Store::new();
        store.session.status = SessionStatus::Retrying;
        store.session.status_detail = Some("Retry 2 of 5".to_string());
        store.session.status_retry = Some(SessionRetry {
            kind: "attempt".to_string(),
            attempt: Some(9),
            max: Some(9),
            label: Some("Retrying (2/5)".to_string()),
        });
        store.session.status_until = Some(7_000.0);
        let theme = theme();
        let mut ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        ctx.screen_reader = true;
        assert_eq!(status_text(&ctx, 60), "Retrying (2/5) in 7s… · esc cancel");
        // The spinner is hidden from a screen reader: only the countdown asks for frames.
        assert_eq!(
            WorkingRow.next_frame_in(&ctx, &ViewState::new()),
            Some(Duration::from_secs(1))
        );
    }

    #[test]
    fn narrow_rows_drop_the_hint_then_cut_the_detail_never_the_clock() {
        let (mut store, now) = working_store(75);
        store.session.phase = Some(Phase::Working(PhaseWorking {
            activity: None,
            words: Some("Running 3 tools: file ×2 · bash +1".to_string()),
        }));
        let wide = draw(&store, now, 80, 400.0, true).0[1].clone();
        assert!(wide.ends_with("(1m15s)"), "{wide:?}");
        let medium = draw(&store, now, 36, 400.0, true).0[1].clone();
        assert!(medium.ends_with("(1m15s)"), "{medium:?}");
        assert!(medium.contains('…'), "{medium:?}");
        for width in [1u16, 4, 8, 12, 20] {
            let row = &draw(&store, now, width, 400.0, true).0[1];
            assert!(str_width(row) <= usize::from(width), "{width}: {row:?}");
        }
    }

    #[test]
    fn silence_and_wait_lines() {
        let (mut store, now) = working_store(60);
        // The host words the model's silence itself and sends it as the working message.
        let request: crate::protocol::HostFrame = serde_json::from_value(serde_json::json!({
            "type": "ui.request",
            "request": { "type": "extension_ui_request", "id": "w1", "method": "setWorkingMessage",
                "message": "Working · no model event for 41s" }
        }))
        .expect("ui.request");
        crate::store::reduce(&mut store, crate::store::Action::Host(request));
        // The host spoke at the time the row is drawn: it is not quiet.
        store.session.host_heard = Some(now);
        let (rows, _) = draw(&store, now, 100, 400.0, true);
        assert!(
            rows[1].contains("Working · no model event for 41s"),
            "{:?}",
            rows[1]
        );
        assert_eq!(
            rows[1].matches("no model event").count(),
            1,
            "{:?}",
            rows[1]
        );
        store.session.status = SessionStatus::Stalled;
        store.session.status_detail = Some("Model not answering for 23s".to_string());
        let (rows, _) = draw(&store, now, 100, 400.0, true);
        assert!(
            rows[1].contains("Model not answering for 23s (1m)"),
            "{:?}",
            rows[1]
        );
    }

    #[test]
    fn screen_reader_mode_uses_words_not_a_spinner() {
        let (store, now) = working_store(4);
        let theme = theme();
        let mut ctx = Ctx::new(&store, &theme, now, 400.0);
        ctx.screen_reader = true;
        assert_eq!(status_text(&ctx, 60), "working: Working (4s)");
    }

    #[test]
    fn retry_rows_count_down() {
        let mut store = Store::new();
        store.session.status = SessionStatus::Retrying;
        store.session.status_detail = Some("Retry 2 of 5".to_string());
        store.session.status_retry = Some(SessionRetry {
            kind: "attempt".to_string(),
            attempt: Some(9),
            max: Some(9),
            label: Some("Retrying (2/5)".to_string()),
        });
        store.session.status_until = Some(7_000.0);
        let (rows, _) = draw(&store, Instant::now(), 80, 0.0, true);
        assert_eq!(rows[1], "◐ Retrying (2/5) in 7s… · esc cancel");
        let (rows, _) = draw(&store, Instant::now(), 80, 6_500.0, true);
        assert_eq!(rows[1], "◐ Retrying (2/5) in 1s… · esc cancel");
        let (rows, _) = draw(&store, Instant::now(), 80, 8_000.0, true);
        assert_eq!(rows[1], "◐ Retrying (2/5)… · esc cancel");
        let theme = theme();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 6_500.0);
        // 500 ms to the next whole second of the countdown.
        let mut still = ctx;
        still.reduced_motion = true;
        assert_eq!(
            WorkingRow.next_frame_in(&still, &ViewState::new()),
            Some(Duration::from_millis(500))
        );
    }

    #[test]
    fn offline_retry_is_a_static_failed_row() {
        let mut store = Store::new();
        store.session.status = SessionStatus::Retrying;
        store.session.status_detail =
            Some("Retry failed after 3 attempts: fetch failed (ENOTFOUND)".to_string());
        store.session.status_retry = Some(SessionRetry {
            kind: "offline".to_string(),
            attempt: Some(3),
            max: None,
            label: Some("Retry failed after 3 attempts: fetch failed (ENOTFOUND)".to_string()),
        });
        store.session.status_until = Some(42_000.0);
        let (rows, _) = draw(&store, Instant::now(), 120, 0.0, false);
        assert_eq!(
            rows[1],
            "✗ ◆ Retry failed after 3 attempts: fetch failed (ENOTFOUND) - trying again in 42s · esc cancel"
        );
    }

    #[test]
    fn rate_limit_cooldown_replaces_the_working_detail() {
        let (mut store, now) = working_store(5);
        store.session.status = SessionStatus::Retrying;
        store.session.status_detail = Some("Waiting out openai rate limit".to_string());
        store.session.status_retry = Some(SessionRetry {
            kind: "cooldown".to_string(),
            attempt: None,
            max: None,
            label: Some("Waiting out openai rate limit".to_string()),
        });
        store.session.status_until = Some(30_000.0);
        let (rows, _) = draw(&store, now, 100, 0.0, true);
        assert_eq!(rows[1], "◐ Waiting out openai rate limit (30s) (5s)");
    }

    #[test]
    fn compaction_line_and_progress() {
        let mut store = Store::new();
        store.session.status = SessionStatus::Compacting;
        let (rows, _) = draw(&store, Instant::now(), 80, 0.0, true);
        assert_eq!(rows[1], "◐ Compacting context… · esc cancel");
        store.status.compaction = Some(CompactionInfo {
            reason: CompactionReason::Overflow,
            elapsed_ms: 65_000.0,
            received_chars: 8_000,
        });
        let (rows, _) = draw(&store, Instant::now(), 120, 0.0, true);
        assert_eq!(
            rows[1],
            "◐ Context overflow detected, Auto-compacting… 1m05s · ~3.2k tokens received · esc cancel"
        );
    }

    #[test]
    fn the_phase_line_names_waiting_work_and_the_job_clock() {
        let mut store = Store::new();
        store.session.phase = Some(Phase::Waiting(PhaseWaiting {
            agents: 4,
            queued: 0,
            bash: 1,
            external: 0,
            names: Some(PhaseNames {
                agents: vec!["fix report".to_string(), "lock status".to_string()],
                bash: Vec::new(),
            }),
            words: Some("Waiting on 4 agents (fix report, lock status) · 1 bash".to_string()),
        }));
        store.session.job_started_at = Some(1_000.0);
        let (rows, height) = phase_rows(&store, 100, 243_000.0, true);
        assert_eq!(height, 2, "a row of its own, after a blank one");
        assert_eq!(
            rows,
            [
                "",
                " ◐ Waiting on 4 agents (fix report, lock status) · 1 bash (4m02s)"
            ]
        );
        store.session.phase = Some(Phase::Scheduled(PhaseScheduled {
            timers: 1,
            id: "t1".to_string(),
            due_at: Some(300_000.0),
            label: Some("deploy".to_string()),
            words: Some("Waiting for deploy · timer t1".to_string()),
        }));
        let (rows, _) = phase_rows(&store, 100, 0.0, false);
        assert!(
            rows[1].starts_with(" ◇ Waiting for deploy · timer t1 · in 5m"),
            "{:?}",
            rows[1]
        );
        // Narrow: cut with an ellipsis, never wider than the row.
        let (rows, _) = phase_rows(&store, 20, 0.0, true);
        assert!(
            rows[1].ends_with('…') && str_width(&rows[1]) <= 20,
            "{:?}",
            rows[1]
        );
    }

    /// The rows `WorkingRow` draws at `width` (trailing blanks cut), and the rows it takes.
    fn phase_rows(store: &Store, width: u16, wall_ms: f64, reduce: bool) -> (Vec<String>, u16) {
        let theme = theme();
        let mut ctx = Ctx::new(store, &theme, Instant::now(), wall_ms);
        ctx.reduced_motion = reduce;
        let height = WorkingRow.desired_height(&ctx, width);
        let area = Rect::new(0, 0, width, height);
        let mut buf = Buffer::empty(area);
        WorkingRow.render(&ctx, area, &mut buf, &mut ViewState::new());
        let rows = (0..height)
            .map(|y| {
                let mut row = String::new();
                let mut x = 0;
                while x < width {
                    let symbol = buf[(x, y)].symbol();
                    row.push_str(symbol);
                    x += u16::try_from(str_width(symbol).max(1)).unwrap_or(1);
                }
                row.trim_end().to_string()
            })
            .collect();
        (rows, height)
    }

    #[test]
    fn the_phase_line_leaves_the_editor_border_to_its_label() {
        let mut store = Store::new();
        store.session.phase = Some(Phase::Waiting(PhaseWaiting {
            agents: 2,
            queued: 0,
            bash: 0,
            external: 0,
            names: None,
            words: Some("Waiting on 2 agents".to_string()),
        }));
        let theme = theme();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        assert!(!is_active(&ctx));
        assert!(border(&ctx, 60, 0).is_none());
        // A run of the session's own takes the border, and the phase line's row goes away.
        let (mut store, now) = working_store(3);
        store.session.phase = Some(Phase::Waiting(PhaseWaiting {
            agents: 2,
            queued: 0,
            bash: 0,
            external: 0,
            names: None,
            words: Some("Waiting on 2 agents".to_string()),
        }));
        let ctx = Ctx::new(&store, &theme, now, 0.0);
        assert!(is_active(&ctx));
        assert_eq!(WorkingRow.desired_height(&ctx, 60), 0);
    }

    /// The border line `top_border` makes, as text.
    fn border(ctx: &Ctx<'_>, width: usize, hidden: usize) -> Option<String> {
        top_border(ctx, width, hidden, Style::default()).map(|spans| {
            let text: String = spans.iter().map(|span| span.content.as_ref()).collect();
            assert_eq!(str_width(&text), width, "{text:?}");
            text
        })
    }

    #[test]
    fn the_status_sits_in_the_rule_and_shrinks_to_the_spinner_alone() {
        let (mut store, now) = working_store(12);
        store.session.phase = Some(Phase::Working(PhaseWorking {
            activity: Some("Reading src/app.ts".to_string()),
            words: Some("Reading src/app.ts".to_string()),
        }));
        let theme = theme();
        let ctx = Ctx::new(&store, &theme, now, 400.0);
        let wide = border(&ctx, 50, 0).unwrap_or_default();
        assert!(
            wide.starts_with("── • Reading src/app.ts (12s) ─"),
            "{wide:?}"
        );
        // Too narrow for the label: the status is cut, the clock kept; then the spinner alone in the rule.
        let medium = border(&ctx, 20, 0).unwrap_or_default();
        assert!(
            medium.starts_with("── • ") && medium.contains("(12s)"),
            "{medium:?}"
        );
        // Three columns: a short lead, then the spinner (`renderTopBorder`'s last branch).
        assert_eq!(border(&ctx, 3, 0).as_deref(), Some("──•"));
        assert!(border(&ctx, 0, 0).is_none());
        // Idle: the plain rule draws.
        let idle = Store::new();
        assert!(border(&Ctx::new(&idle, &theme, now, 0.0), 50, 0).is_none());
    }

    #[test]
    fn hidden_rows_show_as_an_overflow_label_that_keeps_the_spinner() {
        let (mut store, now) = working_store(12);
        store.session.phase = Some(Phase::Working(PhaseWorking {
            activity: Some("Reading src/app.ts".to_string()),
            words: Some("Reading src/app.ts".to_string()),
        }));
        let theme = theme();
        let ctx = Ctx::new(&store, &theme, now, 400.0);
        let roomy = border(&ctx, 80, 3).unwrap_or_default();
        assert!(
            roomy.contains("(12s)") && roomy.contains(" ↑ 3 more "),
            "{roomy:?}"
        );
        // The label is centred in the rule.
        let at = roomy
            .find(" ↑ 3 more ")
            .map(|byte| str_width(&roomy[..byte]));
        assert_eq!(at, Some((80 - 10) / 2));
        // No room for both: the status shrinks to the spinner so the label still shows.
        let tight = border(&ctx, 32, 3).unwrap_or_default();
        assert!(
            tight.contains(" ↑ 3 more ") && !tight.contains("Reading"),
            "{tight:?}"
        );
        assert!(tight.starts_with("── • ─"), "{tight:?}");
    }

    #[test]
    fn an_idle_row_takes_no_space_and_asks_for_no_frame() {
        let store = Store::new();
        let theme = theme();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        assert_eq!(WorkingRow.desired_height(&ctx, 80), 0);
        assert_eq!(WorkingRow.next_frame_in(&ctx, &ViewState::new()), None);
    }

    #[test]
    fn wide_characters_in_the_detail_are_cut_by_cells() {
        let (mut store, now) = working_store(1);
        store.session.phase = Some(Phase::Working(PhaseWorking {
            activity: Some("日本語のファイルを読み込んでいます 🦀🦀🦀".to_string()),
            words: Some("日本語のファイルを読み込んでいます 🦀🦀🦀".to_string()),
        }));
        for width in [10u16, 17, 33, 60] {
            let row = &draw(&store, now, width, 400.0, true).0[1];
            assert!(str_width(row) <= usize::from(width), "{width}: {row:?}");
        }
    }

    #[test]
    fn the_turn_line_prints_the_hosts_text_and_warns_while_items_stay_open() {
        let store = Store::new();
        let theme = theme();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let text = "✻ Worked 4m02s · 7 tools · 1 item still open";
        let plain = |line: &Line<'_>| {
            line.spans
                .iter()
                .map(|span| span.content.as_ref())
                .collect::<String>()
        };
        let dim = turn_line(&ctx, text, false, 80);
        assert_eq!(plain(&dim), format!(" {text}"));
        assert_eq!(dim.spans[1].style, theme.style(Token::Dim));
        let open = turn_line(&ctx, text, true, 80);
        assert_eq!(open.spans[1].style, theme.style(Token::Warning));
    }

    #[test]
    fn live_wait_started_at_overrides_stale_job_started_at_for_phase_clock() {
        let mut store = Store::new();
        let started = store.now;
        store.session.phase = Some(Phase::Waiting(PhaseWaiting {
            agents: 1,
            queued: 0,
            bash: 0,
            external: 0,
            names: None,
            words: Some("Waiting on 1 agent".to_string()),
        }));
        // 14h32m stale job_started_at on the wire, but live wait started at `started`.
        let now_ms = 1_700_000_000_000.0;
        store.session.job_started_at =
            Some(now_ms - 14.0 * 3600.0 * 1_000.0 - 32.0 * 60.0 * 1_000.0);
        store.session.wait_started_at = Some(started);
        let (rows_0, _) = draw(&store, started, 80, now_ms, true);
        assert_eq!(rows_0[1], "◐ Waiting on 1 agent (0s)");
        let (rows_5, _) = draw(
            &store,
            started + Duration::from_secs(5),
            80,
            now_ms + 5_000.0,
            true,
        );
        assert_eq!(rows_5[1], "◐ Waiting on 1 agent (5s)");
    }
}
