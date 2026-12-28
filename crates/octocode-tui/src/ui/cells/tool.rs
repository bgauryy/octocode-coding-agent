//! Tool card: state light, `Title(summary) · meta · time` header, sub-lines, reason row, `⎿` result block with the
//! collapse rules, live elapsed timer, wait segments, progress and images.
//!
//! Drawn for the host-built `ToolDisplay` (the main path)
//! and for a call without one (generic `Name(key=value)` header and plain output).
//!
//! Layout, top to bottom, inside `outputPad` columns of padding on each side:
//! 1. `<light> Title(summary) · meta · time`: the light by state (`○ ◐ ◐ ● ✗ ⊘`), the title bold, the summary muted
//!    in parentheses clipped to 120 characters (200 expanded), meta dim, time dim. Meta drops before the summary is
//!    cut; the light, title and time always stay.
//! 2. Sub-lines (`subjects`): two spaces in, folded above four to three plus `… +N more (ctrl+o to expand)`.
//! 3. The reason row `↳ …` in italic `toolReason`, one line collapsed, wrapped expanded.
//! 4. The call's arguments, expanded, for a call with no display.
//! 5. The result block (`result_rows`): `  ⎿  summary`, then the body per the collapse rules of
//!    `octocode/render/tool.ts`: success shows its summary only, failure shows up to 12 lines whole or 5 with a hint.
//!    Collapsed file changes take the forms of Node's file renderer (`+4 -1`, or a row per file and
//!    `… +N diff lines`); a body no collapsed row shows is counted, not coloured.
//! 6. A shell call's notices, shown even collapsed.
//! 7. Images of the result.
//!
//! Every row of a card with hidden content toggles it on click; the header row is registered after them so it is
//! the card's primary target. File paths (diff heads, the saved-output row, a location the summary names) are
//! `Target::Path` regions registered over the toggles.

use std::time::Duration;

use ratatui::style::Style;
use ratatui::text::{Line, Span};
use serde_json::Value;

use crate::protocol::display::{
    DiffBlock, DisplayBlock, ListBlock, ListItem, Outcome, Tone, ToolDisplay, ToolKind, UiState,
    body_lines, clip, clip_text, output_language, sanitize_terminal_text,
};
use crate::protocol::{ContentBlock, Tool, ToolStatus};
use crate::store::Cell;
use crate::text::{
    WrapOptions, format_duration, format_duration_precise, line_width, plural, spans_width,
    str_width, truncate, truncate_line, wrap_line, wrap_plain,
};
use crate::theme::effects::{LightOptions, state_token};
use crate::theme::{ColorMode, Token, ToolBand, glyphs};
use crate::ui::cells::bash::{
    gutter, join_hint, mark_gutters, ms_duration, overwrite_carriage_returns, sgr_lines_in,
    shell_body,
};
use crate::ui::cells::diff::{self, LinkSpan, StyledLine};
use crate::ui::cells::notice::tools_expand;
use crate::ui::cells::summary::short_path;
use crate::ui::cells::{CellLayout, CellRegion, expanded};
use crate::ui::component::Ctx;
use crate::ui::design;
use crate::ui::interact::{HoverStyle, Target};
use crate::ui::markdown;
use crate::ui::markdown::highlight::highlight;
use crate::ui::rich::RichBlock;
use crate::ui::rich::image::ImageBlock;

mod header;
mod preview;
mod rows;
#[allow(unused_imports)]
use header::*;
#[allow(unused_imports)]
use rows::*;

/// A body this short shows whole even when collapsed (failures only).
pub const SHOW_ALL_LINES: usize = 12;
/// Per-cell render/layout cap so one huge tool output (e.g. 1 MB) cannot stall a frame.
pub const MAX_BODY_LINES: usize = 2_000;
/// Byte budget paired with `MAX_BODY_LINES` for per-cell tool body layout (~16 full screens of output).
pub const MAX_BODY_BYTES: usize = 32 * 1024;
/// Header summary budget in characters, collapsed and expanded.
const SUMMARY_CHARS: usize = 120;
const SUMMARY_CHARS_EXPANDED: usize = 200;
/// A finished row names its duration from this long.
const SHOW_DURATION_MS: f64 = 1000.0;
/// Header sub-lines shown while collapsed, when more than one would be folded.
const COLLAPSED_SUB_LINES: usize = 3;
/// Preview lines of a failed result (`TOOL_PREVIEW_LINES`).
const TOOL_PREVIEW_LINES: usize = 5;
/// Waits shorter than this are not shown.
const WAIT_SHOW_MS: f64 = 250.0;
/// The summary budget of a result row.
const RESULT_SUMMARY_CHARS: usize = 400;
/// Characters of one generic argument shown expanded.
const EXPANDED_VALUE_CHARS: usize = 4096;
/// The plain text of a reason list leads with this (`reasonListBlock`).
const HOST_REASON_LIST_MARK: &str = "\u{21b3} ";

// ---------------------------------------------------------------------------------------------------------------
// State, light and time
// ---------------------------------------------------------------------------------------------------------------

fn outcome_text(tool: &Tool) -> Option<&str> {
    tool.data
        .display
        .as_ref()
        .and_then(|display| display.outcome.as_ref())
        .map(|outcome| outcome.text.as_str())
}

/// A finished tool whose display has nothing to show draws nothing: a renderer
/// that produced no content leaves no row. Nothing means no title, summary, meta, sub-lines, reason, outcome or blocks,
/// and no image in the result (Node keeps a row that shows an image).
fn draws_nothing(tool: &Tool) -> bool {
    let blank = |text: Option<&str>| text.is_none_or(|text| text.trim().is_empty());
    tool.status != ToolStatus::Running
        && !tool
            .data
            .content
            .iter()
            .flatten()
            .any(|block| matches!(block, ContentBlock::Image(_)))
        && tool.data.display.as_ref().is_some_and(|display| {
            blank(Some(&display.title))
                && blank(display.summary.as_deref())
                && blank(display.reason.as_deref())
                && blank(
                    display
                        .outcome
                        .as_ref()
                        .map(|outcome| outcome.text.as_str()),
                )
                && display.meta.iter().all(|meta| meta.trim().is_empty())
                && display.subjects.iter().all(|line| line.trim().is_empty())
                && display.blocks.is_empty()
                && display.preface.is_empty()
        })
}

/// The state light the card shows: the display's own state, else the phase (`waiting` before the run starts), a
/// failure drawn as stopped when it was interrupted (`toolHeader` with the `stopped` flag `resultBlock` sets).
pub fn state(tool: &Tool) -> UiState {
    let display = tool.data.display.as_ref();
    if let Some(state) = display.and_then(|display| display.state.clone()) {
        return state;
    }
    match tool.status {
        ToolStatus::Running if tool.data.started_at.is_none() => return UiState::Waiting,
        ToolStatus::Running => return UiState::Running,
        ToolStatus::Completed | ToolStatus::Other(_) => return UiState::Done,
        ToolStatus::Failed => {}
    }
    if tool.data.not_run == Some(true) {
        return UiState::Stopped;
    }
    let outcome = display.and_then(|display| display.outcome.as_ref());
    if outcome.is_some_and(Outcome::is_stopped) {
        return UiState::Stopped;
    }
    // With an outcome, only one toned as an error is a failure (`error: outcome.tone === "error"`); an interruption
    // is the host's `outcome.stopped` or `notRun`, never read from the words.
    UiState::Failed
}

/// Whether a session the client knows has no run (a store before its first snapshot has no session to judge).
fn run_is_over(ctx: &Ctx<'_>) -> bool {
    !ctx.store.session.session_id.is_empty()
        && !ctx.store.session.streaming
        && !ctx.store.session.lists_background_work()
}

/// The light as drawn: a call still `running` or `waiting` while the session has no run is a call whose end the host
/// never reported (a lost frame, a run cut short); it shows as stopped, not as a spinner that never ends.
pub(crate) fn shown_state(tool: &Tool, ctx: &Ctx<'_>) -> UiState {
    match state(tool) {
        UiState::Running | UiState::Waiting
            if tool.status == ToolStatus::Running && run_is_over(ctx) =>
        {
            UiState::Stopped
        }
        other => other,
    }
}

/// Whether lights may move: while motion is allowed and the theme has colour (a still light holds under reduced
/// motion). An unfocused terminal only slows them.
fn moves(ctx: &Ctx<'_>) -> bool {
    crate::ui::accessibility::motion_allowed(ctx) && ctx.theme.mode != ColorMode::NoColor
}

/// What the theme's light helpers need: the frame time, when a finished call's light came on (its start plus its
/// duration, so a `done` light settles from bright to green and a `failed` one from bright red once, in the 450 ms
/// after the call ended), and whether the light may move (`moves`).
fn light_options(tool: &Tool, state: &UiState, ctx: &Ctx<'_>) -> LightOptions {
    let ended = match (
        matches!(state, UiState::Done | UiState::Failed),
        tool.data.started_at,
        tool.data.duration_ms,
    ) {
        (true, Some(started), Some(duration)) => Some(started + duration),
        _ => None,
    };
    LightOptions {
        now_ms: ctx.wall_ms.max(0.0),
        since_ms: ended,
        reduced_motion: !moves(ctx),
    }
}

