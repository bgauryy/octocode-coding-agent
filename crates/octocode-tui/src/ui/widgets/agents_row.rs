//! One row of the `octocode-agents` widget: `{prefix}{mark} {name} · {model:effort} · {detail}` on the left, and the
//! subagent's spend and time (`142k tok · $0.84 · 6m39s`) flush right. The right column keeps its room at every width;
//! the left side is clipped before it.

use std::time::Duration;

use ratatui::text::{Line, Span};

use crate::protocol::{AgentRow, AgentRowState, UiState};
use crate::text::{format_duration, str_width, truncate_line};
use crate::theme::effects::state_token;
use crate::theme::glyphs::{self, session_decor_every};
use crate::theme::{Theme, Token};
use crate::ui::design::{Emphasis, Stress, space};

/// Widths from which the right column shows tokens, cost and time; from `MEDIUM` short tokens and time; below, time.
const WIDE: usize = 104;
const MEDIUM: usize = 72;
/// The role a subagent has unless told otherwise: not named once its model shows.
const DEFAULT_ROLE: &str = "implementer";
/// Duration of the brief crisp settle highlight when a `Done` agent row finishes (`2 * GLOW_FRAME` / `4 * MOTION_STEP`).
pub(super) const DONE_FLASH_WINDOW: Duration = Duration::from_millis(480);

/// Remaining settle-flash time when a `Done` row finished recently on `wall_ms`; `None` once settled or untimed.
pub(super) fn done_flash_remaining(row: &AgentRow, wall_ms: f64) -> Option<Duration> {
    if row.state != AgentRowState::Done {
        return None;
    }
    let started = row.started_at.filter(|t| t.is_finite())?;
    let duration = row.duration_ms.filter(|d| d.is_finite() && *d >= 0.0)?;
    if !wall_ms.is_finite() {
        return None;
    }
    let finished_at_ms = started + duration;
    let elapsed_ms = wall_ms - finished_at_ms;
    let window_ms = DONE_FLASH_WINDOW.as_millis() as f64;
    if elapsed_ms < 0.0 || elapsed_ms >= window_ms {
        return None;
    }
    let remaining_ms = (window_ms - elapsed_ms).ceil().max(1.0);
    Some(Duration::from_millis(remaining_ms as u64))
}

fn to_ui_state(state: AgentRowState) -> UiState {
    match state {
        AgentRowState::Running => UiState::Running,
        AgentRowState::Waiting => UiState::Waiting,
        AgentRowState::Pending => UiState::Pending,
        AgentRowState::Done => UiState::Done,
        AgentRowState::Failed => UiState::Failed,
        AgentRowState::Stopped => UiState::Stopped,
    }
}

/// A row's mark: a running row steps the smooth braille spinner while `moving`, else holds the still running light;
/// waiting and pending rows draw their lights, finished rows their outcome marks (`✓ ✗ ⊘`).
pub(super) fn state_mark(state: AgentRowState, moving: bool, wall_ms: f64) -> &'static str {
    let g = glyphs::set();
    let ui = to_ui_state(state);
    match state {
        AgentRowState::Running if moving && !g.spinner.is_empty() => {
            let step = session_decor_every(true, false, glyphs::MOTION_STEP)
                .as_millis()
                .max(1) as u64;
            g.spinner[((wall_ms.max(0.0) as u64) / step) as usize % g.spinner.len()]
        }
        AgentRowState::Running | AgentRowState::Waiting | AgentRowState::Pending => g.light(&ui),
        AgentRowState::Done | AgentRowState::Failed | AgentRowState::Stopped => g.state(&ui),
    }
}

/// The row's time: counting up from `started_at` while it runs, else its final `duration_ms`.
pub(super) fn format_row_duration(row: &AgentRow, wall_ms: f64) -> Option<String> {
    if row.state == AgentRowState::Running
        && let Some(started) = row.started_at
        && wall_ms.is_finite()
        && started.is_finite()
        && wall_ms >= started
        && let Ok(dur) = Duration::try_from_secs_f64(((wall_ms - started) / 1000.0).max(0.0))
    {
        return Some(format_duration(dur));
    }
    let ms = row.duration_ms.filter(|ms| ms.is_finite() && *ms >= 0.0)?;
    Duration::try_from_secs_f64(ms / 1000.0)
        .ok()
        .map(format_duration)
}

