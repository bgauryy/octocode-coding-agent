//! Tool card: state light, `Title(summary) · meta · time` header, sub-lines, reason row, `⎿` result block with the
//! collapse rules, live elapsed timer, wait segments, progress and images.
//!
//! Drawn for the host-built `ToolDisplay` (the main path)
//! and for a call without one (generic `Name(key=value)` header and plain output).
//!
//! Layout, top to bottom, inside `outputPad` columns of padding on each side:
//! 1. `<light> Title(summary) · meta · time`: the light by state (`○ ⏺ ◐ ◉ ⊗ ⊘`), the title bold, the summary muted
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

use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};
use serde_json::Value;

use crate::protocol::display::{
    DiffBlock, DisplayBlock, ListBlock, ListItem, Outcome, Tone, ToolDisplay, ToolKind, UiState,
    body_lines, clip, clip_text, is_stopped_summary, output_language, sanitize_terminal_text,
};
use crate::protocol::{ContentBlock, Tool, ToolStatus};
use crate::store::Cell;
use crate::text::{
    WrapOptions, format_duration_precise, line_width, plural, spans_width, str_width, truncate,
    truncate_line, wrap_line,
};
use crate::theme::effects::{LightOptions, light_frame_in, light_style, state_token};
use crate::theme::{ColorMode, Token, ToolBand, glyphs};
use crate::ui::cells::bash::{
    gutter, join_hint, ms_duration, output_pad, overwrite_carriage_returns, sgr_lines, shell_body,
};
use crate::ui::cells::diff::{self, LinkSpan, StyledLine};
use crate::ui::cells::notice::tools_expand;
use crate::ui::cells::summary::short_path;
use crate::ui::cells::{CellLayout, CellRegion, expanded};
use crate::ui::component::Ctx;
use crate::ui::interact::{HoverStyle, Target};
use crate::ui::markdown;
use crate::ui::markdown::highlight::highlight;
use crate::ui::rich::RichBlock;
use crate::ui::rich::image::ImageBlock;

/// A body this short shows whole even when collapsed (failures only).
pub const SHOW_ALL_LINES: usize = 12;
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
/// The columns a body hangs under the gutter.
const INDENT: &str = "     ";
/// The summary budget of a result row.
const RESULT_SUMMARY_CHARS: usize = 400;
/// Characters of one generic argument shown expanded.
const EXPANDED_VALUE_CHARS: usize = 4096;
/// The width `hasHiddenContent` draws the reason row at to tell whether expanding shows more of it.
const REASON_PROBE_WIDTH: usize = 80;
/// The plain text of a reason list leads with this (`reasonListBlock`).
const REASON_LIST_MARK: &str = "\u{21b3} ";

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

/// A finished tool whose display has nothing to show draws nothing (`hideComponent`, `tool-execution.ts`): a renderer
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
    // With an outcome, only one toned as an error is a failure (`error: outcome.tone === "error"`).
    let failed = outcome.is_none_or(|outcome| outcome.tone == Some(Tone::Error));
    let summary = clip(outcome_text(tool).unwrap_or(""), RESULT_SUMMARY_CHARS);
    if failed && is_stopped_summary(&summary) {
        UiState::Stopped
    } else {
        UiState::Failed
    }
}

/// Whether a session the client knows has no run (a store before its first snapshot has no session to judge).
fn run_is_over(ctx: &Ctx<'_>) -> bool {
    !ctx.store.session.session_id.is_empty() && !ctx.store.session.streaming
}

/// The light as drawn: a call still `running` or `waiting` while the session has no run is a call whose end the host
/// never reported (a lost frame, a run cut short); it shows as stopped, not as a spinner that never ends.
fn shown_state(tool: &Tool, ctx: &Ctx<'_>) -> UiState {
    match state(tool) {
        UiState::Running | UiState::Waiting if run_is_over(ctx) => UiState::Stopped,
        other => other,
    }
}

/// Whether lights may move: while motion is allowed and the theme has colour (a still light holds under reduced
/// motion). An unfocused terminal only slows them.
fn moves(ctx: &Ctx<'_>) -> bool {
    crate::ui::accessibility::motion_allowed(ctx) && ctx.theme.mode != ColorMode::NoColor
}

/// What the theme's light helpers need: the frame time, when a finished call's light came on (its start plus its
/// duration, so a `done` light settles from bright to green once, in the 450 ms after the call ended), and whether the
/// light may move (`moves`).
fn light_options(tool: &Tool, state: &UiState, ctx: &Ctx<'_>) -> LightOptions {
    let ended = match (
        *state == UiState::Done,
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
    Span::styled(
        glyphs::light(state).to_string(),
        light_style(ctx.theme, state, light_options(tool, state, ctx)),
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
    (!parts.is_empty()).then(|| parts.join(" · "))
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
            parts.push(format_duration_precise(ms_duration(ms)));
        }
    }
    if finished(tool) {
        parts.extend(waits(tool));
    }
    parts
}

// ---------------------------------------------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------------------------------------------

/// `shortToolName` and the MCP server: `mcp__octocode__localSearch` is `localSearch` by `octocode`.
fn split_tool_name(name: &str) -> (String, Option<String>) {
    match name
        .strip_prefix("mcp__")
        .and_then(|rest| rest.split_once("__"))
    {
        Some((server, tool)) if !server.is_empty() && !tool.is_empty() => {
            (tool.to_string(), Some(server.to_string()))
        }
        _ => (name.to_string(), None),
    }
}

const TERM_KEYS: [&str; 10] = [
    "searchText",
    "pattern",
    "matchString",
    "keywords",
    "keywordsToSearch",
    "symbolName",
    "packageName",
    "query",
    "url",
    "name",
];
const PATH_KEYS: [&str; 3] = ["path", "filePath", "uri"];
const PURPOSE_KEYS: [&str; 3] = ["mainGoal", "reasoning", "reason"];

fn string_value(value: Option<&Value>) -> String {
    match value {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" "),
        Some(Value::String(text)) => text.clone(),
        _ => String::new(),
    }
}

/// `queryTarget`: the most telling value of one query: `term in path`, `owner/repo term`, `owner/repo/path`.
fn query_target(query: &serde_json::Map<String, Value>) -> String {
    let text = |key: &str| string_value(query.get(key));
    let repo = match (
        query.get("owner").and_then(Value::as_str),
        query.get("repo").and_then(Value::as_str),
    ) {
        (Some(owner), Some(repo)) => Some(format!("{owner}/{repo}")),
        _ => None,
    };
    let term = TERM_KEYS
        .iter()
        .map(|key| text(key))
        .find(|v| !v.is_empty())
        .unwrap_or_default();
    let path = PATH_KEYS
        .iter()
        .map(|key| text(key))
        .find(|v| !v.is_empty())
        .unwrap_or_default();
    let place = match (&repo, path.is_empty()) {
        (Some(repo), false) => format!("{repo}/{path}"),
        (Some(repo), true) => repo.clone(),
        (None, _) => path.clone(),
    };
    if !term.is_empty() && !path.is_empty() {
        format!("{term} in {place}")
    } else if !term.is_empty() {
        match &repo {
            Some(repo) => format!("{repo} {term}"),
            None => term,
        }
    } else {
        place
    }
}

fn is_empty_value(value: &Value) -> bool {
    match value {
        Value::Array(items) => items.iter().all(is_empty_value),
        Value::Object(map) => map.is_empty(),
        _ => false,
    }
}

/// `argsSummary`: what each query looks for and where, else `key=value` pairs.
fn args_summary(args: Option<&Value>) -> String {
    let Some(args) = args else {
        return String::new();
    };
    let Value::Object(map) = args else {
        return args.to_string();
    };
    let entries: Vec<(&String, &Value)> = map
        .iter()
        .filter(|(key, value)| !PURPOSE_KEYS.contains(&key.as_str()) && !is_empty_value(value))
        .collect();
    if let Some(Value::Array(queries)) = map.get("queries") {
        let mut targets: Vec<String> = Vec::new();
        for query in queries {
            if let Value::Object(query) = query {
                let target = query_target(query);
                if !target.is_empty() && !targets.contains(&target) {
                    targets.push(target);
                }
            }
        }
        if !targets.is_empty() {
            return targets.join(", ");
        }
    }
    let kept: serde_json::Map<String, Value> = entries
        .iter()
        .map(|(key, value)| ((*key).clone(), (*value).clone()))
        .collect();
    let target = query_target(&kept);
    if !target.is_empty() {
        return target;
    }
    entries
        .iter()
        .map(|(key, value)| {
            let text = match value {
                Value::String(text) => text.clone(),
                other => other.to_string(),
            };
            format!("{}={text}", sanitize_terminal_text(key))
        })
        .collect::<Vec<_>>()
        .join(" ")
}

struct Header {
    title: String,
    summary: String,
    meta: Option<String>,
}

/// The path of an `edit` call's first query, with `+N` for further files; empty while the arguments stream in.
fn edit_target(args: Option<&Value>) -> String {
    let queries = args
        .and_then(|args| args.get("queries"))
        .and_then(Value::as_array);
    let Some(queries) = queries else {
        return String::new();
    };
    let path = queries
        .iter()
        .find_map(|query| query.get("path").and_then(Value::as_str))
        .unwrap_or("");
    match queries.len() {
        0 | 1 => path.to_string(),
        n => format!("{path} +{}", n - 1),
    }
}

fn header_content(tool: &Tool, open: bool) -> Header {
    let limit = if open {
        SUMMARY_CHARS_EXPANDED
    } else {
        SUMMARY_CHARS
    };
    match tool.data.display.as_ref() {
        Some(display) => Header {
            title: clip(&display.title, 60),
            summary: clip(display.summary.as_deref().unwrap_or(""), limit),
            meta: (!display.meta.is_empty())
                .then(|| clip(&sanitize_terminal_text(&display.meta.join(" · ")), 60)),
        },
        None if tool.tool_name == "edit" => Header {
            title: "Edit".to_string(),
            summary: clip(&edit_target(tool.data.arguments.as_ref()), limit),
            meta: None,
        },
        None => {
            let (title, server) = split_tool_name(&tool.tool_name);
            let summary = args_summary(tool.data.arguments.as_ref());
            let summary = if summary.is_empty() {
                tool.hint.clone().unwrap_or_default()
            } else {
                summary
            };
            Header {
                title: clip(&title, 60),
                summary: clip(&summary, limit),
                meta: server.map(|server| clip(&sanitize_terminal_text(&server), 60)),
            }
        }
    }
}

/// `headerLine`: `left(summary)meta right`. The mark, name and time are always kept; meta is drawn whole or not at
/// all and drops before the summary is cut; the summary is drawn with its parentheses as one unit or not at all.
/// Returns the spans before any cut to `width` and, when the summary is drawn, its first column and drawn text.
fn header_spans(
    left: Vec<Span<'static>>,
    summary: &str,
    meta: Option<Span<'static>>,
    right: Option<Span<'static>>,
    summary_style: Style,
    width: usize,
) -> (Vec<Span<'static>>, Option<(usize, String)>) {
    let right_width = right
        .as_ref()
        .map_or(0, |span| str_width(&span.content) as i64);
    let room = width as i64 - spans_width(&left) as i64 - right_width;
    let summary_width = if summary.is_empty() {
        0
    } else {
        str_width(summary) as i64 + 2
    };
    let meta_width = meta
        .as_ref()
        .map_or(0, |span| str_width(&span.content) as i64);
    let beside_meta = room - meta_width;
    let keep_meta = summary_width <= beside_meta
        || (summary_width > room && beside_meta >= ((room * 2) / 3).max(6));
    let summary_room = summary_width.min(if keep_meta { beside_meta } else { room });
    let unit = (!summary.is_empty() && summary_room >= summary_width.min(6)).then(|| {
        let text = truncate(summary, usize::try_from(summary_room - 2).unwrap_or(0)).into_owned();
        vec![
            Span::styled("(", summary_style),
            Span::styled(text, summary_style),
            Span::styled(")", summary_style),
        ]
    });
    let unit_width = unit.as_deref().map_or(0, |unit| spans_width(unit) as i64);
    let drawn = unit
        .as_ref()
        .and_then(|unit| unit.get(1))
        .map(|text| (spans_width(&left) + 1, text.content.to_string()));
    let mut spans = left;
    spans.extend(unit.unwrap_or_default());
    if let Some(meta) = meta
        && meta_width <= room - unit_width
    {
        spans.push(meta);
    }
    spans.extend(right);
    (spans, drawn)
}

