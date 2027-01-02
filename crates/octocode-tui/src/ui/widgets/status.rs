//! Native Rust renderers for structured built-in status widgets (`host.widgets`):
//! - `octocode-queued` (`DeliveryWidget`, above editor)
//! - `octocode-agents` (`AgentsWidget`, below editor)
//!
//! Animated spinners step on Rust's `MOTION_STEP` clock and elapsed durations count up locally from
//! `started_at`, eliminating Node `animationClock` ANSI IPC traffic. Reduced motion and an unfocused terminal hold
//! the spinner on the still running light; only the row clocks then ask for a frame, once a second.

use std::time::Duration;

use ratatui::text::{Line, Span};

use crate::protocol::AgentRowState;
use crate::store::{Store, status::WidgetPlacement};
use crate::text::{str_width, truncate_line};
use crate::theme::glyphs::{self, MOTION_STEP, session_decor_every};
use crate::theme::{Theme, Token};
use crate::ui::component::Ctx;
use crate::ui::design::{self, space};

#[path = "agents_row.rs"]
mod agents_row;

/// Widget key used when emitting `WidgetClick` for clickable agent rows.
const AGENTS_KEY: &str = "octocode-agents";

/// Maximum rows rendered per structured widget so the editor always keeps room.
const MAX_DELIVERY_ITEMS: usize = 5;
const MAX_AGENT_ROWS: usize = 12;

