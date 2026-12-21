//! Shell output and the user's `!` / `!!` command card (`bashExecution` messages).
//!
//! Failure and warning lines, `path:line` heads and unified diffs, and the `!` card (`<mark> ! cmd · you · time`, `⎿` outcome row, the 20-line live tail with a
//! spinner row `Running… 12s · esc cancel`, collapsed and expanded output, `… +N earlier lines`, the truncation note,
//! CR redraw and the 2000-line / 50 KiB caps). The agent `bash` tool row goes through the display path in `tool.rs`.
//!
//! The wire's `bashExecution` message carries `content[0]` = `$ <command>`, `content[1]` = the output, and its
//! `status`. The exit code, the result header, `excludeFromContext` and the saved output path are read from
//! `message.details` when the host sends them; without them the card still shows the state.

use crate::ui::design::Stress as _;
use std::time::Duration;

use ratatui::text::{Line, Span};

use crate::keymap::cmd;
use crate::protocol::display::{
    UiState, clip, is_unified_diff, sanitize_terminal_text, word_boundary_after,
};
use crate::protocol::marks;
use crate::protocol::{ContentBlock, Message, MessageStatus};
use crate::store::Cell;
use crate::text::{
    WrapOptions, duration::duration_from_ms, format_duration, format_duration_precise, str_width,
    truncate_line, wrap_line,
};
use crate::theme::{ColorMode, Token, glyphs};
use crate::ui::accessibility;
use crate::ui::cells::diff::{StyledLine, render_diff};
use crate::ui::cells::notice::tools_expand;
use crate::ui::cells::{CellLayout, CellRegion, expanded};
use crate::ui::component::Ctx;
use crate::ui::design::space;
use crate::ui::interact::{HoverStyle, Target};

/// Last lines of a user `!` command shown while collapsed (`PREVIEW_LINES`).
pub const PREVIEW_LINES: usize = 20;
/// Durations above this (about 31 years) are drawn as this: a host value that large is noise, not a time.
const MAX_DURATION_MS: f64 = 1e12;
/// Retained lines and bytes of a `!` command's output (`DEFAULT_MAX_LINES`, `DEFAULT_MAX_BYTES`).
pub const MAX_LINES: usize = 2000;
pub const MAX_BYTES: usize = 50 * 1024;
/// Output above this many lines is painted line by line instead of as a unified diff.
const MAX_DIFF_LINES: usize = 2000;

pub use crate::ui::design::space::gutter;

/// Skip the padded result gutter when copying, even across styled spans. Only inspect
/// the prefix so long command output never needs flattening into another string.
pub(super) fn mark_gutters(layout: &mut CellLayout, pad: usize) {
    let marker = gutter();
    let chrome = u16::try_from(pad + str_width(&marker)).unwrap_or(0);
    for row in 0..layout.lines.len() {
        let mut bytes = layout.lines[row]
            .spans
            .iter()
            .flat_map(|span| span.content.bytes());
        if bytes.by_ref().take(pad).all(|byte| byte == b' ')
            && bytes.take(marker.len()).eq(marker.bytes())
        {
            layout.set_chrome(row, chrome);
        }
    }
}

/// A host duration in milliseconds as a `Duration`, bounded so no value can overflow one.
pub fn ms_duration(ms: f64) -> Duration {
    duration_from_ms(ms.min(MAX_DURATION_MS))
}

/// `text` then the hint, separated by a space when both exist.
pub fn join_hint(text: &str, hint: &str) -> String {
    match (text.is_empty(), hint.is_empty()) {
        (_, true) => text.to_string(),
        (true, false) => hint.to_string(),
        (false, false) => format!("{text} {hint}"),
    }
}

fn word_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_'
}

/// `ERROR_LINE`: a line that starts with a failure word or mark.
pub fn is_error_line(line: &str) -> bool {
    let trimmed = line.trim_start();
    let lower = trimmed.to_ascii_lowercase();
    let rest = lower.strip_prefix("npm ").unwrap_or(&lower);
    let words = [
        "error",
        "err!",
        "fatal",
        "failed",
        "fail",
        "panic",
        "exception",
        "traceback",
    ];
    if words
        .iter()
        .any(|word| rest.starts_with(word) && word_boundary_after(rest, word.len()))
    {
        return true;
    }
    let run: String = trimmed.chars().take_while(|c| word_char(*c)).collect();
    if trimmed[run.len()..].starts_with(':') {
        let run = run.to_ascii_lowercase();
        if run.ends_with("error") || run.ends_with("exception") {
            return true;
        }
    }
    let mut chars = trimmed.chars();
    matches!(chars.next(), Some(c) if marks::FAILURE.contains(&c))
        && chars.next().is_some_and(char::is_whitespace)
}

/// `WARNING_LINE`.
pub fn is_warning_line(line: &str) -> bool {
    let lower = line.trim_start().to_ascii_lowercase();
    let rest = lower.strip_prefix("npm ").unwrap_or(&lower);
    ["warning", "warn", "deprecated"]
        .iter()
        .any(|word| rest.starts_with(word) && word_boundary_after(rest, word.len()))
}

/// `pathHead`: the byte lengths of the leading whitespace and of the `path:line[:col]` head, when the path part looks
/// like a file (has a directory or an extension) and is not a URL.
pub fn path_head(line: &str) -> Option<(usize, usize)> {
    let lead = line.len() - line.trim_start().len();
    let rest = &line[lead..];
    let bytes = rest.as_bytes();
    // `\S+?` then `:\d+(?::\d+)?` and a lookahead of `:`, whitespace or the end.
    for (index, c) in rest.char_indices() {
        if c.is_whitespace() {
            return None;
        }
        if c != ':' || index == 0 {
            continue;
        }
        let end = index + c.len_utf8();
        let digits = bytes[end..]
            .iter()
            .take_while(|b| b.is_ascii_digit())
            .count();
        if digits == 0 {
            continue;
        }
        let first_end = end + digits;
        let follows = |at: usize| match rest[at..].chars().next() {
            None => true,
            Some(next) => next == ':' || next.is_whitespace(),
        };
        let mut head_end = None;
        if rest[first_end..].starts_with(':') {
            let more = bytes[first_end + 1..]
                .iter()
                .take_while(|b| b.is_ascii_digit())
                .count();
            if more > 0 && follows(first_end + 1 + more) {
                head_end = Some(first_end + 1 + more);
            }
        }
        if head_end.is_none() && follows(first_end) {
            head_end = Some(first_end);
        }
        let Some(head_end) = head_end else {
            continue;
        };
        let file = &rest[..index];
        let has_extension = file
            .rsplit_once('.')
            .is_some_and(|(_, tail)| !tail.is_empty() && tail.chars().all(word_char));
        if file.contains("://") || !(file.contains('/') || has_extension) {
            return None;
        }
        return Some((lead, head_end));
    }
    None
}

