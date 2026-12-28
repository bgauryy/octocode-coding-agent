//! The working status in the editor's top border: `── <spinner> <detail> (<elapsed>) ──────` (`CustomEditor.
//! renderTopBorder` with `embedWorkingStatus`), spinner alone when narrow, with the ` ↑ N more ` overflow label.
//! The phase line keeps a row of its own above the editor (Node mounts it as an `aboveEditor` widget,
//! `phase-line-view.ts`), and the border keeps its label meanwhile.
//!
//! One status per state: the working indicator, the
//! retry countdown, the offline retry row, the compaction line and the phase line while the
//! session waits on agents, bash, a wake or a timer with no run of its own. The working spinner is drawn in
//! `Token::Running`; a feature's frames (`setWorkingIndicator`) replace it. Decoration (the spinner)
//! freezes to the still `◐` with reduced motion or without focus; the second counters tick either way (a clock under
//! one second is not shown). An idle screen requests no frame.
//!
//! While the live tree or the agents widget already lists each running tool and subagent, the border holds a short
//! summary (`Working · 2 agents · 3 tools`, or `Thinking` / `Answering`) instead of repeating a row's words.

use std::time::Duration;

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::Style;
use ratatui::text::{Line, Span};

mod flash;
mod live_action;
mod motion;
#[cfg(test)]
mod tests;
mod tree;

use crate::keymap::cmd;
use crate::protocol::{Phase, PhaseScheduled, SessionStatus, UiState};
use crate::store::status::{CompactionInfo, CompactionReason};
use crate::store::transcript::Stage;
use crate::text::{
    clip, format_duration, format_tokens, spans_width, str_width, truncate, truncate_line,
};
use crate::theme::Token;
use crate::theme::effects::state_token;
use crate::theme::glyphs::{self, Family};
use crate::ui::ViewState;
use crate::ui::component::{Component, Ctx};
use crate::ui::footer::parts::plain_row;
use crate::ui::modals::list_kit::key_text;

use live_action::{derive_live_action, plain_tool_words};
use motion::{
    custom_interval, decor_cadence, decor_moves, falling_wait, model_spinner, rising_wait,
    spinner_span, stage_family, still_mark,
};

/// `WORKING_LINE_MAX`: the working line's budget.
const WORKING_LINE_MAX: usize = 240;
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
    // The transcript already owns the phase and its animation.
    inline_reply: bool,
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
    /// The run only waits (on subagents or background work): the spinner steps at the calm cadence.
    calm: bool,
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

/// The run clock as shown: nothing under one second.
fn shown_clock(elapsed: Option<Duration>) -> Option<Duration> {
    elapsed.filter(|elapsed| *elapsed >= Duration::from_secs(1))
}

/// The border's words while other rows already list the live work: the live tree draws (a plan is no list of it) or the
/// agents widget has a running or waiting row. `Working · 2 agents · 3 tools` while tools run, without the agents the widget
/// lists; else the stage's word.
fn live_summary(ctx: &Ctx<'_>) -> Option<String> {
    let store = ctx.store;
    let widget_live = widget_live(ctx);
    let tree_live = !checklist_shows(ctx) && tree::height(ctx) > 0;
    if !tree_live && widget_live == 0 {
        return None;
    }
    let (agents, tools) = running_calls(ctx);
    if agents == 0 && widget_live == 0 && tools == 0 {
        return Some(
            match store.transcript.stage() {
                Stage::FirstToken => "Thinking",
                Stage::Streaming => "Answering",
                Stage::Tools => "Working",
            }
            .to_string(),
        );
    }
    let mut parts = vec!["Working".to_string()];
    if agents > 0 && !tree::agents_widget_shows(ctx) {
        parts.push(crate::text::plural(agents as u64, "agent"));
    }
    if tools > 0 {
        parts.push(crate::text::plural(tools as u64, "tool"));
    }
    if parts.len() == 1 {
        return Some(derive_live_action(store));
    }
    Some(parts.join(glyphs::set().sep))
}

