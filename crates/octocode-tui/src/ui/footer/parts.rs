//! Footer parts (`octocode/ui/footer/parts.ts`): location, permission chip, context gauge, tokens, cached share,
//! quota, Σ cost, identity (activity light, `model:effort`), and the helpers they share.
//!
//! Every part is built from `FooterState` (`host.footer.state`) with the priority table of the
//! Node footer; colours come only from theme tokens.

use crate::text::home_tilde;
use ratatui::style::Style;
use ratatui::text::Span;

use crate::protocol::{
    ActivityLight, FooterContext, FooterState, LiveAgent, PermissionChip, UiState,
};
use crate::text::{format_cost, format_tokens, js_round, truncate, usage_cells};
use crate::theme::effects::{LightOptions, light_frame_in, light_moves, light_style};
use crate::theme::{Theme, Token, glyphs};

use super::fit::{Part, Spans};

/// Priorities of the steps parts take when a line is too narrow; the smallest goes first.
pub mod priority {
    pub const HOOKS: u16 = 32;
    pub const ACTIONS: u16 = 34;
    pub const RUNNING_COLLAPSE: u16 = 40;
    pub const TEAM: u16 = 44;
    pub const BREAKDOWN: u16 = 50;
    pub const WHERE_ELIDE: u16 = 51;
    pub const CHIP_WORD: u16 = 52;
    pub const CTX_WINDOW: u16 = 54;
    pub const CHIP_KEY: u16 = 56;
    pub const CTX_BAR: u16 = 58;
    /// At 50 % and over the gauge holds until the health zone's floor.
    pub const CTX_BAR_HALF: u16 = 69;
    pub const TOKENS: u16 = 62;
    pub const QUOTA: u16 = 60;
    pub const CACHED: u16 = 66;
    pub const QUOTA_SHORT: u16 = 86;
    pub const WHERE_BASENAME: u16 = 88;
    pub const WAKE_RETRY: u16 = 90;
    pub const QUEUED: u16 = 91;
    pub const RUNNING_FLOOR: u16 = 92;
    pub const PLAN: u16 = 93;
    pub const QUOTA_FLOOR: u16 = 93;
    pub const CTX_FLOOR: u16 = 94;
    pub const WHERE_FLOOR: u16 = 95;
    pub const QUOTA_ALARM: u16 = 96;
    pub const SIGMA: u16 = 97;
    pub const CHIP_FLOOR: u16 = 98;
    pub const CTX_ALARM: u16 = 99;
}

/// Gauge cells.
const BAR_CELLS: usize = 8;
/// The share of the auto-compact point where the gauge turns red.
const ALARM_SHARE: f64 = 0.9;
/// The alarm without a known auto-compact point.
const DEFAULT_ALARM_PERCENT: f64 = 81.0;
/// `QUOTA_ALARM`: a plan window from here turns red.
const QUOTA_ALARM: f64 = 0.9;

/// Everything a part needs to paint: the theme and the frame's facts.
pub struct Paint<'a> {
    pub theme: &'a Theme,
    /// `host.settings.screenReader`.
    pub screen_reader: bool,
    /// Whether decoration animates (not reduced motion; without focus it steps slower but still moves).
    pub animate: bool,
    /// The wall clock (ms since the epoch): the decoration clock and the quota's `now`.
    pub wall_ms: f64,
}

impl Paint<'_> {
    pub fn style(&self, token: Token) -> Style {
        self.theme.style(token)
    }

    pub fn span(&self, token: Token, text: impl Into<String>) -> Span<'static> {
        Span::styled(text.into(), self.style(token))
    }

    fn dot(&self) -> Span<'static> {
        self.span(Token::Dim, " · ")
    }
}

/// Removes every terminal control (escape sequences, control characters) and puts the text on one row.
pub fn plain_row(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut chars = text.chars().peekable();
    while let Some(ch) = chars.next() {
        match ch {
            '\u{1b}' => match chars.peek() {
                // CSI: parameters, then a final byte in `@`..`~`.
                Some('[') => {
                    chars.next();
                    for next in chars.by_ref() {
                        if ('@'..='~').contains(&next) {
                            break;
                        }
                    }
                }
                // OSC / DCS / APC: until BEL or ST (`ESC \`).
                Some(']' | 'P' | '_' | '^' | 'X') => {
                    chars.next();
                    while let Some(next) = chars.next() {
                        if next == '\u{7}' {
                            break;
                        }
                        if next == '\u{1b}' {
                            chars.next();
                            break;
                        }
                    }
                }
                Some(_) => {
                    chars.next();
                }
                None => {}
            },
            '\n' | '\r' | '\t' | '\u{2028}' | '\u{2029}' => out.push(' '),
            c if c.is_control() => {}
            c => out.push(c),
        }
    }
    out
}