/// `linkIn`: the first of the display's locations the drawn summary names whole, as a click target on the header row.
fn header_link(
    display: &ToolDisplay,
    drawn: Option<(usize, String)>,
    width: usize,
) -> Option<LinkSpan> {
    let (col, text) = drawn?;
    display.locations.iter().find_map(|location| {
        let shown = sanitize_terminal_text(&location.path);
        let at = (!shown.is_empty()).then(|| text.find(&shown)).flatten()?;
        let start = col + str_width(&text[..at]);
        let span = str_width(&shown);
        (start + span <= width).then(|| LinkSpan {
            path: location.path.clone(),
            col: u16::try_from(start).unwrap_or(u16::MAX),
            width: u16::try_from(span).unwrap_or(u16::MAX),
        })
    })
}

/// The header row and, for a display whose summary names one of its locations, that path's click target.
fn render_header(
    tool: &Tool,
    ctx: &Ctx<'_>,
    open: bool,
    width: usize,
) -> (Line<'static>, Option<LinkSpan>) {
    let (spans, drawn) = header_parts(tool, ctx, open, width);
    let link = tool
        .data
        .display
        .as_ref()
        .and_then(|display| header_link(display, drawn, width));
    (truncate_line(&Line::from(spans), width), link)
}

/// The header's spans before any cut to `width`: the right-hand span (the clock) is the last one when there is one.
fn header_parts(
    tool: &Tool,
    ctx: &Ctx<'_>,
    open: bool,
    width: usize,
) -> (Vec<Span<'static>>, Option<(usize, String)>) {
    let theme = ctx.theme;
    let header = header_content(tool, open);
    let state = shown_state(tool, ctx);
    let left = vec![
        light_span(tool, &state, ctx),
        Span::raw(" "),
        Span::styled(header.title, theme.bold(Token::ToolTitle)),
    ];
    let meta = header.meta.map(|meta| {
        Span::styled(
            format!("{}{meta}", glyphs::SEPARATOR),
            theme.style(Token::Dim),
        )
    });
    let times = time_parts(tool, ctx);
    let right = (!times.is_empty()).then(|| {
        Span::styled(
            format!("{}{}", glyphs::SEPARATOR, times.join(glyphs::SEPARATOR)),
            theme.style(Token::Dim),
        )
    });
    header_spans(
        left,
        &header.summary,
        meta,
        right,
        theme.style(Token::Muted),
        width,
    )
}

// ---------------------------------------------------------------------------------------------------------------
// Rows under the header
// ---------------------------------------------------------------------------------------------------------------

fn one_line(text: &str) -> String {
    text.replace(['\n', '\r'], " ")
}

/// The sub-lines: two spaces in; collapsed, more than four fold to three plus a count.
fn subject_rows(
    display: &ToolDisplay,
    ctx: &Ctx<'_>,
    open: bool,
    width: usize,
) -> Vec<Line<'static>> {
    let subjects = &display.subjects;
    let folded = !open && subjects.len() > COLLAPSED_SUB_LINES + 1;
    let shown = if folded {
        COLLAPSED_SUB_LINES
    } else {
        subjects.len()
    };
    let mut rows: Vec<Line<'static>> = subjects[..shown]
        .iter()
        .map(|subject| {
            let text = sanitize_terminal_text(subject).replace('\t', "   ");
            truncate_line(
                &Line::from(vec![Span::raw("  "), Span::raw(one_line(&text))]),
                width,
            )
        })
        .collect();
    if folded {
        let more = format!("… +{} more", subjects.len() - COLLAPSED_SUB_LINES);
        let text = join_hint(&more, &tools_expand(ctx, "expand"));
        rows.push(truncate_line(
            &Line::from(vec![
                Span::raw("  "),
                Span::styled(text, ctx.theme.style(Token::Dim)),
            ]),
            width,
        ));
    }
    rows
}

/// The reason as its row draws it: `↳ reason`, sanitized, on one line.
fn reason_text(reason: &str) -> Option<String> {
    let flat = sanitize_terminal_text(reason)
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ");
    (!flat.is_empty()).then(|| format!("{} {flat}", glyphs::set().reason))
}

/// Whether the one-line reason row at `width` cuts its text, so expanding shows more of it.
fn reason_is_cut(reason: &str, width: usize) -> bool {
    reason_text(reason).is_some_and(|text| str_width(&text) > width.saturating_sub(2))
}

/// The reason row: `↳ reason` in italic `toolReason`; one line collapsed with a count of what was cut, wrapped open.
fn reason_rows(reason: &str, ctx: &Ctx<'_>, open: bool, width: usize) -> Vec<Line<'static>> {
    let Some(text) = reason_text(reason) else {
        return Vec::new();
    };
    let style = ctx
        .theme
        .style(Token::ToolReason)
        .add_modifier(Modifier::ITALIC);
    reason_lines(
        vec![Line::from(Span::styled(text, style))],
        0,
        ctx,
        open,
        width,
    )
}

/// The block the host puts first in a call's preface for a call with several queries (`reasonListBlock`): a `list`
/// whose plain text leads with `↳ `. Each item is one line of the reason row, its reasoning in `detail`.
fn reason_list(display: &ToolDisplay) -> Option<&ListBlock> {
    display.preface.iter().find_map(|block| match block {
        DisplayBlock::List(list) if list.text.starts_with(REASON_LIST_MARK) => Some(list),
        _ => None,
    })
}

/// Whether the item is a numbered query line (`2 · goal`).
fn is_query_item(item: &ListItem) -> bool {
    let digits = item.text.chars().take_while(char::is_ascii_digit).count();
    digits > 0 && item.text[digits..].starts_with(" \u{b7} ")
}

/// Query lines shown before the rest fold into `+K more queries` (`MAX_QUERY_LINES`).
const MAX_QUERY_LINES: usize = 3;

/// `reasonRow` of a call with per-query reasons: `↳ 1 · goal · reasoning` per query, the first three collapsed and a
/// count of the rest; every line wrapped open, led by an agent's whole goal (an item toned `muted` is shown open only).
fn query_reason_rows(
    list: &ListBlock,
    ctx: &Ctx<'_>,
    open: bool,
    width: usize,
) -> Vec<Line<'static>> {
    let goal = ctx
        .theme
        .style(Token::ToolReason)
        .add_modifier(Modifier::ITALIC);
    let rest = ctx.theme.style(Token::Dim).add_modifier(Modifier::ITALIC);
    let mut queries = 0usize;
    let mut hidden = 0usize;
    let mut lines = Vec::new();
    for item in &list.items {
        if !open && item.tone == Some(Tone::Muted) {
            continue;
        }
        if is_query_item(item) {
            queries += 1;
            if !open && queries > MAX_QUERY_LINES {
                hidden += 1;
                continue;
            }
        }
        let (lead, detail) = reason_item_parts(item);
        let mut spans = vec![Span::styled(lead, goal)];
        spans.extend(detail.map(|detail| Span::styled(detail, rest)));
        lines.push(Line::from(spans));
    }
    reason_lines(lines, hidden, ctx, open, width)
}

/// One reason-list item as its line draws it: `↳ 1 · goal`, then ` · reasoning` when it has any. Each part is one
/// sanitized line.
fn reason_item_parts(item: &ListItem) -> (String, Option<String>) {
    let flat = |text: &str| {
        sanitize_terminal_text(text)
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };
    let lead = format!("{} {}", glyphs::set().reason, flat(&item.text));
    let detail = item
        .detail
        .as_deref()
        .map(flat)
        .filter(|detail| !detail.is_empty())
        .map(|detail| format!(" \u{b7} {detail}"));
    (lead, detail)
}

/// The rows of a reason block: two cells in, each line cut to the row collapsed or wrapped open, then a muted note of
/// what was left out (`… +2 more queries`, else `… +40 chars`) and the expand hint.
fn reason_lines(
    lines: Vec<Line<'static>>,
    hidden: usize,
    ctx: &Ctx<'_>,
    open: bool,
    width: usize,
) -> Vec<Line<'static>> {
    if width <= 2 || lines.is_empty() {
        return Vec::new();
    }
    let room = width - 2;
    let room_u16 = u16::try_from(room).unwrap_or(u16::MAX);
    let indent = Span::raw("  ");
    if open {
        return lines
            .iter()
            .flat_map(|line| wrap_line(line, room_u16, &WrapOptions::default()))
            .map(|row| prefixed(&indent, row))
            .collect();
    }
    let cut: usize = lines
        .iter()
        .map(|line| line_width(line).saturating_sub(room))
        .sum();
    let mut rows: Vec<Line<'static>> = lines
        .iter()
        .map(|line| prefixed(&indent, truncate_line(line, room)))
        .collect();
    if hidden > 0 || cut > 0 {
        let note = if hidden > 0 {
            format!(
                "… +{hidden} more quer{}",
                if hidden == 1 { "y" } else { "ies" }
            )
        } else {
            format!("… +{}", plural(cut, "char"))
        };
        let hint = tools_expand(ctx, "expand");
        let mut spans = vec![Span::styled(note, ctx.theme.style(Token::Muted))];
        if !hint.is_empty() {
            spans.push(Span::raw(" "));
            spans.push(Span::styled(hint, ctx.theme.style(Token::Dim)));
        }
        rows.extend(
            wrap_line(&Line::from(spans), room_u16, &WrapOptions::default())
                .into_iter()
                .map(|row| prefixed(&indent, row)),
        );
    }
    rows
}

fn prefixed(indent: &Span<'static>, row: Line<'static>) -> Line<'static> {
    let mut spans = vec![indent.clone()];
    spans.extend(row.spans);
    Line::from(spans)
}

/// A JSON text as syntax-coloured spans (keys, strings, numbers, keywords, punctuation).
fn json_spans(text: &str, ctx: &Ctx<'_>) -> Vec<Line<'static>> {
    let theme = ctx.theme;
    let mut lines: Vec<Line<'static>> = Vec::new();
    let mut spans: Vec<Span<'static>> = Vec::new();
    let chars: Vec<char> = text.chars().collect();
    let mut index = 0;
    let flush = |spans: &mut Vec<Span<'static>>, lines: &mut Vec<Line<'static>>| {
        lines.push(Line::from(std::mem::take(spans)));
    };
    while index < chars.len() {
        let c = chars[index];
        if c == '\n' {
            flush(&mut spans, &mut lines);
            index += 1;
        } else if c == '"' {
            let mut end = index + 1;
            while end < chars.len() && chars[end] != '"' {
                end += if chars[end] == '\\' { 2 } else { 1 };
            }
            let end = (end + 1).min(chars.len());
            let literal: String = chars[index..end].iter().collect();
            let is_key = chars[end..].iter().find(|c| !c.is_whitespace()) == Some(&':');
            let token = if is_key {
                Token::SyntaxVariable
            } else {
                Token::SyntaxString
            };
            spans.push(Span::styled(literal, theme.style(token)));
            index = end;
        } else if c.is_ascii_digit() || c == '-' {
            let end = chars[index..]
                .iter()
                .position(|c| !(c.is_ascii_digit() || matches!(c, '-' | '+' | '.' | 'e' | 'E')))
                .map_or(chars.len(), |at| index + at);
            spans.push(Span::styled(
                chars[index..end].iter().collect::<String>(),
                theme.style(Token::SyntaxNumber),
            ));
            index = end;
        } else if c.is_ascii_alphabetic() {
            let end = chars[index..]
                .iter()
                .position(|c| !c.is_ascii_alphabetic())
                .map_or(chars.len(), |at| index + at);
            spans.push(Span::styled(
                chars[index..end].iter().collect::<String>(),
                theme.style(Token::SyntaxKeyword),
            ));
            index = end;
        } else if matches!(c, '{' | '}' | '[' | ']' | ',' | ':') {
            spans.push(Span::styled(
                c.to_string(),
                theme.style(Token::SyntaxPunctuation),
            ));
            index += 1;
        } else {
            spans.push(Span::raw(c.to_string()));
            index += 1;
        }
    }
    flush(&mut spans, &mut lines);
    lines
}

/// The call's arguments, one `key: value` entry each with continuation lines two in, values capped at 4096 characters
/// (a call with no display, expanded). Rows wrap two columns in, as Node's `Text(detail, 2, 0)` draws them.
fn args_rows(args: &Value, ctx: &Ctx<'_>, width: usize) -> Vec<Line<'static>> {
    let Value::Object(map) = args else {
        return Vec::new();
    };
    let theme = ctx.theme;
    let pad = Span::raw("  ");
    let options = WrapOptions::with(vec![pad.clone()], vec![pad.clone()]);
    let room = u16::try_from(width.saturating_sub(2))
        .unwrap_or(u16::MAX)
        .max(1);
    let mut rows = Vec::new();
    for (name, value) in map {
        let key = vec![
            Span::styled(
                sanitize_terminal_text(name),
                theme.style(Token::SyntaxVariable),
            ),
            Span::styled(":", theme.style(Token::SyntaxPunctuation)),
            Span::raw(" "),
        ];
        let body: Vec<Line<'static>> = match value {
            Value::String(text) => {
                let cut = clip_text(
                    &text.replace('\t', "   ").replace('\r', ""),
                    EXPANDED_VALUE_CHARS,
                );
                sanitize_terminal_text(&cut)
                    .split('\n')
                    .map(|line| {
                        Line::from(Span::styled(
                            line.to_string(),
                            theme.style(Token::SyntaxString),
                        ))
                    })
                    .collect()
            }
            other => {
                let text =
                    serde_json::to_string_pretty(other).unwrap_or_else(|_| other.to_string());
                json_spans(
                    &sanitize_terminal_text(&clip_text(
                        &text.replace('\t', "   "),
                        EXPANDED_VALUE_CHARS,
                    )),
                    ctx,
                )
            }
        };
        for (index, row) in body.into_iter().enumerate() {
            let mut spans = if index == 0 {
                key.clone()
            } else {
                vec![pad.clone()]
            };
            spans.extend(row.spans);
            rows.extend(
                wrap_line(&Line::from(spans), room, &options)
                    .into_iter()
                    .map(|row| truncate_line(&row, width)),
            );
        }
    }
    rows
}

// ---------------------------------------------------------------------------------------------------------------
// The result block
// ---------------------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Preview {
    Head,
    Tail,
}