/// The light's glyph and style (`stateLight`, `theme::effects::light_style`): a running light steps up a green ramp,
/// one step per 200 ms, mixed in OKLCH from the theme's `success` toward a bright green; its first step is the plain
/// `success`. A call that just finished settles from bright back to it. The glyph follows the active mark set (ASCII in
/// an ASCII locale).
fn light_span(tool: &Tool, state: &UiState, ctx: &Ctx<'_>) -> Span<'static> {
    design::state_light_for(
        ctx.theme,
        state,
        light_options(tool, state, ctx),
        ctx.focused,
    )
}

fn finished(tool: &Tool) -> bool {
    tool.status != ToolStatus::Running
}

fn waiting(tool: &Tool) -> bool {
    tool.status == ToolStatus::Running && tool.data.started_at.is_none()
}

/// Elapsed time of a running call, from the host's `startedAt`.
fn elapsed_ms(tool: &Tool, ctx: &Ctx<'_>) -> Option<f64> {
    // A call whose run is over has no clock that still counts.
    if tool.status == ToolStatus::Running && run_is_over(ctx) {
        return None;
    }
    Some(ctx.wall_ms - tool.data.started_at?)
}

/// `timingOf`: `checks 1.2s · queued 3s` from the result's details, each from 250 ms.
fn waits(tool: &Tool) -> Option<String> {
    let details = tool.data.details.as_ref()?;
    let part = |key: &str, label: &str| {
        let ms = details.get(key)?.as_f64()?;
        (ms >= WAIT_SHOW_MS)
            .then(|| format!("{label} {}", format_duration_precise(ms_duration(ms))))
    };
    let parts: Vec<String> = [part("checkMs", "checks"), part("queuedMs", "queued")]
        .into_iter()
        .flatten()
        .collect();
    (!parts.is_empty()).then(|| parts.join(glyphs::set().sep))
}

/// The header's time parts: the live clock, `waiting`, or the finished duration from one second, then the waits.
fn time_parts(tool: &Tool, ctx: &Ctx<'_>) -> Vec<String> {
    let mut parts = Vec::new();
    if waiting(tool) {
        parts.push("waiting".to_string());
    } else {
        let duration = if finished(tool) {
            tool.data.duration_ms
        } else {
            elapsed_ms(tool, ctx)
        };
        if let Some(ms) = duration
            && (!finished(tool) || ms >= SHOW_DURATION_MS)
        {
            let coarse_live = !finished(tool)
                && !(ctx.focused
                    && crate::ui::accessibility::motion_allowed(ctx)
                    && ctx.theme.mode != ColorMode::NoColor);
            parts.push(if coarse_live {
                format_duration(ms_duration(ms))
            } else {
                format_duration_precise(ms_duration(ms))
            });
        }
    }
    if finished(tool) {
        parts.extend(waits(tool));
    }
    parts
}

// ---------------------------------------------------------------------------------------------------------------
// The result block
// ---------------------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Preview {
    Head,
    Tail,
}

enum Body<'a> {
    None,
    /// Raw output: sanitized and coloured here.
    Raw {
        text: &'a str,
        shell: bool,
        language: Option<&'static str>,
    },
    /// Pre-styled lines (diffs, lists, fields).
    Lines(Vec<StyledLine>),
    /// A closed summary only needs to know whether expansion has anything to show.
    Hidden,
    /// Without a summary the fold hint reports the exact number of lines.
    Count(usize),
}

struct ResultSpec<'a> {
    summary: String,
    /// The summary already styled (`+4 -1` in the diff colours), drawn unless the row failed or stopped.
    styled_summary: Option<Vec<Span<'static>>>,
    summary_token: Option<Token>,
    /// Lines of the whole body when `body` holds less of it (`totalLines`), for `+K lines`.
    total_lines: Option<usize>,
    failed: bool,
    stopped: Option<bool>,
    body: Body<'a>,
    max: Option<usize>,
    preview: Preview,
    spill: Option<(String, String)>,
    open: bool,
}

struct Row {
    /// The first visual row's prefix (the gutter or the hang); `None` for a row that does not wrap and has no lead.
    lead: Option<Span<'static>>,
    line: Line<'static>,
    wrap: bool,
    link: Option<LinkSpan>,
}

