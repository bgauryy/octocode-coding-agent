//! Native Rust renderers for structured built-in status widgets (`host.widgets`):
//! - `octocode-queued` (`DeliveryWidget`, above editor)
//! - `octocode-agents` (`AgentsWidget`, below editor)
//!
//! Animated spinners step on Rust's `MOTION_STEP` clock and elapsed durations count up locally from
//! `started_at`, eliminating Node `animationClock` ANSI IPC traffic.

use std::time::Duration;

use ratatui::text::{Line, Span};

use crate::protocol::{AgentRow, AgentRowState, UiState};
use crate::store::{Store, status::WidgetPlacement};
use crate::text::{format_duration, truncate_line};
use crate::theme::effects::state_token;
use crate::theme::glyphs::{self, MOTION_STEP, session_decor_every};
use crate::theme::{Theme, Token};
use crate::ui::component::Ctx;

/// Widget key used when emitting `WidgetClick` for clickable agent rows.
const AGENTS_KEY: &str = "octocode-agents";

/// Maximum rows rendered per structured widget so the editor always keeps room.
const MAX_DELIVERY_ITEMS: usize = 5;
const MAX_AGENT_ROWS: usize = 12;

/// One rendered row paired with its optional click owner `(widget_key, line_index)`.
pub type StatusOwnedRow = (Line<'static>, Option<(String, usize)>);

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

fn has_running_agents(store: &Store) -> bool {
    store
        .status
        .agents_widget
        .as_ref()
        .is_some_and(|w| w.rows.iter().any(|r| r.state == AgentRowState::Running))
}

fn has_timed_running_agents(store: &Store) -> bool {
    store.status.agents_widget.as_ref().is_some_and(|w| {
        w.rows
            .iter()
            .any(|r| r.state == AgentRowState::Running && r.started_at.is_some())
    })
}

/// Cache-busting tick bucket for `WidgetRowsCache`: `0` when static/idle so no cache invalidation occurs.
pub fn tick_key(store: &Store, wall_ms: f64) -> u64 {
    if !has_running_agents(store) {
        return 0;
    }
    let reduced = store.session.meta.settings.reduced_motion;
    if !reduced {
        let step_ms = session_decor_every(store.app.focused, false, MOTION_STEP).as_millis() as f64;
        if step_ms > 0.0 && wall_ms.is_finite() && wall_ms >= 0.0 {
            return (wall_ms / step_ms).floor() as u64;
        }
    }
    if has_timed_running_agents(store) && wall_ms.is_finite() && wall_ms >= 0.0 {
        return (wall_ms / 1000.0).floor() as u64;
    }
    0
}

/// Next animation/clock frame deadline for structured status widgets (`None` when idle).
pub fn next_frame_in(ctx: &Ctx<'_>) -> Option<Duration> {
    if !has_running_agents(ctx.store) {
        return None;
    }
    let reduced = ctx.store.session.meta.settings.reduced_motion;
    let grid = session_decor_every(ctx.store.app.focused, false, MOTION_STEP);
    let spinner_due = (!reduced).then(|| glyphs::next_step(ctx.wall_ms, grid));
    let clock_due = has_timed_running_agents(ctx.store).then(|| {
        let rem = 1000.0 - ctx.wall_ms.rem_euclid(1000.0);
        let ms = if rem.is_finite() && rem >= 1.0 {
            rem as u64
        } else {
            1000
        };
        let raw = Duration::from_millis(ms);
        if spinner_due.is_some() {
            glyphs::snap_to_grid(ctx.wall_ms, raw, grid)
        } else {
            raw
        }
    });
    match (spinner_due, clock_due) {
        (Some(a), Some(b)) => Some(a.min(b)),
        (Some(a), None) => Some(a),
        (None, Some(b)) => Some(b),
        (None, None) => None,
    }
}

fn format_row_duration(row: &AgentRow, wall_ms: f64) -> Option<String> {
    if row.state == AgentRowState::Running
        && let Some(started) = row.started_at
        && wall_ms.is_finite()
        && started.is_finite()
        && wall_ms >= started
    {
        let secs = ((wall_ms - started) / 1000.0).max(0.0);
        if let Ok(dur) = Duration::try_from_secs_f64(secs) {
            return Some(format_duration(dur));
        }
    }
    if let Some(ms) = row.duration_ms
        && ms.is_finite()
        && ms >= 0.0
        && let Ok(dur) = Duration::try_from_secs_f64(ms / 1000.0)
    {
        return Some(format_duration(dur));
    }
    None
}

fn state_glyph(state: AgentRowState, reduced: bool, focused: bool, wall_ms: f64) -> &'static str {
    let g = glyphs::set();
    match state {
        AgentRowState::Pending => g.lights[0],
        AgentRowState::Running => {
            if reduced || g.spinner.is_empty() {
                g.lights[1]
            } else {
                let step = session_decor_every(focused, false, glyphs::MOTION_STEP)
                    .as_millis()
                    .max(1) as u64;
                let idx = ((wall_ms.max(0.0) as u64) / step) as usize % g.spinner.len();
                g.spinner[idx]
            }
        }
        AgentRowState::Waiting => g.lights[2],
        AgentRowState::Done => g.lights[3],
        AgentRowState::Failed => g.lights[4],
        AgentRowState::Stopped => g.lights[5],
    }
}