/// `styleShellLine`: a failure line in `error`, a warning line in `warning`, a `path:line[:col]` head as code; any
/// other line keeps `base`. Blank lines stay unstyled.
fn style_shell_line(line: &str, base: Token, ctx: &Ctx<'_>) -> Line<'static> {
    let theme = ctx.theme;
    if line.trim().is_empty() {
        return Line::from(line.to_string());
    }
    if base != Token::Error {
        if is_error_line(line) {
            return Line::from(Span::styled(line.to_string(), theme.style(Token::Error)));
        }
        if is_warning_line(line) {
            return Line::from(Span::styled(line.to_string(), theme.style(Token::Warning)));
        }
        if let Some((lead, head)) = path_head(line) {
            return Line::from(vec![
                Span::raw(line[..lead].to_string()),
                Span::styled(
                    line[lead..lead + head].to_string(),
                    theme.style(Token::MdCode),
                ),
                Span::styled(line[lead + head..].to_string(), theme.style(base)),
            ]);
        }
    }
    Line::from(Span::styled(line.to_string(), theme.style(base)))
}

/// `styleShellLines`: shell output as styled lines: a unified diff (`git diff`) as a diff, anything else line by line.
pub fn style_shell_lines(lines: &[String], base: Token, ctx: &Ctx<'_>) -> Vec<Line<'static>> {
    if lines.len() <= MAX_DIFF_LINES && is_unified_diff(&lines.join("\n")) {
        return render_diff(&lines.join("\n"), None, ctx);
    }
    lines
        .iter()
        .map(|line| style_shell_line(line, base, ctx))
        .collect()
}

/// The same as `StyledLine`s (no click targets), for the tool card's result block.
pub fn shell_body(lines: &[String], base: Token, ctx: &Ctx<'_>) -> Vec<StyledLine> {
    style_shell_lines(lines, base, ctx)
        .into_iter()
        .map(StyledLine::plain)
        .collect()
}

/// The byte range of the next well-formed SGR sequence (`ESC [ <digits;:> m`) in `text`.
fn next_sgr(text: &str) -> Option<(usize, usize)> {
    let bytes = text.as_bytes();
    let mut from = 0;
    while let Some(at) = text[from..].find("\u{1b}[") {
        let start = from + at;
        let mut end = start + 2;
        while end < bytes.len()
            && (bytes[end].is_ascii_digit() || bytes[end] == b';' || bytes[end] == b':')
        {
            end += 1;
        }
        if bytes.get(end) == Some(&b'm') {
            return Some((start, end + 1));
        }
        from = start + 2;
    }
    None
}

/// Slices the tail of `text` to at most `max_bytes` on a valid UTF-8 character boundary before splitting newlines.
/// Returns `(tail_slice, dropped_newlines)`.
fn tail_slice_bytes(text: &str, max_bytes: usize) -> (&str, usize) {
    if text.len() <= max_bytes {
        return (text, 0);
    }
    let mut cut = text.len() - max_bytes;
    while cut < text.len() && !text.is_char_boundary(cut) {
        cut += 1;
    }
    let dropped_newlines = text[..cut].bytes().filter(|&b| b == b'\n').count();
    (&text[cut..], dropped_newlines)
}

/// Shell output that carries colours: tail-capped to `MAX_BYTES` before splitting, then parsed via
/// `text::ansi::parse_lines_in` so colours degrade to `mode` (or strip under `NoColor`) and background-styled blank
/// spans survive. `None` when the retained tail has no SGR sequence; the caller then sanitizes it.
pub fn sgr_lines_in(
    text: &str,
    base: ratatui::style::Style,
    mode: ColorMode,
) -> Option<Vec<Line<'static>>> {
    let (tail, _) = tail_slice_bytes(text, MAX_BYTES);
    next_sgr(tail)?;
    let mut lines: Vec<Line<'static>> = crate::text::ansi::parse_lines_in(tail, mode)
        .into_iter()
        .map(|line| {
            Line::from(
                line.spans
                    .into_iter()
                    .map(|span| Span::styled(span.content, base.patch(span.style)))
                    .collect::<Vec<_>>(),
            )
        })
        .collect();
    let blank = |line: &Line<'_>| {
        line.spans
            .iter()
            .all(|span| span.content.trim().is_empty() && span.style.bg.is_none())
    };
    while lines.last().is_some_and(blank) {
        lines.pop();
    }
    let leading = lines.iter().take_while(|line| blank(line)).count();
    lines.drain(..leading);
    Some(lines)
}

/// Shell output that carries colours, keeping full truecolor.
#[cfg(test)]
pub fn sgr_lines(text: &str, base: ratatui::style::Style) -> Option<Vec<Line<'static>>> {
    sgr_lines_in(text, base, ColorMode::TrueColor)
}

// ---------------------------------------------------------------------------------------------------------------
// The user's `!` / `!!` command card
// ---------------------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Run {
    Running,
    Done,
    Failed,
    Stopped,
}

struct UserBash {
    command: String,
    output: String,
    run: Run,
    exit_code: Option<i64>,
    exclude: bool,
    header: Option<String>,
    saved: Option<String>,
    truncated: bool,
    started_at: Option<f64>,
    duration_ms: Option<f64>,
}

fn detail<'a>(message: &'a Message, key: &str) -> Option<&'a serde_json::Value> {
    message
        .details
        .as_ref()
        .and_then(|details| details.get(key))
}

fn text_block(message: &Message, index: usize) -> Option<&crate::protocol::TextContent> {
    match message.content.as_ref()?.get(index)? {
        ContentBlock::Text(text) => Some(text),
        _ => None,
    }
}

fn read(message: &Message, ctx: &Ctx<'_>) -> UserBash {
    let command = text_block(message, 0)
        .map(|block| block.text.as_str())
        .map(|text| text.strip_prefix("$ ").unwrap_or(text).to_string())
        .or_else(|| {
            detail(message, "command")
                .and_then(|v| v.as_str())
                .map(str::to_string)
        })
        .unwrap_or_default();
    let output = match text_block(message, 1) {
        Some(block) => block
            .full
            .as_ref()
            .and_then(|asset| ctx.store.transcript.assets.get(&asset.id))
            .filter(|payload| payload.encoding == "utf8")
            .map_or_else(|| block.text.clone(), |payload| payload.data.to_string()),
        None if message.content.is_none() => message
            .text
            .split_once('\n')
            .map_or_else(String::new, |(_, rest)| rest.to_string()),
        None => String::new(),
    };
    let exit_code = detail(message, "exitCode").and_then(serde_json::Value::as_i64);
    let cancelled = detail(message, "cancelled").and_then(serde_json::Value::as_bool) == Some(true)
        || message.status == Some(MessageStatus::Aborted);
    let running = !message.complete || message.status == Some(MessageStatus::Streaming);
    let run = if running {
        Run::Running
    } else if cancelled {
        Run::Stopped
    } else if exit_code.is_some_and(|code| code != 0)
        || (exit_code.is_none() && message.status == Some(MessageStatus::Failed))
    {
        Run::Failed
    } else {
        Run::Done
    };
    UserBash {
        command,
        output,
        run,
        exit_code,
        exclude: detail(message, "excludeFromContext").and_then(serde_json::Value::as_bool)
            == Some(true),
        header: detail(message, "header")
            .and_then(|v| v.as_str())
            .map(sanitize_terminal_text),
        saved: detail(message, "fullOutputPath")
            .and_then(|v| v.as_str())
            .map(sanitize_terminal_text),
        truncated: detail(message, "truncated").and_then(serde_json::Value::as_bool) == Some(true),
        started_at: message.timestamp,
        duration_ms: message.duration_ms,
    }
}

