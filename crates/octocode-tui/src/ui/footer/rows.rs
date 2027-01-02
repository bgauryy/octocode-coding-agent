//! Footer rows: line 1 (environment | health | totals), line 2 (identity | details), up to
//! two alert rows and the `… /status` route.
//!
//! `footer_lines` reads the store; `build` is pure in (state, branch, statuses, width).

use ratatui::style::Style;
use ratatui::text::{Line, Span};

use crate::protocol::{
    ActivityLight, FooterContext, FooterState, HostFooter, StatusEntry, StatusTone,
};
use crate::text::truncate;
use crate::text::wrap::wrap_text;
use crate::theme::effects::state_token;
use crate::theme::{Token, glyphs};
use crate::ui::component::Ctx;
use crate::ui::design::tone_key_token;

use super::fit::{Part, Spans, fit_line_two, fit_zones, plain, truncate_spans};
use super::parts::{self, Paint, plain_row, priority};
use super::work;

/// Status keys this footer places itself; any other feature's status is appended to line 2's details.
pub mod keys {
    pub const PERMISSION: &str = "octocode-permission";
    pub const PLAN: &str = "octocode-plan";
    pub const TEAM: &str = "octocode-team";
    pub const RUNNING: &str = "octocode-running";
    pub const QUEUED: &str = "octocode-queued";
    pub const SPEED: &str = "octocode-speed";
    pub const HOOKS: &str = "octocode-hooks";
    pub const BACKLOG: &str = "octocode-backlog";
    pub const STEPS: &str = "octocode-steps";
    pub const WAKE_RETRY: &str = "octocode-wake-retry";
    pub const TIMERS: &str = "octocode-timers";
}

/// Line-1 details moved to line 2 rank below every detail of line 2's own.
const MOVED: u16 = 3;
/// Below this terminal height the footer is one row.
const ONE_ROW_BELOW: u16 = 10;
/// Below this terminal height only an alert keeps the footer.
const ALERTS_ONLY_BELOW: u16 = 8;
/// Host protocol label of the backlog's counts (`tasks: 4 active · 5 todo`).
const BACKLOG_LABEL: &str = "tasks: ";
/// Host protocol separator inside status strings (`2 agents · 1 bash`).
const HOST_STATUS_SEPARATOR: &str = " · ";
/// Host protocol warning mark inside `chip.counters` (`12 actions · 2 ⚠`).
const HOST_WARN_MARK: &str = "⚠";

/// First segment of a `keys::RUNNING` status string (`2 agents · 1 bash` -> `2 agents`).
pub(super) fn running_short(full: &str) -> &str {
    full.split(HOST_STATUS_SEPARATOR).next().unwrap_or("")
}

/// Compact `(middle, short)` forms of a `keys::BACKLOG` status (`tasks: 4 active · 5 todo` -> `tasks: 4 active`, `4 active`).
pub(super) fn backlog_forms(full: &str) -> (Option<&str>, Option<&str>) {
    let first = full.split(HOST_STATUS_SEPARATOR).next().unwrap_or("");
    let bare = first.strip_prefix(BACKLOG_LABEL).unwrap_or(first);
    let middle = (first != full).then_some(first);
    let short = (bare != full && Some(bare) != middle).then_some(bare);
    (middle, short)
}

/// Routine `"N action(s)"` counters stay silent; only warnings, blocks or denials show.
fn has_counter_alert(counters: &str) -> bool {
    if counters.contains(HOST_WARN_MARK) || counters.contains(glyphs::set().warning) {
        return true;
    }
    let lower = counters.to_ascii_lowercase();
    ["warn", "block", "deni", "deny", "refus"]
        .iter()
        .any(|word| lower.contains(word))
}
/// Alert rows below the two base lines.
const ALERT_ROWS: usize = 2;

fn own(key: &str) -> bool {
    [
        keys::PERMISSION,
        keys::PLAN,
        keys::TEAM,
        keys::RUNNING,
        keys::QUEUED,
        keys::SPEED,
        keys::HOOKS,
        keys::BACKLOG,
        keys::STEPS,
        keys::WAKE_RETRY,
        keys::TIMERS,
    ]
    .contains(&key)
}

fn is_alert(entry: Option<&StatusEntry>) -> bool {
    entry.is_some_and(|entry| matches!(entry.tone, Some(StatusTone::Error | StatusTone::Warning)))
}

/// The statuses of a frame by key.
struct Statuses<'a> {
    paint: &'a Paint<'a>,
    entries: &'a [StatusEntry],
}

impl Statuses<'_> {
    fn get(&self, key: &str) -> Option<&StatusEntry> {
        self.entries.iter().find(|entry| entry.key == key)
    }

    /// The status text on one row without controls; empty when unset.
    fn text(&self, key: &str) -> String {
        self.get(key)
            .map(|entry| plain_row(&entry.text))
            .unwrap_or_default()
    }

    /// `shown` (default the text) painted in the status's tone, as written without one.
    fn spans(&self, key: &str, shown: Option<String>) -> Spans {
        let entry = self.get(key);
        let text = shown.unwrap_or_else(|| self.text(key));
        if text.is_empty() {
            return Vec::new();
        }
        let style = entry
            .and_then(|entry| tone_key_token(entry.tone.as_ref()))
            .map_or_else(Style::default, |token| self.paint.style(token));
        vec![Span::styled(text, style)]
    }
}