enum Body {
    None,
    /// Raw output: sanitized and coloured here.
    Raw {
        text: String,
        shell: bool,
        language: Option<&'static str>,
    },
    /// Pre-styled lines (diffs, lists, fields).
    Lines(Vec<StyledLine>),
    /// A body the collapsed row does not draw, known only by its line count: a summary-only row needs to know there is
    /// more, not to colour it.
    Count(usize),
}

struct ResultSpec {
    summary: String,
    /// The summary already styled (`+4 -1` in the diff colours), drawn unless the row failed or stopped.
    styled_summary: Option<Vec<Span<'static>>>,
    summary_token: Option<Token>,
    /// Lines of the whole body when `body` holds less of it (`totalLines`), for `+K lines`.
    total_lines: Option<usize>,
    failed: bool,
    stopped: Option<bool>,
    body: Body,
    max: Option<usize>,
    preview: Preview,
    spill: Option<(String, String)>,
    open: bool,
    /// Host notices of a shell call, drawn under the result even while it is collapsed.
    notes: Vec<String>,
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
            Span::raw(INDENT)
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

/// `resultBlock`: the `⎿` summary row, then the body under the collapse rules.
fn result_rows(spec: ResultSpec, ctx: &Ctx<'_>) -> Vec<Row> {
    let theme = ctx.theme;
    let summary = spec.summary;
    let stopped = spec
        .stopped
        .unwrap_or(spec.failed && is_stopped_summary(&summary));
    let error = spec.failed && !stopped;
    let color = if stopped || error {
        Token::Error
    } else {
        Token::ToolOutput
    };
    let summary_color = if stopped || error {
        color
    } else {
        spec.summary_token.unwrap_or(color)
    };
    let mut rows: Vec<Row> = Vec::new();
    if !summary.is_empty() {
        let wrap = error || stopped;
        let text = if error && !has_failure_word(&summary) {
            format!("Error: {summary}")
        } else if stopped {
            strip_error_prefix(&summary).to_string()
        } else {
            summary.clone()
        };
        let line = match spec.styled_summary {
            Some(spans) if !error && !stopped => Line::from(spans),
            _ => Line::from(Span::styled(text, theme.style(summary_color))),
        };
        rows.push(Row {
            lead: Some(Row::gutter(ctx)),
            line,
            wrap,
            link: None,
        });
    }

    // The body as styled rows, coloured only where shown by the caller's use.
    let mut counted = 0usize;
    let body: Vec<StyledLine> = match spec.body {
        Body::None => Vec::new(),
        Body::Count(lines) => {
            counted = lines;
            Vec::new()
        }
        Body::Lines(lines) => lines,
        Body::Raw {
            text,
            shell,
            language,
        } => {
            let shown = if shell {
                overwrite_carriage_returns(&text)
            } else {
                std::borrow::Cow::Borrowed(text.as_str())
            };
            if shell && let Some(lines) = sgr_lines(&shown, theme.style(color)) {
                lines.into_iter().map(StyledLine::plain).collect()
            } else if shell {
                shell_body(&body_lines(&shown), color, ctx)
            } else {
                let raw = body_lines(&text);
                let painted = (!error && !stopped)
                    .then_some(language)
                    .flatten()
                    .map(|language| highlight(&raw.join("\n"), language, ctx))
                    .filter(|lines| lines.len() == raw.len());
                match painted {
                    Some(lines) => lines.into_iter().map(StyledLine::plain).collect(),
                    None => raw
                        .iter()
                        .map(|line| {
                            StyledLine::plain(Line::from(Span::styled(
                                line.clone(),
                                theme.style(color),
                            )))
                        })
                        .collect(),
                }
            }
        }
    };

    if spec.open {
        for line in body {
            let lead = Row::lead(&rows, ctx);
            rows.push(Row {
                lead: Some(lead),
                line: line.line,
                wrap: true,
                link: line.link,
            });
        }
        if let Some((label, path)) = spec.spill {
            let meta = &ctx.store.session.meta;
            let label = sanitize_terminal_text(&label).replace(['\n', '\t'], " ");
            let shown = clip(&short_path(&path, &meta.cwd, meta.home.as_deref()), 300);
            rows.push(Row {
                lead: Some(Span::raw(INDENT)),
                line: Line::from(Span::styled(
                    format!("{label}: {shown}"),
                    theme.style(Token::Dim),
                )),
                wrap: true,
                link: Some(LinkSpan {
                    path,
                    col: u16::try_from(str_width(&label) + 2).unwrap_or(0),
                    width: u16::try_from(str_width(&shown)).unwrap_or(0),
                }),
            });
        }
        return rows;
    }

    // Collapsed: blank lines waste preview rows; they still count as hidden and show when expanded.
    let drawn = body.len();
    let total = drawn.max(counted).max(spec.total_lines.unwrap_or(0));
    let filled: Vec<StyledLine> = body.into_iter().filter(|line| !is_blank(line)).collect();
    let closed = usize::from(summary.is_empty() && filled.len() <= 1);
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
    let folded = hidden > 0;
    let hint = tools_expand(ctx, "expand");
    let appends_hint = if max == 0 {
        folded || spec.spill.is_some()
    } else {
        !folded && spec.spill.is_some()
    };
    if !summary.is_empty()
        && appends_hint
        && !hint.is_empty()
        && let Some(first) = rows.first_mut()
    {
        first
            .line
            .spans
            .push(Span::styled(format!(" {hint}"), theme.style(Token::Dim)));
    }
    if max == 0 && !summary.is_empty() {
        return rows;
    }
    let hidden_text = match spec.preview {
        Preview::Tail => format!(
            "+{hidden} earlier {}",
            if hidden == 1 { "line" } else { "lines" }
        ),
        Preview::Head => format!("+{}", plural(hidden, "line")),
    };
    let hint_row = |rows: &[Row]| Row {
        lead: Some(Row::lead(rows, ctx)),
        line: Line::from(Span::styled(
            join_hint(&format!("… {hidden_text}"), &hint),
            theme.style(Token::Dim),
        )),
        wrap: false,
        link: None,
    };
    if folded && spec.preview == Preview::Tail {
        let row = hint_row(&rows);
        rows.push(row);
    }
    for line in shown {
        let lead = Row::lead(&rows, ctx);
        rows.push(Row {
            lead: Some(lead),
            line: line.line,
            wrap: false,
            link: line.link,
        });
    }
    if folded && spec.preview == Preview::Head {
        let row = hint_row(&rows);
        rows.push(row);
    }
    rows
}

/// Draws rows at `width`: a row that does not wrap is cut with `…`; a wrapping row hangs under its lead. Returns the
/// lines and, per path link, the first visual row it sits on.
fn draw_rows(rows: Vec<Row>, width: usize) -> (Vec<Line<'static>>, Vec<(usize, LinkSpan, u16)>) {
    let mut lines = Vec::new();
    let mut links = Vec::new();
    let width_u16 = u16::try_from(width).unwrap_or(u16::MAX);
    for row in rows {
        let first = lines.len();
        let lead_width = row.lead.as_ref().map_or(0, |span| str_width(&span.content));
        if row.wrap {
            let options = WrapOptions::with(
                vec![row.lead.clone().unwrap_or_else(|| Span::raw(INDENT))],
                vec![Span::raw(INDENT)],
            );
            for wrapped in wrap_line(&row.line, width_u16, &options) {
                lines.push(truncate_line(&wrapped, width));
            }
        } else {
            let mut spans: Vec<Span<'static>> = row.lead.iter().cloned().collect();
            spans.extend(row.line.spans);
            lines.push(truncate_line(&Line::from(spans), width));
        }
        if let Some(link) = row.link {
            links.push((first, link, u16::try_from(lead_width).unwrap_or(0)));
        }
    }
    (lines, links)
}

// ---------------------------------------------------------------------------------------------------------------
// Blocks of a ToolDisplay
// ---------------------------------------------------------------------------------------------------------------

fn tone_token(tone: Option<&Tone>) -> Token {
    match tone {
        Some(Tone::Success) => Token::Success,
        Some(Tone::Warning) => Token::Warning,
        Some(Tone::Error) => Token::Error,
        Some(Tone::Muted) => Token::Muted,
        _ => Token::ToolOutput,
    }
}

fn plain_lines(text: &str, token: Token, ctx: &Ctx<'_>) -> Vec<StyledLine> {
    sanitize_terminal_text(text)
        .split('\n')
        .map(|line| {
            StyledLine::plain(Line::from(Span::styled(
                line.replace('\t', "   "),
                ctx.theme.style(token),
            )))
        })
        .collect()
}

fn list_item_lines(item: &ListItem, ctx: &Ctx<'_>) -> Vec<StyledLine> {
    let theme = ctx.theme;
    let mut spans = Vec::new();
    if let Some(state) = &item.state {
        spans.push(Span::styled(
            format!("{} ", glyphs::state_glyph(state)),
            theme.style(state_token(state)),
        ));
    }
    spans.push(Span::styled(
        clip(&item.text, 300),
        theme.style(tone_token(item.tone.as_ref())),
    ));
    let mut lines = vec![StyledLine::plain(Line::from(spans))];
    if let Some(detail) = &item.detail {
        for line in plain_lines(detail, Token::Muted, ctx) {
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
            .flat_map(|item| list_item_lines(item, ctx))
            .collect(),
        DisplayBlock::Fields(fields) => fields
            .entries
            .iter()
            .map(|entry| {
                StyledLine::plain(Line::from(vec![
                    Span::styled(
                        format!("{}:", clip(&entry.label, 60)),
                        theme.style(Token::Muted),
                    ),
                    Span::raw(" "),
                    Span::styled(clip(&entry.value, 300), theme.style(Token::ToolOutput)),
                ]))
            })
            .collect(),
        DisplayBlock::Text(text) => plain_lines(&text.text, tone_token(text.tone.as_ref()), ctx),
        DisplayBlock::Markdown(block) => {
            let source = sanitize_terminal_text(&block.text);
            markdown::render(
                source.trim(),
                ctx,
                markdown_width.max(1),
                Style::default(),
                0,
            )
            .lines
            .into_iter()
            .map(StyledLine::plain)
            .collect()
        }
        DisplayBlock::Path(_) => Vec::new(),
        DisplayBlock::Output(_) | DisplayBlock::Unknown { .. } => {
            plain_lines(block.text(), Token::ToolOutput, ctx)
        }
    }
}

/// The lines `block_body` draws for `block`, counted without drawing them.
fn block_line_count(block: &DisplayBlock) -> usize {
    let lines = |text: &str| text.split('\n').count();
    match block {
        DisplayBlock::Diff(block) => block
            .files
            .iter()
            .map(|file| {
                1 + if file.patch.is_empty() {
                    0
                } else {
                    lines(&file.patch)
                }
            })
            .sum(),
        DisplayBlock::List(list) => list
            .items
            .iter()
            .map(|item| 1 + item.detail.as_deref().map_or(0, lines))
            .sum(),
        DisplayBlock::Fields(fields) => fields.entries.len(),
        DisplayBlock::Markdown(block) => usize::from(!block.text.trim().is_empty()),
        DisplayBlock::Path(_) => 0,
        DisplayBlock::Text(_) | DisplayBlock::Output(_) | DisplayBlock::Unknown { .. } => {
            lines(block.text())
        }
    }
}

/// The collapsed form of file changes (`renderFileResult`): one change closes to its `+A -R` (unless the display has
/// its own outcome); several list a row per file and per failed change, then `… +N diff lines`. The diffs are drawn
/// only when expanded. `false` when the blocks are not file changes.
fn collapsed_changes(shown: &[&DisplayBlock], spec: &mut ResultSpec, ctx: &Ctx<'_>) -> bool {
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
    rows.extend(failures.iter().flat_map(|item| list_item_lines(item, ctx)));
    if diff_lines > 0 {
        let more = format!("… +{}", plural(diff_lines, "diff line"));
        rows.push(StyledLine::plain(Line::from(Span::styled(
            join_hint(&more, &tools_expand(ctx, "expand")),
            ctx.theme.style(Token::Dim),
        ))));
    }
    spec.max = Some(rows.len());
    spec.body = Body::Lines(rows);
    true
}

/// `renderDisplayResult`: the result spec of a host-built display.
fn display_result(
    tool: &Tool,
    display: &ToolDisplay,
    ctx: &Ctx<'_>,
    open: bool,
    inner: usize,
) -> ResultSpec {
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
    let spill = display
        .spill(open)
        .map(|path| (path.label.clone(), path.path.clone()));
    let outcome = display.outcome.as_ref();
    let summary = clip(
        &sanitize_terminal_text(outcome.map_or("", |outcome| outcome.text.as_str())),
        RESULT_SUMMARY_CHARS,
    );
    let tone_of_outcome = outcome.and_then(|outcome| outcome.tone.as_ref());
    let summary_token = tone_of_outcome
        .filter(|tone| **tone != Tone::Error)
        .map(|tone| tone_token(Some(tone)));
    // With an outcome the row failed only when it is toned as an error (`error: outcome.tone === "error"`).
    let failed = outcome.map_or(tool.status == ToolStatus::Failed, |outcome| {
        outcome.tone == Some(Tone::Error)
    });
    let stopped = outcome.is_some_and(Outcome::is_stopped).then_some(true);
    let mut spec = ResultSpec {
        summary,
        styled_summary: None,
        summary_token,
        total_lines: None,
        failed,
        stopped,
        body: Body::None,
        max: None,
        preview: Preview::Head,
        spill,
        open,
        notes,
    };
    // A collapsed success with a summary shows that line only: its body is counted, not drawn.
    let summary_only = !open && !failed && !spec.summary.is_empty();
    if let [only] = shown.as_slice() {
        match only {
            DisplayBlock::Output(output) => {
                spec.preview = Preview::Tail;
                spec.body = match uncoloured(&output.text, &mut spec) {
                    Some(count) => count,
                    None => Body::Raw {
                        text: output.text.clone(),
                        shell: true,
                        language: None,
                    },
                };
                return spec;
            }
            DisplayBlock::Text(text) if text.tone.is_none() => {
                if text.preview == Some(crate::protocol::display::PreviewEnd::Tail) {
                    spec.preview = Preview::Tail;
                }
                spec.body = if let Some(count) = uncoloured(&text.text, &mut spec) {
                    count
                } else {
                    let language = if tone_of_outcome.is_none() {
                        output_language(&text.text)
                    } else {
                        None
                    };
                    Body::Raw {
                        text: text.text.clone(),
                        shell: false,
                        language,
                    }
                };
                return spec;
            }
            _ => {}
        }
    }
    if !open && collapsed_changes(&shown, &mut spec, ctx) {
        return spec;
    }
    if summary_only {
        let count: usize = shown.iter().map(|block| block_line_count(block)).sum();
        spec.max = Some(0);
        if count > 0 {
            spec.body = Body::Count(count);
        }
        return spec;
    }
    let markdown_width = u16::try_from(inner.saturating_sub(INDENT.len())).unwrap_or(1);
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

/// The count of a collapsed raw body that shows none of its lines (a success closed to its summary, or with no summary
/// to its `… +N lines` hint), so it is counted instead of coloured; `None` when lines show. A hit also sets `max` 0.
fn uncoloured(text: &str, spec: &mut ResultSpec) -> Option<Body> {
    if spec.open || spec.failed || spec.max.is_some() {
        return None;
    }
    let rows = body_lines(text);
    let filled = rows.iter().filter(|row| !row.trim().is_empty()).count();
    if spec.summary.is_empty() && filled <= 1 {
        return None;
    }
    spec.max = Some(0);
    Some(Body::Count(rows.len()))
}

/// The generic result of a call with no display: its text as the body.
fn generic_result(tool: &Tool, open: bool) -> ResultSpec {
    let failed = tool.status == ToolStatus::Failed;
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
        notes: Vec::new(),
    };
    spec.body = match uncoloured(&tool.text, &mut spec) {
        Some(count) => count,
        None => Body::Raw {
            text: tool.text.clone(),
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
                .map(|line| line.replace('\t', "   "))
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
/// one-line view cuts (Node draws it at 80 columns to tell), or sub-lines folded behind their count.
pub fn has_hidden_content(tool: &Tool) -> bool {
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
                                > REASON_PROBE_WIDTH.saturating_sub(2)
                    })
            }
            None => display
                .reason
                .as_deref()
                .is_some_and(|reason| reason_is_cut(reason, REASON_PROBE_WIDTH)),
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
    if draws_nothing(tool) {
        return CellLayout::default();
    }
    let open = expanded(cell, ctx);
    let pad = output_pad(ctx).min(usize::from(width) / 2);
    let total = usize::from(width);
    let inner = total.saturating_sub(2 * pad).max(1);
    let display = tool.data.display.as_ref();

    let (header, header_path) = render_header(tool, ctx, open, inner);
    let mut lines: Vec<Line<'static>> = vec![header];
    if let Some(display) = display {
        lines.extend(subject_rows(display, ctx, open, inner));
        if let Some(list) = reason_list(display) {
            lines.extend(query_reason_rows(list, ctx, open, inner));
        } else if let Some(reason) = &display.reason {
            lines.extend(reason_rows(reason, ctx, open, inner));
        }
    } else if open && let Some(args) = &tool.data.arguments {
        lines.extend(args_rows(args, ctx, inner));
    }

    // Progress (`3/10 (30%) · message`) is carried by the contract; the Node row does not draw it, this one does.
    if tool.status == ToolStatus::Running
        && let Some(progress) = &tool.data.progress
    {
        lines.push(truncate_line(
            &Line::from(Span::styled(
                format!("{INDENT}{}", sanitize_terminal_text(&progress.text())),
                ctx.theme.style(Token::Dim),
            )),
            inner,
        ));
    }

    let mut links: Vec<(usize, LinkSpan, u16)> = Vec::new();
    if has_result(tool) {
        let mut spec = match display {
            Some(display) => display_result(tool, display, ctx, open, inner),
            None => generic_result(tool, open),
        };
        let notes = std::mem::take(&mut spec.notes);
        let rows = result_rows(spec, ctx);
        let (result_lines, result_links) = draw_rows(rows, inner);
        let offset = lines.len();
        links.extend(
            result_links
                .into_iter()
                .map(|(row, link, lead)| (row + offset, link, lead)),
        );
        lines.extend(result_lines);
        lines.extend(note_rows(&notes, ctx, inner));
    }

    let band = band_style(tool, ctx);
    let animated = animation(tool, ctx).is_some();
    let mut layout = CellLayout::from_lines(
        lines
            .into_iter()
            .map(|line| finish_line(line, pad, total, band))
            .collect(),
    );

    layout.animated = animated.then_some(0..1);

    // Images of the result: a spacer row, then one block per image, when the terminal shows them.
    let settings = &ctx.store.session.meta.settings;
    if settings.show_images && ctx.store.session.meta.terminal.images {
        for block in tool.data.content.iter().flatten() {
            if let ContentBlock::Image(image) = block {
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

    let toggles = has_hidden_content(tool);
    if toggles {
        let rows = layout.lines.len();
        for row in 1..rows {
            layout.push_region(CellRegion::row(row, Target::ToggleCell(cell.id.clone())));
        }
    }
    for (row, link, lead) in links {
        layout.push_region(CellRegion {
            row,
            col: u16::try_from(pad)
                .unwrap_or(0)
                .saturating_add(lead)
                .saturating_add(link.col),
            width: link.width,
            target: Target::Path {
                path: link.path,
                line: None,
            },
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
                line: None,
            },
            hover: HoverStyle::Underline,
            tooltip: None,
        });
    }
    layout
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
    let pad = output_pad(ctx).min(usize::from(width) / 2);
    let total = usize::from(width);
    let inner = total.saturating_sub(2 * pad).max(1);
    let (spans, _) = header_parts(tool, ctx, expanded(cell, ctx), inner);
    // The clock changes width as it counts (`9.8s`, `10s`), and the summary is cut to what the clock leaves. Only the
    // clock and the band's fill may differ from the row drawn last time, else the cell lays out again.
    let (_clock, rest) = spans.split_last()?;
    let line = finish_line(Line::from(spans.clone()), pad, total, band_style(tool, ctx));
    let kept = rest.len() + 1;
    let unchanged = line.spans.len() == old[0].spans.len()
        && spans_width(&spans) <= inner
        && line.spans[..kept]
            .iter()
            .zip(&old[0].spans[..kept])
            .all(|(new, old)| new.content == old.content);
    unchanged.then(|| vec![line])
}

/// A running call's header changes on its own: the running light's green ramp every 200 ms while animation runs,
/// else the clock once a second; nothing while it waits for its run to start (no clock). An unfocused terminal slows
/// the light to `UNFOCUSED_DECOR` and keeps the clock counting. The tick joins the layout cache key.
pub fn animation(tool: &Tool, ctx: &Ctx<'_>) -> Option<(u64, Duration)> {
    let wall = ctx.wall_ms.max(0.0);
    let light = shown_state(tool, ctx);
    if tool.status == ToolStatus::Running && run_is_over(ctx) {
        return None;
    }
    let interval = glyphs::SPINNER_INTERVAL.as_millis() as f64;
    let slowed = |next: Duration| {
        if ctx.focused {
            next
        } else {
            glyphs::next_step(wall, glyphs::decor_every(false, glyphs::SPINNER_INTERVAL))
        }
    };
    if tool.status != ToolStatus::Running {
        // A call that just finished: its done light settles, then the layout stops changing. A finished call is never
        // on the clock otherwise, whatever state its display names.
        if light != UiState::Done {
            return None;
        }
        let next = light_frame_in(&light, light_options(tool, &light, ctx))?;
        return Some((
            (wall / interval) as u64,
            slowed(next).max(Duration::from_millis(1)),
        ));
    }
    let started = tool.data.started_at?;
    if let Some(next) = light_frame_in(&light, light_options(tool, &light, ctx)) {
        return Some((
            (wall / interval) as u64,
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
mod tests {
    use super::*;
    use std::time::Instant;

    use serde_json::json;

    use crate::store::transcript::CellBody;
    use crate::store::{CellId, Store};
    use crate::theme::Theme;

    fn cell_of(tool: Value) -> Cell {
        let tool: Tool =
            serde_json::from_value(tool).unwrap_or_else(|error| panic!("tool: {error}"));
        Cell {
            id: CellId::Tool(tool.tool_call_id.clone()),
            key: Default::default(),
            rev: 1,
            toggled: false,
            body: CellBody::Tool(Box::new(tool)),
        }
    }

    struct Rendered {
        rows: Vec<String>,
        layout: CellLayout,
    }

    fn render_with(
        cell: &Cell,
        width: u16,
        wall_ms: f64,
        tweak: impl FnOnce(&mut Store),
    ) -> Rendered {
        let mut store = Store::default();
        tweak(&mut store);
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, Instant::now(), wall_ms);
        let CellBody::Tool(tool) = &cell.body else {
            panic!("not a tool");
        };
        let layout = layout(cell, tool, &ctx, width);
        let rows = layout
            .lines
            .iter()
            .map(|line| {
                line.spans
                    .iter()
                    .map(|span| span.content.as_ref())
                    .collect::<String>()
                    .trim_end()
                    .to_string()
            })
            .collect();
        Rendered { rows, layout }
    }

    fn render(cell: &Cell, width: u16) -> Rendered {
        render_with(cell, width, 0.0, |_| {})
    }

    fn open(mut cell: Cell) -> Cell {
        cell.toggled = true;
        cell
    }

    fn bash_tool(extra: Value) -> Value {
        let mut tool = json!({
            "toolCallId": "t1", "toolName": "bash", "status": "completed", "text": "", "durationMs": 3400.0,
            "display": {
                "title": "Bash", "summary": "cargo test", "meta": ["timeout 60s"],
                "outcome": { "text": "42 passed" },
                "blocks": [{ "type": "output", "command": "cargo test", "exitCode": 0,
                    "text": "running 42 tests\n...\ntest result: ok" }]
            }
        });
        if let (Some(base), Some(extra)) = (tool.as_object_mut(), extra.as_object()) {
            for (key, value) in extra {
                base.insert(key.clone(), value.clone());
            }
        }
        tool
    }

    #[test]
    fn success_with_a_summary_closes_to_the_summary_and_a_hint() {
        let rendered = render(&cell_of(bash_tool(json!({}))), 80);
        assert_eq!(
            rendered.rows,
            vec![
                " ◉ Bash(cargo test) · timeout 60s · 3.4s",
                "   ⎿  42 passed (ctrl+o or click to expand)",
            ]
        );
    }

    #[test]
    fn expanded_success_hangs_the_body_under_the_gutter() {
        let rendered = render(&open(cell_of(bash_tool(json!({})))), 80);
        assert_eq!(
            rendered.rows,
            vec![
                " ◉ Bash(cargo test) · timeout 60s · 3.4s",
                "   ⎿  42 passed",
                "      running 42 tests",
                "      ...",
                "      test result: ok",
            ]
        );
    }

    #[test]
    fn hint_names_only_what_works() {
        let cell = cell_of(bash_tool(json!({})));
        let no_mouse = render_with(&cell, 80, 0.0, |store| store.app.mouse_capture = false);
        assert_eq!(no_mouse.rows[1], "   ⎿  42 passed (ctrl+o to expand)");
    }

    #[test]
    fn failure_shows_five_tail_lines_with_an_earlier_count() {
        let output: String = (1..=20).map(|i| format!("line {i}\n")).collect();
        let tool = bash_tool(json!({
            "status": "failed",
            "display": {
                "title": "Bash", "summary": "make",
                "outcome": { "text": "exit 2", "tone": "error" },
                "blocks": [{ "type": "output", "text": output, "exitCode": 2 }]
            }
        }));
        let rows = render(&cell_of(tool), 80).rows;
        assert_eq!(rows[0], " ⊗ Bash(make) · 3.4s");
        assert_eq!(rows[1], "   ⎿  Error: exit 2");
        assert!(
            rows[2].contains("… +15 earlier lines (ctrl+o or click to expand)"),
            "{rows:?}"
        );
        assert_eq!(
            &rows[3..],
            &[
                "      line 16",
                "      line 17",
                "      line 18",
                "      line 19",
                "      line 20",
            ]
        );
    }

    #[test]
    fn short_failure_shows_the_whole_body() {
        let tool = bash_tool(json!({
            "status": "failed",
            "display": {
                "title": "Bash", "outcome": { "text": "failed to run", "tone": "error" },
                "blocks": [{ "type": "output", "text": "a\nb\nc\nd\ne\nf\ng\nh" }]
            }
        }));
        let rows = render(&cell_of(tool), 80).rows;
        assert_eq!(rows.len(), 1 + 1 + 8, "{rows:?}");
        assert_eq!(rows[1], "   ⎿  failed to run");
        assert!(!rows.iter().any(|row| row.contains("to expand")));
    }

    #[test]
    fn without_a_summary_one_output_line_shows_and_many_fold() {
        let one = json!({
            "toolCallId": "t2", "toolName": "read", "status": "completed", "text": "",
            "display": { "title": "Read", "summary": "a.txt", "blocks": [{ "type": "output", "text": "only line" }] }
        });
        assert_eq!(render(&cell_of(one), 60).rows[1], "   ⎿  only line");
        let many = json!({
            "toolCallId": "t3", "toolName": "read", "status": "completed", "text": "",
            "display": { "title": "Read", "blocks": [{ "type": "output", "text": "a\nb\nc" }] }
        });
        let rows = render(&cell_of(many), 60).rows;
        assert_eq!(
            rows[1],
            "   ⎿  … +3 earlier lines (ctrl+o or click to expand)"
        );
        assert_eq!(rows.len(), 2);
    }

    #[test]
    fn stopped_calls_use_the_stopped_light_and_drop_the_error_prefix() {
        let tool = json!({
            "toolCallId": "t4", "toolName": "bash", "status": "failed", "text": "",
            "display": { "title": "Bash", "summary": "sleep 99", "outcome": { "text": "Error: aborted", "tone": "error" }, "blocks": [] }
        });
        let rows = render(&cell_of(tool), 60).rows;
        assert_eq!(rows[0], " ⊘ Bash(sleep 99)");
        assert_eq!(rows[1], "   ⎿  aborted");
    }

    #[test]
    fn running_light_clock_and_waiting() {
        let running = json!({
            "toolCallId": "t5", "toolName": "bash", "status": "running", "text": "", "startedAt": 1000.0,
            "display": { "title": "Bash", "summary": "npm test", "blocks": [] }
        });
        let rows = render_with(&cell_of(running.clone()), 60, 4300.0, |_| {}).rows;
        assert_eq!(rows[0], " ⏺ Bash(npm test) · 3.3s");
        assert_eq!(rows.len(), 1);
        let waiting = json!({
            "toolCallId": "t6", "toolName": "bash", "status": "running", "text": "",
            "display": { "title": "Bash", "blocks": [] }
        });
        assert_eq!(render(&cell_of(waiting), 60).rows[0], " ◐ Bash · waiting");
    }

    #[test]
    fn fast_calls_show_no_duration_and_waits_follow_the_time() {
        let fast = bash_tool(json!({ "durationMs": 400.0 }));
        assert_eq!(
            render(&cell_of(fast), 80).rows[0],
            " ◉ Bash(cargo test) · timeout 60s"
        );
        let waited = bash_tool(json!({ "details": { "checkMs": 1200.0, "queuedMs": 100.0 } }));
        assert!(render(&cell_of(waited), 80).rows[0].ends_with("· 3.4s · checks 1.2s"));
    }

    #[test]
    fn meta_drops_before_the_summary_is_cut_and_the_time_stays() {
        let tool = bash_tool(json!({}));
        let rows = render(&cell_of(tool.clone()), 34).rows;
        assert_eq!(rows[0], " ◉ Bash(cargo test) · 3.4s");
        let long = json!({
            "toolCallId": "t7", "toolName": "bash", "status": "completed", "text": "", "durationMs": 2000.0,
            "display": { "title": "Bash", "summary": "a very long command line that does not fit the row", "meta": ["background"], "blocks": [] }
        });
        let rows = render(&cell_of(long), 30).rows;
        assert!(
            rows[0].ends_with("… · 2s") || rows[0].ends_with(") · 2s"),
            "{rows:?}"
        );
        assert!(str_width(&rows[0]) <= 30, "{rows:?}");
    }

    #[test]
    fn sub_lines_fold_above_four() {
        let subjects: Vec<String> = (1..=6).map(|i| format!("query {i}")).collect();
        let tool = json!({
            "toolCallId": "t8", "toolName": "search", "status": "completed", "text": "",
            "display": { "title": "Search", "subjects": subjects, "blocks": [] }
        });
        let rows = render(&cell_of(tool.clone()), 60).rows;
        assert_eq!(rows[1], "   query 1");
        assert_eq!(rows[3], "   query 3");
        assert_eq!(rows[4], "   … +3 more (ctrl+o or click to expand)");
        let open_rows = render(&open(cell_of(tool)), 60).rows;
        assert_eq!(open_rows.len(), 7);
        let four = json!({
            "toolCallId": "t9", "toolName": "search", "status": "completed", "text": "",
            "display": { "title": "Search", "subjects": ["1", "2", "3", "4"], "blocks": [] }
        });
        assert_eq!(render(&cell_of(four), 60).rows.len(), 5);
    }

    #[test]
    fn reason_row_is_one_line_collapsed_and_wrapped_open() {
        let reason = "Check that the change compiles and passes before moving on to the next step";
        let tool = json!({
            "toolCallId": "t10", "toolName": "bash", "status": "completed", "text": "",
            "display": { "title": "Bash", "reason": reason, "blocks": [] }
        });
        let rows = render(&cell_of(tool.clone()), 40).rows;
        assert!(rows[1].starts_with("   ↳ Check that"), "{rows:?}");
        assert!(rows[1].ends_with('…'), "{rows:?}");
        assert!(rows[2].contains("… +"), "{rows:?}");
        let open_rows = render(&open(cell_of(tool)), 40).rows;
        assert!(open_rows.len() >= 3);
        assert!(open_rows.iter().all(|row| str_width(row) <= 40));
        assert!(open_rows.last().is_some_and(|row| row.contains("step")));
    }

    #[test]
    fn diff_blocks_show_heads_and_toggle_to_the_patch() {
        let tool = json!({
            "toolCallId": "t11", "toolName": "file", "status": "completed", "text": "", "durationMs": 20.0,
            "display": {
                "title": "File", "summary": "edit src/a.rs", "outcome": { "text": "Applied 1 change" },
                "blocks": [{ "type": "diff", "text": "x", "files": [{
                    "path": "src/a.rs", "operation": "modify", "additions": 1, "removals": 1,
                    "patch": "@@ -1 +1 @@\n-old\n+new" }] }]
            }
        });
        let collapsed = render(&cell_of(tool.clone()), 70);
        assert_eq!(
            collapsed.rows[1],
            "   ⎿  Applied 1 change (ctrl+o or click to expand)"
        );
        let expanded = render(&open(cell_of(tool)), 70);
        assert_eq!(expanded.rows[2], "      modify src/a.rs +1 -1");
        assert_eq!(expanded.rows[3], "      @@ -1 +1 @@");
        assert_eq!(expanded.rows[4], "      -old");
        assert_eq!(expanded.rows[5], "      +new");
        let path = expanded
            .layout
            .regions
            .iter()
            .find(|region| matches!(region.target, Target::Path { .. }))
            .unwrap_or_else(|| panic!("a path region"));
        assert_eq!((path.row, path.col, path.width), (2, 6 + 7, 8));
    }

    #[test]
    fn list_fields_and_unknown_blocks_use_their_forms() {
        let tool = json!({
            "toolCallId": "t12", "toolName": "agent", "status": "completed", "text": "",
            "display": { "title": "Agent", "blocks": [
                { "type": "list", "text": "x", "items": [
                    { "text": "first", "state": "done" }, { "text": "second", "state": "failed", "detail": "why" } ] },
                { "type": "fields", "text": "x", "entries": [{ "label": "model", "value": "m1" }] },
                { "type": "sparkline", "text": "fallback text" } ] }
        });
        let rows = render(&open(cell_of(tool)), 60).rows;
        assert_eq!(rows[1], "   ⎿  ✓ first");
        assert_eq!(rows[2], "      ✗ second");
        assert_eq!(rows[3], "        why");
        assert_eq!(rows[4], "      model: m1");
        assert_eq!(rows[5], "      fallback text");
    }

    #[test]
    fn saved_output_path_shows_only_when_expanded() {
        let tool = bash_tool(json!({
            "display": {
                "title": "Bash", "summary": "x", "outcome": { "text": "exit 0" },
                "blocks": [
                    { "type": "output", "text": "out" },
                    { "type": "path", "text": "saved", "label": "saved", "path": "/tmp/full.log" } ]
            }
        }));
        let collapsed = render(&cell_of(tool.clone()), 80).rows;
        assert_eq!(collapsed[1], "   ⎿  exit 0 (ctrl+o or click to expand)");
        let expanded = render(&open(cell_of(tool)), 80);
        assert_eq!(
            expanded.rows.last().map(String::as_str),
            Some("      saved: /tmp/full.log")
        );
    }

    #[test]
    fn generic_call_has_a_key_value_header_and_plain_output() {
        let tool = json!({
            "toolCallId": "t13", "toolName": "mcp__octocode__localSearch", "status": "completed",
            "text": "one\ntwo", "durationMs": 10.0,
            "arguments": { "queries": [{ "pattern": "foo", "path": "src" }, { "pattern": "foo", "path": "src" }], "reason": "why" }
        });
        let rows = render(&cell_of(tool.clone()), 70).rows;
        assert_eq!(rows[0], " ◉ localSearch(foo in src) · octocode");
        assert_eq!(rows[1], "   ⎿  … +2 lines (ctrl+o or click to expand)");
        let open_rows = render(&open(cell_of(tool)), 70).rows;
        assert_eq!(open_rows[1], "   queries: [");
        assert!(
            open_rows.iter().any(|row| row == "   ⎿  one"),
            "{open_rows:?}"
        );
        assert!(
            open_rows.iter().any(|row| row == "      two"),
            "{open_rows:?}"
        );
        let plain = json!({
            "toolCallId": "t14", "toolName": "custom", "status": "completed", "text": "", "hint": "x",
            "arguments": { "a": 1, "b": "two" }
        });
        assert_eq!(render(&cell_of(plain), 70).rows[0], " ◉ custom(a=1 b=two)");
    }

    #[test]
    fn json_output_is_highlighted_as_a_language_when_nothing_else_applies() {
        let tool = json!({
            "toolCallId": "t15", "toolName": "x", "status": "failed", "text": "{\"a\": 1}"
        });
        let rows = render(&cell_of(tool), 60).rows;
        assert_eq!(rows[1], "   ⎿  {\"a\": 1}");
    }

    #[test]
    fn progress_and_sanitized_text() {
        let tool = json!({
            "toolCallId": "t16", "toolName": "bash", "status": "completed", "text": "",
            "display": { "title": "Ba\u{1b}]0;x\u{7}sh", "summary": "ls\u{1b}[31m red", "blocks": [] }
        });
        assert_eq!(render(&cell_of(tool), 60).rows[0], " ◉ Bash(ls red)");
    }

    #[test]
    fn every_row_toggles_and_the_header_is_registered_last() {
        let cell = cell_of(bash_tool(json!({})));
        let rendered = render(&cell, 80);
        let toggles: Vec<usize> = rendered
            .layout
            .regions
            .iter()
            .filter(|region| matches!(region.target, Target::ToggleCell(_)))
            .map(|region| region.row)
            .collect();
        assert_eq!(toggles, vec![1, 0]);
        let running = json!({
            "toolCallId": "t17", "toolName": "bash", "status": "running", "text": "", "startedAt": 1.0,
            "display": { "title": "Bash", "blocks": [] }
        });
        assert!(
            render(&cell_of(running), 60).layout.regions.is_empty(),
            "nothing to expand yet"
        );
    }

    #[test]
    fn narrow_and_wide_widths_never_overflow() {
        let tool = json!({
            "toolCallId": "t18", "toolName": "bash", "status": "failed", "text": "", "durationMs": 5000.0,
            "display": {
                "title": "日本語ツール", "summary": "コマンド😀😀😀 --flag", "meta": ["メタ"],
                "reason": "理由の説明がここに入ります。😀",
                "outcome": { "text": "終了コード 1 エラーが発生しました", "tone": "error" },
                "blocks": [{ "type": "output", "text": "出力行その一\n出力行その二 😀😀😀😀😀😀\nsecond" }]
            }
        });
        for width in [1u16, 4, 10, 20, 33, 80] {
            for cell in [cell_of(tool.clone()), open(cell_of(tool.clone()))] {
                for row in render(&cell, width).layout.lines {
                    let text: String = row.spans.iter().map(|s| s.content.as_ref()).collect();
                    assert!(str_width(&text) <= usize::from(width), "{width}: {text:?}");
                }
            }
        }
    }

    #[test]
    fn output_pad_and_bands_follow_the_host_settings() {
        let cell = cell_of(bash_tool(json!({})));
        let flush = render_with(&cell, 60, 0.0, |store| {
            store.session.meta.settings.output_pad = 0;
        });
        assert!(flush.rows[0].starts_with("◉ Bash"));
        let banded = render_with(&cell, 60, 0.0, |store| {
            store.session.meta.settings.tool_bands = true;
        });
        assert!(
            banded.layout.lines[0]
                .spans
                .iter()
                .all(|span| span.style.bg.is_some())
        );
        assert_eq!(
            banded.layout.lines[0]
                .spans
                .iter()
                .map(|s| str_width(&s.content))
                .sum::<usize>(),
            60
        );
        let plain = render(&cell, 60);
        assert!(
            plain.layout.lines[0]
                .spans
                .iter()
                .all(|span| span.style.bg.is_none())
        );
    }

    #[test]
    fn animation_ticks_the_light_or_the_clock() {
        let running = json!({
            "toolCallId": "t19", "toolName": "bash", "status": "running", "text": "", "startedAt": 1000.0,
            "display": { "title": "Bash", "blocks": [] }
        });
        let cell = cell_of(running);
        let CellBody::Tool(tool) = &cell.body else {
            panic!("not a tool");
        };
        let store = Store::default();
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, Instant::now(), 1450.0);
        let (tick, next) = animation(tool, &ctx).unwrap_or_else(|| panic!("animates"));
        assert_eq!((tick, next), (7, Duration::from_millis(150)));
        let mut reduced = ctx;
        reduced.reduced_motion = true;
        let (tick, next) = animation(tool, &reduced).unwrap_or_else(|| panic!("clock"));
        assert_eq!((tick, next), (0, Duration::from_millis(550)));
        // Unfocused, the light slows to the 500 ms grid (1450 ms is 50 ms short of 1500).
        let mut unfocused = ctx;
        unfocused.focused = false;
        let (_, slow) = animation(tool, &unfocused).unwrap_or_else(|| panic!("slows"));
        assert_eq!(slow, Duration::from_millis(50));
        let mut still = unfocused;
        still.reduced_motion = true;
        assert!(
            animation(tool, &still).is_some(),
            "the clock keeps counting"
        );
        let done = cell_of(bash_tool(json!({})));
        let CellBody::Tool(done) = &done.body else {
            panic!("not a tool");
        };
        assert!(animation(done, &ctx).is_none());
    }

    #[test]
    fn shell_output_keeps_sgr_colours_and_drops_links_and_titles() {
        let tool = json!({
            "toolCallId": "t22", "toolName": "bash", "status": "completed", "text": "",
            "display": { "title": "Bash", "outcome": { "text": "exit 0" }, "blocks": [{ "type": "output",
                "text": "\u{1b}[31mred\u{1b}[0m ok \u{1b}]8;;http://evil\u{7}link\u{1b}]8;;\u{7}\u{1b}]0;title\u{7}" }] }
        });
        let rendered = render(&open(cell_of(tool)), 60);
        assert_eq!(rendered.rows[2], "      red ok link");
        assert!(
            rendered
                .rows
                .iter()
                .all(|row| !row.contains('\u{1b}') && !row.contains("evil"))
        );
        let colour = rendered.layout.lines[2]
            .spans
            .iter()
            .find(|span| span.content.contains("red"))
            .and_then(|span| span.style.fg);
        assert_eq!(colour, Some(ratatui::style::Color::Red));
    }

    /// The MCP tool-name split follows the table TypeScript tests too: server up to the first `__`, the tool the rest.
    #[test]
    fn mcp_tool_names_split_as_the_shared_table_says() {
        let table: Vec<Value> = serde_json::from_str(include_str!(
            "../../../../../packages/common/test/fixtures/mcp-tool-names.json"
        ))
        .unwrap_or_else(|error| panic!("{error}"));
        assert!(!table.is_empty());
        for row in table {
            let name = row["name"].as_str().unwrap_or_else(|| panic!("{row}"));
            let expected = match (row["server"].as_str(), row["tool"].as_str()) {
                (Some(server), Some(tool)) => (tool.to_string(), Some(server.to_string())),
                _ => (name.to_string(), None),
            };
            assert_eq!(split_tool_name(name), expected, "{name}");
        }
    }

    /// A carriage return redraws its line, as a terminal shows it: a progress bar leaves its last state, coloured or
    /// not, instead of a row per step.
    #[test]
    fn shell_output_keeps_only_the_last_state_of_a_redrawn_line() {
        for (id, text) in [
            ("t23", "get 10%\rget 50%\rget 100%\r\ndone"),
            ("t24", "\u{1b}[32mget 10%\rget 100%\u{1b}[0m\r\ndone"),
        ] {
            let tool = json!({
                "toolCallId": id, "toolName": "bash", "status": "completed", "text": "",
                "display": { "title": "Bash", "outcome": { "text": "exit 0" }, "blocks": [{ "type": "output",
                    "text": text }] }
            });
            let rendered = render(&open(cell_of(tool)), 60);
            assert_eq!(
                rendered.rows[2], "      get 100%",
                "{text:?}: {:?}",
                rendered.rows
            );
            assert_eq!(
                rendered.rows[3], "      done",
                "{text:?}: {:?}",
                rendered.rows
            );
        }
    }

    #[test]
    fn running_progress_shows_under_the_header() {
        let tool = json!({
            "toolCallId": "t21", "toolName": "bash", "status": "running", "text": "", "startedAt": 1000.0,
            "progress": { "progress": 3.0, "total": 10.0, "message": "indexing" },
            "display": { "title": "Index", "blocks": [] }
        });
        let rows = render_with(&cell_of(tool), 60, 2000.0, |_| {}).rows;
        assert_eq!(rows[1], "      3/10 (30%) · indexing");
    }

    #[test]
    fn not_run_calls_are_stopped() {
        let tool = json!({
            "toolCallId": "t20", "toolName": "bash", "status": "failed", "text": "Not run", "notRun": true,
            "display": { "title": "Bash", "outcome": { "text": "Not run", "tone": "error" }, "blocks": [] }
        });
        let cell = cell_of(tool);
        let CellBody::Tool(tool) = &cell.body else {
            panic!("not a tool");
        };
        assert_eq!(state(tool), UiState::Stopped);
    }

    fn tool_of(cell: &Cell) -> &Tool {
        match &cell.body {
            CellBody::Tool(tool) => tool,
            _ => panic!("not a tool"),
        }
    }

    /// The layout's lines drawn into a buffer `width` wide, as the transcript draws a cell's rows.
    fn draw(layout: &CellLayout, width: u16) -> ratatui::buffer::Buffer {
        let height = u16::try_from(layout.lines.len()).unwrap_or(u16::MAX).max(1);
        let area = ratatui::layout::Rect::new(0, 0, width, height);
        let mut buf = ratatui::buffer::Buffer::empty(area);
        for (row, line) in layout.lines.iter().enumerate() {
            let y = u16::try_from(row).unwrap_or(u16::MAX);
            buf.set_line(0, y, line, width);
        }
        buf
    }

    /// A buffer row's text: a wide glyph once, without the cell it hides.
    fn buffer_row(buf: &ratatui::buffer::Buffer, y: u16) -> String {
        let mut text = String::new();
        let mut x = 0;
        while x < buf.area.width {
            let symbol = buf[(x, y)].symbol();
            text.push_str(symbol);
            x += u16::try_from(str_width(symbol).max(1)).unwrap_or(1);
        }
        text.trim_end().to_string()
    }

    fn file_change(path: &str, additions: u64, removals: u64) -> Value {
        json!({ "path": path, "operation": "modify", "additions": additions, "removals": removals,
            "patch": "@@ -1 +1 @@\n-old\n+new" })
    }

    #[test]
    fn edit_calls_draw_like_file_edits_with_title_path_and_counts() {
        let tool = json!({
            "toolCallId": "e1", "toolName": "edit", "status": "completed", "text": "",
            "display": { "title": "Edit", "summary": "src/a.rs", "meta": ["+4 -1"], "blocks": [
                { "type": "diff", "text": "x", "files": [file_change("src/a.rs", 4, 1)] } ] }
        });
        let collapsed = render(&cell_of(tool.clone()), 60);
        assert!(collapsed.rows[0].contains("Edit"), "{:?}", collapsed.rows);
        assert!(
            collapsed.rows[0].contains("src/a.rs"),
            "{:?}",
            collapsed.rows
        );
        assert_eq!(collapsed.rows[1], "   ⎿  +4 -1 (ctrl+o or click to expand)");
        let expanded = render(&open(cell_of(tool)), 60);
        assert!(expanded.rows.iter().any(|row| row.ends_with("+new")));
    }

    #[test]
    fn edit_calls_without_a_display_are_titled_edit_and_name_their_path() {
        let tool = json!({
            "toolCallId": "e2", "toolName": "edit", "status": "completed", "text": "Applied 1 change",
            "arguments": { "queries": [{ "path": "src/a.rs", "edits": [{ "oldText": "a", "newText": "b" }] }] }
        });
        let rows = render(&cell_of(tool), 60).rows;
        assert!(rows[0].contains("Edit"), "{rows:?}");
        assert!(rows[0].contains("src/a.rs"), "{rows:?}");
        assert!(!rows[0].contains("oldText"), "{rows:?}");
    }

    #[test]
    fn a_single_file_change_closes_to_its_counts() {
        let tool = json!({
            "toolCallId": "f1", "toolName": "file", "status": "completed", "text": "",
            "display": { "title": "File", "summary": "edit src/a.rs", "blocks": [
                { "type": "diff", "text": "x", "files": [file_change("src/a.rs", 4, 1)] } ] }
        });
        let collapsed = render(&cell_of(tool.clone()), 60);
        assert_eq!(collapsed.rows.len(), 2, "{:?}", collapsed.rows);
        assert_eq!(collapsed.rows[1], "   ⎿  +4 -1 (ctrl+o or click to expand)");
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let colours: Vec<_> = collapsed.layout.lines[1]
            .spans
            .iter()
            .filter(|span| span.content.starts_with(['+', '-']))
            .map(|span| span.style)
            .collect();
        assert_eq!(
            colours,
            vec![
                theme.style(Token::ToolDiffAdded),
                theme.style(Token::ToolDiffRemoved)
            ]
        );
        let expanded = render(&open(cell_of(tool)), 60);
        assert!(expanded.rows.iter().any(|row| row.ends_with("-old")));
        assert!(expanded.rows.iter().any(|row| row.ends_with("+new")));
    }

    #[test]
    fn several_changes_list_a_row_per_file_and_count_the_diff_lines() {
        let tool = json!({
            "toolCallId": "f2", "toolName": "file", "status": "completed", "text": "",
            "display": { "title": "File", "summary": "3 changes",
                "outcome": { "text": "Applied 2 of 3 changes", "tone": "warning" },
                "blocks": [
                    { "type": "diff", "text": "x", "files": [file_change("a.rs", 1, 1), file_change("b.rs", 2, 0)] },
                    { "type": "list", "text": "x", "items": [{ "text": "edit c.rs: boom", "state": "failed" }] } ] }
        });
        let collapsed = render(&cell_of(tool.clone()), 70);
        assert_eq!(
            &collapsed.rows[1..],
            &[
                "   ⎿  Applied 2 of 3 changes",
                "      modify a.rs +1 -1",
                "      modify b.rs +2",
                "      ✗ edit c.rs: boom",
                "      … +6 diff lines (ctrl+o or click to expand)",
            ]
        );
        let paths: Vec<(usize, u16, &str)> = collapsed
            .layout
            .regions
            .iter()
            .filter_map(|region| match &region.target {
                Target::Path { path, .. } => Some((region.row, region.col, path.as_str())),
                _ => None,
            })
            .collect();
        assert_eq!(paths, vec![(2, 6 + 7, "a.rs"), (3, 6 + 7, "b.rs")]);
        let expanded = render(&open(cell_of(tool)), 70).rows;
        assert!(
            expanded.iter().any(|row| row == "      @@ -1 +1 @@"),
            "{expanded:?}"
        );
        assert!(!expanded.iter().any(|row| row.contains("diff lines")));
    }

    #[test]
    fn only_an_error_toned_outcome_reads_as_a_failure() {
        let warned = json!({
            "toolCallId": "s1", "toolName": "x", "status": "failed", "text": "",
            "display": { "title": "X", "outcome": { "text": "aborted", "tone": "warning" }, "blocks": [] }
        });
        let cell = cell_of(warned);
        assert_eq!(state(tool_of(&cell)), UiState::Failed);
        assert_eq!(render(&cell, 40).rows[1], "   ⎿  aborted");
        let plain = json!({
            "toolCallId": "s2", "toolName": "x", "status": "failed", "text": "",
            "display": { "title": "X", "outcome": { "text": "it broke" }, "blocks": [] }
        });
        assert_eq!(render(&cell_of(plain), 40).rows[1], "   ⎿  it broke");
        let untoned_stop = json!({
            "toolCallId": "s3", "toolName": "x", "status": "failed", "text": "",
            "display": { "title": "X", "blocks": [] }
        });
        assert_eq!(state(tool_of(&cell_of(untoned_stop))), UiState::Failed);
    }

    #[test]
    fn the_running_light_ramps_and_other_lights_tick_only_the_clock() {
        let store = Store::default();
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let running = cell_of(json!({
            "toolCallId": "r1", "toolName": "bash", "status": "running", "text": "", "startedAt": 0.0,
            "display": { "title": "Bash", "blocks": [] }
        }));
        let light = |wall: f64| {
            let ctx = Ctx::new(&store, &theme, Instant::now(), wall);
            light_span(tool_of(&running), &state(tool_of(&running)), &ctx).style
        };
        assert_eq!(
            light(100.0),
            theme.style(Token::Success),
            "the first step is plain"
        );
        assert_ne!(light(500.0), light(100.0), "a later step is brighter");
        let held = cell_of(json!({
            "toolCallId": "r2", "toolName": "ask", "status": "running", "text": "", "startedAt": 0.0,
            "display": { "title": "Ask", "state": "waiting", "blocks": [] }
        }));
        let ctx = Ctx::new(&store, &theme, Instant::now(), 1450.0);
        assert_eq!(
            animation(tool_of(&held), &ctx),
            Some((1, Duration::from_millis(550))),
            "a waiting light does not move: only the clock"
        );
        let plain = Theme::octocode_dark(ColorMode::NoColor);
        let ctx = Ctx::new(&store, &plain, Instant::now(), 1450.0);
        assert_eq!(
            animation(tool_of(&running), &ctx),
            Some((1, Duration::from_millis(550)))
        );
    }

    #[test]
    fn a_cut_reason_or_folded_sub_lines_make_a_running_card_toggle() {
        let long = "A reason long enough that the one-line row at eighty columns has to cut it, and say how much";
        let reasoned = cell_of(json!({
            "toolCallId": "h1", "toolName": "bash", "status": "running", "text": "", "startedAt": 1.0,
            "display": { "title": "Bash", "reason": long, "blocks": [] }
        }));
        let regions = render(&reasoned, 100).layout.regions;
        assert!(
            regions
                .iter()
                .any(|region| region.row == 0 && matches!(region.target, Target::ToggleCell(_)))
        );
        let folded = cell_of(json!({
            "toolCallId": "h2", "toolName": "search", "status": "running", "text": "", "startedAt": 1.0,
            "display": { "title": "Search", "subjects": ["1", "2", "3", "4", "5"], "blocks": [] }
        }));
        assert!(!render(&folded, 60).layout.regions.is_empty());
        let short = cell_of(json!({
            "toolCallId": "h3", "toolName": "bash", "status": "running", "text": "", "startedAt": 1.0,
            "display": { "title": "Bash", "reason": "short", "subjects": ["1", "2", "3", "4"], "blocks": [] }
        }));
        assert!(render(&short, 60).layout.regions.is_empty());
    }

    #[test]
    fn expanded_arguments_wrap_instead_of_being_cut() {
        let value = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
        let tool = json!({
            "toolCallId": "g1", "toolName": "custom", "status": "completed", "text": "",
            "arguments": { "note": value, "n": [1, 2] }
        });
        let rows = render(&open(cell_of(tool)), 24).rows;
        assert!(rows.iter().all(|row| str_width(row) <= 24), "{rows:?}");
        // Argument order is the map's: find the note's rows wherever they sit.
        let note: Vec<&String> = rows
            .iter()
            .skip_while(|row| !row.starts_with("   note: "))
            .take_while(|row| !row.starts_with("   n: "))
            .collect();
        assert!(
            note.first().is_some_and(|row| row.starts_with("   note: ")),
            "{rows:?}"
        );
        let joined = note
            .iter()
            .map(|row| row.trim())
            .collect::<Vec<_>>()
            .join(" ");
        assert_eq!(joined, format!("note: {value}"));
        assert!(
            note[1..]
                .iter()
                .all(|row| row.starts_with("   ") && !row.starts_with("    "))
        );
    }

    #[test]
    fn the_saved_path_is_relative_to_the_working_directory() {
        let tool = bash_tool(json!({
            "display": { "title": "Bash", "outcome": { "text": "exit 0" }, "blocks": [
                { "type": "output", "text": "out" },
                { "type": "path", "text": "saved", "label": "saved", "path": "/work/logs/full.log" } ] }
        }));
        let rendered = render_with(&open(cell_of(tool)), 80, 0.0, |store| {
            store.session.meta.cwd = "/work".to_string();
            store.session.meta.home = Some("/home/me".to_string());
        });
        assert_eq!(
            rendered.rows.last().map(String::as_str),
            Some("      saved: logs/full.log")
        );
        let link = rendered
            .layout
            .regions
            .iter()
            .find_map(|region| match &region.target {
                Target::Path { path, .. } => Some((region.col, region.width, path.clone())),
                _ => None,
            });
        assert_eq!(
            link,
            Some((1 + 5 + 7, 13, "/work/logs/full.log".to_string()))
        );
    }

    #[test]
    fn images_show_after_a_spacer_only_where_the_host_allows_them() {
        let tool = json!({
            "toolCallId": "i1", "toolName": "screenshot", "status": "completed", "text": "[image]",
            "content": [{ "type": "image", "id": "c1", "asset": { "id": "a1", "mimeType": "image/png", "size": 10 } }],
            "display": { "title": "Screenshot", "outcome": { "text": "1 image" }, "blocks": [] }
        });
        let cell = cell_of(tool);
        let shown = render_with(&cell, 60, 0.0, |store| {
            store.session.meta.settings.show_images = true;
            store.session.meta.terminal.images = true;
        });
        assert_eq!(shown.layout.blocks.len(), 1);
        let block = &shown.layout.blocks[0];
        assert_eq!(block.row, 3, "header, outcome, spacer, then the image");
        assert_eq!(shown.rows[2], "");
        assert!(
            shown
                .layout
                .regions
                .iter()
                .any(|region| region.row == block.row)
        );
        let hidden = render_with(&cell, 60, 0.0, |store| {
            store.session.meta.settings.show_images = false;
            store.session.meta.terminal.images = true;
        });
        assert!(hidden.layout.blocks.is_empty());
        let unsupported = render_with(&cell, 60, 0.0, |store| {
            store.session.meta.settings.show_images = true;
            store.session.meta.terminal.images = false;
        });
        assert!(unsupported.layout.blocks.is_empty());
    }

    #[test]
    fn host_durations_too_large_for_a_duration_do_not_panic() {
        let tool = bash_tool(json!({ "durationMs": 1e300, "details": { "checkMs": 1e308 } }));
        let rows = render(&cell_of(tool), 80).rows;
        assert!(rows[0].starts_with(" ◉ Bash(cargo test)"), "{rows:?}");
    }

    #[test]
    fn cards_draw_into_a_buffer_at_every_width_with_wide_text() {
        let tool = json!({
            "toolCallId": "w1", "toolName": "bash", "status": "failed", "text": "", "durationMs": 2500.0,
            "display": {
                "title": "検索", "summary": "絵文字😀を探す --all", "meta": ["メタ"],
                "outcome": { "text": "見つかりません 😀", "tone": "error" },
                "blocks": [{ "type": "output", "text": "一行目\n二行目😀😀\nthird" }]
            }
        });
        for width in [1u16, 7, 13, 24, 80] {
            for cell in [cell_of(tool.clone()), open(cell_of(tool.clone()))] {
                let layout = render(&cell, width).layout;
                let buf = draw(&layout, width);
                let first = buffer_row(&buf, 0);
                assert!(width < 4 || first.starts_with(" ⊗"), "{width}: {first:?}");
                // A wide character takes two cells: the second is left empty, never a half glyph.
                for y in 0..buf.area.height {
                    for x in 0..buf.area.width {
                        let symbol = buf[(x, y)].symbol();
                        if str_width(symbol) == 2 {
                            assert!(
                                x + 1 < buf.area.width,
                                "{width}: a wide glyph overflows row {y}"
                            );
                        }
                    }
                }
            }
        }
        let buf = draw(&render(&cell_of(tool), 80).layout, 80);
        assert_eq!(
            buffer_row(&buf, 0),
            " ⊗ 検索(絵文字😀を探す --all) · メタ · 2.5s"
        );
        assert_eq!(buffer_row(&buf, 1), "   ⎿  Error: 見つかりません 😀");
        assert_eq!(buf[(3, 0)].symbol(), "検");
        assert_eq!(buf[(5, 0)].symbol(), "索");
    }

    #[test]
    fn a_location_the_summary_names_is_a_click_target_over_the_header() {
        let tool = json!({
            "toolCallId": "l1", "toolName": "file", "status": "completed", "text": "",
            "display": { "title": "File", "summary": "edit src/a.rs · 2 edits", "locations": [{ "path": "src/a.rs" }],
                "outcome": { "text": "+4 -1" }, "blocks": [] }
        });
        let rendered = render(&cell_of(tool.clone()), 60);
        let last = rendered
            .layout
            .regions
            .last()
            .unwrap_or_else(|| panic!("regions"));
        assert_eq!((last.row, last.col, last.width), (0, 1 + 6 + 1 + 5, 8));
        assert!(matches!(&last.target, Target::Path { path, .. } if path == "src/a.rs"));
        let text = &rendered.rows[0];
        let before: String = text.chars().take(usize::from(last.col)).collect();
        assert_eq!(before, " ◉ File(edit ");
        // Cut out of the drawn summary, the path is not a target.
        let narrow = render(&cell_of(tool), 14);
        assert!(
            !narrow
                .layout
                .regions
                .iter()
                .any(|region| matches!(region.target, Target::Path { .. }))
        );
    }

    #[test]
    fn shell_notices_stay_visible_under_a_collapsed_result() {
        let output: String = (1..=9).map(|i| format!("line {i}\n")).collect();
        let tool = json!({
            "toolCallId": "n1", "toolName": "bash", "status": "failed", "text": "", "durationMs": 2000.0,
            "display": { "title": "Bash", "summary": "make", "kind": "execute",
                "outcome": { "text": "exit 2", "tone": "error" },
                "blocks": [
                    { "type": "output", "text": output },
                    { "type": "text", "text": "Ran in the sandbox", "tone": "muted" } ] }
        });
        let rows = render(&cell_of(tool.clone()), 60).rows;
        assert_eq!(rows[1], "   ⎿  Error: exit 2");
        // The output keeps its tail preview: the whole body (9 lines) shows, as a short failure.
        assert_eq!(rows[2], "      line 1");
        assert_eq!(rows[10], "      line 9");
        assert_eq!(
            rows.last().map(String::as_str),
            Some("     Ran in the sandbox")
        );
        let job = json!({
            "toolCallId": "n2", "toolName": "bash", "status": "completed", "text": "",
            "display": { "title": "Bash", "kind": "execute", "outcome": { "text": "job bash-1 started (pid 7)" },
                "blocks": [
                    { "type": "text", "text": "note one", "tone": "muted" },
                    { "type": "path", "text": "log", "label": "log", "path": "/tmp/job.log" } ] }
        });
        let rows = render(&cell_of(job.clone()), 70).rows;
        assert_eq!(
            &rows[1..],
            &[
                "   ⎿  job bash-1 started (pid 7) (ctrl+o or click to expand)",
                "     note one",
            ]
        );
        let open_rows = render(&open(cell_of(job)), 60).rows;
        assert_eq!(
            &open_rows[2..],
            &["      log: /tmp/job.log", "     note one"]
        );
    }

    fn searched(preface: Value, status: &str) -> Value {
        json!({
            "toolCallId": "q1", "toolName": "localSearch", "status": status, "text": "", "durationMs": 1200.0,
            "display": {
                "title": "Search", "summary": "4 queries", "reason": "1 · Where is the loop",
                "outcome": { "text": "12 matches" }, "blocks": [], "preface": preface
            }
        })
    }

    fn reasons() -> Value {
        json!([{ "type": "list", "text": "\u{21b3} 1 · Where is the loop",
            "items": [
                { "text": "1 \u{b7} Where is the loop", "detail": "it decides retries" },
                { "text": "2 \u{b7} Who calls it" },
                { "text": "3 \u{b7} What tests pin it" },
                { "text": "4 \u{b7} What docs mention it" },
            ] }])
    }

    #[test]
    fn each_query_has_its_reason_line_and_the_rest_fold_into_a_count() {
        let cell = cell_of(searched(reasons(), "completed"));
        let rows = render(&cell, 80).rows;
        assert_eq!(
            &rows[1..6],
            &[
                "   \u{21b3} 1 \u{b7} Where is the loop \u{b7} it decides retries",
                "   \u{21b3} 2 \u{b7} Who calls it",
                "   \u{21b3} 3 \u{b7} What tests pin it",
                "   \u{2026} +1 more query (ctrl+o or click to expand)",
                "   \u{23bf}  12 matches",
            ],
            "{rows:?}"
        );
        // The list is the reason row, not a block: expanded it lists all four wrapped, once.
        let open = render(&open(cell), 80).rows;
        assert_eq!(
            open.iter()
                .filter(|row| row.contains("Where is the loop"))
                .count(),
            1,
            "{open:?}"
        );
        assert!(
            open.contains(&"   \u{21b3} 4 \u{b7} What docs mention it".to_string()),
            "{open:?}"
        );
        assert!(
            !open.iter().any(|row| row.contains("more quer")),
            "{open:?}"
        );
    }

    #[test]
    fn a_running_call_toggles_when_its_reason_list_is_cut_and_not_when_it_fits() {
        // Running with no output yet: only the reason rows can hold more (`hasHiddenContent` draws them at 80).
        let running = |detail: &str| {
            let mut tool = searched(
                json!([{ "type": "list", "text": "\u{21b3} 1 \u{b7} Where is the loop",
                    "items": [
                        { "text": "1 \u{b7} Where is the loop", "detail": detail },
                        { "text": "2 \u{b7} Who calls it" },
                    ] }]),
                "running",
            );
            tool["display"]["outcome"] = Value::Null;
            cell_of(tool)
        };
        let toggles = |cell: &Cell| {
            render(cell, 120)
                .layout
                .regions
                .iter()
                .any(|region| matches!(region.target, Target::ToggleCell(_)))
        };
        assert!(!toggles(&running("short")));
        assert!(toggles(&running(&"why ".repeat(30))));
    }

    #[test]
    fn an_agents_whole_goal_leads_only_the_expanded_reason_rows() {
        let preface = json!([{ "type": "list", "text": "\u{21b3} the whole goal",
            "items": [
                { "text": "Audit every public entry point of the retry loop", "tone": "muted" },
                { "text": "Needs a second pair of eyes" },
            ] }]);
        let cell = cell_of(searched(preface, "completed"));
        let closed = render(&cell, 80).rows;
        assert!(
            !closed.iter().any(|row| row.contains("Audit every")),
            "{closed:?}"
        );
        assert!(
            closed.iter().any(|row| row.contains("Needs a second pair")),
            "{closed:?}"
        );
        let open = render(&open(cell), 80).rows;
        assert_eq!(
            open[1], "   \u{21b3} Audit every public entry point of the retry loop",
            "{open:?}"
        );
    }

    #[test]
    fn a_finished_tool_whose_display_has_nothing_to_show_draws_nothing() {
        let empty = |status: &str| {
            json!({ "toolCallId": "e1", "toolName": "silent", "status": status, "text": "",
                "display": { "title": "", "blocks": [] } })
        };
        assert!(render(&cell_of(empty("completed")), 80).rows.is_empty());
        assert!(render(&cell_of(empty("failed")), 80).rows.is_empty());
        // Still running it keeps its row, and a display with any content keeps it too.
        assert!(!render(&cell_of(empty("running")), 80).rows.is_empty());
        let titled = json!({ "toolCallId": "e2", "toolName": "silent", "status": "completed", "text": "",
            "display": { "title": "Silent", "blocks": [] } });
        assert!(!render(&cell_of(titled), 80).rows.is_empty());
        // An untitled display that still says something (an error outcome, a reason) keeps its row, so a failure is
        // never hidden.
        let failed = json!({ "toolCallId": "e3", "toolName": "silent", "status": "failed", "text": "",
            "display": { "title": "", "outcome": { "text": "Error: boom", "tone": "error" }, "blocks": [] } });
        let rows = render(&cell_of(failed), 80).rows;
        assert!(
            rows.iter().any(|row| row.contains("Error: boom")),
            "{rows:?}"
        );
        let reasoned = json!({ "toolCallId": "e4", "toolName": "silent", "status": "completed", "text": "",
            "display": { "title": "", "reason": "Check the config first", "blocks": [] } });
        let rows = render(&cell_of(reasoned), 80).rows;
        assert!(
            rows.iter()
                .any(|row| row.contains("Check the config first")),
            "{rows:?}"
        );
    }

    #[test]
    fn a_display_that_failed_on_the_host_reads_as_a_failed_card_with_the_plain_output() {
        // `buildToolDisplay` after a throwing `display()`: the generic display under an error outcome; the call itself
        // succeeded, so its light stays done (`rendererFailureRow` keeps the call's header).
        let tool = json!({ "toolCallId": "f1", "toolName": "web", "status": "completed", "text": "page",
            "display": { "title": "web",
                "outcome": { "text": "web display failed: Error: old shape \u{b7} showing plain output", "tone": "error" },
                "blocks": [{ "type": "text", "text": "page" }] } });
        let rendered = render(&cell_of(tool), 80);
        let rows = &rendered.rows;
        assert_eq!(rows[0], " \u{25c9} web");
        assert_eq!(
            rows[1],
            "   \u{23bf}  web display failed: Error: old shape \u{b7} showing plain output"
        );
        // The failure line is in the error colour, and the plain output shows under it even collapsed.
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let failure = rendered.layout.lines[1]
            .spans
            .iter()
            .find(|span| span.content.contains("display failed"))
            .and_then(|span| span.style.fg);
        assert_eq!(failure, theme.style(Token::Error).fg);
        assert!(rows[2..].iter().any(|row| row.trim() == "page"), "{rows:?}");
    }

    #[test]
    fn a_real_subagent_display_reads_agent_goal_model_then_done_with_its_report() {
        // Built by the host (`agentTaskDisplay`, `tool-display-cards.test.ts`) from a finished run with denials, a
        // compaction, a notice and a session line.
        let display: Value =
            serde_json::from_str(include_str!("../../../fixtures/cards/subagent-done.json"))
                .unwrap_or_else(|error| panic!("fixture: {error}"));
        let tool = json!({ "toolCallId": "a1", "toolName": "agent", "status": "completed", "text": "",
            "durationMs": 38000.0, "display": display });
        let cell = cell_of(tool);
        let closed = render(&cell, 100).rows;
        assert_eq!(
            closed[0],
            " \u{25c9} Agent(Audit the retry loop \u{b7} claude-sonnet) \u{b7} 38s"
        );
        assert!(
            closed[1].starts_with(
                "   \u{23bf}  Done \u{b7} jolly-reef \u{b7} 4 tool calls \u{b7} 2 denied"
            ),
            "{closed:?}"
        );
        let open = render(&open(cell), 100).rows;
        let all = open.join("\n");
        // The prompt leads the expanded view, then the report and the usage line.
        let at = |needle: &str| {
            all.find(needle)
                .unwrap_or_else(|| panic!("{needle:?} in {all}"))
        };
        assert!(at("Read the loop and list its retry rules.") < at("The loop retries 3 times."));
        assert!(at("The loop retries 3 times.") < at("1 compaction"));
        assert!(all.contains("\u{2193}2k"), "{all}");
    }

    #[test]
    fn a_call_that_just_finished_settles_its_light_once_and_a_still_light_holds_under_reduced_motion()
     {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let done = cell_of(json!({
            "toolCallId": "d1", "toolName": "bash", "status": "completed", "text": "",
            "startedAt": 10_000.0, "durationMs": 500.0,
            "display": { "title": "Bash", "blocks": [] }
        }));
        let mut store = Store::default();
        store.app.focused = true;
        let tool = tool_of(&done);
        let at = |store: &Store, wall: f64| {
            let ctx = Ctx::new(store, &theme, Instant::now(), wall);
            (
                light_span(tool, &state(tool), &ctx).style,
                animation(tool, &ctx),
            )
        };
        let (fresh, moving) = at(&store, 10_510.0);
        let (settled, still) = at(&store, 11_500.0);
        assert_ne!(fresh, settled, "the light starts bright");
        assert_eq!(settled, theme.style(Token::Success));
        assert!(moving.is_some(), "the settle schedules frames");
        assert!(still.is_none(), "a settled card stops animating");
        // Reduced motion: no ramp, no frames, even right after the call.
        store.session.meta.settings.reduced_motion = true;
        let (held, frozen) = at(&store, 10_510.0);
        assert_eq!(held, theme.style(Token::Success));
        assert!(frozen.is_none());
        // A card loaded long after the call never flashes.
        store.session.meta.settings.reduced_motion = false;
        assert_eq!(at(&store, 99_999_999.0).0, theme.style(Token::Success));
        // A finished call whose display still names a running state is not on the clock: no frames while idle.
        let stale = cell_of(json!({
            "toolCallId": "d2", "toolName": "agent", "status": "completed", "text": "",
            "startedAt": 10_000.0, "durationMs": 500.0,
            "display": { "title": "Agent", "state": "running", "blocks": [] }
        }));
        let ctx = Ctx::new(&store, &theme, Instant::now(), 10_510.0);
        assert!(animation(tool_of(&stale), &ctx).is_none());
    }
}