/// The result header (`[exit 0 · 4.2s · 312 lines · 18 KB]`) split for the row: the outcome words without brackets and
/// the run time, the run time for the title (from 1 s on) and the saved-output path.
const HOST_OUTCOME_SEPARATOR: &str = " · ";

pub fn outcome_parts(header: &str) -> (String, Option<f64>, Option<String>) {
    let inner = header.strip_prefix('[').unwrap_or(header);
    let inner = inner.strip_suffix(']').unwrap_or(inner);
    let mut fields: Vec<&str> = inner.split(HOST_OUTCOME_SEPARATOR).collect();
    let mut seconds = None;
    if fields.len() > 1
        && let Some(number) = fields[1].strip_suffix('s')
        && !number.is_empty()
        && number.chars().all(|c| c.is_ascii_digit() || c == '.')
        && let Ok(value) = number.parse::<f64>()
    {
        seconds = Some(value * 1000.0);
        fields.remove(1);
    }
    let text = fields.join(glyphs::set().sep);
    let path = ["full output: ", "saved output: "]
        .iter()
        .find_map(|label| {
            let at = text.find(label)? + label.len();
            let path: String = text[at..]
                .chars()
                .take_while(|c| !c.is_whitespace())
                .collect();
            (!path.is_empty()).then_some(path)
        });
    (text, seconds.filter(|ms| *ms >= 1000.0), path)
}

/// Shell output as a terminal shows it: CRLF is one break, and a CR redraws its
/// line, so only the text after the last one stays (progress bars). A CR that ends the output redraws nothing.
pub fn overwrite_carriage_returns(output: &str) -> std::borrow::Cow<'_, str> {
    if !output.contains('\r') {
        return std::borrow::Cow::Borrowed(output);
    }
    let output = output.strip_suffix('\r').unwrap_or(output);
    std::borrow::Cow::Owned(
        output
            .replace("\r\n", "\n")
            .split('\n')
            .map(|piece| piece.rsplit('\r').next().unwrap_or(piece))
            .collect::<Vec<_>>()
            .join("\n"),
    )
}

/// Tail-capped output rows preserving SGR sequences (for `!` card rendering via `text::ansi::parse_lines_in`).
fn retained_raw_lines(output: &str) -> (Vec<String>, usize) {
    let (tail, prefix_dropped) = tail_slice_bytes(output, MAX_BYTES);
    let mut rows: Vec<String> = overwrite_carriage_returns(tail)
        .split('\n')
        .map(str::to_string)
        .collect();
    while rows.last().is_some_and(String::is_empty) {
        rows.pop();
    }
    let total = rows.len();
    let mut kept = 0usize;
    let mut bytes = 0usize;
    for row in rows.iter().rev() {
        if kept >= MAX_LINES || (bytes + row.len() + 1 > MAX_BYTES && kept > 0) {
            break;
        }
        bytes += row.len() + 1;
        kept += 1;
    }
    let dropped = total - kept;
    let mut rows = rows.split_off(dropped);
    if let Some(first) = rows.first_mut()
        && first.len() > MAX_BYTES
    {
        let mut cut = first.len() - MAX_BYTES;
        while !first.is_char_boundary(cut) {
            cut += 1;
        }
        *first = first[cut..].to_string();
    }
    (rows, prefix_dropped + dropped)
}

/// The retained output rows: tail-sliced to `MAX_BYTES` before splitting, a CR redraws the line (only the text after
/// the last one stays), CRLF is one break, each piece is sanitized, trailing empty rows are dropped, and at most
/// `MAX_LINES` rows / `MAX_BYTES` bytes are kept (the newest). The second value counts the rows the caps dropped.
#[cfg(test)]
pub fn retained_lines(output: &str) -> (Vec<String>, usize) {
    let (raw, dropped) = retained_raw_lines(output);
    let mut rows: Vec<String> = raw
        .into_iter()
        .map(|row| sanitize_terminal_text(&row))
        .collect();
    while rows.last().is_some_and(String::is_empty) {
        rows.pop();
    }
    (rows, dropped)
}