impl Row {
    fn gutter(ctx: &Ctx<'_>) -> Span<'static> {
        Span::styled(gutter(), ctx.theme.style(Token::Dim))
    }

    fn lead(rows: &[Self], ctx: &Ctx<'_>) -> Span<'static> {
        if rows.is_empty() {
            Self::gutter(ctx)
        } else {
            Span::raw(design::space::hang())
        }
    }
}

fn is_blank(line: &StyledLine) -> bool {
    line.line
        .spans
        .iter()
        .all(|span| span.content.trim().is_empty())
}

fn has_failure_word(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    let starts = ["error", "failed"].iter().any(|word| {
        lower.starts_with(word) && crate::protocol::display::word_boundary_after(&lower, word.len())
    });
    starts
        || lower.match_indices("failed").any(|(at, word)| {
            crate::protocol::display::word_boundary_after(&lower, at)
                && crate::protocol::display::word_boundary_after(&lower, at + word.len())
        })
}

fn strip_error_prefix(text: &str) -> &str {
    if text.len() >= 6 && text.is_char_boundary(6) && text[..6].eq_ignore_ascii_case("error:") {
        text[6..].trim_start()
    } else {
        text
    }
}

/// Clips `text` to the per-cell frame budget (`MAX_BODY_LINES` / `MAX_BODY_BYTES`), keeping either the head or tail.
/// Returns `(kept, Some((omitted_lines, omitted_bytes)))` only when `text` exceeds the budget; normal cells return
/// `(text, None)` unchanged.
fn clip_body_text(text: &str, preview: Preview) -> (&str, Option<(usize, usize)>) {
    if text.len() <= MAX_BODY_BYTES {
        let mut lines = 1usize;
        for (idx, byte) in text.as_bytes().iter().enumerate() {
            if *byte == b'\n' {
                lines += 1;
                if lines > MAX_BODY_LINES {
                    return clip_body_text_exceeded(text, preview, Some(idx));
                }
            }
        }
        return (text, None);
    }
    clip_body_text_exceeded(text, preview, None)
}

fn clip_body_text_exceeded(
    text: &str,
    preview: Preview,
    first_over_head: Option<usize>,
) -> (&str, Option<(usize, usize)>) {
    match preview {
        Preview::Head => {
            let cut = if let Some(idx) = first_over_head {
                idx
            } else {
                let mut end = 0usize;
                for (lines, chunk) in text.split_inclusive('\n').enumerate() {
                    if lines >= MAX_BODY_LINES || (end + chunk.len() > MAX_BODY_BYTES && end > 0) {
                        break;
                    }
                    if end == 0 && chunk.len() > MAX_BODY_BYTES {
                        let mut limit = MAX_BODY_BYTES;
                        while limit > 0 && !text.is_char_boundary(limit) {
                            limit -= 1;
                        }
                        end = limit;
                        break;
                    }
                    end += chunk.len();
                }
                end
            };
            let kept = text[..cut].trim_end_matches('\n');
            let rest = &text[cut..];
            let omitted_bytes = text.len().saturating_sub(kept.len());
            let mut omitted_lines = rest.matches('\n').count();
            if !rest.trim().is_empty() && !rest.ends_with('\n') {
                omitted_lines += 1;
            }
            (kept, Some((omitted_lines, omitted_bytes)))
        }
        Preview::Tail => {
            let bytes = text.as_bytes();
            let mut start = bytes.len();
            let mut lines = 0usize;
            let mut pos = bytes.len();
            if pos > 0 && bytes[pos - 1] == b'\n' {
                pos -= 1;
            }
            while pos > 0 {
                let line_start = bytes[..pos]
                    .iter()
                    .rposition(|&b| b == b'\n')
                    .map_or(0, |idx| idx + 1);
                let span = bytes.len() - line_start;
                if lines >= MAX_BODY_LINES || (span > MAX_BODY_BYTES && lines > 0) {
                    break;
                }
                if lines == 0 && span > MAX_BODY_BYTES {
                    let mut limit = bytes.len() - MAX_BODY_BYTES;
                    while limit < bytes.len() && !text.is_char_boundary(limit) {
                        limit += 1;
                    }
                    start = limit;
                    break;
                }
                start = line_start;
                lines += 1;
                if line_start == 0 {
                    break;
                }
                pos = line_start - 1;
            }
            let kept = &text[start..];
            let skipped = &text[..start];
            let omitted_bytes = skipped.len();
            let omitted_lines = skipped.matches('\n').count();
            (kept, Some((omitted_lines, omitted_bytes)))
        }
    }
}

fn budget_notice_text(omitted_lines: usize, omitted_bytes: usize, preview: Preview) -> String {
    let kib = omitted_bytes.div_ceil(1024).max(1);
    match (preview, omitted_lines > 0) {
        (Preview::Tail, true) => {
            format!(
                "{ell} +{omitted_lines} earlier {} ({kib} KiB) omitted for frame budget",
                if omitted_lines == 1 { "line" } else { "lines" },
                ell = crate::theme::glyphs::set().ellipsis
            )
        }
        (Preview::Tail, false) => {
            format!(
                "{ell} +{kib} KiB earlier output omitted for frame budget",
                ell = crate::theme::glyphs::set().ellipsis
            )
        }
        (Preview::Head, true) => {
            format!(
                "{ell} +{omitted_lines} later {} ({kib} KiB) omitted for frame budget",
                if omitted_lines == 1 { "line" } else { "lines" },
                ell = crate::theme::glyphs::set().ellipsis
            )
        }
        (Preview::Head, false) => format!(
            "{ell} +{kib} KiB later output omitted for frame budget",
            ell = crate::theme::glyphs::set().ellipsis
        ),
    }
}

/// `resultBlock`: the `⎿` summary row, then the body under the collapse rules.
/// Whether a call's outcome is its whole result and moves up beside the time: collapsed, completed, not failed, no
/// body to expand (the hint needs its own row), no spill and plain text (a styled summary such as a diff count keeps its row).
fn folds_into_header(tool: &Tool, spec: &ResultSpec<'_>) -> bool {
    !spec.open
        && !spec.failed
        && spec.stopped != Some(true)
        && tool.status == ToolStatus::Completed
        && !spec.summary.is_empty()
        && !spec.summary.contains(['\n', '\r'])
        && spec.styled_summary.is_none()
        && spec.spill.is_none()
        && spec.max == Some(0)
        && matches!(spec.body, Body::None)
}

/// The colours of a result: its body's, and its summary's. A failed call paints both in the failed state colour, a
/// stopped one in the stopped state colour (muted, never the error red).
struct ResultTone {
    error: bool,
    stopped: bool,
    body: Token,
    summary: Token,
}

impl ResultTone {
    fn of(spec: &ResultSpec<'_>) -> Self {
        let stopped = spec.stopped.unwrap_or(false);
        let error = spec.failed && !stopped;
        let body = if stopped {
            state_token(&UiState::Stopped)
        } else if error {
            state_token(&UiState::Failed)
        } else {
            Token::ToolOutput
        };
        let summary = if stopped || error {
            body
        } else {
            spec.summary_token.unwrap_or(body)
        };
        Self {
            error,
            stopped,
            body,
            summary,
        }
    }

    /// Neither failed nor stopped: the body may keep its own highlighting and styled summary.
    const fn plain(&self) -> bool {
        !self.error && !self.stopped
    }
}

/// The `⎿` summary row: a failure reads `Error: …`, a stopped call drops that prefix; both wrap.
fn summary_row(
    summary: &str,
    styled: Option<Vec<Span<'static>>>,
    tone: &ResultTone,
    ctx: &Ctx<'_>,
) -> Option<Row> {
    if summary.is_empty() {
        return None;
    }
    let text = if tone.error && !has_failure_word(summary) {
        format!("Error: {summary}")
    } else if tone.stopped {
        strip_error_prefix(summary).to_string()
    } else {
        summary.to_string()
    };
    let line = match styled {
        Some(spans) if tone.plain() => Line::from(spans),
        _ => Line::from(Span::styled(text, ctx.theme.style(tone.summary))),
    };
    Some(Row {
        lead: Some(Row::gutter(ctx)),
        line,
        wrap: !tone.plain(),
        link: None,
    })
}

/// A result body as styled lines, with what the budget left out.
struct ResultBody {
    lines: Vec<StyledLine>,
    /// Lines the host counted but did not send (`Body::Count`).
    counted: usize,
    /// The body exists but stays folded (`Body::Hidden`).
    hidden: bool,
    /// Lines and bytes cut by the open-body budget.
    omitted: Option<(usize, usize)>,
}

/// The body as styled rows, coloured only where shown by the caller's use.
fn result_body(
    body: Body<'_>,
    open: bool,
    preview: Preview,
    tone: &ResultTone,
    ctx: &Ctx<'_>,
) -> ResultBody {
    let theme = ctx.theme;
    let color = tone.body;
    let mut counted = 0usize;
    let hidden = matches!(body, Body::Hidden);
    let mut budget_omitted: Option<(usize, usize)> = None;
    let lines: Vec<StyledLine> = match body {
        Body::None | Body::Hidden => Vec::new(),
        Body::Count(lines) => {
            counted = lines;
            Vec::new()
        }
        Body::Lines(mut lines) => {
            if open && lines.len() > MAX_BODY_LINES {
                let omitted_lines = lines.len() - MAX_BODY_LINES;
                let line_bytes = |l: &StyledLine| {
                    l.line.spans.iter().map(|s| s.content.len()).sum::<usize>() + 1
                };
                let omitted_bytes: usize = match preview {
                    Preview::Tail => {
                        let bytes = lines[..omitted_lines].iter().map(line_bytes).sum();
                        lines.drain(..omitted_lines);
                        bytes
                    }
                    Preview::Head => {
                        let bytes = lines[MAX_BODY_LINES..].iter().map(line_bytes).sum();
                        lines.truncate(MAX_BODY_LINES);
                        bytes
                    }
                };
                budget_omitted = Some((omitted_lines, omitted_bytes));
            }
            lines
        }
        Body::Raw {
            text,
            shell,
            language,
        } => {
            let (clipped, omitted) = clip_body_text(text, preview);
            budget_omitted = omitted;
            let shown = if shell {
                overwrite_carriage_returns(clipped)
            } else {
                std::borrow::Cow::Borrowed(clipped)
            };
            if shell && let Some(lines) = sgr_lines_in(&shown, theme.style(color), theme.mode) {
                lines.into_iter().map(StyledLine::plain).collect()
            } else if shell {
                shell_body(&body_lines(&shown), color, ctx)
            } else {
                let raw = body_lines(clipped);
                let painted = tone
                    .plain()
                    .then_some(language)
                    .flatten()
                    .map(|language| highlight(&raw.join("\n"), language, ctx))
                    .filter(|lines| lines.len() == raw.len());
                match painted {
                    Some(lines) => lines.into_iter().map(StyledLine::plain).collect(),
                    None => raw
                        .into_iter()
                        .map(|line| {
                            StyledLine::plain(Line::from(Span::styled(line, theme.style(color))))
                        })
                        .collect(),
                }
            }
        }
    };
    ResultBody {
        lines,
        counted,
        hidden,
        omitted: budget_omitted,
    }
}

fn result_rows(spec: ResultSpec<'_>, ctx: &Ctx<'_>) -> Vec<Row> {
    let tone = ResultTone::of(&spec);
    let summary_empty = spec.summary.is_empty();
    let mut rows: Vec<Row> = summary_row(&spec.summary, spec.styled_summary, &tone, ctx)
        .into_iter()
        .collect();
    let body = result_body(spec.body, spec.open, spec.preview, &tone, ctx);
    if spec.open {
        open_rows(&mut rows, body, spec.preview, spec.spill, ctx);
        return rows;
    }
    let folded = CollapsedSpec {
        summary_empty,
        total_lines: spec.total_lines,
        failed: spec.failed,
        max: spec.max,
        preview: spec.preview,
        spills: spec.spill.is_some(),
    };
    collapsed_rows(&mut rows, body, &folded, ctx);
    rows
}

/// An expanded result: the budget notice (above a tail, below a head), every body line, then the spill path.
fn open_rows(
    rows: &mut Vec<Row>,
    body: ResultBody,
    preview: Preview,
    spill: Option<(String, String)>,
    ctx: &Ctx<'_>,
) {
    let theme = ctx.theme;
    let notice = body.omitted.map(|(omitted_lines, omitted_bytes)| {
        budget_notice_text(omitted_lines, omitted_bytes, preview)
    });
    let notice_row = |rows: &[Row], text: String| Row {
        lead: Some(Row::lead(rows, ctx)),
        line: Line::from(Span::styled(text, theme.style(Token::Dim))),
        wrap: false,
        link: None,
    };
    if preview == Preview::Tail
        && let Some(text) = notice.clone()
    {
        let row = notice_row(rows, text);
        rows.push(row);
    }
    for line in body.lines {
        let lead = Row::lead(rows, ctx);
        rows.push(Row {
            lead: Some(lead),
            line: line.line,
            wrap: true,
            link: line.link,
        });
    }
    if preview == Preview::Head
        && let Some(text) = notice
    {
        let row = notice_row(rows, text);
        rows.push(row);
    }
    if let Some((label, path)) = spill {
        let meta = &ctx.store.session.meta;
        let label = sanitize_terminal_text(&label).replace(['\n', '\t'], " ");
        let shown = clip(&short_path(&path, &meta.cwd, meta.home.as_deref()), 300);
        rows.push(Row {
            lead: Some(Span::raw(design::space::hang())),
            line: Line::from(Span::styled(
                format!("{label}: {shown}"),
                theme.style(Token::Dim),
            )),
            wrap: true,
            link: Some(LinkSpan {
                copy: false,
                path,
                line: None,
                col: u16::try_from(str_width(&label) + 2).unwrap_or(0),
                width: u16::try_from(str_width(&shown)).unwrap_or(0),
            }),
        });
    }
}

/// What a collapsed result needs of its spec once the summary and body are taken.
struct CollapsedSpec {
    summary_empty: bool,
    total_lines: Option<usize>,
    failed: bool,
    max: Option<usize>,
    preview: Preview,
    spills: bool,
}

/// A collapsed result: a few non-blank preview lines and the `… +N lines` expand hint (blank lines waste preview
/// rows; they still count as hidden and show when expanded).
fn collapsed_rows(rows: &mut Vec<Row>, body: ResultBody, spec: &CollapsedSpec, ctx: &Ctx<'_>) {
    let theme = ctx.theme;
    let hidden_body = body.hidden;
    let omitted_collapsed = body.omitted.map_or(0, |(lines, _)| lines);
    let drawn = body.lines.len() + omitted_collapsed;
    let total = drawn.max(body.counted).max(spec.total_lines.unwrap_or(0));
    let filled: Vec<StyledLine> = body
        .lines
        .into_iter()
        .filter(|line| !is_blank(line))
        .collect();
    let closed = usize::from(spec.summary_empty && filled.len() <= 1);
    let max = spec.max.unwrap_or(if spec.failed {
        TOOL_PREVIEW_LINES
    } else {
        closed
    });
    let short = max > 0 && filled.len() <= SHOW_ALL_LINES && total <= drawn;
    let limit = if short { filled.len() } else { max };
    let shown: Vec<StyledLine> = match spec.preview {
        Preview::Tail => {
            let from = filled.len().saturating_sub(limit);
            filled[from..].to_vec()
        }
        Preview::Head => filled[..limit.min(filled.len())].to_vec(),
    };
    let hidden = if short {
        0
    } else {
        total.saturating_sub(shown.len())
    };
    let folded = hidden_body || hidden > 0;
    let hint = tools_expand(ctx, "expand");
    let appends_hint = if max == 0 {
        folded || spec.spills
    } else {
        !folded && spec.spills
    };
    if !spec.summary_empty
        && appends_hint
        && !hint.is_empty()
        && let Some(first) = rows.first_mut()
    {
        first
            .line
            .spans
            .push(Span::styled(format!(" {hint}"), theme.style(Token::Dim)));
    }
    if max == 0 && !spec.summary_empty {
        return;
    }
    let hidden_text = hidden_label(spec.preview, hidden);
    let show_fold_row = !hidden_text.is_empty() || !hint.is_empty();
    let hint_row = |rows: &[Row]| Row {
        lead: Some(Row::lead(rows, ctx)),
        line: Line::from(Span::styled(
            join_hint(&format!("{}{hidden_text}", glyphs::set().ellipsis), &hint),
            theme.style(Token::Dim),
        )),
        wrap: false,
        link: None,
    };
    if folded && show_fold_row && spec.preview == Preview::Tail {
        let row = hint_row(rows);
        rows.push(row);
    }
    for line in shown {
        let lead = Row::lead(rows, ctx);
        rows.push(Row {
            lead: Some(lead),
            line: line.line,
            wrap: false,
            link: line.link,
        });
    }
    if folded && spec.preview == Preview::Head {
        let row = hint_row(rows);
        rows.push(row);
    }
}

/// The fold row's count (with its leading space): empty when nothing is hidden, so `+0 lines` is never drawn.
fn hidden_label(preview: Preview, hidden: usize) -> String {
    match (preview, hidden) {
        (_, 0) => String::new(),
        (Preview::Tail, _) => format!(
            " +{hidden} earlier {}",
            if hidden == 1 { "line" } else { "lines" }
        ),
        (Preview::Head, _) => format!(" +{}", plural(hidden, "line")),
    }
}

/// A path link of a drawn row: the row, the link and the width of the row's lead.
type RowLink = (usize, LinkSpan, u16);

/// Draws rows at `width`: a row that does not wrap is cut with `…`; a wrapping row hangs under its lead. Returns the
/// lines and per-row path link segments (splitting a link across wrapped rows when it wraps).
fn draw_rows(rows: Vec<Row>, width: usize) -> (Vec<Line<'static>>, Vec<RowLink>) {
    let (lines, links, _, _) = draw_rows_with_meta(rows, width);
    (lines, links)
}

fn draw_rows_with_meta(
    rows: Vec<Row>,
    width: usize,
) -> (
    Vec<Line<'static>>,
    Vec<RowLink>,
    Vec<u16>,
    Vec<crate::text::RowBreak>,
) {
    let mut lines = Vec::new();
    let mut links = Vec::new();
    let mut leads = Vec::new();
    let mut breaks = Vec::new();
    let width_u16 = u16::try_from(width).unwrap_or(u16::MAX);
    for row in rows {
        let first = lines.len();
        let lead_width = row.lead.as_ref().map_or(0, |span| str_width(&span.content));
        if row.wrap {
            let options = WrapOptions::with(
                vec![
                    row.lead
                        .clone()
                        .unwrap_or_else(|| Span::raw(design::space::hang())),
                ],
                vec![Span::raw(design::space::hang())],
            );
            let wrapped_rows =
                crate::text::wrap::wrap_line_with_breaks(&row.line, width_u16, &options);
            let mut row_metas = Vec::new();
            for (idx, (wrapped, row_break)) in wrapped_rows.into_iter().enumerate() {
                // The wrapper can exceed a very narrow viewport by a single wide grapheme or indent.
                // Otherwise keep its owned spans and only compute link coordinates for linked rows.
                let measured = line_width(&wrapped);
                let fitted = if measured > width {
                    truncate_line(&wrapped, width)
                } else {
                    wrapped
                };
                let row_lead = if idx == 0 {
                    if row.lead.is_some() {
                        lead_width
                    } else {
                        design::space::gutter_width()
                    }
                } else {
                    design::space::gutter_width()
                };
                if row.link.is_some() {
                    let total = if measured > width {
                        line_width(&fitted)
                    } else {
                        measured
                    };
                    row_metas.push((lines.len(), row_lead, total.saturating_sub(row_lead)));
                }
                lines.push(fitted);
                leads.push(u16::try_from(row_lead).unwrap_or(0));
                breaks.push(row_break);
            }
            if let Some(link) = row.link {
                if link.copy && link.width == 0 {
                    for (r_idx, row_lead, _) in row_metas {
                        links.push((r_idx, link.clone(), u16::try_from(row_lead).unwrap_or(0)));
                    }
                } else {
                    let mut rem_start = usize::from(link.col);
                    let mut rem_len = usize::from(link.width);
                    for (r_idx, row_lead, content_w) in row_metas {
                        if rem_len == 0 {
                            break;
                        }
                        if rem_start >= content_w {
                            rem_start -= content_w;
                            continue;
                        }
                        let take = rem_len.min(content_w - rem_start);
                        if take > 0 {
                            links.push((
                                r_idx,
                                LinkSpan {
                                    copy: link.copy,
                                    path: link.path.clone(),
                                    line: link.line,
                                    col: u16::try_from(rem_start).unwrap_or(u16::MAX),
                                    width: u16::try_from(take).unwrap_or(u16::MAX),
                                },
                                u16::try_from(row_lead).unwrap_or(0),
                            ));
                        }
                        rem_len -= take;
                        rem_start = 0;
                    }
                }
            }
        } else {
            let mut spans: Vec<Span<'static>> = row.lead.iter().cloned().collect();
            spans.extend(row.line.spans);
            lines.push(truncate_line(&Line::from(spans), width));
            leads.push(u16::try_from(lead_width).unwrap_or(0));
            breaks.push(crate::text::RowBreak::Hard);
            if let Some(link) = row.link {
                links.push((first, link, u16::try_from(lead_width).unwrap_or(0)));
            }
        }
    }
    (lines, links, leads, breaks)
}

// ---------------------------------------------------------------------------------------------------------------
// Blocks of a ToolDisplay
// ---------------------------------------------------------------------------------------------------------------

fn resolved_text<'a>(
    text: &'a str,
    full: Option<&crate::protocol::Asset>,
    ctx: &Ctx<'a>,
) -> &'a str {
    full.and_then(|asset| ctx.store.transcript.assets.get(&asset.id))
        .filter(|payload| payload.encoding == "utf8")
        .map_or(text, |payload| &payload.data)
}