/// What the footer draws: `host.footer`'s state, and the facts that have one owner each elsewhere: the folder, home and
/// session name are `host.meta`'s, the activity light and the busy flag come from the application state.
pub struct FooterView {
    pub state: FooterState,
    pub light: ActivityLight,
    /// A run, compaction, retry or pending phase is going on (`SessionSlice::is_busy`).
    pub busy: bool,
    pub cwd: String,
    pub home: Option<String>,
    pub session_name: Option<String>,
}

impl std::ops::Deref for FooterView {
    type Target = FooterState;

    fn deref(&self) -> &FooterState {
        &self.state
    }
}

impl std::ops::DerefMut for FooterView {
    fn deref_mut(&mut self) -> &mut FooterState {
        &mut self.state
    }
}

fn flag(part: Part, keep: bool) -> Part {
    if keep { part.keep() } else { part }
}

/// What other rows of this frame already list, so the footer leaves its counts out.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Listed {
    /// The rows under the editor list every running subagent and job.
    pub work: bool,
    /// The plan shows above the editor.
    pub plan: bool,
}

impl Listed {
    /// `text` of the status `key` without the counts the rows already show.
    fn trim(self, key: &str, text: &str) -> String {
        let kept = |keep: &dyn Fn(&str) -> bool, text: &str| {
            text.split(HOST_STATUS_SEPARATOR)
                .filter(|segment| keep(segment))
                .collect::<Vec<_>>()
                .join(HOST_STATUS_SEPARATOR)
        };
        match key {
            // Queued work has no row of its own.
            keys::RUNNING if self.work => kept(&|segment| segment.ends_with(" queued"), text),
            keys::BACKLOG if self.work || self.plan => {
                let (label, counts) = text
                    .strip_prefix(BACKLOG_LABEL)
                    .map_or(("", text), |counts| (BACKLOG_LABEL, counts));
                let counts = kept(&|segment| !segment.ends_with(" active"), counts);
                if counts.is_empty() {
                    counts
                } else {
                    format!("{label}{counts}")
                }
            }
            _ => text.to_string(),
        }
    }
}

/// The rows a terminal `height` rows tall has for the footer: both lines and the alerts, one row below
/// [`ONE_ROW_BELOW`], none below [`ALERTS_ONLY_BELOW`]. An alert takes the one row, and keeps it at every height.
pub fn rows_for_height(
    lines: Vec<Line<'static>>,
    statuses: &[StatusEntry],
    height: u16,
) -> Vec<Line<'static>> {
    if height >= ONE_ROW_BELOW {
        return lines;
    }
    let alerts: Vec<String> = statuses
        .iter()
        .filter(|entry| alerts_in_rows(entry))
        .map(|entry| plain_row(&entry.text))
        .filter(|text| !text.is_empty())
        .collect();
    let alert = lines
        .iter()
        .position(|line| {
            let row = plain(&line.spans);
            alerts.iter().any(|alert| row.contains(alert))
        })
        .or((!alerts.is_empty() && lines.len() > 2).then_some(2));
    alert
        .or((height >= ALERTS_ONLY_BELOW).then_some(0))
        .and_then(|at| lines.into_iter().nth(at))
        .into_iter()
        .collect()
}

/// An alert that takes a row of its own when a line has no room for it.
fn alerts_in_rows(entry: &StatusEntry) -> bool {
    entry.key != keys::PERMISSION && entry.key != keys::PLAN && is_alert(Some(entry))
}

/// Line 2's left zone: the model, the agent kind, the session name and the compaction count.
fn identity_parts(paint: &Paint<'_>, state: &FooterView, width: u16) -> Vec<Part> {
    let name = state
        .session_name
        .as_deref()
        .map(plain_row)
        .unwrap_or_default();
    let short_name = truncate(&name, usize::from(width / 3)).into_owned();
    let named = |name: String| {
        if name.is_empty() {
            Vec::new()
        } else {
            vec![paint.span(Token::Dim, name)]
        }
    };
    let mut name_part = Part::new(named(name.clone()), 11);
    if short_name != name {
        name_part = name_part.short(named(short_name)).later(50);
    }
    vec![
        parts::identity_part(paint, state, &state.light, width),
        Part::new(
            state
                .kind
                .as_deref()
                .filter(|kind| !matches!(*kind, "" | "API key" | "account"))
                .map(|kind| vec![paint.span(Token::Muted, kind.to_string())])
                .unwrap_or_default(),
            5,
        ),
        name_part,
        Part::new(
            if state.compactions > 0 {
                vec![paint.span(
                    Token::Muted,
                    format!(
                        "{} compaction{}",
                        state.compactions,
                        if state.compactions == 1 { "" } else { "s" }
                    ),
                )]
            } else {
                Vec::new()
            },
            75,
        ),
    ]
}