fn basename(path: &str) -> String {
    std::path::Path::new(path)
        .file_name()
        .map(|name| name.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// `cwd ⎇ branch`: the path, then its root and last two directories, then its basename, and last the basename alone.
/// The branch gets a third of the row.
pub fn where_part(
    paint: &Paint<'_>,
    cwd: &str,
    home: Option<&str>,
    branch: Option<&str>,
    width: u16,
) -> Part {
    let place = plain_row(&home_tilde(cwd, home));
    let mut segments: Vec<String> = Vec::new();
    let mut current = String::new();
    for ch in place.chars() {
        current.push(ch);
        if ch == '/' || ch == '\\' {
            segments.push(std::mem::take(&mut current));
        }
    }
    if !current.is_empty() {
        segments.push(current);
    }
    let elided = (segments.len() > 3).then(|| {
        format!(
            "{}…/{}",
            segments[0],
            segments[segments.len() - 2..].concat()
        )
    });
    let shown_branch = branch
        .filter(|branch| !branch.is_empty())
        .map(|branch| plain_row(&truncate(&plain_row(branch), usize::from(width / 3).max(1))));
    let name = plain_row(&basename(cwd));
    let build = |dir: &str| -> Spans {
        let mut spans = vec![paint.span(Token::Text, dir.to_string())];
        if let Some(branch) = &shown_branch {
            spans.push(Span::raw(" "));
            spans.push(paint.span(Token::Muted, format!("⎇ {branch}")));
        }
        spans
    };
    let mut part = Part::new(build(&place), priority::WHERE_BASENAME)
        .keep()
        .short(build(&name))
        .floor(priority::WHERE_FLOOR);
    if let Some(elided) = elided {
        part.priority = priority::WHERE_ELIDE;
        part.later = Some(priority::WHERE_BASENAME);
        part = part.middle(build(&elided));
    }
    if shown_branch.is_some() {
        part = part.bare(vec![paint.span(Token::Text, name)]);
    }
    part
}

fn chip_short(mode: &str) -> String {
    match mode {
        "manual" => "⏸ manual".to_string(),
        "workspace" => "workspace".to_string(),
        "full" => "⏵⏵ full".to_string(),
        "bypass" => "⏵⏵⏵ bypass".to_string(),
        other => other.to_string(),
    }
}

fn chip_token(mode: &str) -> Token {
    match mode {
        "full" | "bypass" => Token::Warning,
        "workspace" => Token::Accent,
        _ => Token::Muted,
    }
}

/// The mode in its tone with its shortcut dim beside it; then the short label; then without the shortcut. The
/// counters (`12 actions · 2 ⚠`) go to the totals zone.
pub fn chip_part(paint: &Paint<'_>, chip: Option<&PermissionChip>) -> Part {
    let Some(chip) = chip else {
        return Part::empty(priority::CHIP_WORD);
    };
    let tone = chip_token(&chip.mode);
    let key = paint.span(Token::Dim, format!(" · {}", chip.key));
    let label = format!(
        "{}permission: {}",
        if chip.icon.is_empty() {
            String::new()
        } else {
            format!("{} ", chip.icon)
        },
        chip.mode
    );
    let short = chip_short(&chip.mode);
    Part::new(
        vec![paint.span(tone, label), key.clone()],
        priority::CHIP_WORD,
    )
    .later(priority::CHIP_KEY)
    .floor(priority::CHIP_FLOOR)
    .keep()
    .middle(vec![paint.span(tone, short.clone()), key])
    .short(vec![paint.span(tone, short)])
}

/// The figure beside the bar: whole percent, `<1%` for use that rounds to zero.
pub fn usage_percent(percent: f64) -> String {
    let shown = js_round(percent) as i64;
    if percent > 0.0 && shown == 0 {
        "<1%".to_string()
    } else {
        format!("{shown}%")
    }
}

/// Where the gauge turns red, as a percent of the window.
fn alarm_percent(context: &FooterContext) -> f64 {
    match context.compact_at.filter(|at| *at > 0) {
        Some(at) if context.window > 0 => at as f64 * ALARM_SHARE / context.window as f64 * 100.0,
        _ => DEFAULT_ALARM_PERCENT,
    }
}

/// An 8-cell gauge of the window and its colour: green under half, yellow after, red above `alarm_at`, judged on the
/// rounded percent the label shows.
pub fn context_bar(percent: f64, alarm_at: f64) -> (String, Token) {
    let shown = js_round(percent);
    let filled = usage_cells(percent, BAR_CELLS);
    let bar = format!("{}{}", "▰".repeat(filled), "▱".repeat(BAR_CELLS - filled));
    let token = if shown > alarm_at {
        Token::Error
    } else if shown >= 50.0 {
        Token::Warning
    } else {
        Token::Success
    };
    (bar, token)
}

/// The prompt tokens that were not read from cache.
fn new_prompt_tokens(input: u64, cache_read: u64) -> u64 {
    input.saturating_sub(cache_read)
}

/// The share of `prompt` tokens read from cache (`cachedPercent`): never claims more than happened.
pub fn cached_percent(read: u64, prompt: u64) -> Option<u64> {
    if prompt == 0 {
        return None;
    }
    if read >= prompt {
        return Some(100);
    }
    if read == 0 {
        return Some(0);
    }
    let rounded = js_round(read as f64 / prompt as f64 * 100.0) as i64;
    Some(u64::try_from(rounded.clamp(1, 99)).unwrap_or(1))
}

/// Zone H: `ctx ▰▰▱▱▱▱▱▱ 34% of 271k`, the tokens spent (new prompt plus output) and the cached share.
pub fn health_parts(paint: &Paint<'_>, state: &FooterState) -> Vec<Part> {
    let mut ctx_part = Part::empty(priority::CTX_WINDOW)
        .floor(priority::CTX_FLOOR)
        .keep()
        .whole();
    if let Some(context) = &state.context {
        let label = paint.span(Token::Muted, "ctx");
        let unknown = paint.span(Token::Dim, "?");
        let window = paint.span(Token::Dim, format!("of {}", format_tokens(context.window)));
        let sp = || Span::raw(" ");
        if context.window == 0 {
            ctx_part.text = vec![label.clone(), sp(), unknown.clone()];
            ctx_part.short = Some(vec![label, sp(), unknown]);
        } else if let Some(percent) = context.percent {
            let shown = js_round(percent);
            let (bar, token) = context_bar(percent, alarm_percent(context));
            let figure = paint.span(token, usage_percent(percent));
            let gauge: Spans = if paint.screen_reader {
                vec![paint.span(Token::Muted, "context"), sp(), figure.clone()]
            } else {
                vec![
                    label.clone(),
                    sp(),
                    paint.span(token, bar),
                    sp(),
                    figure.clone(),
                ]
            };
            let mut text = gauge.clone();
            text.push(sp());
            text.push(window);
            ctx_part.text = text;
            ctx_part.middle = Some(gauge);
            ctx_part.short = Some(vec![label, sp(), figure]);
            ctx_part.later = Some(if token == Token::Error {
                priority::CTX_ALARM
            } else if shown >= 50.0 {
                priority::CTX_BAR_HALF
            } else {
                priority::CTX_BAR
            });
            if token == Token::Error {
                ctx_part.floor = Some(priority::CTX_ALARM);
            }
        } else {
            // Right after compaction, until the next reply: unknown, never `0%`.
            ctx_part.text = vec![label.clone(), sp(), unknown.clone(), sp(), window];
            ctx_part.short = Some(vec![label, sp(), unknown]);
        }
    }
    let usage = &state.usage;
    let fresh = new_prompt_tokens(usage.input, usage.cache_read);
    let spent = fresh + usage.output;
    let tokens_part = if spent > 0 {
        let tokens = paint.span(Token::Muted, format!("{} tok", format_tokens(spent)));
        let breakdown = paint.span(
            Token::Dim,
            format!(
                "(↑{} ↓{})",
                format_tokens(fresh),
                format_tokens(usage.output)
            ),
        );
        Part::new(
            vec![tokens.clone(), Span::raw(" "), breakdown],
            priority::BREAKDOWN,
        )
        .later(priority::TOKENS)
        .details()
        .short(vec![tokens])
    } else {
        Part::empty(priority::BREAKDOWN)
    };
    let cached_part = match (usage.cache_read > 0)
        .then(|| cached_percent(usage.cache_read, usage.input))
        .flatten()
    {
        Some(rate) => Part::new(
            vec![paint.span(Token::Muted, format!("{rate}% cached"))],
            priority::CACHED,
        )
        .details(),
        None => Part::empty(priority::CACHED),
    };
    vec![ctx_part, tokens_part, cached_part]
}

/// A reset as a reader plans by it: `14:20` within a day, `Fri 09:00` within a week, else `Dec 1`. Local time.
pub fn reset_clock(at_ms: f64, now_ms: f64) -> String {
    const DAY_MS: f64 = 86_400_000.0;
    let fields = local_fields(at_ms);
    let clock = format!("{:02}:{:02}", fields.hour, fields.minute);
    if at_ms - now_ms < DAY_MS {
        return clock;
    }
    if at_ms - now_ms < 7.0 * DAY_MS {
        return format!("{} {clock}", fields.weekday);
    }
    format!("{} {}", fields.month, fields.day)
}

struct LocalFields {
    hour: u32,
    minute: u32,
    weekday: &'static str,
    month: &'static str,
    day: u32,
}

const WEEKDAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS: [&str; 12] = [
    "Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
];

#[cfg(unix)]
fn local_fields(at_ms: f64) -> LocalFields {
    let seconds = (at_ms / 1000.0).floor() as libc::time_t;
    // SAFETY: `libc::tm` is plain old data for which all-zero bytes are a valid value.
    let mut tm: libc::tm = unsafe { std::mem::zeroed() };
    // SAFETY: both pointers are valid for the call; `localtime_r` is thread-safe and writes only into `tm`.
    let converted = unsafe { !libc::localtime_r(&seconds, &mut tm).is_null() };
    if converted {
        return LocalFields {
            hour: u32::try_from(tm.tm_hour).unwrap_or(0),
            minute: u32::try_from(tm.tm_min).unwrap_or(0),
            weekday: WEEKDAYS[usize::try_from(tm.tm_wday).unwrap_or(0) % 7],
            month: MONTHS[usize::try_from(tm.tm_mon).unwrap_or(0) % 12],
            day: u32::try_from(tm.tm_mday).unwrap_or(1),
        };
    }
    utc_fields(at_ms)
}

#[cfg(not(unix))]
fn local_fields(at_ms: f64) -> LocalFields {
    utc_fields(at_ms)
}

/// The fields of `at_ms` in UTC (civil-from-days).
fn utc_fields(at_ms: f64) -> LocalFields {
    let total = (at_ms / 1000.0).floor() as i64;
    let days = total.div_euclid(86_400);
    let secs = total.rem_euclid(86_400);
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = u32::try_from(doy - (153 * mp + 2) / 5 + 1).unwrap_or(1);
    let month = usize::try_from(if mp < 10 { mp + 2 } else { mp - 10 }).unwrap_or(0);
    let _ = era;
    LocalFields {
        hour: u32::try_from(secs / 3600).unwrap_or(0),
        minute: u32::try_from(secs % 3600 / 60).unwrap_or(0),
        weekday: WEEKDAYS[usize::try_from((days + 4).rem_euclid(7)).unwrap_or(0)],
        month: MONTHS[month % 12],
        day,
    }
}

/// A plan window near its cap: `quota 5h 92% · resets 14:20` in the warning colour (error from 90 %), then
/// `quota 5h 92%`, then `5h 92%`; never cut. The host sends it only from 70 %.
pub fn quota_part(paint: &Paint<'_>, state: &FooterState) -> Part {
    let Some(quota) = &state.quota else {
        return Part::empty(priority::QUOTA);
    };
    let alarm = quota.used_fraction >= QUOTA_ALARM;
    let tone = if alarm { Token::Error } else { Token::Warning };
    let figure = format!(
        "{} {}%",
        quota.label,
        js_round(quota.used_fraction * 100.0) as i64
    );
    let named = paint.span(tone, format!("quota {figure}"));
    let reset = quota.resets_at.filter(|at| *at > paint.wall_ms).map(|at| {
        paint.span(
            Token::Dim,
            format!(" · resets {}", reset_clock(at, paint.wall_ms)),
        )
    });
    let mut part = Part::new(
        std::iter::once(named.clone())
            .chain(reset.clone())
            .collect(),
        if alarm {
            priority::QUOTA_ALARM
        } else {
            priority::QUOTA
        },
    )
    .later(if alarm {
        priority::QUOTA_ALARM
    } else {
        priority::QUOTA_SHORT
    })
    .floor(if alarm {
        priority::QUOTA_ALARM
    } else {
        priority::QUOTA_FLOOR
    })
    .keep()
    .whole()
    .details()
    .short(vec![paint.span(tone, figure)]);
    if reset.is_some() {
        part = part.middle(vec![named]);
    }
    part
}

fn plan_estimate(cost: f64) -> String {
    format!(
        "~${} plan",
        if cost < 0.01 {
            "<0.01".to_string()
        } else {
            format!("{cost:.2}")
        }
    )
}

fn live_cost(agent: &LiveAgent) -> f64 {
    agent.cost.unwrap_or(0.0)
}

fn live_parent(agent: &LiveAgent) -> Option<&str> {
    agent
        .extra
        .get("parentId")
        .and_then(serde_json::Value::as_str)
}

fn live_unpriced(agent: &LiveAgent) -> bool {
    agent
        .extra
        .get("unpriced")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false)
}

/// The one total cost: the session ledger plus each live descendant whose spend the ledger does not hold yet
/// (`totalSpend`). A descendant counts as held once it or any agent between it and this session reported.
pub fn total_spend(
    ledger_cost: f64,
    ledger_unpriced: bool,
    live: &[LiveAgent],
    reported: &[String],
    zero_plan: bool,
) -> (f64, bool) {
    let held = |start: &str| -> bool {
        let mut seen: Vec<&str> = Vec::new();
        let mut id = Some(start);
        while let Some(current) = id {
            if reported.iter().any(|reported| reported == current) {
                return true;
            }
            if seen.contains(&current) {
                return false;
            }
            seen.push(current);
            id = live
                .iter()
                .find(|agent| agent.id == current)
                .and_then(live_parent);
        }
        false
    };
    let pending: Vec<&LiveAgent> = live.iter().filter(|agent| !held(&agent.id)).collect();
    let cost = ledger_cost
        + pending
            .iter()
            .map(|agent| {
                if zero_plan && agent.billing.as_deref() == Some("plan") {
                    0.0
                } else {
                    live_cost(agent)
                }
            })
            .sum::<f64>();
    (
        cost,
        ledger_unpriced || pending.iter().any(|agent| live_unpriced(agent)),
    )
}

/// The one total, `Σ`: `Σ ≈$1.24`, `Σ ~$3.10 plan`, `Σ ≈$1.24 · ~$3.10 plan`, `Σ (sub)` when a plan paid for all of it
/// and nothing priced it. `None` when nothing was spent.
pub fn sigma_spans(paint: &Paint<'_>, state: &FooterState) -> Option<Spans> {
    let (total_cost, total_unpriced) = total_spend(
        state.usage.cost,
        state.usage.unpriced,
        &state.live,
        &state.reported,
        false,
    );
    let (unplanned_cost, _) = total_spend(
        state.usage.cost,
        state.usage.unpriced,
        &state.live,
        &state.reported,
        true,
    );
    let live_plan = total_cost - unplanned_cost;
    let plan = state.plan_billed.clone().unwrap_or_default();
    let plan_replies = plan.replies + u64::from(live_plan > 1e-9);
    let plan_cost = if plan_replies > 0 {
        (plan.cost + live_plan).max(0.0)
    } else {
        0.0
    };
    let metered = if total_cost - plan_cost > 1e-9 {
        total_cost - plan_cost
    } else {
        0.0
    };
    let money = format_cost(metered, total_unpriced);
    let estimate = (plan_cost > 0.0).then(|| paint.span(Token::Muted, plan_estimate(plan_cost)));
    if money.is_empty() && estimate.is_none() {
        return (plan_replies > 0 && total_cost <= 1e-9)
            .then(|| vec![paint.span(Token::Text, "Σ (sub)")]);
    }
    let (priced, unpriced) = match money.split_once(" + ") {
        Some((priced, unpriced)) => (priced.to_string(), Some(unpriced.to_string())),
        None => (money.clone(), None),
    };
    let mut shown: Spans = Vec::new();
    if priced == "cost n/a" {
        shown.push(paint.span(Token::Warning, priced));
    } else if !priced.is_empty() {
        shown.push(paint.span(Token::Text, priced));
    }
    if let Some(unpriced) = unpriced {
        shown.push(paint.span(Token::Warning, format!(" + {unpriced}")));
    }
    let mut out = vec![paint.span(Token::Text, "Σ"), Span::raw(" ")];
    out.extend(shown.clone());
    if let Some(estimate) = estimate {
        if !shown.is_empty() {
            out.push(paint.dot());
        }
        out.push(estimate);
    }
    Some(out)
}

/// The design state named by a wire string.
fn ui_state(state: &str) -> UiState {
    match state {
        "running" => UiState::Running,
        "waiting" => UiState::Waiting,
        "done" => UiState::Done,
        "failed" => UiState::Failed,
        "stopped" => UiState::Stopped,
        _ => UiState::Pending,
    }
}

/// The light of an activity (`stateLight`): its glyph in its colour; the running light ramps while animating
/// (one decoration clock: reduced motion and focus freeze it).
/// `since_ms` is when the activity last changed (`activitySince`): a done light settles from bright once after it.
pub fn light_span(paint: &Paint<'_>, state: &str, since_ms: Option<f64>) -> Span<'static> {
    let state = ui_state(state);
    let options = LightOptions {
        now_ms: paint.wall_ms,
        since_ms,
        reduced_motion: !paint.animate,
    };
    Span::styled(
        glyphs::light(&state).to_string(),
        light_style(paint.theme, &state, options),
    )
}

/// When a freshly done light next changes (its settle, every 200 ms until it ends); `None` while it is still. Without
/// focus decoration steps no faster than 500 ms, longer than the whole settle, so the one frame left is its end: the
/// light never stays bright.
pub fn settle_frame_in(
    activity: &ActivityLight,
    since_ms: Option<f64>,
    now_ms: f64,
    focused: bool,
) -> Option<std::time::Duration> {
    let state = ui_state(&activity.state);
    if state != UiState::Done {
        return None;
    }
    let options = LightOptions {
        now_ms,
        since_ms,
        reduced_motion: false,
    };
    if focused {
        return light_frame_in(&state, options);
    }
    let since = since_ms.filter(|_| light_moves(&state, options))?;
    let left = glyphs::FLASH.as_secs_f64() * 1000.0 - (now_ms - since);
    Some(std::time::Duration::from_secs_f64(left.max(1.0) / 1000.0))
}

/// The word of an activity light: loud only when it asks for the user or reports a failure.
pub fn activity_word(paint: &Paint<'_>, activity: &ActivityLight) -> Span<'static> {
    let token = match activity.state.as_str() {
        "running" => Token::Muted,
        "waiting" => Token::Warning,
        "failed" => Token::Error,
        _ => Token::Dim,
    };
    paint.span(token, activity.label.clone())
}

/// The identity part: `⏺ needs you · model:effort`, then `⏺ model:effort`, then the cut model.
pub fn identity_part(paint: &Paint<'_>, state: &FooterState, width: u16) -> Part {
    let model = plain_row(&format!(
        "{}{}",
        state.model.as_deref().unwrap_or("no model"),
        state
            .thinking
            .as_deref()
            .filter(|level| !level.is_empty())
            .map(|level| format!(":{level}"))
            .unwrap_or_default()
    ));
    let short_model = plain_row(&truncate(&model, usize::from(width / 3).max(1)));
    let light: Spans = state
        .activity
        .as_ref()
        .map(|activity| {
            vec![
                light_span(paint, &activity.state, state.activity_since),
                Span::raw(" "),
            ]
        })
        .unwrap_or_default();
    let word: Spans = state
        .activity
        .as_ref()
        .filter(|activity| activity.tone != "idle")
        .map(|activity| vec![activity_word(paint, activity), paint.dot()])
        .unwrap_or_default();
    let with = |parts: &[&Spans], tail: String| -> Spans {
        let mut spans: Spans = parts.iter().flat_map(|part| part.iter().cloned()).collect();
        spans.push(paint.span(Token::Accent, tail));
        spans
    };
    let has_word = !word.is_empty();
    let mut part = Part::new(
        with(&[&light, &word], model.clone()),
        if has_word { 45 } else { 94 },
    )
    .later(94)
    .keep();
    if has_word {
        part = part.middle(with(&[&light], model.clone()));
    }
    if short_model != model || has_word {
        part = part.short(with(&[&light], short_model));
    }
    part
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{FooterQuota, PlanBilled, TokenTotals};
    use crate::theme::ColorMode;
    use crate::ui::footer::fit::plain;

    fn paint(theme: &Theme) -> Paint<'_> {
        Paint {
            theme,
            screen_reader: false,
            animate: false,
            wall_ms: 1_000.0,
        }
    }

    fn theme() -> Theme {
        Theme::octocode_dark(ColorMode::TrueColor)
    }

    #[test]
    fn home_tilde_matches_the_node_rules() {
        assert_eq!(
            home_tilde("/Users/me/code/app", Some("/Users/me")),
            "~/code/app"
        );
        assert_eq!(home_tilde("/Users/me", Some("/Users/me/")), "~");
        assert_eq!(
            home_tilde("/Users/mel/app", Some("/Users/me")),
            "/Users/mel/app"
        );
        assert_eq!(home_tilde("/srv/app", Some("")), "/srv/app");
    }

    #[test]
    fn plain_row_strips_controls_and_escapes() {
        assert_eq!(plain_row("\u{1b}[31mred\u{1b}[0m\nnext"), "red next");
        assert_eq!(plain_row("a\u{1b}]0;title\u{7}b"), "ab");
        assert_eq!(
            plain_row("a\u{1b}]8;;http://x\u{1b}\\link\u{1b}]8;;\u{1b}\\"),
            "alink"
        );
    }

    #[test]
    fn gauge_fills_at_least_one_cell_and_never_reads_zero() {
        assert_eq!(usage_cells(0.0, 8), 0);
        assert_eq!(usage_cells(0.2, 8), 1);
        assert_eq!(usage_cells(34.0, 8), 3);
        assert_eq!(usage_cells(100.0, 8), 8);
        assert_eq!(usage_percent(0.3), "<1%");
        assert_eq!(usage_percent(34.4), "34%");
        assert_eq!(usage_percent(0.0), "0%");
    }

    #[test]
    fn gauge_colours_follow_the_alarm_point() {
        assert_eq!(context_bar(40.0, 81.0).1, Token::Success);
        assert_eq!(context_bar(50.0, 81.0).1, Token::Warning);
        assert_eq!(context_bar(82.0, 81.0).1, Token::Error);
        // A compaction point at 200k of 271k puts the alarm at 66.4 %.
        let context = FooterContext {
            percent: Some(70.0),
            window: 271_000,
            compact_at: Some(200_000),
        };
        assert!(alarm_percent(&context) < 67.0);
    }

    #[test]
    fn context_part_forms_cover_the_unknown_cases() {
        let theme = theme();
        let paint = paint(&theme);
        let mut state = FooterState {
            context: Some(FooterContext {
                percent: Some(34.0),
                window: 271_000,
                compact_at: None,
            }),
            ..FooterState::default()
        };
        let parts = health_parts(&paint, &state);
        assert_eq!(plain(&parts[0].text), "ctx ▰▰▰▱▱▱▱▱ 34% of 271k");
        assert_eq!(plain(parts[0].middle.as_ref().unwrap()), "ctx ▰▰▰▱▱▱▱▱ 34%");
        assert_eq!(plain(parts[0].short.as_ref().unwrap()), "ctx 34%");
        state.context = Some(FooterContext {
            percent: None,
            window: 271_000,
            compact_at: None,
        });
        assert_eq!(
            plain(&health_parts(&paint, &state)[0].text),
            "ctx ? of 271k"
        );
        state.context = Some(FooterContext {
            percent: Some(10.0),
            window: 0,
            compact_at: None,
        });
        assert_eq!(plain(&health_parts(&paint, &state)[0].text), "ctx ?");
        let reader = Paint {
            screen_reader: true,
            ..paint
        };
        state.context = Some(FooterContext {
            percent: Some(34.0),
            window: 271_000,
            compact_at: None,
        });
        assert_eq!(
            plain(&health_parts(&reader, &state)[0].text),
            "context 34% of 271k"
        );
    }

    #[test]
    fn tokens_and_cached_share() {
        let theme = theme();
        let paint = paint(&theme);
        let state = FooterState {
            usage: TokenTotals {
                input: 120_000,
                cache_read: 80_000,
                output: 9_000,
                ..TokenTotals::default()
            },
            ..FooterState::default()
        };
        let parts = health_parts(&paint, &state);
        assert_eq!(plain(&parts[1].text), "49k tok (↑40k ↓9k)");
        assert_eq!(plain(parts[1].short.as_ref().unwrap()), "49k tok");
        assert_eq!(plain(&parts[2].text), "67% cached");
        let none = health_parts(&paint, &FooterState::default());
        assert!(none[1].is_empty() && none[2].is_empty());
        assert_eq!(cached_percent(99_999, 100_000), Some(99));
        assert_eq!(cached_percent(1, 100_000), Some(1));
        assert_eq!(cached_percent(5, 0), None);
    }

    #[test]
    fn sigma_forms() {
        let theme = theme();
        let paint = paint(&theme);
        let sigma = |state: &FooterState| sigma_spans(&paint, state).map(|spans| plain(&spans));
        let mut state = FooterState::default();
        assert_eq!(sigma(&state), None);
        state.usage.cost = 1.24;
        assert_eq!(sigma(&state).as_deref(), Some("Σ ≈$1.24"));
        state.usage.cost = 0.004;
        assert_eq!(sigma(&state).as_deref(), Some("Σ ≈$<0.01"));
        state.usage.cost = 4.34;
        state.plan_billed = Some(PlanBilled {
            replies: 2,
            cost: 3.10,
        });
        assert_eq!(sigma(&state).as_deref(), Some("Σ ≈$1.24 · ~$3.10 plan"));
        state.usage.cost = 3.10;
        assert_eq!(sigma(&state).as_deref(), Some("Σ ~$3.10 plan"));
        state.usage.cost = 0.0;
        state.usage.unpriced = true;
        state.plan_billed = None;
        assert_eq!(sigma(&state).as_deref(), Some("Σ cost n/a"));
        state.usage.cost = 2.0;
        assert_eq!(sigma(&state).as_deref(), Some("Σ ≈$2.00 + n/a"));
    }

    #[test]
    fn sigma_adds_live_agents_until_they_report() {
        let theme = theme();
        let paint = paint(&theme);
        let agent = |id: &str, cost: f64, parent: Option<&str>| LiveAgent {
            id: id.to_string(),
            billing: None,
            cost: Some(cost),
            extra: parent
                .map(|parent| {
                    std::iter::once((
                        "parentId".to_string(),
                        serde_json::Value::String(parent.to_string()),
                    ))
                    .collect()
                })
                .unwrap_or_default(),
        };
        let mut state = FooterState::default();
        state.usage.cost = 1.0;
        state.live = vec![agent("a", 0.5, None), agent("b", 0.25, Some("a"))];
        assert_eq!(
            plain(&sigma_spans(&paint, &state).unwrap_or_default()),
            "Σ ≈$1.75"
        );
        // `a` reported: its child `b` is held with it.
        state.reported = vec!["a".to_string()];
        assert_eq!(
            plain(&sigma_spans(&paint, &state).unwrap_or_default()),
            "Σ ≈$1.00"
        );
    }

    #[test]
    fn quota_forms_and_colours() {
        let theme = theme();
        let paint = paint(&theme);
        let mut state = FooterState::default();
        assert!(quota_part(&paint, &state).is_empty());
        state.quota = Some(FooterQuota {
            label: "5h".to_string(),
            used_fraction: 0.92,
            resets_at: Some(1_000.0 + 3_600_000.0),
        });
        let part = quota_part(&paint, &state);
        assert!(plain(&part.text).starts_with("quota 5h 92% · resets "));
        assert_eq!(plain(part.middle.as_ref().unwrap()), "quota 5h 92%");
        assert_eq!(plain(part.short.as_ref().unwrap()), "5h 92%");
        assert_eq!(part.priority, priority::QUOTA_ALARM);
        state.quota = Some(FooterQuota {
            label: "5h".to_string(),
            used_fraction: 0.75,
            resets_at: None,
        });
        let part = quota_part(&paint, &state);
        assert_eq!(plain(&part.text), "quota 5h 75%");
        assert!(part.middle.is_none());
        assert_eq!(part.priority, priority::QUOTA);
    }

    #[test]
    fn location_forms() {
        let theme = theme();
        let paint = paint(&theme);
        let part = where_part(
            &paint,
            "/Users/me/code/octo/app",
            Some("/Users/me"),
            Some("main"),
            120,
        );
        assert_eq!(plain(&part.text), "~/code/octo/app ⎇ main");
        assert_eq!(plain(part.middle.as_ref().unwrap()), "~/…/octo/app ⎇ main");
        assert_eq!(plain(part.short.as_ref().unwrap()), "app ⎇ main");
        assert_eq!(plain(part.bare.as_ref().unwrap()), "app");
        let short = where_part(&paint, "/srv/app", None, None, 120);
        assert!(short.middle.is_none() && short.bare.is_none());
        let branch = where_part(
            &paint,
            "/srv/app",
            None,
            Some("feature/very-long-branch-name"),
            30,
        );
        assert_eq!(plain(&branch.text), "/srv/app ⎇ feature/v…");
    }

    #[test]
    fn identity_drops_the_word_before_the_model() {
        let theme = theme();
        let paint = paint(&theme);
        let state = FooterState {
            model: Some("claude-sonnet".to_string()),
            thinking: Some("high".to_string()),
            activity: Some(ActivityLight {
                tone: "waiting".to_string(),
                state: "waiting".to_string(),
                label: "needs you".to_string(),
            }),
            ..FooterState::default()
        };
        let part = identity_part(&paint, &state, 90);
        assert_eq!(plain(&part.text), "◐ needs you · claude-sonnet:high");
        assert_eq!(plain(part.middle.as_ref().unwrap()), "◐ claude-sonnet:high");
        assert_eq!(part.priority, 45);
        let idle = FooterState {
            activity: Some(ActivityLight {
                tone: "idle".to_string(),
                state: "pending".to_string(),
                label: "idle".to_string(),
            }),
            ..FooterState::default()
        };
        let part = identity_part(&paint, &idle, 90);
        assert_eq!(plain(&part.text), "○ no model");
        assert_eq!(part.priority, 94);
    }

    #[test]
    fn chip_forms() {
        let theme = theme();
        let paint = paint(&theme);
        let chip = PermissionChip {
            icon: "⏵⏵".to_string(),
            mode: "full".to_string(),
            counters: "12 actions · 2 ⚠".to_string(),
            key: "shift+tab".to_string(),
        };
        let part = chip_part(&paint, Some(&chip));
        assert_eq!(plain(&part.text), "⏵⏵ permission: full · shift+tab");
        assert_eq!(plain(part.middle.as_ref().unwrap()), "⏵⏵ full · shift+tab");
        assert_eq!(plain(part.short.as_ref().unwrap()), "⏵⏵ full");
        assert!(chip_part(&paint, None).is_empty());
    }

    #[test]
    fn reset_clock_forms() {
        let now = 1_700_000_000_000.0;
        assert_eq!(reset_clock(now + 3_600_000.0, now).len(), 5);
        assert!(reset_clock(now + 2.0 * 86_400_000.0, now).contains(' '));
        let far = reset_clock(now + 10.0 * 86_400_000.0, now);
        assert!(far.split(' ').count() == 2 && !far.contains(':'));
    }
}