/// One rendered row paired with its optional click owner `(widget_key, line_index)`.
pub type StatusOwnedRow = (Line<'static>, Option<(String, usize)>);

fn has_running_agents(store: &Store) -> bool {
    store
        .status
        .agents_widget
        .as_ref()
        .is_some_and(|w| w.rows.iter().any(|r| r.state == AgentRowState::Running))
}

/// Whether a row changes on its own: a running mark steps, and a waiting row's clock counts too.
fn has_live_agents(store: &Store) -> bool {
    has_running_agents(store) || has_timed_running_agents(store)
}

fn has_timed_running_agents(store: &Store) -> bool {
    store.status.agents_widget.as_ref().is_some_and(|w| {
        w.rows.iter().any(|r| {
            matches!(r.state, AgentRowState::Running | AgentRowState::Waiting)
                && r.started_at.is_some()
        })
    })
}

fn flashing_done_mask(store: &Store, wall_ms: f64) -> u64 {
    if !spinner_moves(store) {
        return 0;
    }
    let Some(widget) = store.status.agents_widget.as_ref() else {
        return 0;
    };
    let mut mask = 0u64;
    for (idx, row) in widget.rows.iter().take(MAX_AGENT_ROWS).enumerate() {
        if agents_row::done_flash_remaining(row, wall_ms).is_some() {
            mask |= 1u64 << idx;
        }
    }
    mask
}

fn done_flash_due(store: &Store, wall_ms: f64) -> Option<Duration> {
    if !spinner_moves(store) {
        return None;
    }
    let widget = store.status.agents_widget.as_ref()?;
    widget
        .rows
        .iter()
        .take(MAX_AGENT_ROWS)
        .filter_map(|row| agents_row::done_flash_remaining(row, wall_ms))
        .min()
}

/// Cache-busting tick bucket for `WidgetRowsCache`: `0` when static/idle so no cache invalidation occurs.
pub fn tick_key(store: &Store, wall_ms: f64) -> u64 {
    let flash_mask = flashing_done_mask(store, wall_ms);
    if has_live_agents(store) {
        if has_running_agents(store)
            && let Some(step) = spinner_step(store)
        {
            let step_ms = step.as_millis() as f64;
            if step_ms > 0.0 && wall_ms.is_finite() && wall_ms >= 0.0 {
                let base = (wall_ms / step_ms).floor() as u64;
                return if flash_mask == 0 {
                    base
                } else {
                    base.wrapping_mul(31).wrapping_add(flash_mask)
                };
            }
        }
        if has_timed_running_agents(store) && wall_ms.is_finite() && wall_ms >= 0.0 {
            return (wall_ms / 1000.0).floor() as u64;
        }
    }
    flash_mask
}

/// Whether running rows spin: not with reduced motion, not while the terminal lacks focus.
fn spinner_moves(store: &Store) -> bool {
    !store.session.meta.settings.reduced_motion && store.app.focused
}

/// The step of running rows, `None` while they hold still: slowed while the session only waits on background work, so
/// the rows keep the working line's calm cadence instead of waking the terminal on every motion step.
fn spinner_step(store: &Store) -> Option<Duration> {
    spinner_moves(store).then(|| {
        session_decor_every(
            store.app.focused,
            store.session.background_only(),
            MOTION_STEP,
        )
    })
}

/// Next animation/clock frame deadline for structured status widgets (`None` when idle).
pub fn next_frame_in(ctx: &Ctx<'_>) -> Option<Duration> {
    let flash_due = if ctx.focused && !ctx.reduced_motion {
        done_flash_due(ctx.store, ctx.wall_ms)
    } else {
        None
    };
    if !has_live_agents(ctx.store) {
        return flash_due;
    }
    let step = spinner_step(ctx.store).filter(|_| has_running_agents(ctx.store));
    let spinner_due = step.map(|step| glyphs::next_step(ctx.wall_ms, step));
    let clock_due = has_timed_running_agents(ctx.store).then(|| {
        let rem = 1000.0 - ctx.wall_ms.rem_euclid(1000.0);
        let ms = if rem.is_finite() && rem >= 1.0 {
            rem as u64
        } else {
            1000
        };
        let raw = Duration::from_millis(ms);
        // On the motion grid even at the calm cadence, so a clock is never later than its next motion step.
        if step.is_some() {
            glyphs::snap_to_grid(ctx.wall_ms, raw, MOTION_STEP)
        } else {
            raw
        }
    });
    [spinner_due, clock_due, flash_due]
        .into_iter()
        .flatten()
        .min()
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
            // The rows end where the footer and the cards do, one cell inside the edge.
            let max_width = max_width.saturating_sub(space::PAD).max(1);
            let step = spinner_step(store);
            if let Some(header) = agents.header.as_deref()
                && !header.is_empty()
            {
                let mut spans = vec![
                    Span::raw(pad.to_string()),
                    Span::styled(header.to_string(), theme.style(Token::Muted)),
                ];
                // Too narrow for all: the tokens go first, then the cost. The rows' own detail still has both.
                let taken = str_width(pad) + str_width(header);
                let totals = agents.totals.as_deref().unwrap_or_default();
                let cost = totals.rsplit(g.sep).next().unwrap_or_default();
                if let Some(shown) = [totals, cost]
                    .into_iter()
                    .find(|text| !text.is_empty() && taken <= design::beside(text, max_width))
                {
                    let shown = Span::styled(shown.to_string(), theme.style(Token::Dim));
                    spans = design::right_column(spans, shown, max_width);
                }
                out.push((truncate_line(&Line::from(spans), max_width), None));
            }

            for (idx, row) in agents.rows.iter().take(MAX_AGENT_ROWS).enumerate() {
                let line = agents_row::row_line(row, theme, pad, step, wall_ms, max_width);
                let owner = if row.clickable.unwrap_or(false) {
                    Some((
                        AGENTS_KEY.to_string(),
                        row.line_index.map_or(idx, |n| n as usize),
                    ))
                } else {
                    None
                };
                out.push((truncate_line(&line, max_width), owner.clone()));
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
                let hidden = agents.rows.iter().skip(MAX_AGENT_ROWS);
                let mut waiting_hidden = 0usize;
                let mut failed_hidden = 0usize;
                for row in hidden {
                    match row.state {
                        AgentRowState::Waiting => waiting_hidden += 1,
                        AgentRowState::Failed => failed_hidden += 1,
                        _ => {}
                    }
                }
                let (text, token) = if waiting_hidden > 0 || failed_hidden > 0 {
                    let mut urgent = Vec::new();
                    if waiting_hidden > 0 {
                        urgent.push(format!("{waiting_hidden} waiting"));
                    }
                    if failed_hidden > 0 {
                        urgent.push(format!("{failed_hidden} failed"));
                    }
                    (
                        format!("+{overflow} more ({}{}/agents)", urgent.join(", "), g.sep),
                        Token::Warning,
                    )
                } else {
                    (format!("+{overflow} more (/agents)"), Token::Muted)
                };
                let line = Line::from(vec![
                    Span::raw(pad.to_string()),
                    Span::styled(text, theme.style(token)),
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
    use crate::protocol::{AgentRow, AgentsWidget, DeliveryItem, DeliveryWidget, HostWidgets};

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
                header: Some("Agents 2 active".into()),
                totals: Some("30k tok · ≈$0.96".into()),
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
                    ..AgentRow::default()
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
        let head = below[0].0.to_string();
        assert!(head.starts_with(" Agents 2 active  "), "{head:?}");
        assert!(head.ends_with("  30k tok · ≈$0.96"), "{head:?}");
        assert_eq!(str_width(&head), 79, "the right edge of every pinned row");
        let row_text = below[1].0.to_string();
        assert!(row_text.contains("wily-hare"));
        assert!(row_text.ends_with("  12s"), "{row_text:?}");
        assert_eq!(str_width(&row_text), 79);
        assert_eq!(below[1].1, Some((AGENTS_KEY.to_string(), 1)));
        assert!(below[2].0.to_string().contains("cargo test"));

        let ctx_running = Ctx::new(&store, &theme, now, 1_700_000_012_000.0);
        assert!(next_frame_in(&ctx_running).is_some());
        assert_ne!(tick_key(&store, 1_700_000_012_000.0), 0);
    }

    fn agents_store(detail: &str) -> Store {
        let mut store = Store::default();
        store.status.apply_structured_widgets(HostWidgets {
            delivery: None,
            agents: Some(AgentsWidget {
                rows: vec![AgentRow {
                    id: "wily-hare".into(),
                    name: "wily-hare".into(),
                    state: AgentRowState::Running,
                    detail: Some(detail.into()),
                    started_at: Some(1_700_000_000_000.0),
                    ..AgentRow::default()
                }],
                ..AgentsWidget::default()
            }),
        });
        store
    }

    fn agent_row(store: &Store, width: u16, wall_ms: f64) -> String {
        let mut below = Vec::new();
        append_rows(
            store,
            &Theme::default(),
            WidgetPlacement::BelowEditor,
            width,
            wall_ms,
            &mut below,
        );
        below[0].0.to_string()
    }

    #[test]
    fn the_detail_is_set_off_once_and_clipped_before_the_clock() {
        let store = agents_store("editing decor.rs");
        let wall = 1_700_000_012_000.0;
        assert!(agent_row(&store, 80, wall).contains("wily-hare  editing"));
        let long = agents_store(&"x".repeat(200));
        let row = agent_row(&long, 40, wall);
        assert!(row.ends_with("  12s"), "{row:?}");
    }

    #[test]
    fn an_unfocused_terminal_holds_the_spinner_and_ticks_only_the_clock() {
        let mut store = agents_store("editing");
        store.app.focused = false;
        let theme = Theme::default();
        let wall = 1_700_000_012_250.0;
        let ctx = Ctx::new(&store, &theme, Instant::now(), wall);
        assert_eq!(next_frame_in(&ctx), Some(Duration::from_millis(750)));
        assert_eq!(tick_key(&store, wall), 1_700_000_012);
        let still = glyphs::set().lights[1];
        assert!(agent_row(&store, 80, wall).contains(&format!("{still} wily-hare")));
        assert_eq!(
            agent_row(&store, 80, wall),
            agent_row(&store, 80, wall + 200.0)
        );
    }

    #[test]
    fn a_waiting_row_keeps_its_clock_without_a_running_sibling() {
        let mut store = agents_store("needs an answer");
        if let Some(widget) = store.status.agents_widget.as_mut() {
            for row in &mut widget.rows {
                row.state = AgentRowState::Waiting;
            }
        }
        let theme = Theme::default();
        let wall = 1_700_000_012_250.0;
        let ctx = Ctx::new(&store, &theme, Instant::now(), wall);
        assert_eq!(
            next_frame_in(&ctx),
            Some(Duration::from_millis(750)),
            "the clock's next second; the mark holds still"
        );
        assert_ne!(tick_key(&store, wall), tick_key(&store, wall + 1000.0));
        assert_ne!(
            agent_row(&store, 80, wall),
            agent_row(&store, 80, wall + 1000.0)
        );
    }

    #[test]
    fn rows_step_calmly_while_the_session_only_waits_on_background_agents() {
        let mut store = agents_store("editing");
        // On the calm grid, half a second into a second: nothing but the marks and the clock is due.
        let wall = 1_700_000_012_400.0;
        let theme = Theme::default();
        let due = |store: &Store| next_frame_in(&Ctx::new(store, &theme, Instant::now(), wall));
        assert!(due(&store).is_some_and(|wait| wait <= MOTION_STEP));
        let phase = serde_json::from_value(serde_json::json!({
            "state": "waiting", "agents": 1, "queued": 0, "bash": 0, "external": 0
        }));
        store.session.phase = phase.ok();
        assert!(store.session.background_only());
        assert!(
            due(&store).is_some_and(|wait| wait > MOTION_STEP),
            "{:?}",
            due(&store)
        );
        assert_ne!(
            agent_row(&store, 80, wall),
            agent_row(&store, 80, wall + glyphs::WAITING_STEP.as_millis() as f64),
            "slower, not still"
        );
    }

    fn telemetry_store() -> Store {
        let mut store = Store::default();
        let row = |name: &str, state, detail: &str| AgentRow {
            id: name.into(),
            name: name.into(),
            role: Some("implementer".into()),
            model: Some("opus-5.5:med".into()),
            state,
            detail: Some(detail.into()),
            tokens: Some(142_000),
            cost: Some(0.84),
            started_at: Some(1_700_000_000_000.0),
            duration_ms: Some(399_000.0),
            ..AgentRow::default()
        };
        store.status.apply_structured_widgets(HostWidgets {
            delivery: None,
            agents: Some(AgentsWidget {
                rows: vec![
                    row("wily-hare", AgentRowState::Done, "done"),
                    row("bold-lynx", AgentRowState::Done, &"long detail ".repeat(20)),
                ],
                ..AgentsWidget::default()
            }),
        });
        store
    }

    fn agent_rows(store: &Store, width: u16) -> Vec<String> {
        let mut below = Vec::new();
        append_rows(
            store,
            &Theme::default(),
            WidgetPlacement::BelowEditor,
            width,
            1_700_000_012_000.0,
            &mut below,
        );
        below.iter().map(|(line, _)| line.to_string()).collect()
    }

    /// The group's totals give up their tokens before they would touch the counts.
    #[test]
    fn narrow_totals_drop_tokens_before_cost() {
        let mut store = telemetry_store();
        if let Some(widget) = store.status.agents_widget.as_mut() {
            widget.header = Some("Agents 2 active · 1 done".into());
            widget.totals = Some("412k tok · $1.94".into());
        }
        assert!(agent_rows(&store, 60)[0].ends_with("  412k tok · $1.94"));
        let narrow = &agent_rows(&store, 40)[0];
        assert!(
            narrow.starts_with(" Agents 2 active · 1 done  "),
            "{narrow:?}"
        );
        assert!(narrow.ends_with("  $1.94"), "{narrow:?}");
    }

    /// The name and what the agent does lead; its model, spend and time sit in one right column, never clipped.
    #[test]
    fn model_and_telemetry_align_flush_right_at_every_width() {
        let store = telemetry_store();
        let sep = glyphs::set().sep;
        let check = glyphs::set().outcomes[3];
        for (width, right) in [
            (60u16, "6m39s".to_string()),
            (85, format!("$0.84{sep}6m39s")),
            (
                120,
                format!("opus-5.5:med{sep}142k tok{sep}$0.84{sep}6m39s"),
            ),
        ] {
            let rows = agent_rows(&store, width);
            assert_eq!(rows.len(), 2);
            for row in &rows {
                assert!(row.ends_with(&format!("  {right}")), "{width}: {row:?}");
                assert_eq!(str_width(row), usize::from(width) - 1, "{width}: {row:?}");
            }
            assert!(
                rows[0].starts_with(&format!(" {check} wily-hare  done")),
                "{width}: {:?}",
                rows[0]
            );
            assert!(
                !rows[0].contains("implementer"),
                "default role hides behind the model"
            );
        }
    }

    #[test]
    fn compact_tokens_and_role_rules() {
        assert_eq!(agents_row::compact_tokens(950), "950");
        assert_eq!(agents_row::compact_tokens(1_250), "1.3k");
        assert_eq!(agents_row::compact_tokens(2_000), "2k");
        assert_eq!(agents_row::compact_tokens(142_000), "142k");
        assert_eq!(agents_row::compact_tokens(1_400_000), "1.4M");
        let mut store = telemetry_store();
        if let Some(widget) = store.status.agents_widget.as_mut() {
            widget.rows[0].role = Some("reviewer".into());
            widget.rows[1].model = None;
        }
        let rows = agent_rows(&store, 120);
        let sep = glyphs::set().sep;
        assert!(
            rows[0].contains(&format!("  reviewer{sep}opus-5.5:med{sep}142k tok")),
            "{:?}",
            rows[0]
        );
        assert!(
            rows[1].contains(&format!("  implementer{sep}142k tok")),
            "{:?}",
            rows[1]
        );
    }

    /// Each state draws its own mark in its own colour: the orbit while running and focused, lights while waiting
    /// or pending, outcome marks once finished.
    #[test]
    fn each_state_draws_its_own_mark() {
        let g = glyphs::set();
        let wall = 1_700_000_012_000.0;
        let mark = |state, moving: bool| {
            agents_row::state_mark(state, moving.then_some(MOTION_STEP), wall)
        };
        assert!(g.orbit.contains(&mark(AgentRowState::Running, true)));
        assert_eq!(mark(AgentRowState::Running, false), g.lights[1]);
        assert_eq!(mark(AgentRowState::Waiting, true), g.lights[2]);
        assert_eq!(mark(AgentRowState::Pending, true), g.lights[0]);
        assert_eq!(mark(AgentRowState::Done, true), g.outcomes[3]);
        assert_eq!(mark(AgentRowState::Failed, true), g.outcomes[4]);
        assert_eq!(mark(AgentRowState::Stopped, true), g.outcomes[5]);
    }

    fn done_store(started_at: f64, duration_ms: f64) -> Store {
        let mut store = Store::default();
        store.status.apply_structured_widgets(HostWidgets {
            delivery: None,
            agents: Some(AgentsWidget {
                rows: vec![AgentRow {
                    id: "flash-fox".into(),
                    name: "flash-fox".into(),
                    state: AgentRowState::Done,
                    detail: Some("finished".into()),
                    started_at: Some(started_at),
                    duration_ms: Some(duration_ms),
                    ..AgentRow::default()
                }],
                ..AgentsWidget::default()
            }),
        });
        store
    }

    #[test]
    fn done_row_flashes_crisp_until_settle_window_expires() {
        use ratatui::style::Modifier;
        let started = 1_700_000_000_000.0;
        let duration = 5_000.0;
        let finished = started + duration;
        let store = done_store(started, duration);
        let theme = Theme::default();
        let now = Instant::now();

        // Within the 480 ms settle window: crisp bold Success mark, Text name, Muted detail.
        let during = finished + 120.0;
        let ctx_during = Ctx::new(&store, &theme, now, during);
        assert_eq!(next_frame_in(&ctx_during), Some(Duration::from_millis(360)));
        assert_ne!(tick_key(&store, during), 0);

        let mut during_rows = Vec::new();
        append_rows(
            &store,
            &theme,
            WidgetPlacement::BelowEditor,
            80,
            during,
            &mut during_rows,
        );
        let line = &during_rows[0].0;
        let mark_span = line
            .spans
            .iter()
            .find(|s| s.content.contains(glyphs::set().outcomes[3]))
            .expect("done mark");
        assert!(mark_span.style.add_modifier.contains(Modifier::BOLD));
        assert_eq!(mark_span.style.fg, theme.style(Token::Success).fg);
        let name_span = line
            .spans
            .iter()
            .find(|s| s.content == "flash-fox")
            .expect("name");
        assert_eq!(name_span.style, theme.style(Token::Text));
        let detail_span = line
            .spans
            .iter()
            .find(|s| s.content.contains("finished"))
            .expect("detail");
        assert_eq!(detail_span.style, theme.style(Token::Muted));

        // After 480 ms: settled dimmed Done state, no more frame wakeups.
        let after = finished + 480.0;
        let ctx_after = Ctx::new(&store, &theme, now, after);
        assert_eq!(next_frame_in(&ctx_after), None);
        assert_eq!(tick_key(&store, after), 0);

        let mut after_rows = Vec::new();
        append_rows(
            &store,
            &theme,
            WidgetPlacement::BelowEditor,
            80,
            after,
            &mut after_rows,
        );
        let settled_line = &after_rows[0].0;
        let settled_mark = settled_line
            .spans
            .iter()
            .find(|s| s.content.contains(glyphs::set().outcomes[3]))
            .expect("settled mark");
        assert!(!settled_mark.style.add_modifier.contains(Modifier::BOLD));
        let settled_name = settled_line
            .spans
            .iter()
            .find(|s| s.content == "flash-fox")
            .expect("settled name");
        assert_eq!(settled_name.style, theme.style(Token::Muted));
        let settled_detail = settled_line
            .spans
            .iter()
            .find(|s| s.content.contains("finished"))
            .expect("settled detail");
        assert_eq!(settled_detail.style, theme.style(Token::Dim));
    }

    #[test]
    fn done_flash_is_skipped_when_unfocused_or_reduced_motion() {
        use ratatui::style::Modifier;
        let started = 1_700_000_000_000.0;
        let duration = 5_000.0;
        let during = started + duration + 100.0;
        let theme = Theme::default();
        let now = Instant::now();

        for (focused, reduced_motion) in [(false, false), (true, true)] {
            let mut store = done_store(started, duration);
            store.app.focused = focused;
            store.session.meta.settings.reduced_motion = reduced_motion;
            let ctx = Ctx::new(&store, &theme, now, during);
            assert_eq!(next_frame_in(&ctx), None);
            assert_eq!(tick_key(&store, during), 0);

            let mut rows = Vec::new();
            append_rows(
                &store,
                &theme,
                WidgetPlacement::BelowEditor,
                80,
                during,
                &mut rows,
            );
            let line = &rows[0].0;
            let mark_span = line
                .spans
                .iter()
                .find(|s| s.content.contains(glyphs::set().outcomes[3]))
                .expect("done mark");
            assert!(!mark_span.style.add_modifier.contains(Modifier::BOLD));
            let name_span = line
                .spans
                .iter()
                .find(|s| s.content == "flash-fox")
                .expect("name");
            assert_eq!(name_span.style, theme.style(Token::Muted));
        }
    }
}