/// Line 2's right zone: backlog, GitHub, speed, timers, every status the footer does not own, then the tokens and the
/// cached share.
fn detail_parts(paint: &Paint<'_>, state: &FooterView, statuses: &Statuses<'_>) -> Vec<Part> {
    let backlog = statuses.text(keys::BACKLOG);
    let (backlog_mid, backlog_short) = backlog_forms(&backlog);
    let mut backlog_part = Part::new(statuses.spans(keys::BACKLOG, None), 25)
        .later(42)
        .details();
    if let Some(mid) = backlog_mid {
        backlog_part = backlog_part.middle(statuses.spans(keys::BACKLOG, Some(mid.to_string())));
    }
    if let Some(short) = backlog_short {
        backlog_part = backlog_part.short(statuses.spans(keys::BACKLOG, Some(short.to_string())));
    }
    let github = github_part(paint, state.github_token, glyphs::set());
    let speed = statuses.text(keys::SPEED);
    let mut others: Vec<&StatusEntry> = statuses
        .entries
        .iter()
        .filter(|entry| !own(&entry.key))
        .collect();
    others.sort_by(|a, b| a.key.cmp(&b.key));
    let mut details: Vec<Part> = vec![
        backlog_part,
        github,
        // The speed of the last run: hidden while the next one works.
        Part::new(
            if speed.is_empty() || state.busy {
                Vec::new()
            } else {
                vec![paint.span(Token::Dim, speed)]
            },
            10,
        ),
        Part::new(statuses.spans(keys::TIMERS, None), 35).details(),
    ];
    for entry in others {
        let alert = is_alert(Some(entry));
        let optimistic = entry.key == crate::store::status::OPTIMISTIC_STATUS_KEY;
        let priority = if optimistic {
            95
        } else {
            match entry.tone {
                Some(StatusTone::Error) => 110,
                Some(StatusTone::Warning) => 105,
                _ => 20,
            }
        };
        let mut part = Part::new(statuses.spans(&entry.key, None), priority).spills(alert);
        if !optimistic {
            part = part.details();
        }
        details.push(flag(part, alert));
    }
    details.extend(parts::spend_parts(paint, state));
    details
}

/// The footer's lines at `width`, pure in the state.
pub fn build(
    paint: &Paint<'_>,
    state: &FooterView,
    branch: Option<&str>,
    statuses: &[StatusEntry],
    width: u16,
) -> Vec<Line<'static>> {
    let dim = paint.style(Token::Dim);
    let statuses = Statuses {
        paint,
        entries: statuses,
    };

    let running = statuses.text(keys::RUNNING);
    let first_count = running
        .split(HOST_STATUS_SEPARATOR)
        .next()
        .unwrap_or("")
        .to_string();
    let team = statuses.get(keys::TEAM);
    let team_alert = is_alert(team);
    let counters = state
        .chip
        .as_ref()
        .map(|chip| chip.counters.as_str())
        .filter(|text| has_counter_alert(text))
        .map(ToOwned::to_owned)
        .unwrap_or_default();

    let mut running_part = Part::new(
        statuses.spans(keys::RUNNING, None),
        priority::RUNNING_COLLAPSE,
    )
    .floor(priority::RUNNING_FLOOR)
    .keep()
    .details();
    if first_count != running {
        running_part = running_part.short(statuses.spans(keys::RUNNING, Some(first_count)));
    }
    let top = fit_zones(
        [
            vec![
                parts::where_part(paint, &state.cwd, state.home.as_deref(), branch, width),
                parts::chip_part(paint, state.chip.as_ref()),
                Part::new(statuses.spans(keys::PLAN, None), priority::PLAN).keep(),
            ],
            Vec::new(),
            vec![
                running_part,
                // `team off` or `team retrying` describes work state and stays; the routine count gives way.
                flag(
                    Part::new(
                        statuses.spans(keys::TEAM, None),
                        if team_alert {
                            priority::WAKE_RETRY
                        } else {
                            priority::TEAM
                        },
                    )
                    .spills(team_alert)
                    .details(),
                    team_alert,
                ),
                // What the session produced: files changed, reports saved, sources consulted, children that ended.
                work::changes_part(paint, state),
                work::outputs_part(paint, state),
                work::agents_part(paint, state),
                work::merge_part(paint, state),
                work::sources_part(paint, state),
                // Messages waiting for the run to end: the user should see theirs did not get lost.
                Part::new(statuses.spans(keys::QUEUED, None), priority::QUEUED)
                    .keep()
                    .details(),
                // What full mode ran unasked (`12 actions · 2 ⚠`).
                Part::new(
                    if counters.is_empty() {
                        Vec::new()
                    } else {
                        vec![paint.span(Token::Muted, counters)]
                    },
                    priority::ACTIONS,
                )
                .details(),
                Part::new(statuses.spans(keys::HOOKS, None), priority::HOOKS).details(),
                // A turn that a provider error ended, waiting to try again.
                Part::new(statuses.spans(keys::WAKE_RETRY, None), priority::WAKE_RETRY)
                    .keep()
                    .spills(is_alert(statuses.get(keys::WAKE_RETRY)))
                    .details(),
                parts::quota_part(paint, state),
                parts::context_part(paint, state),
                Part::new(
                    parts::sigma_spans(paint, state).unwrap_or_default(),
                    priority::SIGMA,
                )
                .keep()
                .details(),
            ],
        ],
        width,
        dim,
    );

    // Line 2: identity (left), details (right).
    let identity = identity_parts(paint, state, width);
    let details = detail_parts(paint, state, &statuses);

    // A detail line 1 dropped whole moves to line 2 where that has room, preserving relative priority within
    // `MOVED..=9` (below every line-2 detail).
    let moved: Vec<Part> = top
        .dropped
        .iter()
        .cloned()
        .map(|mut part| {
            let rank = MOVED + (part.priority.min(99) * 6 / 99);
            part.priority = rank;
            part.later = Some(rank);
            part.floor = None;
            part.keep = false;
            part.spills = false;
            part
        })
        .collect();
    let right: Vec<Part> = moved.into_iter().chain(details).collect();
    let bottom = fit_line_two(identity, right, width, dim);
    let mut lines = vec![top.line, bottom.line];

    // Overflow alerts get two text rows and one explicit details route.
    if width > 1 {
        let mut alerts: Vec<&StatusEntry> = statuses
            .entries
            .iter()
            .filter(|entry| alerts_in_rows(entry))
            .collect();
        alerts.sort_by_key(|entry| u8::from(entry.tone != Some(StatusTone::Error)));
        let alerts: Vec<&StatusEntry> = alerts
            .into_iter()
            .filter(|entry| {
                let shown = plain_row(&entry.text);
                !shown.is_empty()
                    && !lines
                        .iter()
                        .any(|line| line.spans.iter().any(|s| s.content.trim() == shown))
            })
            .collect();
        let mut remaining = ALERT_ROWS;
        let mut omitted = 0usize;
        for entry in alerts {
            if remaining == 0 {
                omitted += 1;
                continue;
            }
            let tone = entry.tone.as_ref().map_or("", StatusTone::as_str);
            let alert = format!("{tone}: {}", plain_row(&entry.text));
            let clipped = truncate(&alert, usize::from(width) * remaining).into_owned();
            let wrapped = wrap_text(&clipped, usize::from(width));
            let style = tone_key_token(entry.tone.as_ref())
                .map_or_else(Style::default, |token| paint.style(token));
            let rows: Vec<&String> = wrapped.iter().take(remaining).collect();
            for row in &rows {
                lines.push(Line::from(Span::styled((*row).clone(), style)));
            }
            remaining -= rows.len();
            if clipped != alert || wrapped.len() > rows.len() {
                omitted += 1;
            }
        }
        if omitted > 0 {
            let route = format!("+{omitted} alerts{}/status", glyphs::set().sep);
            let spans = truncate_spans(
                &[paint.span(Token::Warning, route)],
                usize::from(width),
                dim,
            );
            lines.push(Line::from(spans));
        }
    }
    lines
}