/// Whether `tool` is currently waiting on an `asset.read` payload for its expanded or shown output result.
pub fn is_loading_output(cell: &Cell, tool: &Tool, ctx: &Ctx<'_>) -> bool {
    if tool.status == ToolStatus::Running {
        return false;
    }
    let shows_body =
        expanded(cell, ctx) || tool.status == ToolStatus::Failed || tool.tool_name == "render";
    if !shows_body {
        return false;
    }
    if tool
        .data
        .full
        .as_ref()
        .is_some_and(|asset| crate::store::history::is_loading_asset(ctx.store, &asset.id))
    {
        return true;
    }
    crate::store::history::tool_block_assets(tool)
        .into_iter()
        .any(|asset| crate::store::history::is_loading_asset(ctx.store, &asset.id))
}

fn plain_lines(text: &str, token: Token, ctx: &Ctx<'_>) -> Vec<StyledLine> {
    let (clipped, omitted) = clip_body_text(text, Preview::Head);
    let mut lines: Vec<StyledLine> = sanitize_terminal_text(clipped)
        .split('\n')
        .map(|line| {
            StyledLine::plain(Line::from(Span::styled(
                crate::text::expand_tabs(line, crate::text::TAB_STOP).into_owned(),
                ctx.theme.style(token),
            )))
        })
        .collect();
    if let Some((omitted_lines, omitted_bytes)) = omitted {
        lines.push(StyledLine::plain(Line::from(Span::styled(
            budget_notice_text(omitted_lines, omitted_bytes, Preview::Head),
            ctx.theme.style(Token::Dim),
        ))));
    }
    lines
}

fn list_item_lines(item: &ListItem, ctx: &Ctx<'_>, open: bool) -> Vec<StyledLine> {
    let theme = ctx.theme;
    let mut spans = Vec::new();
    if let Some(state) = &item.state {
        spans.push(design::item_mark(theme, state));
    }
    let is_failed = item.state == Some(UiState::Failed);
    let text_cap = if open || is_failed {
        EXPANDED_VALUE_CHARS
    } else {
        RESULT_SUMMARY_CHARS
    };
    spans.push(Span::styled(
        clip(&item.text, text_cap),
        theme.style(design::tone_token(item.tone.as_ref(), Token::ToolOutput)),
    ));
    let mut lines = vec![StyledLine::plain(Line::from(spans))];
    if let Some(detail) = &item.detail {
        let detail_token = if is_failed {
            Token::ToolOutput
        } else {
            Token::Muted
        };
        for line in plain_lines(&clip(detail, EXPANDED_VALUE_CHARS), detail_token, ctx) {
            let mut spans = vec![Span::raw("  ")];
            spans.extend(line.line.spans);
            lines.push(StyledLine::plain(Line::from(spans)));
        }
    }
    lines
}