/// `950`, `1.3k`, `142k`, `1.4M`: one decimal below ten of a unit, whole units above.
pub(super) fn compact_tokens(tokens: u64) -> String {
    let scaled = |unit: f64| {
        let value = tokens as f64 / unit;
        if value < 9.95 {
            let tenths = (value * 10.0).round() / 10.0;
            if tenths.fract() == 0.0 {
                format!("{tenths:.0}")
            } else {
                format!("{tenths:.1}")
            }
        } else {
            format!("{:.0}", value.round())
        }
    };
    match tokens {
        0..1_000 => tokens.to_string(),
        1_000..999_500 => format!("{}k", scaled(1_000.0)),
        _ => format!("{}M", scaled(1_000_000.0)),
    }
}

/// The right column for `max_width`: wide `142k tok · $0.84 · 6m39s`, medium `142k · 6m39s`, narrow `6m39s`.
pub(super) fn right_telemetry(row: &AgentRow, wall_ms: f64, max_width: usize) -> String {
    let tokens = row.tokens.filter(|tokens| *tokens > 0);
    let duration = format_row_duration(row, wall_ms);
    let parts: Vec<String> = if max_width >= WIDE {
        let cost = row
            .cost
            .filter(|cost| cost.is_finite() && *cost >= 0.01)
            .map(|cost| format!("${cost:.2}"));
        [
            tokens.map(|n| format!("{} tok", compact_tokens(n))),
            cost,
            duration,
        ]
        .into_iter()
        .flatten()
        .collect()
    } else if max_width >= MEDIUM {
        [tokens.map(compact_tokens), duration]
            .into_iter()
            .flatten()
            .collect()
    } else {
        duration.into_iter().collect()
    };
    parts.join(glyphs::set().sep)
}

/// The role worth naming: none once the model shows and the role (with any ` · <model>` badge stripped) is default.
fn shown_role(row: &AgentRow) -> Option<&str> {
    let raw = row.role.as_deref().filter(|role| !role.is_empty())?;
    let Some(model) = row.model.as_deref().filter(|model| !model.is_empty()) else {
        return Some(raw);
    };
    let clean = raw
        .strip_suffix(model)
        .and_then(|prefix| {
            prefix
                .strip_suffix(glyphs::set().sep)
                .or(Some(prefix.trim_end()))
        })
        .unwrap_or(raw);
    (!clean.is_empty() && clean != DEFAULT_ROLE).then_some(clean)
}

/// One agent row, `max_width` wide at most, the right column flush right.
pub(super) fn row_line(
    row: &AgentRow,
    theme: &Theme,
    pad: &str,
    moving: bool,
    wall_ms: f64,
    max_width: usize,
) -> Line<'static> {
    let g = glyphs::set();
    let flashing = moving && done_flash_remaining(row, wall_ms).is_some();
    let settled = matches!(row.state, AgentRowState::Done | AgentRowState::Stopped) && !flashing;
    let (name_token, detail_token) = if settled {
        (Token::Muted, Token::Dim)
    } else {
        (Token::Text, Token::Muted)
    };
    let mut spans = vec![Span::raw(pad.to_string())];
    if let Some(prefix) = row.prefix.as_deref().filter(|prefix| !prefix.is_empty()) {
        spans.push(Span::styled(prefix.to_string(), theme.style(Token::Dim)));
    }
    let mark = state_mark(row.state, moving, wall_ms);
    let mark_style = if flashing {
        theme.style(Token::Success).emphasize(Emphasis::Strong)
    } else {
        theme.style(state_token(&to_ui_state(row.state)))
    };
    spans.push(Span::styled(format!("{mark} "), mark_style));
    spans.push(Span::styled(row.name.clone(), theme.style(name_token)));
    if let Some(model) = row.model.as_deref().filter(|model| !model.is_empty()) {
        spans.push(Span::styled(g.sep.to_string(), theme.style(Token::Dim)));
        spans.push(Span::styled(model.to_string(), theme.style(Token::Accent)));
    }
    if let Some(role) = shown_role(row) {
        spans.push(Span::styled(
            format!(" ({role})"),
            theme.style(Token::Muted),
        ));
    }
    if let Some(detail) = row.detail.as_deref().filter(|detail| !detail.is_empty()) {
        spans.push(Span::styled(
            format!("{}{detail}", g.sep),
            theme.style(detail_token),
        ));
    }
    let right = right_telemetry(row, wall_ms, max_width);
    if right.is_empty() {
        return truncate_line(&Line::from(spans), max_width);
    }
    // The right column keeps its room: the left side is clipped before it, never the time.
    let right_cols = str_width(&right);
    let mut line = truncate_line(
        &Line::from(spans),
        max_width.saturating_sub(right_cols + space::GAP).max(1),
    );
    let fill = max_width.saturating_sub(line.width() + right_cols);
    line.spans.push(Span::raw(" ".repeat(fill)));
    line.spans
        .push(Span::styled(right, theme.style(Token::Dim)));
    truncate_line(&line, max_width)
}