/// The footer's facts: the host's state with the snapshot's filling what `host.footer` has not sent (yet).
#[cfg(test)]
pub fn effective_state(ctx: &Ctx<'_>) -> FooterView {
    effective_state_with_light(ctx, ctx.store.session.light())
}

pub fn effective_state_with_light(
    ctx: &Ctx<'_>,
    light: crate::protocol::ActivityLight,
) -> FooterView {
    let session = &ctx.store.session;
    let from_host = session.footer != HostFooter::default();
    let mut state = session.footer.state.clone();
    if state.model.is_none() {
        state.model = session.model.as_ref().map(|model| model.id.clone());
    }
    if state.thinking.is_none() {
        state.thinking = session
            .model
            .as_ref()
            .and_then(|model| model.thinking_level.as_ref())
            .map(|level| level.as_str().to_string());
    }
    // "off" is no effort to show, whoever said it; and a non-reasoning model never displays a stale `:effort` badge. Only
    // for the model named here: after a switch the host's footer names the old one until its next frame, effort included.
    let model_disables_reasoning = session.model.as_ref().is_some_and(|active| {
        state.model.as_deref() == Some(active.id.as_str())
            && session
                .models
                .iter()
                .find(|m| m.provider == active.provider && m.id == active.id)
                .is_some_and(|m| m.reasoning == Some(false))
    });
    if model_disables_reasoning {
        state.thinking = None;
    } else {
        state.thinking = state.thinking.filter(|level| level != "off");
    }
    if state.kind.is_none() {
        state.kind = session
            .model
            .as_ref()
            .and_then(|model| model.kind.as_ref())
            .map(|kind| kind.as_str().to_string());
    }
    if let Some(usage) = session.usage.as_ref().filter(|_| !from_host) {
        if state.context.is_none() {
            state.context = Some(FooterContext {
                percent: usage.context_percent,
                window: usage.context_window.unwrap_or(0),
                compact_at: usage.compact_at,
            });
        }
        state.usage.cost = usage.metered + usage.plan_estimate;
        state.usage.unpriced = usage.unpriced > 0;
    }
    FooterView {
        state,
        light,
        busy: session.is_busy(),
        cwd: session.meta.cwd.clone(),
        home: session.meta.home.clone(),
        session_name: session.meta.session_name.clone(),
    }
}

/// The statuses the host sent in `host.footer`, without the empty ones, plus any transient
/// client-side optimistic status (e.g. model/thinking switch in flight), less the counts other rows `listed`.
pub fn footer_statuses(ctx: &Ctx<'_>, listed: Listed) -> Vec<StatusEntry> {
    let mut statuses = ctx.store.session.footer.statuses.clone();
    for entry in &mut statuses {
        entry.text = listed.trim(&entry.key, &entry.text);
    }
    statuses.retain(|entry| !entry.text.is_empty());
    if let Some(text) = ctx.store.status.optimistic_text() {
        statuses.push(StatusEntry {
            key: crate::store::status::OPTIMISTIC_STATUS_KEY.to_string(),
            text: text.to_string(),
            tone: Some(StatusTone::Accent),
        });
    }
    statuses
}

/// The paint of a frame; the footer is static, so nothing in it animates.
pub fn paint_of<'a>(ctx: &'a Ctx<'a>) -> Paint<'a> {
    Paint {
        theme: ctx.theme,
        screen_reader: ctx.screen_reader,
        wall_ms: ctx.wall_ms,
    }
}

/// The footer's lines at `width`.
pub fn footer_lines(ctx: &Ctx<'_>, width: u16) -> Vec<Line<'static>> {
    let light = ctx.store.session.light();
    let statuses = footer_statuses(ctx, Listed::default());
    footer_lines_with_light(ctx, width, light, &statuses)
}

/// The footer's lines at `width` using a precomputed activity `light` (avoids recomputing `session.light()` per frame).
pub fn footer_lines_with_light(
    ctx: &Ctx<'_>,
    width: u16,
    light: crate::protocol::ActivityLight,
    statuses: &[StatusEntry],
) -> Vec<Line<'static>> {
    let paint = paint_of(ctx);
    let state = effective_state_with_light(ctx, light);
    build(&paint, &state, ctx.store.session.branch(), statuses, width)
}