/// `blockLines`: one block as styled body lines; a block this version does not know shows its text.
fn block_body(block: &DisplayBlock, ctx: &Ctx<'_>, markdown_width: u16) -> Vec<StyledLine> {
    let theme = ctx.theme;
    match block {
        DisplayBlock::Diff(block) => diff::block_lines(block, ctx),
        DisplayBlock::List(list) => list
            .items
            .iter()
            .flat_map(|item| list_item_lines(item, ctx, true))
            .collect(),
        DisplayBlock::Fields(fields) => {
            let entries = &fields.entries;
            let align_right = entries.len() > 1
                && entries
                    .iter()
                    .all(|entry| crate::text::is_numeric_cell(&entry.value));
            let label_width = if align_right {
                entries
                    .iter()
                    .map(|entry| str_width(&clip(&entry.label, 60)) + 1)
                    .max()
                    .unwrap_or(0)
            } else {
                0
            };
            let value_width = if align_right {
                entries
                    .iter()
                    .map(|entry| str_width(&clip(&entry.value, 300)))
                    .max()
                    .unwrap_or(0)
            } else {
                0
            };
            entries
                .iter()
                .map(|entry| {
                    let label = format!("{}:", clip(&entry.label, 60));
                    let value = clip(&entry.value, 300);
                    let gap = if align_right {
                        let label_pad = label_width.saturating_sub(str_width(&label));
                        let val_pad = value_width.saturating_sub(str_width(&value));
                        " ".repeat(label_pad + 2 + val_pad)
                    } else {
                        " ".to_string()
                    };
                    StyledLine::plain(Line::from(vec![
                        Span::styled(label, theme.style(Token::Muted)),
                        Span::raw(gap),
                        Span::styled(value, theme.style(Token::ToolOutput)),
                    ]))
                })
                .collect()
        }
        DisplayBlock::Text(text) => plain_lines(
            resolved_text(&text.text, text.full.as_ref(), ctx),
            design::tone_token(text.tone.as_ref(), Token::ToolOutput),
            ctx,
        ),
        DisplayBlock::Markdown(block) => {
            let full = resolved_text(&block.text, block.full.as_ref(), ctx);
            let (clipped, omitted) = clip_body_text(full, Preview::Head);
            let source = sanitize_terminal_text(clipped);
            let rendered = markdown::render(
                source.trim(),
                ctx,
                markdown_width.max(1),
                Style::default(),
                0,
            );
            let mut lines: Vec<StyledLine> =
                rendered.lines.into_iter().map(StyledLine::plain).collect();
            // A code fence's `[copy]` button stays a click target; its header row is no text to copy (including on
            // narrow widths where `[copy]` does not fit and only `rendered.opaque_rows` marks the fence header).
            for region in rendered.regions {
                if let (Target::CopyCode(code), Some(line)) =
                    (region.target, lines.get_mut(region.row))
                {
                    line.link = Some(LinkSpan {
                        copy: true,
                        path: code.to_string(),
                        line: None,
                        col: region.col,
                        width: region.width,
                    });
                }
            }
            for row in rendered.opaque_rows {
                if let Some(line) = lines.get_mut(row)
                    && line.link.is_none()
                {
                    line.link = Some(LinkSpan {
                        copy: true,
                        path: String::new(),
                        line: None,
                        col: 0,
                        width: 0,
                    });
                }
            }
            if let Some((omitted_lines, omitted_bytes)) = omitted {
                lines.push(StyledLine::plain(Line::from(Span::styled(
                    budget_notice_text(omitted_lines, omitted_bytes, Preview::Head),
                    theme.style(Token::Dim),
                ))));
            }
            lines
        }
        DisplayBlock::Path(_)
        | DisplayBlock::Table(_)
        | DisplayBlock::Tree(_)
        | DisplayBlock::Gauge(_)
        | DisplayBlock::Sparkline(_)
        | DisplayBlock::BarChart(_)
        | DisplayBlock::Chart(_)
        | DisplayBlock::Canvas(_) => Vec::new(),
        DisplayBlock::Output(output) => plain_lines(
            resolved_text(&output.text, output.full.as_ref(), ctx),
            Token::ToolOutput,
            ctx,
        ),
        DisplayBlock::Unknown { .. } => plain_lines(block.text(), Token::ToolOutput, ctx),
    }
}

/// Closed summaries show an expansion hint without walking every line of every block.
fn has_block_body(block: &DisplayBlock) -> bool {
    match block {
        DisplayBlock::Diff(diff) => !diff.files.is_empty(),
        DisplayBlock::List(list) => !list.items.is_empty(),
        DisplayBlock::Fields(fields) => !fields.entries.is_empty(),
        DisplayBlock::Path(_) => false,
        DisplayBlock::Markdown(_)
        | DisplayBlock::Text(_)
        | DisplayBlock::Output(_)
        | DisplayBlock::Unknown { .. } => !block.text().trim_start().is_empty(),
        _ => true,
    }
}

/// The collapsed form of file changes (`renderFileResult`): one change closes to its `+A -R` (unless the display has
/// its own outcome); several list a row per file and per failed change, then `… +N diff lines`. The diffs are drawn
/// only when expanded. `false` when the blocks are not file changes.
fn collapsed_changes(shown: &[&DisplayBlock], spec: &mut ResultSpec<'_>, ctx: &Ctx<'_>) -> bool {
    let mut diffs: Vec<&DiffBlock> = Vec::new();
    let mut failures: Vec<&ListItem> = Vec::new();
    for block in shown {
        match block {
            DisplayBlock::Diff(block) => diffs.push(block),
            DisplayBlock::List(list) => failures.extend(&list.items),
            _ => return false,
        }
    }
    let files: Vec<_> = diffs.iter().flat_map(|block| &block.files).collect();
    if files.is_empty() {
        return false;
    }
    let diff_lines: usize = files
        .iter()
        .filter(|file| !file.patch.is_empty())
        .map(|file| sanitize_terminal_text(&file.patch).split('\n').count())
        .sum();
    spec.failed = false;
    spec.stopped = None;
    if let ([file], true) = (files.as_slice(), failures.is_empty()) {
        if spec.summary.is_empty() {
            let counts: Vec<Span<'static>> = diff::diff_counts(file.additions, file.removals, ctx)
                .into_iter()
                .skip(1)
                .collect();
            spec.summary = counts.iter().map(|span| span.content.as_ref()).collect();
            spec.styled_summary = Some(counts);
        }
        spec.body = Body::None;
        spec.total_lines = Some(diff_lines);
        spec.max = Some(0);
        return true;
    }
    let mut rows: Vec<StyledLine> = files
        .iter()
        .map(|file| diff::file_head(file, ctx))
        .collect();
    rows.extend(
        failures
            .iter()
            .flat_map(|item| list_item_lines(item, ctx, false)),
    );
    if diff_lines > 0 {
        let more = format!(
            "{ell} +{}",
            plural(diff_lines, "diff line"),
            ell = crate::theme::glyphs::set().ellipsis
        );
        rows.push(StyledLine::plain(Line::from(Span::styled(
            join_hint(&more, &tools_expand(ctx, "expand")),
            ctx.theme.style(Token::Dim),
        ))));
    }
    spec.max = Some(rows.len());
    spec.body = Body::Lines(rows);
    true
}

/// Separate header reasons, shell notices and hidden thoughts before laying out any result.
fn display_blocks<'a>(
    display: &'a ToolDisplay,
    ctx: &Ctx<'_>,
    open: bool,
) -> (Vec<&'a DisplayBlock>, Vec<String>) {
    let mut shown = display.shown_blocks(open);
    // The reason list is drawn under the header, not as a block.
    let reasons = reason_list(display);
    shown.retain(|block| !matches!((block, reasons), (DisplayBlock::List(list), Some(own)) if std::ptr::eq(list, own)));
    // A shell call's notices (its muted text blocks) stay visible under the result even collapsed, as Node's bash
    // renderer keeps them (`bashNotices`); the output alone is the result body.
    let mut notes = Vec::new();
    if display.kind == Some(ToolKind::Execute) {
        shown.retain(|block| match block {
            DisplayBlock::Text(text) if text.tone == Some(Tone::Muted) => {
                notes.push(text.text.clone());
                false
            }
            _ => true,
        });
    }
    if display.kind == Some(ToolKind::Agent)
        && ctx.store.transcript.thinking_hidden
            != ctx.store.session.meta.settings.hide_thinking_block
    {
        // The agent host marks its current thought separately from its recent steps.
        shown.retain(|block| {
            !matches!(block, DisplayBlock::Text(text)
                if text.tone == Some(Tone::Muted) && crate::protocol::marks::is_thought(&text.text))
        });
    }
    (shown, notes)
}

fn display_spec<'a>(tool: &Tool, display: &ToolDisplay, open: bool) -> ResultSpec<'a> {
    let spill = display
        .spill(open)
        .map(|path| (path.label.clone(), path.path.clone()));
    let outcome = display.outcome.as_ref();
    let summary = clip(
        outcome.map_or("", |outcome| outcome.text.as_str()),
        RESULT_SUMMARY_CHARS,
    );
    let tone_of_outcome = outcome.and_then(|outcome| outcome.tone.as_ref());
    let summary_token = tone_of_outcome
        .filter(|tone| **tone != Tone::Error)
        .map(|tone| design::tone_token(Some(tone), Token::ToolOutput));
    // With an outcome the row failed only when it is toned as an error (`error: outcome.tone === "error"`).
    let failed = outcome.map_or(tool.status == ToolStatus::Failed, |outcome| {
        outcome.tone == Some(Tone::Error)
    });
    let stopped = outcome.is_some_and(Outcome::is_stopped).then_some(true);
    ResultSpec {
        summary,
        styled_summary: None,
        summary_token,
        total_lines: None,
        failed,
        stopped,
        body: Body::None,
        // A Stop hook explains why the agent continued. Keep that feedback visible without opening the card.
        max: (tool.tool_name == "octocode-hook-stop").then_some(TOOL_PREVIEW_LINES),
        preview: Preview::Head,
        spill,
        open,
    }
}

/// Lay out plain output once. Rich cards place their own text between widgets instead.
fn display_result<'a>(
    tool: &Tool,
    mut spec: ResultSpec<'a>,
    shown: &[&'a DisplayBlock],
    ctx: &Ctx<'a>,
    inner: usize,
) -> ResultSpec<'a> {
    let open = spec.open;
    let failed = spec.failed;
    let is_render = tool.tool_name == "render";
    let summary_only = !is_render && !open && !failed && !spec.summary.is_empty();
    if is_render && !failed {
        spec.open = true;
    }
    if !open && !failed && !is_render && preview::activity(tool, shown, ctx, &mut spec) {
        return spec;
    }
    if let [only] = shown {
        // Some hosts mirror a one-line outcome as a plain result. Keep all structured
        // content, attachments, clipped outcomes and repeated lines within the body.
        if !is_render
            && !spec.summary.is_empty()
            && outcome_text(tool) == Some(&spec.summary)
            && matches!(only, DisplayBlock::Text(text) if text.tone.is_none() && text.full.is_none() && text.text == spec.summary && !text.text.contains(['\n', '\r']))
        {
            return spec;
        }
        match only {
            DisplayBlock::Output(output) => {
                let text = resolved_text(&output.text, output.full.as_ref(), ctx);
                spec.preview = Preview::Tail;
                spec.body = match uncoloured(text, &mut spec) {
                    Some(count) => count,
                    None => Body::Raw {
                        text,
                        shell: true,
                        language: None,
                    },
                };
                return spec;
            }
            DisplayBlock::Text(text) if text.tone.is_none() => {
                let body_text = resolved_text(&text.text, text.full.as_ref(), ctx);
                if text.preview == Some(crate::protocol::display::PreviewEnd::Tail) {
                    spec.preview = Preview::Tail;
                }
                spec.body = if let Some(count) = uncoloured(body_text, &mut spec) {
                    count
                } else {
                    let language = if spec.summary_token.is_none() && !spec.failed {
                        output_language(body_text)
                    } else {
                        None
                    };
                    Body::Raw {
                        text: body_text,
                        shell: false,
                        language,
                    }
                };
                return spec;
            }
            _ => {}
        }
    }
    if !open && collapsed_changes(shown, &mut spec, ctx) {
        return spec;
    }
    if summary_only {
        spec.max = Some(0);
        if shown.iter().any(|block| has_block_body(block)) {
            spec.body = Body::Hidden;
        }
        return spec;
    }
    let markdown_width =
        u16::try_from(inner.saturating_sub(design::space::gutter_width())).unwrap_or(1);
    let lines: Vec<StyledLine> = shown
        .iter()
        .flat_map(|block| block_body(block, ctx, markdown_width))
        .collect();
    if lines.is_empty() {
        spec.max = Some(0);
    } else {
        spec.body = Body::Lines(lines);
    }
    spec
}