/// Appends structured status widget rows for `placement` (`AboveEditor` = delivery, `BelowEditor` = agents).
pub fn append_rows(
    store: &Store,
    theme: &Theme,
    placement: WidgetPlacement,
    width: u16,
    wall_ms: f64,
    out: &mut Vec<StatusOwnedRow>,
) {
    let pad = if width >= 3 { " " } else { "" };
    let max_width = usize::from(width.max(1));
    let g = glyphs::set();

    match placement {
        WidgetPlacement::AboveEditor => {
            let Some(delivery) = store.status.delivery_widget.as_ref() else {
                return;
            };
            if delivery.items.is_empty() {
                return;
            }
            for item in delivery.items.iter().take(MAX_DELIVERY_ITEMS) {
                let spans = vec![
                    Span::raw(pad.to_string()),
                    Span::styled(format!("{} ", g.bullet), theme.style(Token::Muted)),
                    Span::styled(format!("{}: ", item.label), theme.style(Token::Accent)),
                    Span::styled(item.preview.clone(), theme.style(Token::Text)),
                ];
                let line = truncate_line(&Line::from(spans), max_width);
                out.push((line, None));
            }
            let overflow = delivery
                .items
                .len()
                .saturating_sub(MAX_DELIVERY_ITEMS)
                .saturating_add(delivery.more.unwrap_or(0) as usize);
            if overflow > 0 {
                let line = Line::from(vec![
                    Span::raw(pad.to_string()),
                    Span::styled(
                        format!("{} +{overflow} more", g.bullet),
                        theme.style(Token::Muted),
                    ),
                ]);
                out.push((truncate_line(&line, max_width), None));
            }
        }
        WidgetPlacement::BelowEditor => {
            let Some(agents) = store.status.agents_widget.as_ref() else {
                return;
            };
            if agents.header.is_none() && agents.rows.is_empty() && agents.footer.is_none() {
                return;
            }
            let reduced = store.session.meta.settings.reduced_motion;
            if let Some(header) = agents.header.as_deref()
                && !header.is_empty()
            {
                let line = Line::from(vec![
                    Span::raw(pad.to_string()),
                    Span::styled(header.to_string(), theme.style(Token::Muted)),
                ]);
                out.push((truncate_line(&line, max_width), None));
            }

            for (idx, row) in agents.rows.iter().take(MAX_AGENT_ROWS).enumerate() {
                let ui_state = to_ui_state(row.state);
                let mark = state_glyph(row.state, reduced, store.app.focused, wall_ms);
                let mark_style = theme.style(state_token(&ui_state));
                let mut spans = vec![Span::raw(pad.to_string())];
                if let Some(prefix) = row.prefix.as_deref()
                    && !prefix.is_empty()
                {
                    spans.push(Span::styled(prefix.to_string(), theme.style(Token::Dim)));
                }
                spans.push(Span::styled(format!("{mark} "), mark_style));
                spans.push(Span::styled(row.name.clone(), theme.style(Token::Text)));
                if let Some(role) = row.role.as_deref()
                    && !role.is_empty()
                {
                    spans.push(Span::styled(
                        format!(" ({role})"),
                        theme.style(Token::Muted),
                    ));
                }
                if let Some(detail) = row.detail.as_deref()
                    && !detail.is_empty()
                {
                    spans.push(Span::styled(
                        format!(" {} {detail}", g.sep),
                        theme.style(Token::Muted),
                    ));
                }
                if let Some(elapsed) = format_row_duration(row, wall_ms) {
                    spans.push(Span::styled(
                        format!(" ({elapsed})"),
                        theme.style(Token::Dim),
                    ));
                }
                let owner = if row.clickable.unwrap_or(false) {
                    Some((
                        AGENTS_KEY.to_string(),
                        row.line_index.map_or(idx, |n| n as usize),
                    ))
                } else {
                    None
                };
                out.push((truncate_line(&Line::from(spans), max_width), owner.clone()));
                for sub in &row.sublines {
                    if sub.trim().is_empty() {
                        continue;
                    }
                    let sub_line = Line::from(vec![
                        Span::raw(pad.to_string()),
                        Span::styled(format!("  {} {sub}", g.reason), theme.style(Token::Dim)),
                    ]);
                    out.push((truncate_line(&sub_line, max_width), owner.clone()));
                }
            }

            let overflow = agents
                .rows
                .len()
                .saturating_sub(MAX_AGENT_ROWS)
                .saturating_add(agents.more.unwrap_or(0) as usize);
            if overflow > 0 {
                let line = Line::from(vec![
                    Span::raw(pad.to_string()),
                    Span::styled(
                        format!("+{overflow} more (/agents)"),
                        theme.style(Token::Muted),
                    ),
                ]);
                out.push((truncate_line(&line, max_width), None));
            }
            if let Some(footer) = agents.footer.as_deref()
                && !footer.is_empty()
            {
                let line = Line::from(vec![
                    Span::raw(pad.to_string()),
                    Span::styled(footer.to_string(), theme.style(Token::Dim)),
                ]);
                out.push((truncate_line(&line, max_width), None));
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use super::*;
    use crate::protocol::{AgentsWidget, DeliveryItem, DeliveryWidget, HostWidgets};

    #[test]
    fn renders_delivery_above_and_agents_below_and_schedules_clock_only_while_running() {
        let mut store = Store::default();
        let theme = Theme::default();
        let now = Instant::now();
        let ctx = Ctx::new(&store, &theme, now, 1_700_000_012_000.0);
        assert_eq!(next_frame_in(&ctx), None);
        assert_eq!(tick_key(&store, 1_700_000_012_000.0), 0);

        store.status.apply_structured_widgets(HostWidgets {
            delivery: Some(DeliveryWidget {
                items: vec![DeliveryItem {
                    label: "report".into(),
                    preview: "wily-hare finished".into(),
                }],
                more: Some(2),
            }),
            agents: Some(AgentsWidget {
                header: Some("coordinator · 1 agent".into()),
                rows: vec![AgentRow {
                    id: "wily-hare".into(),
                    prefix: Some("└─ ".into()),
                    name: "wily-hare".into(),
                    role: Some("implementer".into()),
                    state: AgentRowState::Running,
                    detail: Some("editing decor.rs".into()),
                    sublines: vec!["cargo test".into()],
                    started_at: Some(1_700_000_000_000.0),
                    duration_ms: None,
                    clickable: Some(true),
                    line_index: Some(1),
                }],
                more: None,
                footer: None,
            }),
        });

        let mut above = Vec::new();
        append_rows(
            &store,
            &theme,
            WidgetPlacement::AboveEditor,
            80,
            1_700_000_012_000.0,
            &mut above,
        );
        assert_eq!(above.len(), 2);
        assert!(
            above[0]
                .0
                .to_string()
                .contains("report: wily-hare finished")
        );
        assert!(above[1].0.to_string().contains("+2 more"));

        let mut below = Vec::new();
        append_rows(
            &store,
            &theme,
            WidgetPlacement::BelowEditor,
            80,
            1_700_000_012_000.0,
            &mut below,
        );
        assert_eq!(below.len(), 3);
        assert!(below[0].0.to_string().contains("coordinator"));
        let row_text = below[1].0.to_string();
        assert!(row_text.contains("wily-hare"));
        assert!(row_text.contains("(12s)"));
        assert_eq!(below[1].1, Some((AGENTS_KEY.to_string(), 1)));
        assert!(below[2].0.to_string().contains("cargo test"));

        let ctx_running = Ctx::new(&store, &theme, now, 1_700_000_012_000.0);
        assert!(next_frame_in(&ctx_running).is_some());
        assert_ne!(tick_key(&store, 1_700_000_012_000.0), 0);
    }
}