/// The agents widget's live rows: running or waiting subagents.
fn widget_live(ctx: &Ctx<'_>) -> usize {
    use crate::protocol::AgentRowState;
    ctx.store.status.agents_widget.as_ref().map_or(0, |widget| {
        widget
            .rows
            .iter()
            .filter(|row| matches!(row.state, AgentRowState::Running | AgentRowState::Waiting))
            .count()
    })
}

/// The running calls in the transcript: `agent` calls and every other tool, counted apart.
fn running_calls(ctx: &Ctx<'_>) -> (usize, usize) {
    use crate::protocol::ToolStatus;
    use crate::store::transcript::CellBody;
    let (mut agents, mut tools) = (0usize, 0usize);
    for cell in ctx.store.transcript.cells() {
        if let CellBody::Tool(tool) = &cell.body
            && tool.status == ToolStatus::Running
        {
            if tool.tool_name == "agent" {
                agents += 1;
            } else {
                tools += 1;
            }
        }
    }
    (agents, tools)
}

/// The host's words while a run waits on its model (`activity-model.ts`): generic enough to give way to the agents
/// the run waits on.
const MODEL_WAIT: &str = "Waiting for model";

/// `Waiting on agents` while the agents widget lists live subagents and the main run only waits: no reply text
/// streams, no other tool runs, nobody is asked, and the host's words are none or its generic model wait.
fn agents_wait(ctx: &Ctx<'_>) -> Option<String> {
    let store = ctx.store;
    if !tree::agents_widget_shows(ctx)
        || store.session.awaiting.is_some()
        || matches!(store.transcript.stage(), Stage::Streaming)
        || store
            .status
            .working_message
            .as_deref()
            .is_some_and(|message| message != MODEL_WAIT)
    {
        return None;
    }
    let live = widget_live(ctx);
    (live > 0 && running_calls(ctx).1 == 0).then(|| {
        // The widget's title counts them.
        if live == 1 {
            "Waiting on an agent"
        } else {
            "Waiting on agents"
        }
        .to_string()
    })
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

/// Whether a live checklist shows, under its own title row.
fn checklist_shows(ctx: &Ctx<'_>) -> bool {
    !tree::checklist_items(ctx).is_empty()
}

/// Whether the plan shows above the editor.
pub fn plan_shows(ctx: &Ctx<'_>) -> bool {
    checklist_shows(ctx)
}

/// Whether the widget below the editor lists the running subagents and jobs.
pub fn agent_rows_show(ctx: &Ctx<'_>) -> bool {
    tree::agents_widget_shows(ctx)
}

/// How long the host has been silent, once that is longer than its beat can explain (`host.tick` comes about every
/// second during a run): the host is busy, the client is not frozen.
fn host_quiet(ctx: &Ctx<'_>) -> Option<Duration> {
    ctx.store.session.host_quiet(ctx.now)
}

fn raw_model(ctx: &Ctx<'_>) -> Option<Model> {
    let store = ctx.store;
    let session = &store.session;
    let working = store.status.working.as_ref();
    let elapsed = working.map(|working| working.elapsed(ctx.now, ctx.wall_ms));
    let base = Model {
        kind: Kind::Working,
        inline_reply: false,
        detail: String::new(),
        elapsed,
        until: None,
        cancel_hint: false,
        phase_mark: PhaseMark::Running,
        family: stage_family(store.transcript.stage()),
        calm: false,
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
                // A rate-limit cool-down is a retry the user may cancel. Its countdown is the only clock: the run's
                // elapsed time would read as a second one.
                let counted = if seconds > 0 {
                    format!("{detail} ({seconds}s)")
                } else {
                    detail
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
        let mut calm = false;
        let mut inline_reply = false;
        let detail = if stalled {
            session
                .status_detail
                .clone()
                .unwrap_or_else(|| "Model not answering".to_string())
        } else if let Some(waiting) = agents_wait(ctx) {
            calm = true;
            waiting
        } else if let Some(awaiting) = &session.awaiting {
            match awaiting.title.as_deref().filter(|title| !title.is_empty()) {
                Some(title) => format!("Waiting for you: {title}"),
                None => "Waiting for you".to_string(),
            }
        } else if let Some(message) = store.status.working_message.as_deref().filter(|message| {
            *message != MODEL_WAIT || matches!(store.transcript.stage(), Stage::FirstToken)
        }) {
            message.to_string()
        } else {
            session
                .phase
                .as_ref()
                .and_then(Phase::words)
                .map(str::to_string)
                .unwrap_or_else(|| {
                    if let Some(summary) = live_summary(ctx) {
                        return summary;
                    }
                    inline_reply =
                        store.transcript.has_inline_progress() && running_calls(ctx) == (0, 0);
                    if inline_reply {
                        return String::new();
                    }
                    derive_live_action(store)
                })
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
            inline_reply,
            detail: clip(&detail, WORKING_LINE_MAX),
            until: if stalled { session.status_until } else { None },
            cancel_hint: stalled,
            family: if calm { Family::Orbit } else { base.family },
            calm,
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
        family: Family::Orbit,
        detail: format!("{words}{left}{clock}"),
        elapsed: None,
        phase_mark: mark,
        calm: true,
        ..base
    })
}

// ---------------------------------------------------------------------------------------------------------------
// Decoration
// ---------------------------------------------------------------------------------------------------------------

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
            ctx.theme.style(state_token(&UiState::Failed)),
        ),
        Kind::Phase => match model.phase_mark {
            PhaseMark::Waiting => Span::styled(
                set.light(&UiState::Waiting).to_string(),
                ctx.theme.style(state_token(&UiState::Waiting)),
            ),
            PhaseMark::Running if moving => model_spinner(ctx, Token::Running, model),
            PhaseMark::Running => Span::styled(
                set.light(&UiState::Running).to_string(),
                ctx.theme.style(state_token(&UiState::Running)),
            ),
        },
        Kind::Working => {
            // A feature's frames, drawn as given (on one row); an empty list hides the indicator.
            if let Some(frames) = ctx.store.status.working_frames.as_deref() {
                let every = glyphs::session_decor_every(
                    ctx.focused,
                    ctx.store.session.background_only(),
                    custom_interval(ctx),
                );
                let frame = glyphs::loader_indicator(
                    Some(frames),
                    ctx.wall_ms,
                    every,
                    age(model),
                    glyphs::SPINNER_DELAY,
                    !moving,
                    ctx.screen_reader,
                );
                let frame = plain_row(frame);
                return if frame.is_empty() {
                    Span::raw(" ")
                } else {
                    Span::styled(frame, ctx.theme.style(Token::Running))
                };
            }
            if working_animated(ctx) && age(model) < glyphs::SPINNER_DELAY {
                return Span::raw(" ");
            }
            if moving {
                model_spinner(ctx, Token::Running, model)
            } else {
                still_mark(ctx, Token::Running)
            }
        }
        Kind::Compaction => {
            if moving {
                model_spinner(ctx, Token::Running, model)
            } else {
                still_mark(ctx, Token::Running)
            }
        }
        Kind::Retry => {
            if moving {
                model_spinner(ctx, Token::Muted, model)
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
    let prefix = prefix_spans(ctx, model);
    let prefix_width = spans_width(&prefix);
    match model.kind {
        Kind::Working => {
            let mut suffix_spans = shown_clock(model.elapsed)
                .map(|elapsed| {
                    vec![Span::styled(
                        format!(
                            "{}({})",
                            if model.inline_reply { "" } else { " " },
                            format_duration(elapsed)
                        ),
                        theme.style(Token::Dim),
                    )]
                })
                .unwrap_or_default();
            if model.cancel_hint {
                let live_agents = widget_live(ctx).max(running_calls(ctx).0);
                let live_tools = running_calls(ctx).1;
                if live_agents > 0 {
                    suffix_spans.push(Span::styled(
                        format!(
                            "{}{}",
                            glyphs::set().sep,
                            crate::text::plural(live_agents as u64, "agent")
                        ),
                        theme.style(Token::Muted),
                    ));
                }
                if live_tools > 0 {
                    suffix_spans.push(Span::styled(
                        format!(
                            "{}{}",
                            glyphs::set().sep,
                            crate::text::plural(live_tools as u64, "tool")
                        ),
                        theme.style(Token::Muted),
                    ));
                }
                let cancel = hint_spans(ctx, "cancel");
                if !cancel.is_empty() {
                    suffix_spans.push(Span::styled(
                        glyphs::set().sep.to_string(),
                        theme.style(Token::Muted),
                    ));
                    suffix_spans.extend(cancel);
                }
            }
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

/// The mark and its space that lead a status (words for a screen reader).
fn prefix_spans(ctx: &Ctx<'_>, model: &Model) -> Vec<Span<'static>> {
    match model.kind {
        Kind::Working if model.inline_reply => Vec::new(),
        // A screen reader hears words, not a glyph.
        Kind::Working if ctx.screen_reader => {
            vec![Span::styled("working: ", ctx.theme.style(Token::Muted))]
        }
        Kind::Retry | Kind::Offline | Kind::Compaction if ctx.screen_reader => Vec::new(),
        _ => vec![mark_span(ctx, model), Span::raw(" ")],
    }
}

/// The checklist's title: `Plan 5/6 <bar>`, then the phase words while the run waits (`phase`). The action and the
/// clocks are the rows' own and the run's status is the editor border's, so each shows once.
fn checklist_header(ctx: &Ctx<'_>, phase: Option<&Model>, width: usize) -> Line<'static> {
    let items = tree::checklist_items(ctx);
    let items = &*items;
    let theme = ctx.theme;
    let mut spans = Vec::new();
    flash::observe(ctx, items);
    if let Some(counts) = tree::checklist_counts(items) {
        let flashing = items.iter().any(|item| flash::of(ctx, &item.id).is_some());
        let style = if flashing {
            theme.bold(Token::Success)
        } else {
            theme.style(Token::Muted)
        };
        spans.push(Span::styled(counts, style));
        let bar = tree::progress_bar(ctx, items);
        // The bar repeats the count, so it is a screen reader's and a narrow row's first loss.
        if !bar.is_empty() && !ctx.screen_reader && phase.is_none() {
            spans.push(Span::raw(" "));
            spans.extend(bar);
        }
    }
    if let Some(model) = phase {
        if !spans.is_empty() {
            spans.push(Span::styled(
                glyphs::set().sep.to_string(),
                theme.style(Token::Dim),
            ));
        }
        spans.extend(prefix_spans(ctx, model));
        spans.push(Span::styled(
            model.detail.clone(),
            theme.style(Token::Muted),
        ));
    }
    truncate_line(&Line::from(spans), width)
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

impl WorkingRow {
    /// The rows it takes when `avail` are left: all it wants, except that a plan taller than `plan_room` folds to its
    /// one-line form.
    pub fn fitted_height(&self, ctx: &Ctx<'_>, width: u16, avail: u16, plan_room: u16) -> u16 {
        let want = self.desired_height(ctx, width);
        if want > avail.min(plan_room) && checklist_shows(ctx) {
            avail.min(1)
        } else {
            want.min(avail)
        }
    }
}

impl Component for WorkingRow {
    fn desired_height(&self, ctx: &Ctx<'_>, _width: u16) -> u16 {
        let head = if phase_model(ctx).is_some() {
            2
        } else {
            u16::from(checklist_shows(ctx))
        };
        head + tree::height(ctx)
    }

    /// The phase line after a blank row: ` <mark> <words> (<job clock>)`. A live checklist puts its title in front of
    /// that line (or on a row of its own) and draws its rows below.
    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, _view: &mut ViewState) {
        if area.width == 0 {
            return;
        }
        let checklist = checklist_shows(ctx);
        let inner = usize::from(area.width) - 1;
        if checklist && area.height == 1 {
            // `Plan 1/4 <bar> · <the step it is on>`, or the words of a run that waits.
            let phase = phase_model(ctx);
            let mut spans = vec![Span::raw(" ")];
            spans.extend(checklist_header(ctx, phase.as_ref(), inner).spans);
            let items = tree::checklist_items(ctx);
            if phase.is_none()
                && let Some(action) = tree::checklist_action(&items)
            {
                let theme = ctx.theme;
                spans.push(Span::styled(glyphs::set().sep, theme.style(Token::Dim)));
                spans.push(Span::styled(action.to_string(), theme.style(Token::Text)));
            }
            let line = truncate_line(&Line::from(spans), usize::from(area.width));
            buf.set_line(area.x, area.y, &line, area.width);
            return;
        }
        let mut below = area;
        if let Some(model) = phase_model(ctx)
            && area.height >= 2
        {
            let line = if checklist {
                checklist_header(ctx, Some(&model), inner)
            } else {
                compose(ctx, &model, inner)
            };
            let mut spans = vec![Span::raw(" ")];
            spans.extend(line.spans);
            buf.set_line(area.x, area.y + 1, &Line::from(spans), area.width);
            below.y += 2;
            below.height -= 2;
        } else if checklist && area.height >= 1 {
            let mut spans = vec![Span::raw(" ")];
            spans.extend(checklist_header(ctx, None, inner).spans);
            buf.set_line(area.x, area.y, &Line::from(spans), area.width);
            below.y += 1;
            below.height -= 1;
        }
        tree::render(ctx, below, buf);
    }

    /// Decoration steps on its cadence (never without focus or with reduced motion); the run clock, the countdowns and
    /// the phase line's clock tick each second whether or not the terminal has focus.
    fn next_frame_in(&self, ctx: &Ctx<'_>, _view: &ViewState) -> Option<Duration> {
        let mut next: Option<Duration> = tree::next_frame_in(ctx);
        let Some(model) = shown(ctx) else {
            return next;
        };
        let mut want = |delay: Duration| {
            next = Some(next.map_or(delay, |current| current.min(delay)));
        };
        let cadence = decor_cadence(ctx, &model);
        let snap_clock = |wait: Duration| {
            if cadence.is_some() {
                motion::snap_clock_to_motion(ctx.wall_ms, wait, ctx.focused)
            } else {
                wait
            }
        };
        if let Some(every) = cadence {
            want(glyphs::next_step(ctx.wall_ms, every));
        }
        if model.kind == Kind::Working
            && !model.inline_reply
            && working_animated(ctx)
            && let Some(left) = glyphs::SPINNER_DELAY.checked_sub(age(&model))
            && !left.is_zero()
        {
            // The spinner appears when its delay ends.
            want(left);
        }
        if let Some(elapsed) = model.elapsed {
            // A clock under a second is hidden: it first shows at one second.
            want(match Duration::from_secs(1).checked_sub(elapsed) {
                Some(left) if !left.is_zero() => left,
                _ => snap_clock(rising_wait(elapsed.as_secs_f64() * 1000.0)),
            });
        }
        if let Some(until) = model.until.filter(|until| *until > ctx.wall_ms) {
            want(falling_wait(until - ctx.wall_ms));
        }
        if model.kind == Kind::Phase {
            let session = &ctx.store.session;
            if let Some(started) = session.wait_started_at {
                let elapsed_ms = ctx.now.saturating_duration_since(started).as_secs_f64() * 1000.0;
                want(snap_clock(rising_wait(elapsed_ms)));
            } else if let Some(started) = session
                .job_started_at
                .filter(|started| *started <= ctx.wall_ms)
            {
                want(snap_clock(rising_wait(ctx.wall_ms - started)));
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