/// Skip styling collapsed raw output. Count lines only when the hint shows that count.
fn uncoloured<'a>(text: &str, spec: &mut ResultSpec<'a>) -> Option<Body<'a>> {
    if spec.open || spec.failed || spec.max.is_some() {
        return None;
    }
    if !spec.summary.is_empty() {
        spec.max = Some(0);
        let empty = if text.len() > MAX_BODY_BYTES {
            text.trim_start().is_empty()
        } else {
            sanitize_terminal_text(text).trim_start().is_empty()
        };
        return Some(if empty { Body::None } else { Body::Hidden });
    }
    if text.len() > MAX_BODY_BYTES {
        let trimmed = text.trim();
        let line_count = if trimmed.is_empty() {
            0
        } else {
            trimmed.matches('\n').count() + 1
        };
        if line_count <= 1 {
            return None;
        }
        spec.max = Some(0);
        return Some(Body::Count(line_count));
    }
    // Counting only needs the sanitized boundaries. Expanding tabs and
    // allocating every row is reserved for output that will actually be drawn.
    let clean = crate::text::sanitize_terminal_text(text);
    let trimmed = clean.trim();
    if !trimmed.contains('\n') {
        return None;
    }
    spec.max = Some(0);
    Some(Body::Count(trimmed.lines().count()))
}

/// The generic result of a call with no display: its text as the body.
fn generic_result<'a>(tool: &'a Tool, open: bool, ctx: &Ctx<'a>) -> ResultSpec<'a> {
    let failed = tool.status == ToolStatus::Failed;
    let body_text = match tool.data.content.as_deref() {
        Some([crate::protocol::ContentBlock::Text(text)]) => {
            resolved_text(&tool.text, text.full.as_ref(), ctx)
        }
        _ => &tool.text,
    };
    let mut spec = ResultSpec {
        summary: String::new(),
        styled_summary: None,
        summary_token: None,
        total_lines: None,
        failed,
        stopped: None,
        body: Body::None,
        max: None,
        preview: Preview::Head,
        spill: None,
        open,
    };
    spec.body = match uncoloured(body_text, &mut spec) {
        Some(count) => count,
        None => Body::Raw {
            text: body_text,
            shell: false,
            language: (!failed).then(|| output_language(&tool.text)).flatten(),
        },
    };
    spec
}

fn has_result(tool: &Tool) -> bool {
    if tool.status != ToolStatus::Running {
        return true;
    }
    match tool.data.display.as_ref() {
        Some(display) => display.outcome.is_some() || !display.blocks.is_empty(),
        None => !tool.text.is_empty(),
    }
}

fn has_args(tool: &Tool) -> bool {
    tool.data.display.is_none()
        && automation(&tool.tool_name).is_none()
        && tool
            .data
            .arguments
            .as_ref()
            .and_then(Value::as_object)
            .is_some_and(|map| !map.is_empty())
}

/// Notices under a shell result: four columns in, in the output colour, wrapped.
fn note_rows(notes: &[String], ctx: &Ctx<'_>, width: usize) -> Vec<Line<'static>> {
    let indent = Span::raw("    ");
    let room = u16::try_from(width).unwrap_or(u16::MAX);
    let style = ctx.theme.style(Token::ToolOutput);
    notes
        .iter()
        .flat_map(|note| {
            sanitize_terminal_text(note)
                .split('\n')
                .map(|line| crate::text::expand_tabs(line, crate::text::TAB_STOP).into_owned())
                .collect::<Vec<_>>()
        })
        .flat_map(|line| {
            wrap_line(
                &Line::from(Span::styled(line, style)),
                room,
                &WrapOptions::indent(indent.clone()),
            )
        })
        .map(|row| truncate_line(&row, width))
        .collect()
}

/// Whether expanding the card shows more (`hasHiddenContent`): any result, a call's own arguments, a reason row the
/// one-line view cuts at the actual render `width`, or sub-lines folded behind their count.
pub fn has_hidden_content(tool: &Tool, width: usize) -> bool {
    if has_result(tool) || has_args(tool) {
        return true;
    }
    tool.data.display.as_ref().is_some_and(|display| {
        let reasons_cut = match reason_list(display) {
            // The list replaces the one-line reason: more queries than the collapsed view lists, a line only the open
            // view shows, or a line the collapsed view cuts.
            Some(list) => {
                list.items.iter().filter(|item| is_query_item(item)).count() > MAX_QUERY_LINES
                    || list.items.iter().any(|item| {
                        let (lead, detail) = reason_item_parts(item);
                        item.tone == Some(Tone::Muted)
                            || str_width(&lead) + detail.as_deref().map_or(0, str_width)
                                > width.saturating_sub(2)
                    })
            }
            None => display
                .reason
                .as_deref()
                .is_some_and(|reason| reason_is_cut(reason, width)),
        };
        display.subjects.len() > COLLAPSED_SUB_LINES + 1 || reasons_cut
    })
}

// ---------------------------------------------------------------------------------------------------------------
// The card
// ---------------------------------------------------------------------------------------------------------------

/// The tool band of the row's phase (`toolBand`): the theme's own colour when it paints one, else with `toolBands` the
/// state colour blended on the terminal background; `None` when the row sits on the terminal background.
fn band_style(tool: &Tool, ctx: &Ctx<'_>) -> Option<Style> {
    let band = match tool.status {
        ToolStatus::Running => ToolBand::Pending,
        ToolStatus::Failed => ToolBand::Error,
        _ => ToolBand::Success,
    };
    let style = ctx
        .theme
        .tool_band(band, ctx.store.session.meta.settings.tool_bands);
    style.bg.is_some().then_some(style)
}

/// One expand hint per card: the reason row, the sub-lines, the progress and the result each fold on their own and
/// would each carry the hint. Every copy but the last is cut (with the space before it), so the card reads as
/// one block with one hint at its foot. Rows are never removed: link and region rows keep their indices.
fn keep_last_hint(lines: &mut [Line<'static>], hint: &str) {
    if hint.is_empty() {
        return;
    }
    let ends = |span: &Span<'_>| {
        span.content
            .trim_end()
            .strip_suffix(hint)
            .is_some_and(|text| text.is_empty() || text.ends_with(' '))
    };
    let holds = |line: &Line<'_>| line.spans.iter().any(ends);
    let Some(last) = lines.iter().rposition(holds) else {
        return;
    };
    for line in &mut lines[..last] {
        if !holds(line) {
            continue;
        }
        for span in &mut line.spans {
            if ends(span) {
                let text = span.content.trim_end();
                span.content = text[..text.len() - hint.len()]
                    .trim_end()
                    .to_string()
                    .into();
            }
        }
        line.spans.retain(|span| !span.content.is_empty());
        // A space span that only separated the note from its hint now trails the row.
        while line
            .spans
            .last()
            .is_some_and(|span| span.content.trim().is_empty())
        {
            line.spans.pop();
        }
    }
}

/// A line with `pad` columns on each side, filled to `width` with `band` when the row has one.
fn finish_line(
    line: Line<'static>,
    pad: usize,
    width: usize,
    band: Option<Style>,
) -> Line<'static> {
    let mut spans: Vec<Span<'static>> = Vec::with_capacity(line.spans.len() + 2);
    spans.push(Span::raw(" ".repeat(pad)));
    spans.extend(line.spans);
    if let Some(band) = band {
        let used: usize = spans.iter().map(|span| str_width(&span.content)).sum();
        spans.push(Span::raw(" ".repeat(width.saturating_sub(used))));
        for span in &mut spans {
            span.style = band.patch(span.style);
        }
    }
    Line::from(spans)
}

pub fn layout(cell: &Cell, tool: &Tool, ctx: &Ctx<'_>, width: u16) -> CellLayout {
    let mut layout = full_layout(cell, tool, ctx, width);
    crate::ui::cells::notice::compact_expand_hints(&mut layout.lines, width);
    layout
}