/// The last `rows` visual rows of `lines` wrapped to `width` (`OutputPreview`).
fn tail_rows(lines: Vec<Line<'static>>, width: u16, rows: usize) -> Vec<Line<'static>> {
    let mut wrapped: Vec<Line<'static>> = lines
        .iter()
        .flat_map(|line| wrap_line(line, width, &WrapOptions::default()))
        .collect();
    let skip = wrapped.len().saturating_sub(rows);
    wrapped.drain(..skip);
    wrapped
}

/// A line of text with `pad` columns of padding on each side, wrapped to the inner width (a tui `Text`).
fn padded(line: Line<'static>, pad: usize, width: u16) -> Vec<Line<'static>> {
    // The width counts the left indent; the right padding is subtracted too.
    let room = u16::try_from(usize::from(width).saturating_sub(pad)).unwrap_or(0);
    let indent = Span::raw(" ".repeat(pad));
    wrap_line(&line, room.max(1), &WrapOptions::indent(indent))
        .into_iter()
        .map(|row| truncate_line(&row, usize::from(width)))
        .collect()
}

/// `stateMark`: the outcome glyph (`✓ ✗ ⊘`, ASCII `+ x #`) in the state's colour; none while it runs.
fn state_mark(run: Run, ctx: &Ctx<'_>) -> Option<Span<'static>> {
    let state = match run {
        Run::Running => return None,
        Run::Done => UiState::Done,
        Run::Failed => UiState::Failed,
        Run::Stopped => UiState::Stopped,
    };
    Some(Span::styled(
        format!("{} ", glyphs::state_glyph(&state)),
        ctx.theme.style(crate::theme::effects::state_token(&state)),
    ))
}

/// The loader's indicator and its space: the braille spinner on the shared clock, the still running mark when motion
/// is off, nothing for a screen reader.
fn spinner(ctx: &Ctx<'_>) -> String {
    let frame = glyphs::loader_indicator(
        None,
        ctx.wall_ms.max(0.0),
        glyphs::SPINNER_INTERVAL,
        Duration::ZERO,
        Duration::ZERO,
        !accessibility::motion_allowed(ctx),
        ctx.screen_reader,
    );
    if frame.is_empty() {
        String::new()
    } else {
        format!("{frame} ")
    }
}

/// Finds `needle` across `lines` (either whole on a single row, or wrapped across consecutive rows) and returns each
/// `(row, col, width)` segment so wrapped paths remain clickable across every wrapped row.
fn find_on_rows(lines: &[Line<'_>], needle: &str) -> Vec<(usize, u16, u16)> {
    if needle.is_empty() {
        return Vec::new();
    }
    let plain_rows: Vec<String> = lines
        .iter()
        .map(|line| {
            line.spans
                .iter()
                .map(|span| span.content.as_ref())
                .collect::<String>()
        })
        .collect();
    if let Some(hit) = plain_rows.iter().enumerate().find_map(|(row, text)| {
        let at = text.find(needle)?;
        Some((
            row,
            u16::try_from(str_width(&text[..at])).ok()?,
            u16::try_from(str_width(needle)).ok()?,
        ))
    }) {
        return vec![hit];
    }
    // Wrapped across rows: join trimmed row contents and map needle byte span back to row slices.
    let mut joined = String::new();
    let mut spans: Vec<(usize, usize, usize, usize)> = Vec::new(); // (row, joined_start, joined_end, row_lead_bytes)
    for (row, text) in plain_rows.iter().enumerate() {
        let trimmed = text.trim_end();
        let lead = if row == 0 {
            0
        } else {
            trimmed.len() - trimmed.trim_start().len()
        };
        let slice = &trimmed[lead..];
        let j_start = joined.len();
        joined.push_str(slice);
        spans.push((row, j_start, joined.len(), lead));
    }
    let Some(match_start) = joined.find(needle) else {
        return Vec::new();
    };
    let match_end = match_start + needle.len();
    let mut hits = Vec::new();
    for (row, j_start, j_end, lead) in spans {
        let ov_start = match_start.max(j_start);
        let ov_end = match_end.min(j_end);
        if ov_start >= ov_end {
            continue;
        }
        let local_start = lead + (ov_start - j_start);
        let local_end = lead + (ov_end - j_start);
        let text = &plain_rows[row];
        if let (Ok(col), Ok(w)) = (
            u16::try_from(str_width(&text[..local_start])),
            u16::try_from(str_width(&text[local_start..local_end])),
        ) && w > 0
        {
            hits.push((row, col, w));
        }
    }
    hits
}

fn loader_rows(bash: &UserBash, ctx: &Ctx<'_>, width: u16) -> Vec<Line<'static>> {
    let elapsed = bash
        .started_at
        .map(|start| ctx.wall_ms - start)
        .filter(|ms| *ms >= 1000.0)
        .map(|ms| format!(" {}", format_duration(ms_duration(ms))))
        .unwrap_or_default();
    let hint = ctx
        .store
        .keymap
        .keys(cmd::INTERRUPT)
        .into_iter()
        .next()
        .map(|key| format!("{}{key} cancel", glyphs::set().sep))
        .unwrap_or_default();
    let message = format!("Running{}{elapsed}{hint}", glyphs::set().ellipsis);
    let spin_text = spinner(ctx);
    let spin_style = if accessibility::motion_allowed(ctx) && !ctx.screen_reader {
        let frames = glyphs::set().spinner;
        let step_ms = glyphs::SPINNER_INTERVAL.as_secs_f64() * 1000.0;
        let idx = (ctx.wall_ms.max(0.0) / step_ms) as usize % frames.len().max(1);
        ctx.theme.brand_spinner_style(idx, frames.len())
    } else {
        ctx.theme.style(Token::Accent)
    };
    let line = Line::from(vec![
        Span::styled(spin_text, spin_style),
        Span::styled(message, ctx.theme.style(Token::Muted)),
    ]);
    let mut rows = vec![Line::default()];
    rows.extend(padded(line, 1, width));
    rows
}

/// A `bashExecution` message as the `!` card.
pub fn message_layout(cell: &Cell, message: &Message, ctx: &Ctx<'_>, width: u16) -> CellLayout {
    let theme = ctx.theme;
    let bash = read(message, ctx);
    let open = expanded(cell, ctx);
    let pad = usize::from(crate::ui::design::output_pad(ctx, width));
    let (rows, dropped) = retained_raw_lines(&bash.output);
    let preview_from = rows.len().saturating_sub(PREVIEW_LINES);
    let hidden = dropped + preview_from;
    let expandable = open || hidden > 0;
    let color_token = if bash.exclude {
        Token::Dim
    } else {
        Token::BashMode
    };
    let prompt = format!(
        "{} {}",
        if bash.exclude { "!!" } else { "!" },
        sanitize_terminal_text(&bash.command)
    );
    let running = bash.run == Run::Running;
    let (words, header_time, saved_path) = match &bash.header {
        Some(header) => {
            let (text, time, path) = outcome_parts(header);
            (Some(text), time, path)
        }
        None => (None, None, None),
    };
    let time_ms = header_time.or(bash.duration_ms.filter(|ms| *ms >= 1000.0));
    let mut lines: Vec<Line<'static>> = Vec::new();
    // Saved-output paths drawn in the card, as click targets: (the rows of their text, path).
    let mut paths: Vec<(std::ops::Range<usize>, String)> = Vec::new();

    // Header: `<mark> ! cmd · you · 4.2s`; a running card has no mark and no time.
    let mut head: Vec<Span<'static>> = Vec::new();
    head.extend(state_mark(bash.run, ctx));
    head.push(Span::styled(
        prompt,
        theme
            .style(color_token)
            .emphasize(crate::ui::design::Emphasis::Strong),
    ));
    head.push(Span::styled(
        format!("{}you", glyphs::set().sep),
        theme.style(Token::Dim),
    ));
    if !running && let Some(ms) = time_ms {
        head.push(Span::styled(
            format!(
                "{}{}",
                glyphs::set().sep,
                format_duration_precise(ms_duration(ms))
            ),
            theme.style(Token::Dim),
        ));
    }
    lines.extend(padded(Line::from(head), pad, width));

    if !running {
        // The outcome in words under the gutter.
        let text = words.unwrap_or_else(|| match (bash.run, bash.exit_code) {
            (Run::Stopped, _) => "interrupted".to_string(),
            (_, Some(code)) => format!("exit {code}"),
            (Run::Failed, None) => "failed".to_string(),
            _ => "done".to_string(),
        });
        let token = match bash.run {
            Run::Failed => crate::theme::effects::state_token(&UiState::Failed),
            Run::Stopped => crate::theme::effects::state_token(&UiState::Stopped),
            _ => Token::Muted,
        };
        let mut spans = vec![Span::styled(gutter(), theme.style(Token::Dim))];
        match saved_path
            .as_deref()
            .and_then(|path| text.find(path).map(|at| (path, at)))
        {
            Some((path, at)) => {
                spans.push(Span::styled(text[..at].to_string(), theme.style(token)));
                spans.push(Span::styled(
                    path.to_string(),
                    theme
                        .style(token)
                        .emphasize(crate::ui::design::Emphasis::Underline),
                ));
                spans.push(Span::styled(
                    text[at + path.len()..].to_string(),
                    theme.style(token),
                ));
            }
            None => spans.push(Span::styled(text, theme.style(token))),
        }
        let from = lines.len();
        lines.extend(padded(Line::from(spans), pad, width));
        if let Some(path) = saved_path {
            paths.push((from..lines.len(), path));
        }
    }

    // Collapsed, the count of hidden lines leads the tail.
    if !open && hidden > 0 && !running {
        let earlier = format!(
            "{ell} +{hidden} earlier {}",
            if hidden == 1 { "line" } else { "lines" },
            ell = crate::theme::glyphs::set().ellipsis
        );
        let text = join_hint(&earlier, &tools_expand(ctx, "expand"));
        lines.extend(padded(
            Line::from(Span::styled(text, theme.style(Token::Dim))),
            pad + space::gutter_width(),
            width,
        ));
    }

    // A failure's output is what the reader came for: text colour, not the muted of a quiet success.
    let base = if bash.run == Run::Failed {
        Token::Text
    } else {
        Token::Muted
    };
    if !rows.is_empty() {
        let hang = pad + space::gutter_width();
        let inner = u16::try_from(usize::from(width).saturating_sub(2 * hang)).unwrap_or(0);
        let inner = inner.max(1);
        let indent = Span::raw(" ".repeat(hang));
        let style_slice = |slice: &[String]| -> Vec<Line<'static>> {
            if slice.iter().any(|row| next_sgr(row).is_some()) {
                let base_style = theme.style(base);
                crate::text::ansi::parse_lines_in(&slice.join("\n"), theme.mode)
                    .into_iter()
                    .map(|line| {
                        Line::from(
                            line.spans
                                .into_iter()
                                .map(|span| {
                                    Span::styled(span.content, base_style.patch(span.style))
                                })
                                .collect::<Vec<_>>(),
                        )
                    })
                    .collect()
            } else {
                let plain: Vec<String> = slice
                    .iter()
                    .map(|row| sanitize_terminal_text(row))
                    .collect();
                style_shell_lines(&plain, base, ctx)
            }
        };
        if open {
            for line in style_slice(&rows) {
                lines.extend(
                    wrap_line(&line, inner, &WrapOptions::default())
                        .into_iter()
                        .map(|row| prefix(row, &indent, width)),
                );
            }
        } else {
            let shown = style_slice(&rows[preview_from..]);
            lines.extend(
                tail_rows(shown, inner, PREVIEW_LINES)
                    .into_iter()
                    .map(|row| prefix(row, &indent, width)),
            );
        }
    }

    let mut animated = None;
    if running {
        let first = lines.len();
        lines.extend(loader_rows(&bash, ctx, width));
        animated = animation(message, ctx).map(|_| first..lines.len());
    } else {
        let mut notes: Vec<Line<'static>> = Vec::new();
        if open
            && text_block(message, 1)
                .and_then(|block| block.full.as_ref())
                .is_some_and(|asset| crate::store::history::is_loading_asset(ctx.store, &asset.id))
        {
            notes.push(Line::from(crate::ui::cells::notice::output_loader_spans(
                ctx,
            )));
        }
        if open && hidden > 0 {
            let hint = tools_expand(ctx, "collapse");
            if !hint.is_empty() {
                notes.push(Line::from(Span::styled(hint, theme.style(Token::Dim))));
            }
        }
        // Without a result header nothing above names the full output, so a truncated one (by the host, or by the
        // caps here) says where it is.
        let mut saved_note = None;
        if bash.header.is_none()
            && (bash.truncated || dropped > 0)
            && let Some(path) = &bash.saved
        {
            saved_note = Some(path.clone());
            notes.push(Line::from(Span::styled(
                format!("Output truncated. Full output: {}", clip(path, 4096)),
                theme.style(Token::Warning),
            )));
        }
        let first_note = lines.len();
        for note in notes {
            lines.extend(padded(note, pad + space::gutter_width(), width));
        }
        if let Some(path) = saved_note {
            paths.push((first_note..lines.len(), path));
        }
    }

    let path_regions: Vec<CellRegion> = paths
        .into_iter()
        .flat_map(|(rows, path)| {
            let shown = clip(&path, 4096);
            let first = rows.start;
            let slice = lines.get(rows).unwrap_or(&[]);
            find_on_rows(slice, &shown)
                .into_iter()
                .map(move |(row, col, span)| CellRegion {
                    row: first + row,
                    col,
                    width: span,
                    target: Target::Path {
                        path: path.clone(),
                        line: None,
                    },
                    hover: HoverStyle::Underline,
                    tooltip: None,
                })
        })
        .collect();
    let mut layout = CellLayout::from_lines(lines);
    mark_gutters(&mut layout, pad);
    layout.animated = animated;
    let height = layout.lines.len();
    if expandable {
        for row in 1..height {
            layout.push_region(CellRegion::row(row, Target::ToggleCell(cell.id.clone())));
        }
    }
    // A path wins over the row toggle under it; the header row is the card's primary target, registered last.
    for region in path_regions {
        layout.push_region(region);
    }
    if expandable && height > 0 {
        layout.push_region(CellRegion {
            hover: HoverStyle::Bg(Token::SelectedBg),
            ..CellRegion::row(0, Target::ToggleCell(cell.id.clone()))
        });
    }
    layout
}

fn prefix(row: Line<'static>, indent: &Span<'static>, width: u16) -> Line<'static> {
    let mut spans = vec![indent.clone()];
    spans.extend(row.spans);
    truncate_line(&Line::from(spans), usize::from(width))
}

/// The loader rows of a running card for this frame: what the layout cache swaps in on an animation tick (the
/// spinner, the clock) without laying the card out again. `None` once the card is no longer running.
pub fn animated_rows(
    message: &Message,
    ctx: &Ctx<'_>,
    width: u16,
    old: &[Line<'static>],
) -> Option<Vec<Line<'static>>> {
    let bash = read(message, ctx);
    if bash.run != Run::Running {
        return None;
    }
    let rows = loader_rows(&bash, ctx, width);
    // The spinner keeps its width and the message after it may grow (`Running… 9s`, `Running… 10s`); anything else
    // moving means the card lays out again.
    let stable = rows.len() == old.len()
        && rows.iter().zip(old).all(|(new, old)| {
            new.spans.len() == old.spans.len()
                && new
                    .spans
                    .iter()
                    .zip(&old.spans)
                    .rev()
                    .skip(1)
                    .all(|(a, b)| str_width(&a.content) == str_width(&b.content))
        });
    stable.then_some(rows)
}

/// A running `!` card ticks its spinner every 200 ms (every 500 ms while the terminal is unfocused) and its elapsed time
/// every second whether or not the terminal has focus; with reduced motion or a screen reader (no spinner drawn) only
/// the clock ticks, and only when the card knows its start.
pub fn animation(message: &Message, ctx: &Ctx<'_>) -> Option<(u64, Duration)> {
    let running = !message.complete || message.status == Some(MessageStatus::Streaming);
    if !running {
        return None;
    }
    let wall = ctx.wall_ms.max(0.0);
    if accessibility::motion_allowed(ctx) {
        let interval = glyphs::SPINNER_INTERVAL.as_millis() as f64;
        let tick = (wall / interval) as u64;
        let every = glyphs::decor_every(ctx.focused, glyphs::SPINNER_INTERVAL);
        return Some((tick, glyphs::next_step(wall, every)));
    }
    let start = message.timestamp?;
    let elapsed = (wall - start).max(0.0);
    let next = 1000.0 - elapsed % 1000.0;
    Some((
        (elapsed / 1000.0) as u64,
        Duration::from_millis(next.ceil().max(1.0) as u64),
    ))
}

pub fn cell_animation(cell: &Cell, message: &Message, ctx: &Ctx<'_>) -> Option<(u64, Duration)> {
    animation(message, ctx).or_else(|| {
        let open = expanded(cell, ctx);
        let loading = open
            && message.complete
            && message.status != Some(MessageStatus::Streaming)
            && text_block(message, 1)
                .and_then(|block| block.full.as_ref())
                .is_some_and(|asset| crate::store::history::is_loading_asset(ctx.store, &asset.id));
        loading
            .then(|| crate::ui::cells::notice::output_loader_animation(ctx))
            .flatten()
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Instant;

    use serde_json::json;

    use ratatui::style::Style;

    use crate::store::transcript::CellBody;
    use crate::store::{CellId, Store};
    use crate::text::str_width;
    use crate::theme::{ColorMode, Theme};

    fn cell_of(message: serde_json::Value) -> Cell {
        let message: Message =
            serde_json::from_value(message).unwrap_or_else(|error| panic!("message: {error}"));
        Cell {
            id: CellId::Message(message.id.clone()),
            key: Default::default(),
            rev: 1,
            toggled: false,
            body: CellBody::Message(Box::new(message)),
        }
    }

    fn render(cell: &Cell, width: u16, wall_ms: f64) -> Vec<String> {
        let store = Store::default();
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, Instant::now(), wall_ms);
        let CellBody::Message(message) = &cell.body else {
            panic!("not a message");
        };
        message_layout(cell, message, &ctx, width)
            .lines
            .iter()
            .map(|line| line.spans.iter().map(|s| s.content.as_ref()).collect())
            .collect()
    }

    fn bash_message(output: &str, extra: serde_json::Value) -> serde_json::Value {
        let mut message = json!({
            "id": "b1", "role": "bashExecution", "text": "", "complete": true, "status": "completed",
            "content": [
                { "id": "c0", "type": "text", "text": "$ cargo test" },
                { "id": "c1", "type": "text", "text": output },
            ],
        });
        if let (Some(base), Some(extra)) = (message.as_object_mut(), extra.as_object()) {
            for (key, value) in extra {
                base.insert(key.clone(), value.clone());
            }
        }
        message
    }

    #[test]
    fn copy_skips_only_complete_gutters_across_spans() {
        let marker = gutter();
        let mut layout = CellLayout::from_lines(vec![
            Line::from("header"),
            Line::from(vec![
                Span::raw("  "),
                Span::raw(marker[1..].to_string()),
                Span::raw("result"),
            ]),
            Line::from(format!(" {marker}next")),
            Line::from(format!("  {marker}indented")),
        ]);
        mark_gutters(&mut layout, 1);
        assert_eq!(layout.chrome_cols, vec![0, 6, 6]);
    }

    #[test]
    fn error_warning_and_path_lines_are_recognised() {
        for line in [
            "error: boom",
            "  FAIL src/a.test.ts",
            "TypeError: x is not a function",
            "fatal: not a repo",
            "✗ failed",
            "Traceback (most recent call last)",
        ] {
            assert!(is_error_line(line), "{line}");
        }
        for line in ["errors found", "all good", "npm ERR! code"] {
            assert!(!is_error_line(line), "{line}");
        }
        assert!(is_warning_line("warning: unused"));
        assert!(is_warning_line("npm WARN deprecated x"));
        assert!(!is_warning_line("warnings: none"));
        assert_eq!(
            path_head("src/a.rs:12:5: error"),
            Some((0, "src/a.rs:12:5".len()))
        );
        assert_eq!(
            path_head("  lib/x.ts:3 note"),
            Some((2, "lib/x.ts:3".len()))
        );
        assert_eq!(path_head("https://x.test/a:80"), None);
        assert_eq!(path_head("word:12 plain"), None);
        assert_eq!(path_head("a.rs:12"), Some((0, 7)));
    }

    #[test]
    fn shell_lines_take_error_warning_and_code_colours() {
        let store = Store::default();
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let lines = style_shell_lines(
            &[
                "error: bad".into(),
                "warning: meh".into(),
                "src/a.rs:4: here".into(),
                "plain".into(),
                "".into(),
            ],
            Token::Muted,
            &ctx,
        );
        assert_eq!(lines[0].spans[0].style, theme.style(Token::Error));
        assert_eq!(lines[1].spans[0].style, theme.style(Token::Warning));
        assert_eq!(lines[2].spans[1].style, theme.style(Token::MdCode));
        assert_eq!(lines[3].spans[0].style, theme.style(Token::Muted));
        assert!(lines[4].spans.iter().all(|span| span.content.is_empty()));
        // An error base takes no per-line colours.
        let failed = style_shell_lines(&["warning: x".into()], Token::Error, &ctx);
        assert_eq!(failed[0].spans[0].style, theme.style(Token::Error));
    }

    #[test]
    fn sgr_colours_apply_and_other_sequences_are_removed() {
        let base = Style::default().fg(ratatui::style::Color::Gray);
        let text = "\u{1b}[31mred\u{1b}[0m plain \u{1b}]8;;http://x\u{7}link\u{1b}]8;;\u{7}\n\u{1b}[2Jnext\n\n";
        let lines = sgr_lines(text, base).unwrap_or_else(|| panic!("has SGR"));
        let rows: Vec<String> = lines
            .iter()
            .map(|line| {
                line.spans
                    .iter()
                    .map(|span| span.content.as_ref())
                    .collect()
            })
            .collect();
        assert_eq!(rows, vec!["red plain link", "next"]);
        assert_eq!(lines[0].spans[0].style.fg, Some(ratatui::style::Color::Red));
        assert!(sgr_lines("no colours \u{1b}]0;title\u{7}", base).is_none());
    }

    /// Coloured output keeps the tab stops of plain output (every 4 columns), counted across colour changes.
    #[test]
    fn sgr_tabs_stop_where_plain_tabs_do() {
        let base = Style::default();
        let text_of = |text: &str| -> Vec<String> {
            sgr_lines(text, base)
                .unwrap_or_else(|| panic!("has SGR"))
                .iter()
                .map(|line| {
                    line.spans
                        .iter()
                        .map(|span| span.content.as_ref())
                        .collect()
                })
                .collect()
        };
        assert_eq!(
            text_of("\u{1b}[31ma\u{1b}[0m\tb\nab\u{1b}[32mc\td\u{1b}[0m"),
            ["a   b", "abc d"]
        );
        assert_eq!(
            crate::text::width::expand_tabs("a\tb\nabc\td", 4),
            "a   b\nabc d"
        );
    }

    #[test]
    fn unified_diff_output_is_drawn_as_a_diff() {
        let store = Store::default();
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let rows: Vec<String> = ["@@ -1 +1 @@", "-old", "+new"].map(String::from).to_vec();
        let lines = style_shell_lines(&rows, Token::Muted, &ctx);
        assert_eq!(lines[0].spans[0].style, theme.style(Token::Accent));
        assert!(
            lines[1].spans.iter().any(
                |span| span.content == "-" && span.style == theme.style(Token::ToolDiffRemoved)
            )
        );
    }

    #[test]
    fn carriage_returns_redraw_and_caps_keep_the_newest() {
        let (rows, dropped) = retained_lines("a\r\nprogress 10%\rprogress 100%\nlast\n\n");
        assert_eq!(rows, vec!["a", "progress 100%", "last"]);
        assert_eq!(dropped, 0);
        let many: String = (0..2500).map(|i| format!("l{i}\n")).collect();
        let (rows, dropped) = retained_lines(&many);
        assert_eq!(rows.len(), MAX_LINES);
        assert_eq!(dropped, 500);
        assert_eq!(rows.last().map(String::as_str), Some("l2499"));
        let (rows, _) = retained_lines("x\u{1b}]8;;http://evil\u{7}y\u{1b}]8;;\u{7}");
        assert_eq!(rows, vec!["xy"]);
    }

    #[test]
    fn header_parts_split_outcome_time_and_path() {
        let (text, time, path) =
            outcome_parts("[exit 0 · 4.2s · 312 lines · full output: /tmp/o.log]");
        assert_eq!(text, "exit 0 · 312 lines · full output: /tmp/o.log");
        assert_eq!(time, Some(4200.0));
        assert_eq!(path.as_deref(), Some("/tmp/o.log"));
        let (_, time, _) = outcome_parts("[exit 1 · 0.4s]");
        assert_eq!(time, None);
    }

    #[test]
    fn finished_card_shows_mark_outcome_and_collapsed_tail() {
        let output: String = (1..=30).map(|i| format!("line {i}\n")).collect();
        let cell = cell_of(bash_message(
            &output,
            json!({ "details": { "exitCode": 0, "header": "[exit 0 · 4.2s · 30 lines]" }, "durationMs": 4200.0 }),
        ));
        let rows = render(&cell, 60, 0.0);
        assert_eq!(rows[0], " ✓ ! cargo test · you · 4.2s");
        assert_eq!(rows[1], " ".to_string() + &gutter() + "exit 0 · 30 lines");
        assert!(rows[2].contains("… +10 earlier lines"), "{rows:?}");
        assert!(rows[2].contains("to expand"), "{rows:?}");
        assert_eq!(rows.last().map(String::as_str), Some("      line 30"));
        assert_eq!(rows.iter().filter(|r| r.contains("line ")).count(), 20);
    }

    #[test]
    fn failed_and_stopped_cards_use_their_marks() {
        let failed = cell_of(bash_message(
            "boom",
            json!({ "status": "failed", "details": { "exitCode": 2 } }),
        ));
        let rows = render(&failed, 50, 0.0);
        assert_eq!(rows[0], " ✗ ! cargo test · you");
        assert_eq!(rows[1], " ".to_string() + &gutter() + "exit 2");
        let stopped = cell_of(bash_message("", json!({ "status": "aborted" })));
        let rows = render(&stopped, 50, 0.0);
        assert_eq!(rows[0], " ⊘ ! cargo test · you");
        assert_eq!(rows[1], " ".to_string() + &gutter() + "interrupted");
        let excluded = cell_of(bash_message(
            "",
            json!({ "details": { "excludeFromContext": true } }),
        ));
        assert_eq!(render(&excluded, 50, 0.0)[0], " ✓ !! cargo test · you");
    }

    #[test]
    fn a_stopped_card_wears_the_stopped_colour_not_the_failure_colour() {
        let store = crate::store::Store::new();
        let theme = crate::theme::Theme::octocode_dark(crate::theme::ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, std::time::Instant::now(), 0.0);
        let style = |run| state_mark(run, &ctx).map(|span| span.style);
        assert_eq!(
            style(Run::Stopped),
            Some(theme.style(crate::theme::effects::state_token(&UiState::Stopped)))
        );
        assert_ne!(style(Run::Stopped), style(Run::Failed));
    }

    #[test]
    fn running_card_shows_the_tail_and_a_loader_row() {
        let cell = cell_of(bash_message(
            "building\nlinking",
            json!({ "complete": false, "status": "streaming", "timestamp": 1000.0 }),
        ));
        let rows = render(&cell, 60, 13_400.0);
        assert_eq!(rows[0], " ! cargo test · you");
        assert_eq!(rows[1], "      building");
        assert_eq!(rows[2], "      linking");
        assert_eq!(rows[3], "");
        assert!(rows[4].starts_with(" "), "{rows:?}");
        assert!(rows[4].contains("Running… 12s · esc cancel"), "{rows:?}");
        assert!(!rows.iter().any(|row| row.contains("⎿")));
    }

    #[test]
    fn running_card_animates_unless_reduced_and_slows_without_focus() {
        let store = Store::default();
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, Instant::now(), 450.0);
        let cell = cell_of(bash_message(
            "",
            json!({ "complete": false, "status": "streaming" }),
        ));
        let CellBody::Message(message) = &cell.body else {
            panic!("not a message");
        };
        let (tick, next) = animation(message, &ctx).unwrap_or_else(|| panic!("animates"));
        assert_eq!(tick, 3);
        assert_eq!(next, Duration::from_millis(30));
        // Unfocused, the spinner keeps going on the slower 500 ms grid.
        let mut unfocused = ctx;
        unfocused.focused = false;
        let (_, slow) = animation(message, &unfocused).unwrap_or_else(|| panic!("slows"));
        assert_eq!(slow, Duration::from_millis(50));
        let mut reduced = ctx;
        reduced.reduced_motion = true;
        assert!(
            animation(message, &reduced).is_none(),
            "no start time, no clock"
        );
        // The clock keeps counting with the terminal unfocused, motion or not.
        let timed = cell_of(bash_message(
            "",
            json!({ "complete": false, "status": "streaming", "timestamp": 100.0 }),
        ));
        let CellBody::Message(timed) = &timed.body else {
            panic!("not a message");
        };
        let mut still = unfocused;
        still.reduced_motion = true;
        let (second, next) = animation(timed, &still).unwrap_or_else(|| panic!("clock"));
        assert_eq!((second, next), (0, Duration::from_millis(650)));
        let finished = cell_of(bash_message("", json!({})));
        let CellBody::Message(done) = &finished.body else {
            panic!("not a message");
        };
        assert!(animation(done, &ctx).is_none());
    }

    #[test]
    fn narrow_and_wide_input_never_overflows_the_width() {
        let output = "日本語のとても長い出力行です。😀😀😀 more text that needs wrapping around";
        let cell = cell_of(bash_message(output, json!({})));
        for width in [12u16, 20, 40] {
            let rows = render(&cell, width, 0.0);
            for row in &rows {
                assert!(str_width(row) <= usize::from(width), "{width}: {row:?}");
            }
        }
    }

    #[test]
    fn truncated_output_without_a_header_names_the_saved_file() {
        let cell = cell_of(bash_message(
            "x",
            json!({ "details": { "truncated": true, "fullOutputPath": "/tmp/full.log" } }),
        ));
        let rows = render(&cell, 80, 0.0);
        assert!(
            rows.iter()
                .any(|row| row.contains("Output truncated. Full output: /tmp/full.log")),
            "{rows:?}"
        );
    }

    #[test]
    fn expandable_cards_register_a_toggle_on_every_row() {
        let output: String = (1..=30).map(|i| format!("line {i}\n")).collect();
        let cell = cell_of(bash_message(&output, json!({})));
        let store = Store::default();
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let CellBody::Message(message) = &cell.body else {
            panic!("not a message");
        };
        let layout = message_layout(&cell, message, &ctx, 60);
        assert_eq!(layout.regions.len(), layout.lines.len());
        assert_eq!(layout.regions.last().map(|r| r.row), Some(0));
        let short = cell_of(bash_message("one", json!({})));
        let CellBody::Message(message) = &short.body else {
            panic!("not a message");
        };
        assert!(message_layout(&short, message, &ctx, 60).regions.is_empty());
    }

    fn layout_with(cell: &Cell, width: u16, tweak: impl FnOnce(&mut Ctx<'_>)) -> CellLayout {
        let store = Store::default();
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut ctx = Ctx::new(&store, &theme, Instant::now(), 13_400.0);
        tweak(&mut ctx);
        let CellBody::Message(message) = &cell.body else {
            panic!("not a message");
        };
        message_layout(cell, message, &ctx, width)
    }

    fn row_text(line: &Line<'_>) -> String {
        line.spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect()
    }

    #[test]
    fn the_saved_output_path_is_a_click_target() {
        let cell = cell_of(bash_message(
            "ok",
            json!({ "details": { "exitCode": 0, "header": "[exit 0 · 4.2s · full output: /tmp/o.log]" } }),
        ));
        let layout = layout_with(&cell, 80, |_| {});
        let region = layout
            .regions
            .iter()
            .find(|region| matches!(&region.target, Target::Path { path, .. } if path == "/tmp/o.log"))
            .unwrap_or_else(|| panic!("a path region: {:?}", layout.regions));
        let text = row_text(&layout.lines[region.row]);
        let before: String = text.chars().take(usize::from(region.col)).collect();
        assert_eq!(before, format!(" {}exit 0 · full output: ", gutter()));
        assert_eq!(region.width, 10);
        // It is not a card with hidden lines, yet the path still opens.
        assert!(
            !layout
                .regions
                .iter()
                .any(|region| matches!(region.target, Target::ToggleCell(_)))
        );
    }

    #[test]
    fn output_the_caps_cut_names_the_saved_file() {
        let output: String = (0..2500).map(|i| format!("l{i}\n")).collect();
        let cell = cell_of(bash_message(
            &output,
            json!({ "details": { "fullOutputPath": "/tmp/all.log" } }),
        ));
        let layout = layout_with(&cell, 80, |_| {});
        let rows: Vec<String> = layout.lines.iter().map(row_text).collect();
        assert!(
            rows.iter()
                .any(|row| row.contains("Output truncated. Full output: /tmp/all.log")),
            "{:?}",
            &rows[rows.len().saturating_sub(3)..]
        );
        assert!(layout.regions.iter().any(
            |region| matches!(&region.target, Target::Path { path, .. } if path == "/tmp/all.log")
        ));
    }

    #[test]
    fn a_screen_reader_or_still_motion_hides_or_stills_the_spinner() {
        let cell = cell_of(bash_message(
            "",
            json!({ "complete": false, "status": "streaming", "timestamp": 1000.0 }),
        ));
        let spoken = layout_with(&cell, 60, |ctx| ctx.screen_reader = true);
        let loader = row_text(spoken.lines.last().unwrap_or(&Line::default()));
        assert_eq!(loader.trim_start(), "Running… 12s · esc cancel");
        let still = layout_with(&cell, 60, |ctx| ctx.reduced_motion = true);
        let loader = row_text(still.lines.last().unwrap_or(&Line::default()));
        assert!(
            loader.starts_with(&format!(
                " {} Running…",
                glyphs::light(&crate::protocol::UiState::Running)
            )),
            "{loader:?}"
        );
        let store = Store::default();
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut ctx = Ctx::new(&store, &theme, Instant::now(), 13_400.0);
        ctx.screen_reader = true;
        let CellBody::Message(message) = &cell.body else {
            panic!("not a message");
        };
        assert_eq!(
            animation(message, &ctx),
            Some((12, Duration::from_millis(600))),
            "no spinner is drawn, so only the clock ticks"
        );
    }

    #[test]
    fn the_card_draws_into_a_buffer_at_every_width_with_wide_text() {
        let cell = cell_of(bash_message(
            "出力😀の行\nplain line\nerror: 失敗",
            json!({ "status": "failed", "details": { "exitCode": 1 } }),
        ));
        for width in [1u16, 6, 12, 30, 80] {
            let layout = layout_with(&cell, width, |_| {});
            let area = ratatui::layout::Rect::new(
                0,
                0,
                width,
                u16::try_from(layout.lines.len()).unwrap_or(1),
            );
            let mut buf = ratatui::buffer::Buffer::empty(area);
            for (y, line) in layout.lines.iter().enumerate() {
                let y = u16::try_from(y).unwrap_or(0);
                buf.set_line(0, y, line, width);
                assert!(
                    str_width(&row_text(line)) <= usize::from(width),
                    "{width}: {line:?}"
                );
            }
            if width >= 30 {
                let first: String = (0..width)
                    .map(|x| buf[(x, 0)].symbol().to_string())
                    .collect();
                assert!(first.starts_with(" ✗ ! cargo test · you"), "{first:?}");
                let error_row = layout
                    .lines
                    .iter()
                    .find(|line| row_text(line).contains("error: 失敗"))
                    .unwrap_or_else(|| panic!("the error line"));
                assert!(
                    error_row
                        .spans
                        .iter()
                        .any(|span| span.content.contains("失敗") && span.style.fg.is_some())
                );
            }
        }
    }

    #[test]
    fn user_bang_bash_preserves_sgr_in_truecolor_and_strips_in_nocolor() {
        let cell = cell_of(bash_message(
            "\x1b[32mok\x1b[0m\n\x1b[41m   \x1b[0m\n",
            json!({ "details": { "exitCode": 0 } }),
        ));
        let CellBody::Message(message) = &cell.body else {
            panic!("not a message");
        };
        let store = Store::default();

        let tc = Theme::octocode_dark(ColorMode::TrueColor);
        let tc_ctx = Ctx::new(&store, &tc, Instant::now(), 0.0);
        let tc_layout = message_layout(&cell, message, &tc_ctx, 60);
        assert!(
            tc_layout.lines.iter().any(|line| {
                line.spans
                    .iter()
                    .any(|s| s.content == "ok" && s.style.fg == Some(ratatui::style::Color::Green))
            }),
            "TrueColor ! bash must preserve green SGR: {:?}",
            tc_layout.lines
        );

        let nc = Theme::octocode_dark(ColorMode::NoColor);
        let nc_ctx = Ctx::new(&store, &nc, Instant::now(), 0.0);
        let nc_layout = message_layout(&cell, message, &nc_ctx, 60);
        assert!(
            nc_layout.lines.iter().any(|line| {
                line.spans
                    .iter()
                    .any(|s| s.content == "ok" && s.style.fg.is_none() && s.style.bg.is_none())
            }),
            "NoColor ! bash must strip all SGR colours: {:?}",
            nc_layout.lines
        );

        // Background-styled blank span survives in sgr_lines_in.
        let bg_lines = sgr_lines_in(
            "\n\x1b[41m   \x1b[0m\n",
            Style::default(),
            ColorMode::TrueColor,
        )
        .expect("has SGR");
        assert_eq!(bg_lines.len(), 1);
        assert_eq!(
            bg_lines[0].spans[0].style.bg,
            Some(ratatui::style::Color::Red)
        );
    }
}