/// Healthy GitHub auth stays silent; only a missing token (`Some(false)`) warns, in the active glyph set.
fn github_part(paint: &Paint<'_>, token: Option<bool>, set: &glyphs::GlyphSet) -> Part {
    match token {
        None | Some(true) => Part::empty(0),
        Some(false) => Part::new(
            vec![paint.span(
                state_token(&crate::protocol::UiState::Failed),
                format!("{} no GitHub", set.state(&crate::protocol::UiState::Failed)),
            )],
            60,
        )
        .short(vec![paint.span(
            state_token(&crate::protocol::UiState::Failed),
            format!("{} GitHub", set.state(&crate::protocol::UiState::Failed)),
        )]),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{FooterQuota, PermissionChip, TokenTotals};
    use crate::text::line_width;
    use crate::theme::{ColorMode, Theme};

    fn paint(theme: &Theme) -> Paint<'_> {
        Paint {
            theme,
            screen_reader: false,
            wall_ms: 1_000.0,
        }
    }

    fn state() -> FooterView {
        let state = FooterState {
            model: Some("claude-sonnet".to_string()),
            thinking: Some("high".to_string()),
            kind: Some("subscription".to_string()),
            context: Some(FooterContext {
                percent: Some(34.2),
                window: 271_000,
                compact_at: Some(200_000),
            }),
            usage: TokenTotals {
                input: 120_000,
                cache_read: 80_000,
                output: 9_000,
                cost: 1.24,
                ..TokenTotals::default()
            },
            compactions: 1,
            context_alarm_at: Some(66.4),
            cached_percent: Some(67),
            sigma: ["Σ", " ", "≈$1.24"]
                .map(|text| crate::protocol::SigmaRun {
                    text: text.to_string(),
                    tone: "text".to_string(),
                })
                .to_vec(),
            chip: Some(PermissionChip {
                icon: "⏵⏵".to_string(),
                mode: "full".to_string(),
                counters: "12 actions · 2 ⚠".to_string(),
                key: "shift+tab".to_string(),
                short: "⏵⏵ full".to_string(),
                tone: "warning".to_string(),
            }),
            github_token: Some(true),
            ..FooterState::default()
        };
        FooterView {
            state,
            light: ActivityLight {
                tone: crate::protocol::LightTone::Working,
                state: crate::protocol::UiState::Running,
                label: "working".to_string(),
            },
            busy: false,
            cwd: "/Users/me/code/octo/app".to_string(),
            home: Some("/Users/me".to_string()),
            session_name: Some("fix login".to_string()),
        }
    }

    #[test]
    fn the_github_mark_follows_the_glyph_set() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let paint = paint(&theme);
        let ascii = glyphs::GlyphSet::ascii();
        let shown = |token, set: &glyphs::GlyphSet| -> String {
            github_part(&paint, token, set)
                .text
                .iter()
                .map(|span| span.content.to_string())
                .collect()
        };
        assert!(shown(None, &ascii).is_empty());
        assert!(shown(Some(true), &ascii).is_empty());
        assert!(shown(Some(true), &glyphs::GlyphSet::unicode()).is_empty());
        assert_eq!(
            shown(Some(false), &ascii),
            format!(
                "{} no GitHub",
                ascii.state(&crate::protocol::UiState::Failed)
            )
        );
        assert_ne!(
            shown(Some(false), &ascii),
            shown(Some(false), &glyphs::GlyphSet::unicode())
        );
    }

    fn status(key: &str, text: &str, tone: Option<StatusTone>) -> StatusEntry {
        StatusEntry {
            key: key.to_string(),
            text: text.to_string(),
            tone,
        }
    }

    fn text(lines: &[Line<'_>]) -> Vec<String> {
        lines.iter().map(|line| plain(&line.spans)).collect()
    }

    #[test]
    fn two_lines_at_a_wide_width() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let lines = build(&paint(&theme), &state(), Some("main"), &[], 200);
        let rows = text(&lines);
        assert_eq!(rows.len(), 2, "{rows:?}");
        assert!(rows[0].starts_with("~/code/octo/app ⎇ main"), "{rows:?}");
        assert!(rows[0].contains("⏵⏵ full · shift+tab"));
        assert!(rows[0].contains("12 actions · 2 ⚠"));
        assert!(rows[0].ends_with("ctx 34% of 271k · Σ ≈$1.24"), "{rows:?}");
        assert!(rows[1].starts_with("claude-sonnet:high"), "{rows:?}");
        assert!(!rows[1].contains("working"), "{rows:?}");
        // Both lines end in the same column.
        assert!(lines.iter().all(|line| line_width(line) == 200), "{rows:?}");
        assert!(rows[1].contains("subscription"));
        assert!(rows[1].contains("fix login"));
        assert!(rows[1].contains("1 compaction"));
        assert!(!rows[1].contains("GitHub"));
        assert!(!rows[1].contains("/web"));
        assert!(rows[1].ends_with("49k tok · 67% cached"), "{rows:?}");
    }

    #[test]
    fn tokens_and_cached_share_end_line_two_at_every_working_width() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        for width in [40u16, 80, 120] {
            let lines = build(&paint(&theme), &state(), Some("main"), &[], width);
            let rows = text(&lines);
            assert_eq!(rows.len(), 2, "{rows:?}");
            assert!(rows[1].starts_with("claude-"), "{rows:?}");
            assert!(rows[1].ends_with("67% cached"), "{rows:?}");
            assert!(rows[1].contains("49k"), "{rows:?}");
            assert!(rows[0].contains("ctx 34%"), "{rows:?}");
            for line in &lines {
                assert_eq!(line_width(line), usize::from(width), "{rows:?}");
            }
        }
    }

    #[test]
    fn counts_the_rows_show_leave_the_footer_and_come_back() {
        let work = Listed {
            work: true,
            plan: false,
        };
        let plan = Listed {
            work: false,
            plan: true,
        };
        let none = Listed::default();
        let running = "◈ 2 agents · 1 queued · 2 bash";
        assert_eq!(work.trim(keys::RUNNING, running), "1 queued");
        assert_eq!(plan.trim(keys::RUNNING, running), running);
        assert_eq!(none.trim(keys::RUNNING, running), running);
        let tasks = "tasks: 4 active · 5 todo";
        assert_eq!(work.trim(keys::BACKLOG, tasks), "tasks: 5 todo");
        assert_eq!(plan.trim(keys::BACKLOG, tasks), "tasks: 5 todo");
        assert_eq!(plan.trim(keys::BACKLOG, "tasks: 3 active"), "");
        assert_eq!(none.trim(keys::BACKLOG, tasks), tasks);
    }

    #[test]
    fn a_short_terminal_keeps_one_row_then_only_an_alert() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let rows = |statuses: &[StatusEntry], height: u16| {
            let lines = build(&paint(&theme), &state(), None, statuses, 80);
            text(&rows_for_height(lines, statuses, height))
        };
        assert_eq!(rows(&[], 10).len(), 2);
        let one = rows(&[], 9);
        assert_eq!(one.len(), 1, "{one:?}");
        assert!(one[0].starts_with("~/code"), "{one:?}");
        assert_eq!(rows(&[], 8).len(), 1);
        assert!(rows(&[], 7).is_empty());
        let alert = [status(
            "octocode-a",
            "disk almost full on /var/lib/very/long/path/that/never/ends/at/all",
            Some(StatusTone::Error),
        )];
        for height in [7u16, 9] {
            let shown = rows(&alert, height);
            assert_eq!(shown.len(), 1, "{shown:?}");
            assert!(shown[0].contains("disk almost full"), "{shown:?}");
        }
    }

    #[test]
    fn routine_auth_kinds_and_action_counts_stay_silent() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut view = state();
        view.state.chip.as_mut().unwrap().counters = "299 actions".to_string();
        for routine in ["API key", "account"] {
            view.state.kind = Some(routine.to_string());
            let rows = text(&build(&paint(&theme), &view, Some("main"), &[], 200));
            assert!(!rows[0].contains("299 actions"), "{rows:?}");
            assert!(!rows[1].contains("299 actions"), "{rows:?}");
            assert!(!rows[1].contains(routine), "{routine}: {rows:?}");
        }
        for notable in ["subscription", "CLI", "local"] {
            view.state.kind = Some(notable.to_string());
            let rows = text(&build(&paint(&theme), &view, Some("main"), &[], 200));
            assert!(rows[1].contains(notable), "{notable}: {rows:?}");
        }
    }

    #[test]
    fn every_width_fits() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let statuses = vec![
            status(keys::RUNNING, "2 agents · 1 bash", Some(StatusTone::Accent)),
            status(keys::QUEUED, "✉ 1 queued", None),
            status(
                "octocode-flaky",
                "retrying upload",
                Some(StatusTone::Warning),
            ),
        ];
        for width in [1u16, 2, 5, 8, 9, 12, 20, 30, 40, 60, 80, 100, 140, 200] {
            let lines = build(&paint(&theme), &state(), Some("main"), &statuses, width);
            assert!(lines.len() >= 2);
            for line in &lines {
                assert!(
                    line_width(line) <= usize::from(width),
                    "{width}: {:?}",
                    plain(&line.spans)
                );
            }
        }
    }

    #[test]
    fn wide_and_combining_names_never_overflow_a_row() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let names = [
            "日本語のプロジェクト/アプリ".repeat(4),
            "👨‍👩‍👧‍👦/👩🏽‍💻/🦀".repeat(6),
            "cafe\u{301}/nai\u{308}ve\t日本".repeat(5),
        ];
        for name in names {
            let mut view = state();
            view.cwd = format!("/Users/me/{name}");
            view.session_name = Some(name.clone());
            view.state.model = Some(name.clone());
            let statuses = vec![status("octocode-wide", &name, Some(StatusTone::Warning))];
            for width in [20u16, 40, 80] {
                for line in build(&paint(&theme), &view, Some(&name), &statuses, width) {
                    assert!(
                        line_width(&line) <= usize::from(width),
                        "{width}: {} wide: {:?}",
                        line_width(&line),
                        plain(&line.spans)
                    );
                }
            }
        }
    }

    #[test]
    fn narrow_line_keeps_chip_and_context_floor() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let rows = text(&build(&paint(&theme), &state(), Some("main"), &[], 40));
        assert!(rows[0].contains("⏵⏵ full"), "{rows:?}");
        assert!(rows[0].contains("ctx"), "{rows:?}");
        assert!(!rows[0].contains("cached"), "{rows:?}");
    }

    #[test]
    fn a_narrow_footer_spends_no_cells_on_a_route() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let statuses = vec![status(keys::RUNNING, "2 agents · 1 bash · 3 wait", None)];
        let rows = text(&build(&paint(&theme), &state(), None, &statuses, 24));
        assert_eq!(rows.len(), 2, "{rows:?}");
        assert!(rows.iter().all(|row| !row.contains("/status")), "{rows:?}");
    }

    #[test]
    fn alerts_get_rows_then_a_count() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let statuses = vec![
            status(
                "octocode-a",
                "disk almost full on /var/lib/very/long/path/that/never/ends",
                Some(StatusTone::Error),
            ),
            status("octocode-b", "slow network", Some(StatusTone::Warning)),
            status("octocode-c", "token expiring", Some(StatusTone::Warning)),
        ];
        let lines = build(&paint(&theme), &state(), None, &statuses, 40);
        let rows = text(&lines);
        assert!(
            rows.iter().any(|row| row.starts_with("error: ")),
            "{rows:?}"
        );
        assert!(
            rows.last().is_some_and(|row| row.contains("alert")),
            "{rows:?}"
        );
        assert!(lines.len() <= 2 + ALERT_ROWS + 1, "{rows:?}");
    }

    #[test]
    fn statuses_are_stripped_of_terminal_controls() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let statuses = vec![status(
            keys::QUEUED,
            "\u{1b}]0;evil\u{7}2 queued\u{1b}[31m",
            None,
        )];
        let rows = text(&build(&paint(&theme), &state(), None, &statuses, 120));
        assert!(rows[0].contains("2 queued"), "{rows:?}");
        assert!(!rows[0].contains('\u{1b}'));
    }

    #[test]
    fn quota_shows_with_its_reset() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut state = state();
        state.quota = Some(FooterQuota {
            label: "5h".to_string(),
            used_fraction: 0.92,
            resets_at: Some(1_000.0 + 7_200_000.0),
        });
        let rows = text(&build(&paint(&theme), &state, None, &[], 220));
        assert!(rows[0].contains("quota 5h 92% · resets "), "{rows:?}");
    }

    #[test]
    fn line_two_details_take_their_forms() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut state = state();
        state.github_token = Some(false);
        let statuses = vec![
            status(
                keys::BACKLOG,
                "tasks: 4 active · 5 todo",
                Some(StatusTone::Muted),
            ),
            status(keys::SPEED, "42 tok/s", None),
            status(keys::TIMERS, "timers $0.02", None),
            status("octocode-zeta", "zeta on", None),
            status("octocode-alpha", "alpha on", None),
        ];
        let wide = text(&build(&paint(&theme), &state, None, &statuses, 240));
        for part in [
            "tasks: 4 active · 5 todo",
            "✗ no GitHub",
            "42 tok/s",
            "timers $0.02",
        ] {
            assert!(wide[1].contains(part), "{part}: {wide:?}");
        }
        // Other statuses are sorted by key.
        let alpha = wide[1].find("alpha on");
        let zeta = wide[1].find("zeta on");
        assert!(alpha.is_some() && alpha < zeta, "{wide:?}");
        // The speed of the last run hides while the next one works.
        state.busy = true;
        let busy = text(&build(&paint(&theme), &state, None, &statuses, 240));
        assert!(!busy[1].contains("tok/s"), "{busy:?}");
        // Narrow: the token warning keeps its short form.
        for width in [44u16, 36, 30] {
            let rows = text(&build(&paint(&theme), &state, None, &statuses, width));
            assert!(!rows[1].contains("no GitHub"), "{width}: {rows:?}");
        }
    }

    #[test]
    fn an_alert_that_does_not_fit_leaves_whole_for_its_own_row() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let statuses = vec![
            status(
                keys::TEAM,
                "team retrying in 30s",
                Some(StatusTone::Warning),
            ),
            status(keys::HOOKS, "hook lint 4s", None),
        ];
        let wide = text(&build(&paint(&theme), &state(), None, &statuses, 240));
        assert!(wide[0].contains("team retrying in 30s"), "{wide:?}");
        assert!(wide[0].contains("hook lint 4s"), "{wide:?}");
        for width in [30u16, 40, 50] {
            let rows = text(&build(&paint(&theme), &state(), None, &statuses, width));
            assert!(!rows[0].contains("team ret"), "{width}: {rows:?}");
            assert!(
                rows.iter()
                    .any(|row| row.starts_with("warning: team retrying")),
                "{width}: {rows:?}"
            );
        }
    }

    #[test]
    fn the_chip_is_the_hosts_and_there_is_none_without_it() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut store = crate::store::Store::new();
        let ctx = Ctx::new(&store, &theme, std::time::Instant::now(), 0.0);
        assert!(effective_state(&ctx).chip.is_none());
        assert!(!text(&footer_lines(&ctx, 120))[0].contains("manual"));
        store.session.footer.state.chip = Some(PermissionChip {
            icon: "⏸".to_string(),
            mode: "manual".to_string(),
            counters: String::new(),
            key: "ctrl+p".to_string(),
            short: "⏸ manual".to_string(),
            tone: "muted".to_string(),
        });
        let ctx = Ctx::new(&store, &theme, std::time::Instant::now(), 0.0);
        let rows = text(&footer_lines(&ctx, 120));
        assert!(rows[0].contains("⏸ manual · ctrl+p"), "{rows:?}");
    }

    #[test]
    fn the_folder_and_name_are_metas_and_the_light_follows_the_session() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut store = crate::store::Store::new();
        store.session.meta.cwd = "/w/app".to_string();
        store.session.meta.home = Some("/w".to_string());
        store.session.meta.session_name = Some("named".to_string());
        let ctx = Ctx::new(&store, &theme, std::time::Instant::now(), 0.0);
        let view = effective_state(&ctx);
        assert_eq!(view.cwd, "/w/app");
        assert_eq!(view.home.as_deref(), Some("/w"));
        assert_eq!(view.session_name.as_deref(), Some("named"));
        assert_eq!(view.light.label, "idle");
        store.session.footer.state.thinking = Some("off".to_string());
        let ctx = Ctx::new(&store, &theme, std::time::Instant::now(), 0.0);
        assert_eq!(effective_state(&ctx).thinking, None);
        store.session.footer.state.thinking = None;
        assert!(!view.busy);
        // One busy source: the session's own run state, not a flag the host must remember to clear.
        store.session.streaming = true;
        let ctx = Ctx::new(&store, &theme, std::time::Instant::now(), 0.0);
        let view = effective_state(&ctx);
        assert_eq!(view.light.state, crate::protocol::UiState::Running);
        assert!(view.busy);
        store.session.streaming = false;
        let ctx = Ctx::new(&store, &theme, std::time::Instant::now(), 0.0);
        assert!(!effective_state(&ctx).busy);
    }

    /// After a switch to a model that cannot think, the footer still names the old one until the host's next frame: name
    /// and effort stay a pair, and the new model never shows the old effort.
    #[test]
    fn the_effort_belongs_to_the_model_the_footer_names() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut store = crate::store::Store::new();
        store.session.model = Some(crate::protocol::Model {
            provider: "p".to_string(),
            id: "plain".to_string(),
            name: "Plain".to_string(),
            input: Vec::new(),
            thinking_level: None,
            thinking_levels: None,
            billing: None,
            kind: None,
        });
        store.session.models = vec![crate::protocol::ModelOption {
            provider: "p".to_string(),
            id: "plain".to_string(),
            reasoning: Some(false),
            ..Default::default()
        }];
        store.session.footer.state.thinking = Some("high".to_string());
        let mut shown = |model: &str| {
            store.session.footer.state.model = Some(model.to_string());
            let ctx = Ctx::new(&store, &theme, std::time::Instant::now(), 0.0);
            effective_state(&ctx).thinking.clone()
        };
        assert_eq!(shown("thinker").as_deref(), Some("high"));
        assert_eq!(shown("plain"), None);
    }

    #[test]
    fn wide_characters_and_emoji_fit() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut state = state();
        state.cwd = "/Users/me/プロジェクト/日本語/🦀app".to_string();
        state.session_name = Some("修正 🦀 login".to_string());
        for width in [10u16, 24, 48, 90] {
            let lines = build(&paint(&theme), &state, Some("ブランチ"), &[], width);
            for line in &lines {
                assert!(line_width(line) <= usize::from(width), "{width}");
            }
        }
    }

    #[test]
    fn running_agents_and_bash_survive_at_standard_width_and_moved_parts_keep_relative_rank() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let statuses = vec![
            status(keys::RUNNING, "2 agents · 1 bash", Some(StatusTone::Accent)),
            status(keys::HOOKS, "Waiting for SessionStart hooks", None),
        ];
        // At 100 cols (standard), low-signal chrome shrinks before `2 agents · 1 bash` collapses.
        let std_rows = text(&build(
            &paint(&theme),
            &state(),
            Some("main"),
            &statuses,
            100,
        ));
        assert!(
            std_rows[0].contains("2 agents · 1 bash"),
            "standard 100-col footer should keep both agents and bash visible: {std_rows:?}"
        );
        // At 60 cols (narrow), high-signal floors survive cleanly.
        let narrow_rows = text(&build(
            &paint(&theme),
            &state(),
            Some("main"),
            &statuses,
            60,
        ));
        assert!(narrow_rows[0].contains("2 agents"), "{narrow_rows:?}");
        assert!(narrow_rows[0].contains("ctx 34%"), "{narrow_rows:?}");
        assert!(narrow_rows[0].contains("Σ ≈$1.24"), "{narrow_rows:?}");
        assert!(narrow_rows[1].contains(":high"), "{narrow_rows:?}");
    }

    #[test]
    fn optimistic_model_and_thinking_status_renders_in_footer_until_cleared() {
        use crate::protocol::{CommandBody, RpcCommand, ThinkingLevel};
        use crate::store::{Outgoing, Store};
        let mut store = Store::new();
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let now = std::time::Instant::now();

        store
            .status
            .note_outgoing(&Outgoing::App(CommandBody::SetModel {
                provider: "openai".into(),
                model_id: "gpt-5.4".into(),
                persist: false,
                scope: None,
            }));
        let ctx = Ctx::new(&store, &theme, now, 0.0);
        let rows = text(&footer_lines(&ctx, 140));
        assert!(
            rows.iter()
                .any(|r| r.contains("Switching to openai/gpt-5.4…")),
            "{rows:?}"
        );

        store
            .status
            .note_outgoing(&Outgoing::Rpc(RpcCommand::SetThinkingLevel {
                level: ThinkingLevel::High,
            }));
        let ctx = Ctx::new(&store, &theme, now, 0.0);
        let rows = text(&footer_lines(&ctx, 140));
        assert!(
            rows.iter().any(|r| r.contains("Thinking: high…")),
            "{rows:?}"
        );

        store.status.clear_optimistic();
        let ctx = Ctx::new(&store, &theme, now, 0.0);
        let rows = text(&footer_lines(&ctx, 140));
        assert!(
            rows.iter().all(|r| !r.contains("Thinking: high…")),
            "{rows:?}"
        );
    }
}