fn full_layout(cell: &Cell, tool: &Tool, ctx: &Ctx<'_>, width: u16) -> CellLayout {
    if draws_nothing(tool) {
        return CellLayout::default();
    }
    let open = expanded(cell, ctx);
    let pad = usize::from(design::output_pad(ctx, width));
    let total = usize::from(width);
    let inner = total.saturating_sub(2 * pad).max(1);
    let display = tool.data.display.as_ref();

    let (mut header, mut header_path) = render_header(tool, ctx, open, None, inner);
    let mut lines: Vec<Line<'static>> = vec![header];
    if let Some(display) = display {
        lines.extend(subject_rows(display, ctx, open, inner));
        if let Some(list) = reason_list(display) {
            lines.extend(query_reason_rows(list, ctx, open, inner));
        } else if let Some(reason) = &display.reason {
            lines.extend(reason_rows(reason, ctx, open, inner));
        }
    } else if open
        && automation(&tool.tool_name).is_none()
        && let Some(args) = &tool.data.arguments
    {
        lines.extend(args_rows(args, ctx, inner));
    }

    let progress = tool
        .data
        .progress
        .as_ref()
        .filter(|_| tool.status == ToolStatus::Running)
        .map(crate::protocol::ToolProgress::text);
    let mut progress_folds = false;
    if let Some(text) = &progress {
        let (rows, folds) = preview::progress(text, ctx, inner, open);
        progress_folds = folds;
        lines.extend(rows);
    }

    struct DeferredRich<'a> {
        shown: Vec<&'a DisplayBlock>,
        draw_text: bool,
        notes: Vec<String>,
        emitted_result: bool,
        spill: Option<(String, String)>,
    }

    let mut links: Vec<RowLink> = Vec::new();
    let mut row_leads: Vec<u16> = Vec::new();
    let mut row_breaks: Vec<crate::text::RowBreak> = Vec::new();
    let mut deferred_rich: Option<DeferredRich<'_>> = None;
    let mut output_loader_row: Option<usize> = None;
    if has_result(tool) {
        let mut notes = Vec::new();
        let mut deferred = None;
        let mut spec = if let Some(display) = display {
            let (shown, shell_notes) = display_blocks(display, ctx, open);
            notes = shell_notes;
            let mut spec = display_spec(tool, display, open);
            // MCP mirrors its progress in the outcome. It already has a row above.
            if progress
                .as_deref()
                .is_some_and(|p| Some(p) == outcome_text(tool))
                && !spec.failed
            {
                spec.summary.clear();
            }
            if (!spec.failed || open) && shown.iter().any(|block| block.is_rich()) {
                let draw_text = tool.tool_name == "render" || open || spec.summary.is_empty();
                let spill = open.then(|| spec.spill.take()).flatten();
                if !draw_text
                    && shown
                        .iter()
                        .any(|block| !block.is_rich() && has_block_body(block))
                {
                    spec.body = Body::Hidden;
                }
                spec.max = Some(0);
                deferred = Some((shown, draw_text, spill));
                spec
            } else {
                let mut spec = display_result(tool, spec, &shown, ctx, inner);
                // A finished read-only call (read, search, fetch) is its header and outcome; its body opens on demand.
                if !open
                    && !spec.failed
                    && tool.tool_name != "render"
                    && tool.status == ToolStatus::Completed
                    && crate::store::transcript::is_read_only(tool)
                {
                    spec.max = Some(0);
                    if !matches!(spec.body, Body::None | Body::Hidden) {
                        spec.body = Body::Hidden;
                    }
                }
                spec
            }
        } else {
            generic_result(tool, open, ctx)
        };
        let loading_output = is_loading_output(cell, tool, ctx);
        // A finished, collapsed call whose only result is its one-line outcome reads as one row: `● Bash(…) · 1.2s · 34 lines`.
        if deferred.is_none()
            && !loading_output
            && display.is_some_and(|display| {
                display.blocks.is_empty()
                    && display.reason.is_none()
                    && reason_list(display).is_none()
            })
            && !tool
                .data
                .content
                .iter()
                .flatten()
                .any(|block| matches!(block, ContentBlock::Image(_)))
            && folds_into_header(tool, &spec)
        {
            let outcome = std::mem::take(&mut spec.summary);
            (header, header_path) = render_header(tool, ctx, open, Some(&outcome), inner);
            lines[0] = header.clone();
        }
        let spilled_whole = loading_output && tool.data.full.is_some();
        let mut loader_in_result: Option<usize> = None;
        let (mut result_lines, mut result_links, mut result_leads, mut result_breaks) =
            if spilled_whole {
                let row = Row {
                    lead: Some(Span::styled(gutter(), ctx.theme.style(Token::Dim))),
                    line: Line::from(crate::ui::cells::notice::output_loader_spans(ctx)),
                    wrap: false,
                    link: None,
                };
                let built = draw_rows_with_meta(vec![row], inner);
                if !built.0.is_empty() {
                    loader_in_result = Some(0);
                }
                built
            } else {
                draw_rows_with_meta(result_rows(spec, ctx), inner)
            };
        if loading_output && !spilled_whole {
            let lead = if result_lines.is_empty() {
                Span::styled(gutter(), ctx.theme.style(Token::Dim))
            } else {
                Span::raw(design::space::hang())
            };
            let (loader_lines, _, loader_leads, loader_breaks) = draw_rows_with_meta(
                vec![Row {
                    lead: Some(lead),
                    line: Line::from(crate::ui::cells::notice::output_loader_spans(ctx)),
                    wrap: false,
                    link: None,
                }],
                inner,
            );
            if !loader_lines.is_empty() {
                loader_in_result = Some(result_lines.len());
            }
            result_lines.extend(loader_lines);
            result_leads.extend(loader_leads);
            result_breaks.extend(loader_breaks);
        }
        let emitted_result = !result_lines.is_empty();
        let offset = lines.len();
        if let Some(local_idx) = loader_in_result {
            output_loader_row = Some(offset + local_idx);
        }
        links.extend(
            result_links
                .drain(..)
                .map(|(row, link, lead)| (row + offset, link, lead)),
        );
        lines.extend(result_lines);
        row_leads.resize(offset, 0);
        row_leads.extend(result_leads);
        row_breaks.resize(offset, crate::text::RowBreak::Hard);
        row_breaks.extend(result_breaks);
        if let Some((shown, draw_text, spill)) = deferred {
            deferred_rich = Some(DeferredRich {
                shown,
                draw_text,
                notes,
                emitted_result,
                spill,
            });
        } else {
            lines.extend(note_rows(&notes, ctx, inner));
        }
    }

    keep_last_hint(&mut lines, &tools_expand(ctx, "expand"));
    let band = band_style(tool, ctx);
    let loading_output = is_loading_output(cell, tool, ctx);
    let animated = !loading_output && animation(tool, ctx).is_some();
    let mut layout = CellLayout::from_lines(
        lines
            .into_iter()
            .map(|line| finish_line(line, pad, total, band))
            .collect(),
    );

    if let Some(DeferredRich {
        shown,
        draw_text,
        notes,
        mut emitted_result,
        spill: deferred_spill,
    }) = deferred_rich
    {
        let markdown_width =
            u16::try_from(inner.saturating_sub(design::space::gutter_width())).unwrap_or(1);
        let rich_col = u16::try_from(pad + design::space::gutter_width()).unwrap_or(0);
        let rich_width = width
            .saturating_sub(rich_col.saturating_add(u16::try_from(pad).unwrap_or(0)))
            .max(1);
        for block in shown {
            if let Some(rich) = block.to_rich_block() {
                let height = crate::ui::accessibility::rich_height(ctx, &rich, rich_width);
                if height > 0 {
                    let start = layout.lines.len();
                    layout.push_block_at(rich, height, rich_col);
                    for (idx, row) in layout.lines[start..].iter_mut().enumerate() {
                        let prefix_line = if idx == 0 && !emitted_result {
                            emitted_result = true;
                            Line::from(Span::styled(gutter(), ctx.theme.style(Token::Dim)))
                        } else {
                            Line::default()
                        };
                        *row = finish_line(prefix_line, pad, total, band);
                    }
                }
            } else if draw_text {
                let mut rows: Vec<Row> = Vec::new();
                for line in block_body(block, ctx, markdown_width) {
                    let lead = if !emitted_result {
                        emitted_result = true;
                        Span::styled(gutter(), ctx.theme.style(Token::Dim))
                    } else {
                        Span::raw(design::space::hang())
                    };
                    rows.push(Row {
                        lead: Some(lead),
                        line: line.line,
                        wrap: true,
                        link: line.link,
                    });
                }
                let (block_lines, block_links, block_leads, block_breaks) =
                    draw_rows_with_meta(rows, inner);
                let offset = layout.lines.len();
                links.extend(
                    block_links
                        .into_iter()
                        .map(|(row, link, lead)| (row + offset, link, lead)),
                );
                layout.lines.extend(
                    block_lines
                        .into_iter()
                        .map(|line| finish_line(line, pad, total, band)),
                );
                for (i, lead_cols) in block_leads.into_iter().enumerate() {
                    if lead_cols > 0 {
                        layout.set_chrome(
                            offset + i,
                            u16::try_from(pad).unwrap_or(0).saturating_add(lead_cols),
                        );
                    }
                }
                layout.breaks.resize(offset, crate::text::RowBreak::Hard);
                layout.breaks.extend(block_breaks);
            }
        }
        if let Some((label, path)) = deferred_spill {
            let meta = &ctx.store.session.meta;
            let label = sanitize_terminal_text(&label).replace(['\n', '\t'], " ");
            let shown_path = clip(&short_path(&path, &meta.cwd, meta.home.as_deref()), 300);
            let spill_row = Row {
                lead: Some(Span::raw(design::space::hang())),
                line: Line::from(Span::styled(
                    format!("{label}: {shown_path}"),
                    ctx.theme.style(Token::Dim),
                )),
                wrap: true,
                link: Some(LinkSpan {
                    copy: false,
                    path,
                    line: None,
                    col: u16::try_from(str_width(&label) + 2).unwrap_or(0),
                    width: u16::try_from(str_width(&shown_path)).unwrap_or(0),
                }),
            };
            let (spill_lines, spill_links, spill_leads, spill_breaks) =
                draw_rows_with_meta(vec![spill_row], inner);
            let offset = layout.lines.len();
            links.extend(
                spill_links
                    .into_iter()
                    .map(|(row, link, lead)| (row + offset, link, lead)),
            );
            layout.lines.extend(
                spill_lines
                    .into_iter()
                    .map(|line| finish_line(line, pad, total, band)),
            );
            for (i, lead_cols) in spill_leads.into_iter().enumerate() {
                if lead_cols > 0 {
                    layout.set_chrome(
                        offset + i,
                        u16::try_from(pad).unwrap_or(0).saturating_add(lead_cols),
                    );
                }
            }
            layout.breaks.resize(offset, crate::text::RowBreak::Hard);
            layout.breaks.extend(spill_breaks);
        }
        if !notes.is_empty() {
            layout.lines.extend(
                note_rows(&notes, ctx, inner)
                    .into_iter()
                    .map(|line| finish_line(line, pad, total, band)),
            );
        }
    }
    mark_gutters(&mut layout, pad);
    for (row_idx, lead_cols) in row_leads.into_iter().enumerate() {
        if lead_cols > 0 && row_idx < layout.lines.len() {
            layout.set_chrome(
                row_idx,
                u16::try_from(pad).unwrap_or(0).saturating_add(lead_cols),
            );
        }
    }
    if !row_breaks.is_empty() {
        if layout.breaks.len() < row_breaks.len() {
            layout
                .breaks
                .resize(row_breaks.len(), crate::text::RowBreak::Hard);
        }
        for (row_idx, brk) in row_breaks.into_iter().enumerate() {
            if row_idx < layout.breaks.len() {
                layout.breaks[row_idx] = brk;
            }
        }
    }
    layout.animated = if animated {
        Some(0..1)
    } else if loading_output && animation(tool, ctx).is_none() {
        output_loader_row
            .filter(|&row| row < layout.lines.len())
            .map(|row| row..row + 1)
    } else {
        None
    };

    push_images(&mut layout, tool, ctx, width);
    let toggles = progress_folds || has_hidden_content(tool, inner);
    push_regions(&mut layout, cell, pad, toggles, links, header_path);
    layout
}

/// Images of the result: a spacer row, then one block per image when the terminal shows them, or a dim
/// `[Image attachment: <mime>]` fallback when images are disabled or unsupported.
fn push_images(layout: &mut CellLayout, tool: &Tool, ctx: &Ctx<'_>, width: u16) {
    let settings = &ctx.store.session.meta.settings;
    let can_show = settings.show_images && ctx.store.session.meta.terminal.images;
    let pad = design::output_pad(ctx, width);
    for block in tool.data.content.iter().flatten() {
        if let ContentBlock::Image(image) = block {
            if !can_show {
                let text = format!("[Image attachment: {}]", image.asset.mime_type);
                let lines = wrap_plain(
                    &sanitize_terminal_text(&text),
                    ctx.theme.style(Token::Dim),
                    width.saturating_sub(pad).max(1),
                    &WrapOptions::indent(Span::raw(" ".repeat(usize::from(pad)))),
                );
                layout.lines.extend(lines);
                continue;
            }
            let rich = RichBlock::Image(ImageBlock {
                text: block.plain_text(),
                asset: image.asset.clone(),
                pixel_width: None,
                pixel_height: None,
            });
            let height = crate::ui::accessibility::rich_height(ctx, &rich, width);
            layout.lines.push(Line::default());
            layout.push_block(rich, height);
        }
    }
}

/// The click regions of a tool cell: the fold toggle on every row (the header's on top, with a hover band), each
/// path or copy link, and the summary's path over the header toggle.
fn push_regions(
    layout: &mut CellLayout,
    cell: &Cell,
    pad: usize,
    toggles: bool,
    links: Vec<RowLink>,
    header_path: Option<LinkSpan>,
) {
    if toggles {
        let rows = layout.lines.len();
        for row in 1..rows {
            layout.push_region(CellRegion::row(row, Target::ToggleCell(cell.id.clone())));
        }
    }
    for (row, link, lead) in links {
        let target = if link.copy {
            if !layout.opaque_rows.contains(&row) {
                layout.opaque_rows.push(row);
            }
            if link.width == 0 {
                continue;
            }
            Target::CopyCode(std::sync::Arc::from(link.path))
        } else {
            Target::Path {
                path: link.path,
                line: link.line,
            }
        };
        layout.push_region(CellRegion {
            row,
            col: u16::try_from(pad)
                .unwrap_or(0)
                .saturating_add(lead)
                .saturating_add(link.col),
            width: link.width,
            target,
            hover: HoverStyle::Underline,
            tooltip: None,
        });
    }
    if toggles {
        layout.push_region(CellRegion {
            hover: HoverStyle::Bg(Token::SelectedBg),
            ..CellRegion::row(0, Target::ToggleCell(cell.id.clone()))
        });
    }
    // The summary's path wins over the header toggle under it.
    if let Some(link) = header_path {
        layout.push_region(CellRegion {
            row: 0,
            col: u16::try_from(pad).unwrap_or(0).saturating_add(link.col),
            width: link.width,
            target: Target::Path {
                path: link.path,
                line: link.line,
            },
            hover: HoverStyle::Underline,
            tooltip: None,
        });
    }
}

/// The header row as [`layout`] draws it for this frame: what the layout cache swaps in on an animation tick
/// (the light's colour, the clock) without laying the cell out again.
pub fn animated_rows(
    cell: &Cell,
    tool: &Tool,
    ctx: &Ctx<'_>,
    width: u16,
    old: &[Line<'static>],
) -> Option<Vec<Line<'static>>> {
    if draws_nothing(tool) || old.len() != 1 {
        return None;
    }
    let pad = usize::from(design::output_pad(ctx, width));
    let total = usize::from(width);
    let inner = total.saturating_sub(2 * pad).max(1);
    if animation(tool, ctx).is_none() && is_loading_output(cell, tool, ctx) {
        let old_plain: String = old[0].spans.iter().map(|s| s.content.as_ref()).collect();
        let uses_gutter = old_plain.contains(glyphs::set().gutter.trim());
        let lead = if uses_gutter {
            Span::styled(gutter(), ctx.theme.style(Token::Dim))
        } else {
            Span::raw(design::space::hang())
        };
        let (mut loader_lines, _) = draw_rows(
            vec![Row {
                lead: Some(lead),
                line: Line::from(crate::ui::cells::notice::output_loader_spans(ctx)),
                wrap: false,
                link: None,
            }],
            inner,
        );
        let raw_line = loader_lines.pop().filter(|_| loader_lines.is_empty())?;
        let line = finish_line(raw_line, pad, total, band_style(tool, ctx));
        return (crate::text::line_width(&line) == crate::text::line_width(&old[0]))
            .then(|| vec![line]);
    }
    let (spans, _) = header_parts(tool, ctx, expanded(cell, ctx), None, inner);
    // The clock changes width as it counts (`9.8s`, `10s`), and the summary is cut to what the clock leaves. Only the
    // clock, the padding before it and the band's fill may differ from the row drawn last time, else the cell lays
    // out again.
    let rest_len = spans.len().checked_sub(1)?;
    let header_line = truncate_line(&Line::from(spans), inner);
    let line = finish_line(header_line, pad, total, band_style(tool, ctx));
    let kept = (rest_len + 1).min(line.spans.len()).min(old[0].spans.len());
    let phase = glyphs::set().phase;
    let blank = |text: &str| text.bytes().all(|byte| byte == b' ');
    let unchanged = line.spans.len() == old[0].spans.len()
        && line.spans[..kept]
            .iter()
            .zip(&old[0].spans[..kept])
            .all(|(new, old)| {
                // The running light steps the phase circle: a new frame in the light's cell is the animation itself.
                new.content == old.content
                    || (blank(&new.content) && blank(&old.content))
                    || (phase.contains(&new.content.as_ref())
                        && phase.contains(&old.content.as_ref()))
            });
    unchanged.then(|| vec![line])
}

/// Cell-level animation including in-flight `asset.read` output loading when the tool body is shown.
pub fn cell_animation(cell: &Cell, tool: &Tool, ctx: &Ctx<'_>) -> Option<(u64, Duration)> {
    animation(tool, ctx).or_else(|| {
        is_loading_output(cell, tool, ctx)
            .then(|| crate::ui::cells::notice::output_loader_animation(ctx))
            .flatten()
    })
}

/// A running call's header changes on its own: the running light's phase circle every 110 ms while animation runs,
/// else the clock once a second; nothing while it waits for its run to start (no clock). An unfocused terminal slows
/// the light to `UNFOCUSED_DECOR` and keeps the clock counting. The tick joins the layout cache key.
pub fn animation(tool: &Tool, ctx: &Ctx<'_>) -> Option<(u64, Duration)> {
    let wall = ctx.wall_ms.max(0.0);
    let light = shown_state(tool, ctx);
    if tool.status == ToolStatus::Running && run_is_over(ctx) {
        return None;
    }
    let interval = glyphs::decor_every(ctx.focused, glyphs::SPINNER_INTERVAL).as_millis() as f64;
    let slowed = |next: Duration| {
        if ctx.focused {
            next
        } else {
            glyphs::next_step(wall, glyphs::decor_every(false, glyphs::SPINNER_INTERVAL))
        }
    };
    if tool.status != ToolStatus::Running {
        // A call that just finished: its done or failed light settles, then the layout stops changing. A finished
        // call is never on the clock otherwise, whatever state its display names. Under NO_COLOR, colour-only settle
        // flashes produce identical cells and schedule zero wakeups.
        if ctx.theme.mode == ColorMode::NoColor || !matches!(light, UiState::Done | UiState::Failed)
        {
            return None;
        }
        let next = design::state_light_frame_in(&light, light_options(tool, &light, ctx))?;
        return Some((
            (wall / interval) as u64,
            slowed(next).max(Duration::from_millis(1)),
        ));
    }
    let started = tool.data.started_at?;
    if let Some(next) = design::state_light_frame_in(&light, light_options(tool, &light, ctx)) {
        let step = interval;
        return Some((
            (wall / step) as u64,
            slowed(next).max(Duration::from_millis(1)),
        ));
    }
    let elapsed = (wall - started).max(0.0);
    let next = 1000.0 - elapsed % 1000.0;
    Some((
        (elapsed / 1000.0) as u64,
        Duration::from_millis(next.ceil().max(1.0) as u64),
    ))
}

#[cfg(test)]
mod tests;
