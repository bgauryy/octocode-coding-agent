//! The startup banner: the gradient octocode mark, the identity row, the backlog row, the narrow fallback.
//!
//! Ported from `octocode/ui/banner.ts`, `octocode/ui/chrome.ts` and
//! `octocode/ui/backlog-status.ts`.
//!
//! - The 36x2 half-block mark (name from column 5), painted per cell along the brand ramp `brandStart` → `brandMid`
//!   → `brandEnd` (OKLCH, from the theme's concrete colours like Node's `theme.colors`, so palette themes get the
//!   ramp too) in 32 steps, bold.
//! - A terminal narrower than the mark gets the word `octocode` and an empty row. The height never depends on the
//!   width: 3 rows, 4 with a backlog row.
//! - The identity row `v<ver> beta · model · cwd · report issues: <url>` in a 4-form fit ladder; the cut drops the
//!   cwd first, then the model, then the label, and only then clips with `…`. The whole link is clickable.
//! - The backlog row `Backlog  ▶ N ongoing · ☐ N to do · ⧗ N proposed · ◆ N epics · ✓ N done` from
//!   `host.meta.startup.backlog` (read by the host once per session start), zero counts left out, omitted when every
//!   count is zero.
//! - The one-time reveal (600 ms, 64 ms frames): 72% typing with a 3-column trail and a `▌` cursor in `brandGlow`,
//!   then a cos² shimmer sweep mixed toward `brandGlow`. It runs once per `ViewState`, only when the host says the
//!   session started fresh (`startup.reason == "startup"`, no messages) and motion is allowed (focus, no reduced
//!   motion, no screen reader). Until the first `host.meta` the banner draws nothing, so a fresh start never flashes
//!   the settled mark before the reveal. Losing motion mid-reveal settles it at once. The identity and backlog rows
//!   stay blank until the typing ends.
//! - Settled, the lines are cached by width, theme colours, identity and backlog, and the banner requests no frame.
//! - Identity (version, model, cwd with `~`) is captured once per session, as in Node; a part that arrives after the
//!   first draw fills its gap once.

use crate::theme::effects::state_token;
use crate::ui::design::Stress as _;
use std::time::{Duration, Instant};

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::Style;
use ratatui::text::{Line, Span};

use crate::protocol::{BacklogCounts, HostMeta, WarningEntry};
use crate::store::Store;
use crate::text::home_tilde;
use crate::text::sanitize::sanitized;
use crate::text::{line_width, truncate_line};
use crate::theme::color_mode::ColorMode;
use crate::theme::effects::BrandRamp;
use crate::theme::oklab::Rgb;
use crate::theme::{Theme, Token, glyphs};
use crate::ui::ViewState;
use crate::ui::accessibility;
use crate::ui::component::{Component, Ctx};
use crate::ui::rich::link::add_link;

/// Below this width the banner is the plain word.
pub const NARROW: u16 = 36;

/// Where bug reports go (`ISSUES_URL`).
pub const ISSUES_URL: &str = "https://github.com/bgauryy/octocodecode/issues";
const ISSUES_LABEL: &str = "github.com/bgauryy/octocodecode/issues";

const ART: [&str; 2] = [
    "▄██▄ █▀█ █▀▀ ▀█▀ █▀█ █▀▀ █▀█ █▀▄ █▀▀",
    "▀▌▐▀ █▄█ █▄▄  █  █▄█ █▄▄ █▄█ █▄▀ ██▄",
];
const ART_WIDTH: usize = 36;
const STEPS: f32 = 32.0;
const TYPE_TRAIL: usize = 3;
const SHIMMER_HALF_WIDTH: f32 = 0.16;
const TYPE_PHASE_RATIO: f32 = 0.72;
/// `MOTION.bannerRevealMs` and `MOTION.bannerFrameMs` from `theme::glyphs`.
const REVEAL: Duration = glyphs::BANNER_REVEAL;
const FRAME: Duration = glyphs::BANNER_FRAME;
const CURSOR: char = '▌';

/// The brand tokens of the ramp: start, mid, end, glow.
const BRAND: [Token; 4] = [
    Token::BrandStart,
    Token::BrandMid,
    Token::BrandEnd,
    Token::BrandGlow,
];
/// The tokens the text rows paint with.
const TEXT_TOKENS: [Token; 7] = [
    Token::Accent,
    Token::Warning,
    Token::Muted,
    Token::MdLink,
    Token::Dim,
    Token::Text,
    Token::Success,
];

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum Reveal {
    /// No `host.meta` yet: whether the session started fresh is unknown.
    #[default]
    Pending,
    Running(Instant),
    Done,
}

/// What the identity row says about the session, captured once per session.
#[derive(Debug, Clone, PartialEq, Default)]
struct Identity {
    session_id: String,
    version: String,
    model: Option<String>,
    /// As shown: the home folder as `~`.
    cwd: String,
}

/// The five counts the backlog row shows (`backlogStatusLine`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct BacklogRow {
    ongoing: u32,
    todo: u32,
    proposed: u32,
    /// Open epics (`openEpics`).
    epics: u32,
    /// Done items plus done epics.
    done: u32,
}

impl BacklogRow {
    /// `None` when every shown count is zero: the row is left out.
    fn of(counts: &BacklogCounts) -> Option<Self> {
        let (items, epics) = (&counts.items, &counts.epics);
        let row = Self {
            ongoing: items.ongoing,
            todo: items.todo,
            proposed: items.backlog,
            epics: epics
                .backlog
                .saturating_add(epics.todo)
                .saturating_add(epics.ongoing),
            done: items.done.saturating_add(epics.done),
        };
        [row.ongoing, row.todo, row.proposed, row.epics, row.done]
            .iter()
            .any(|count| *count > 0)
            .then_some(row)
    }
}

/// How many actionable entries the collapsed summary names.
const COLLAPSED_ENTRIES: usize = 2;

/// One line of the warnings summary.
#[derive(Debug, Clone, PartialEq)]
struct WarnRow {
    error: bool,
    title: String,
    command: Option<String>,
    detail: Vec<String>,
}

/// The startup warnings summary (`WarningSummary`): the count and the entries it names. Information entries and
/// resolved ones are neither counted nor listed. Collapsed it names the two most urgent entries that have a fix;
/// expanded (ctrl+o) every entry with its detail.
#[derive(Debug, Clone, PartialEq)]
struct Summary {
    total: usize,
    has_error: bool,
    expanded: bool,
    expand_key: String,
    rows: Vec<WarnRow>,
}

fn is_active(entry: &WarningEntry) -> bool {
    !entry.resolved && entry.severity != "info"
}

impl Summary {
    fn of(ctx: &Ctx<'_>, expanded: bool) -> Option<Self> {
        let meta = &ctx.store.session.meta;
        let mut active: Vec<&WarningEntry> =
            meta.warnings.iter().filter(|e| is_active(e)).collect();
        if active.is_empty() {
            return None;
        }
        let has_error = active.iter().any(|entry| entry.severity == "error");
        // Errors before warnings; within a severity, the most recently seen first.
        active.sort_by(|a, b| {
            (b.severity == "error")
                .cmp(&(a.severity == "error"))
                .then(b.last_seen.total_cmp(&a.last_seen))
        });
        let has_fix =
            |entry: &&&WarningEntry| entry.fix.as_ref().is_some_and(|fix| fix.command.is_some());
        let shown: Vec<&WarningEntry> = if expanded {
            active.clone()
        } else {
            let actionable: Vec<&WarningEntry> = active
                .iter()
                .filter(has_fix)
                .take(COLLAPSED_ENTRIES)
                .copied()
                .collect();
            if actionable.is_empty() {
                active.iter().take(COLLAPSED_ENTRIES).copied().collect()
            } else {
                actionable
            }
        };
        let expand_key = ctx
            .store
            .keymap
            .shortcut_text(crate::keymap::cmd::TOOLS_EXPAND);
        let rows = shown
            .into_iter()
            .map(|entry| WarnRow {
                error: entry.severity == "error",
                title: unmarked(&entry.title),
                command: entry
                    .fix
                    .as_ref()
                    .and_then(|fix| fix.command.as_deref())
                    .map(sanitized),
                detail: if expanded {
                    entry.detail.iter().map(|line| sanitized(line)).collect()
                } else {
                    Vec::new()
                },
            })
            .collect();
        Some(Self {
            total: active.len(),
            has_error,
            expanded,
            expand_key,
            rows,
        })
    }

    /// The summary line plus one row per entry and wrapped detail rows when expanded.
    fn height(&self, width: u16) -> u16 {
        let fit = usize::from(width.max(1));
        let mut rows: usize = 1;
        for row in &self.rows {
            rows += row_title(row, Span::raw("▲"), Style::default(), fit).len();
            for detail in &row.detail {
                rows += crate::text::wrap_plain(
                    detail,
                    Style::default(),
                    u16::try_from(fit).unwrap_or(u16::MAX),
                    &crate::text::WrapOptions::indent(Span::raw("    ")),
                )
                .len();
            }
        }
        u16::try_from(rows).unwrap_or(u16::MAX)
    }
}

/// The title without the mark it may bring (`⚠`, `✗`, `✓`, `!`): the row draws its own, so there is one.
fn unmarked(title: &str) -> String {
    let clean = sanitized(title);
    clean
        .trim_start_matches(|c: char| {
            matches!(c, '⚠' | '▲' | '✗' | '✓' | '!' | '\u{fe0e}' | '\u{fe0f}') || c.is_whitespace()
        })
        .to_string()
}

/// One entry's title and fix command, wrapped under a hanging indent so no part is cut off (and a copy keeps it all).
fn row_title(row: &WarnRow, mark: Span<'static>, dim: Style, fit: usize) -> Vec<Line<'static>> {
    let mut spans = vec![mark, Span::raw(format!(" {}", row.title))];
    if let Some(command) = &row.command {
        spans.push(Span::styled(format!("{}{command}", glyphs::set().sep), dim));
    }
    crate::text::wrap_line(
        &Line::from(spans),
        u16::try_from(fit).unwrap_or(u16::MAX),
        &crate::text::WrapOptions::with(vec![Span::raw("  ")], vec![Span::raw("    ")]),
    )
}

fn summary_lines(theme: &Theme, summary: &Summary, fit: usize) -> Vec<Line<'static>> {
    let set = glyphs::set();
    let dim = theme.style(Token::Dim);
    let noun = if summary.total == 1 {
        "warning"
    } else {
        "warnings"
    };
    let header_token = if summary.has_error {
        Token::Error
    } else {
        Token::Warning
    };
    let toggle_label = if summary.expanded {
        "collapse"
    } else {
        "details"
    };
    let suffix = if !summary.expand_key.is_empty() && summary.expand_key != "unbound" {
        format!(
            "{}/warnings{}{} {toggle_label}",
            set.sep, set.sep, summary.expand_key
        )
    } else {
        format!("{}/warnings", set.sep)
    };
    // The collapsed rows name only the entries with a fix: the count says how many it leaves out.
    let unlisted = match summary.total - summary.rows.len() {
        0 => String::new(),
        more => format!(" ({more} not shown)"),
    };
    let mut lines = vec![truncate_line(
        &Line::from(vec![
            Span::styled(
                format!("{} {} {noun}", set.warning, summary.total),
                theme.style(header_token),
            ),
            Span::styled(unlisted, dim),
            Span::styled(suffix, dim),
        ]),
        fit,
    )];
    let wrap_w = u16::try_from(fit).unwrap_or(u16::MAX);
    for row in &summary.rows {
        let (mark, token) = if row.error {
            (
                set.state(&crate::protocol::UiState::Failed),
                state_token(&crate::protocol::UiState::Failed),
            )
        } else {
            (set.warning, Token::Warning)
        };
        lines.extend(row_title(
            row,
            Span::styled(mark.to_string(), theme.style(token)),
            dim,
            fit,
        ));
        for detail in &row.detail {
            lines.extend(crate::text::wrap_plain(
                detail,
                dim,
                wrap_w,
                &crate::text::WrapOptions::indent(Span::raw("    ")),
            ));
        }
    }
    lines
}

/// One kind of the status strip: `Skills ✓ 17`.
#[derive(Debug, Clone, PartialEq)]
struct StripKind {
    label: String,
    state: String,
    count: Option<String>,
    detail: Option<String>,
}

/// The status strip: collapsed, every kind on one line; expanded (ctrl+o), one line per kind with where its items came from.
#[derive(Debug, Clone, PartialEq)]
struct Strip {
    expanded: bool,
    kinds: Vec<StripKind>,
}

impl Strip {
    fn of(meta: &HostMeta, expanded: bool) -> Option<Self> {
        let kinds: Vec<StripKind> = meta
            .startup
            .as_ref()?
            .strip
            .iter()
            .map(|kind| StripKind {
                label: sanitized(&kind.label),
                state: kind.state.clone(),
                count: kind.count.as_deref().map(sanitized),
                detail: kind.detail.as_deref().map(sanitized),
            })
            .collect();
        (!kinds.is_empty()).then_some(Self { expanded, kinds })
    }

    fn height(&self) -> u16 {
        if self.expanded {
            u16::try_from(self.kinds.len()).unwrap_or(u16::MAX)
        } else {
            1
        }
    }
}

fn strip_lines(theme: &Theme, strip: &Strip, fit: usize) -> Vec<Line<'static>> {
    let set = glyphs::set();
    let dim = theme.style(Token::Dim);
    let kind_spans = |kind: &StripKind| {
        let (mark, token) = match kind.state.as_str() {
            "broken" => (
                set.state(&crate::protocol::UiState::Failed),
                state_token(&crate::protocol::UiState::Failed),
            ),
            "attention" => (set.warning, Token::Warning),
            "off" => (set.none, Token::Dim),
            _ => (
                set.state(&crate::protocol::UiState::Done),
                state_token(&crate::protocol::UiState::Done),
            ),
        };
        let mut spans = vec![
            Span::styled(
                kind.label.clone(),
                theme
                    .style(Token::MdHeading)
                    .emphasize(crate::ui::design::Emphasis::Strong),
            ),
            Span::styled(format!(" {mark}"), theme.style(token)),
        ];
        if let Some(count) = &kind.count {
            spans.push(Span::styled(
                format!(" {count}"),
                theme.style(Token::Accent),
            ));
        }
        spans
    };
    if strip.expanded {
        return strip
            .kinds
            .iter()
            .map(|kind| {
                let mut spans = kind_spans(kind);
                if let Some(detail) = &kind.detail {
                    spans.push(Span::styled(format!("  {detail}"), dim));
                }
                truncate_line(&Line::from(spans), fit)
            })
            .collect();
    }
    // Collapsed status strip: priority drop ladder keeping `"broken"` items last-dropped.
    let priority = |state: &str| -> u8 {
        match state {
            "broken" => 3,
            "attention" => 2,
            "off" => 0,
            _ => 1,
        }
    };
    let mut kept: Vec<usize> = (0..strip.kinds.len()).collect();
    let render_kept = |indices: &[usize]| -> Line<'static> {
        let mut spans = Vec::new();
        for (pos, &idx) in indices.iter().enumerate() {
            if pos > 0 {
                spans.push(Span::styled(glyphs::set().sep, dim));
            }
            spans.extend(kind_spans(&strip.kinds[idx]));
        }
        Line::from(spans)
    };
    let mut line = render_kept(&kept);
    while line_width(&line) > fit && kept.len() > 1 {
        let min_prio = kept
            .iter()
            .map(|&idx| priority(&strip.kinds[idx].state))
            .min()
            .unwrap_or(0);
        if let Some(drop_pos) = kept
            .iter()
            .rposition(|&idx| priority(&strip.kinds[idx].state) == min_prio)
        {
            kept.remove(drop_pos);
            line = render_kept(&kept);
        } else {
            break;
        }
    }
    vec![truncate_line(&line, fit)]
}

/// What follows the identity and backlog rows: the status strip, then the warnings summary.
#[derive(Debug, Clone, PartialEq, Default)]
struct Tail {
    strip: Option<Strip>,
    summary: Option<Summary>,
}

impl Tail {
    fn height(&self, width: u16) -> u16 {
        self.strip.as_ref().map_or(0, Strip::height)
            + self.summary.as_ref().map_or(0, |s| s.height(width))
    }
}

fn summary_of(ctx: &Ctx<'_>) -> Tail {
    if Banner::header_only(ctx.store) {
        return Tail::default();
    }
    let meta = &ctx.store.session.meta;
    let expanded = ctx.store.transcript.expand_all;
    Tail {
        strip: Strip::of(meta, expanded),
        summary: Summary::of(ctx, expanded),
    }
}

fn backlog_of(store: &Store) -> Option<BacklogRow> {
    if Banner::header_only(store) {
        return None;
    }
    store
        .session
        .meta
        .startup
        .as_ref()?
        .backlog
        .as_ref()
        .and_then(BacklogRow::of)
}

/// What a settled banner was built from.
#[derive(Debug, Clone, PartialEq)]
struct Key {
    width: u16,
    ascii: bool,
    mode: ColorMode,
    ramp: [Rgb; 4],
    styles: [Style; 7],
    backlog: Option<BacklogRow>,
    summary: Tail,
}

impl Key {
    fn of(theme: &Theme, width: u16, backlog: Option<BacklogRow>, summary: Tail) -> Self {
        Self {
            width,
            ascii: glyphs::set().collapsed.is_ascii(),
            mode: theme.mode,
            ramp: BRAND.map(|token| theme.concrete(token)),
            styles: TEXT_TOKENS.map(|token| theme.style(token)),
            backlog,
            summary,
        }
    }
}

/// View state of the banner.
#[derive(Debug, Clone, Default)]
pub struct BannerState {
    reveal: Reveal,
    identity: Option<Identity>,
    /// The settled lines and what they were built from.
    cache: Option<(Key, Built)>,
}

impl BannerState {
    /// Whether the one-time reveal is running.
    #[cfg(test)]
    pub fn revealing(&self) -> bool {
        matches!(self.reveal, Reveal::Running(_))
    }
}

/// Rendered rows plus the link's place on the identity row.
#[derive(Debug, Clone, PartialEq, Default)]
struct Built {
    lines: Vec<Line<'static>>,
    /// `(row, column, width)` of the issues link, when it shows whole.
    link: Option<(usize, usize, usize)>,
}

/// The brand ramp: delegates to `BrandRamp` (guarded by `Theme::blendable`, float OKLCH, zero `Color::Rgb` on
/// `octocode-ansi`, `Ansi16`, and `NoColor`).
struct Ramp {
    brand: BrandRamp,
}

impl Ramp {
    fn of(theme: &Theme) -> Self {
        Self {
            brand: BrandRamp::from_theme(theme),
        }
    }
}

/// The glow of one art column: the trail behind the typing frontier, then the shimmer wave.
fn column_glow(column: usize, revealed: usize, shimmer: Option<f32>) -> f32 {
    if revealed < ART_WIDTH {
        return match revealed.checked_sub(column + 1) {
            Some(behind) if behind < TYPE_TRAIL => {
                ((1.0 - behind as f32 / TYPE_TRAIL as f32) * 10.0).round() / 10.0
            }
            _ => 0.0,
        };
    }
    let Some(shimmer) = shimmer.filter(|shimmer| *shimmer < 1.0) else {
        return 0.0;
    };
    let t = column as f32 / (ART_WIDTH - 1) as f32;
    let center = -SHIMMER_HALF_WIDTH + shimmer * (1.0 + 2.0 * SHIMMER_HALF_WIDTH);
    let dist = (t - center).abs();
    if dist >= SHIMMER_HALF_WIDTH {
        return 0.0;
    }
    let wave = (dist / SHIMMER_HALF_WIDTH * std::f32::consts::FRAC_PI_2).cos();
    ((wave * wave) * 10.0).round() / 10.0
}

/// One art row, cut into runs that share a style (`paintArt`).
fn art_row(
    _theme: &Theme,
    ramp: &Ramp,
    art: &str,
    revealed: usize,
    shimmer: Option<f32>,
) -> Line<'static> {
    let blends = ramp.brand.blends();
    let mut spans: Vec<Span<'static>> = Vec::new();
    let mut run = String::new();
    let mut run_style = Style::default();
    for (column, glyph) in art.chars().enumerate() {
        let (glyph, style) = if revealed > 0 && revealed < ART_WIDTH && column == revealed {
            (CURSOR, ramp.brand.glow_style())
        } else if column >= revealed || glyph == ' ' {
            // Columns the reveal has not reached stay blank, so the width never changes.
            (' ', Style::default())
        } else {
            let t = (column as f32 / (ART_WIDTH - 1) as f32 * STEPS).round() / STEPS;
            let glow = if blends {
                column_glow(column, revealed, shimmer)
            } else {
                0.0
            };
            (glyph, ramp.brand.style(t, glow))
        };
        if style != run_style && !run.is_empty() {
            spans.push(Span::styled(std::mem::take(&mut run), run_style));
        }
        run_style = style;
        run.push(glyph);
    }
    if !run.is_empty() {
        spans.push(Span::styled(run, run_style));
    }
    Line::from(spans)
}

/// The identity row in the widest form that fits, and the link's `(column, width)` when it shows whole.
fn identity_row(
    theme: &Theme,
    identity: &Identity,
    width: usize,
) -> (Line<'static>, Option<(usize, usize)>) {
    let muted = theme.style(Token::Muted);
    let version = identity.version.trim_start_matches('v');
    let beta = (!version.is_empty()).then(|| format!("v{version} beta"));
    let model = identity.model.as_deref().filter(|model| !model.is_empty());
    let form = |with_cwd: bool, with_model: bool, with_label: bool| {
        let mut spans: Vec<Span<'static>> = Vec::new();
        let push_sep = |spans: &mut Vec<Span<'static>>| {
            if !spans.is_empty() {
                spans.push(Span::styled(glyphs::set().sep, muted));
            }
        };
        if let Some(beta) = &beta {
            spans.push(Span::styled(beta.clone(), theme.style(Token::Warning)));
        }
        if let (true, Some(model)) = (with_model, model) {
            push_sep(&mut spans);
            spans.push(Span::styled(model.to_string(), muted));
        }
        if with_cwd && !identity.cwd.is_empty() {
            push_sep(&mut spans);
            spans.push(Span::styled(identity.cwd.clone(), muted));
        }
        push_sep(&mut spans);
        if with_label {
            spans.push(Span::styled("report issues:", muted));
            spans.push(Span::raw(" "));
        }
        spans.push(Span::styled(ISSUES_LABEL, theme.style(Token::MdLink)));
        Line::from(spans)
    };
    let mut last = Line::default();
    for (with_cwd, with_model, with_label) in [
        (true, true, true),
        (false, true, true),
        (false, false, true),
        (false, false, false),
    ] {
        let line = form(with_cwd, with_model, with_label);
        let total = line_width(&line);
        if total <= width {
            // The label is ASCII and the last span: it ends the row.
            let link = ISSUES_LABEL.len();
            return (line, Some((total.saturating_sub(link), link)));
        }
        last = line;
    }
    (truncate_line(&last, width), None)
}

/// `Backlog  ▶ 3 ongoing · ☐ 6 to do · ⧗ 44 proposed · ◆ 2 epics · ✓ 120 done` (`backlogStatusLine`).
/// Priority drop ladder drops lower-priority buckets from the right (`done` -> `epics` -> `proposed` -> `todo`)
/// before truncating, keeping `ongoing` last-dropped.
fn backlog_line(theme: &Theme, row: &BacklogRow, fit: usize) -> Line<'static> {
    let set = glyphs::set();
    let dim = theme.style(Token::Dim);
    let epics = if row.epics == 1 { "epic" } else { "epics" };
    let parts: [(u32, Token, &str, &'static str); 5] = [
        (row.ongoing, Token::Accent, set.play, "ongoing"),
        (row.todo, Token::Text, set.checkbox_todo, "to do"),
        (row.proposed, Token::Muted, set.hourglass, "proposed"),
        (row.epics, Token::MdLink, set.diamond, epics),
        (
            row.done,
            state_token(&crate::protocol::UiState::Done),
            set.state(&crate::protocol::UiState::Done),
            "done",
        ),
    ];
    let active: Vec<_> = parts.into_iter().filter(|(count, ..)| *count > 0).collect();
    let render = |count_shown: usize| -> Line<'static> {
        let mut spans = vec![Span::styled("Backlog ", dim), Span::raw(" ")];
        for (index, &(count, token, glyph, label)) in active.iter().take(count_shown).enumerate() {
            if index > 0 {
                spans.push(Span::styled(set.sep, dim));
            }
            spans.push(Span::styled(format!("{glyph} {count}"), theme.style(token)));
            spans.push(Span::raw(" "));
            spans.push(Span::styled(label, theme.style(Token::Muted)));
        }
        Line::from(spans)
    };
    let mut shown = active.len();
    let mut line = render(shown);
    while line_width(&line) > fit && shown > 1 {
        shown -= 1;
        line = render(shown);
    }
    truncate_line(&line, fit)
}

/// Every row of the banner at `width`: `reveal` is how much of the art shows (0..=1), `shimmer` the wave position.
fn build(
    theme: &Theme,
    width: u16,
    identity: &Identity,
    backlog: Option<&BacklogRow>,
    tail: &Tail,
    reveal: f32,
    shimmer: Option<f32>,
) -> Built {
    let fit = usize::from(width.max(1));
    let revealed = ((reveal.clamp(0.0, 1.0) * ART_WIDTH as f32).ceil() as usize).min(ART_WIDTH);
    // The spacer above the banner (`Spacer(1)`) is its first row.
    let mut lines: Vec<Line<'static>> = vec![Line::default()];
    if width >= NARROW && !glyphs::set().collapsed.is_ascii() {
        let ramp = Ramp::of(theme);
        lines.extend(
            ART.iter()
                .map(|art| art_row(theme, &ramp, art, revealed, shimmer)),
        );
    } else {
        lines.push(Line::from(Span::styled(
            "octocode",
            theme.style(Token::Accent),
        )));
        lines.push(Line::default());
    }
    // Until the art is whole the identity and backlog rows are blank, so the height never changes.
    let settled = reveal >= 1.0;
    let mut link = None;
    if settled {
        let (line, found) = identity_row(theme, identity, fit);
        link = found.map(|(column, len)| (lines.len(), column, len));
        lines.push(line);
    } else {
        lines.push(Line::default());
    }
    if let Some(row) = backlog {
        lines.push(if settled {
            backlog_line(theme, row, fit)
        } else {
            Line::default()
        });
    }
    if let Some(strip) = &tail.strip {
        if settled {
            lines.extend(strip_lines(theme, strip, fit));
        } else {
            lines.extend((0..strip.height()).map(|_| Line::default()));
        }
    }
    if let Some(summary) = &tail.summary {
        if settled {
            lines.extend(summary_lines(theme, summary, fit));
        } else {
            lines.extend((0..summary.height(width)).map(|_| Line::default()));
        }
    }
    Built { lines, link }
}

/// Captures the identity once per session; a part that arrives later fills its gap once. True when it changed.
fn capture(state: &mut BannerState, store: &Store) -> bool {
    let session = &store.session;
    let model = || {
        session
            .model
            .as_ref()
            .map(|model| model.id.clone())
            .filter(|id| !id.is_empty())
    };
    let cwd = || home_tilde(session.cwd(), session.meta.home.as_deref());
    match state.identity.as_mut() {
        Some(identity) if identity.session_id == session.session_id => {
            let mut changed = false;
            if identity.model.is_none()
                && let Some(model) = model()
            {
                identity.model = Some(model);
                changed = true;
            }
            if identity.version.is_empty() && !session.meta.version.is_empty() {
                identity.version.clone_from(&session.meta.version);
                changed = true;
            }
            if identity.cwd.is_empty() && !session.cwd().is_empty() {
                identity.cwd = cwd();
                changed = true;
            }
            changed
        }
        _ => {
            state.identity = Some(Identity {
                session_id: session.session_id.clone(),
                version: session.meta.version.clone(),
                model: model(),
                cwd: cwd(),
            });
            true
        }
    }
}

/// Whether the reveal may animate: requires focus, no reduced motion, and no screen reader.
fn motion(ctx: &Ctx<'_>) -> bool {
    ctx.focused && accessibility::motion_allowed(ctx)
}

/// Whether a `host.meta` has arrived (the empty meta before the handshake has none of these).
fn meta_arrived(meta: &HostMeta) -> bool {
    meta.startup.is_some() || !meta.version.is_empty() || !meta.cwd.is_empty()
}

/// Decides, once the host has spoken, whether the reveal runs; ends it when its time is up or motion stops.
fn advance_reveal(state: &mut BannerState, ctx: &Ctx<'_>) {
    let meta = &ctx.store.session.meta;
    if state.reveal == Reveal::Pending && meta_arrived(meta) {
        let fresh = meta
            .startup
            .as_ref()
            .is_some_and(|startup| startup.reason == "startup" && !startup.has_messages);
        state.reveal = if fresh && motion(ctx) {
            Reveal::Running(ctx.now)
        } else {
            Reveal::Done
        };
    }
    if let Reveal::Running(started) = state.reveal
        && (ctx.now.saturating_duration_since(started) >= REVEAL || !motion(ctx))
    {
        state.reveal = Reveal::Done;
    }
}

/// `(typing progress, shimmer)` for an elapsed reveal time.
fn phases(elapsed: Duration) -> (f32, Option<f32>) {
    let p = (elapsed.as_secs_f32() / REVEAL.as_secs_f32()).min(1.0);
    if p < TYPE_PHASE_RATIO {
        (p / TYPE_PHASE_RATIO, None)
    } else {
        (1.0, Some((p - TYPE_PHASE_RATIO) / (1.0 - TYPE_PHASE_RATIO)))
    }
}

/// The banner component.
pub struct Banner;

impl Component for Banner {
    fn desired_height(&self, ctx: &Ctx<'_>, width: u16) -> u16 {
        // Nothing to say, and no rows, before the host has spoken.
        if !meta_arrived(&ctx.store.session.meta) {
            return 0;
        }
        // A spacer row, two rows of mark (or the word and a blank row) and the identity row at every width and
        // during the reveal, plus the backlog row and tail (omitted under `quietStartup: "header"`).
        4 + u16::from(backlog_of(ctx.store).is_some()) + summary_of(ctx).height(width)
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        Self::draw(ctx, area, 0, buf, view);
    }

    fn next_frame_in(&self, ctx: &Ctx<'_>, view: &ViewState) -> Option<Duration> {
        if !motion(ctx) {
            return None;
        }
        let Reveal::Running(started) = view.banner.reveal else {
            return None;
        };
        let elapsed = ctx.now.saturating_duration_since(started);
        // The shimmer is only a blend: once the art is whole, a terminal that shows no blends has nothing left to draw.
        if phases(elapsed).1.is_some() && !Ramp::of(ctx.theme).brand.blends() {
            return None;
        }
        REVEAL
            .checked_sub(elapsed)
            .filter(|left| !left.is_zero())
            .map(|left| left.min(glyphs::decor_every(ctx.focused, FRAME)))
    }
}

impl Banner {
    /// Whether the host asked for a quiet start (`quietStartup: true`); `"header"` still shows the wordmark and
    /// identity row without backlog, strip or warnings summary.
    pub fn hidden(store: &Store) -> bool {
        store.session.meta.settings.quiet_startup == serde_json::Value::Bool(true)
    }

    /// Whether `quietStartup: "header"` is active (wordmark + identity only).
    pub fn header_only(store: &Store) -> bool {
        store.session.meta.settings.quiet_startup.as_str() == Some("header")
    }

    /// Keeps the banner's state while its rows are scrolled out of view: the identity is captured as the session
    /// starts, and a reveal nobody can see settles at once, so a later scroll back shows the settled mark (as in
    /// Node, where the reveal ran out of view) and no frame is asked for meanwhile.
    pub fn off_screen(ctx: &Ctx<'_>, view: &mut ViewState) {
        let state = &mut view.banner;
        if capture(state, ctx.store) {
            state.cache = None;
        }
        if meta_arrived(&ctx.store.session.meta) {
            state.reveal = Reveal::Done;
        }
    }

    /// Draws the banner without its first `skip` rows (they scrolled out of the transcript's top) into `area`.
    pub fn draw(ctx: &Ctx<'_>, area: Rect, skip: u16, buf: &mut Buffer, view: &mut ViewState) {
        if area.is_empty() {
            return;
        }
        let backlog = backlog_of(ctx.store);
        let summary = summary_of(ctx);
        let state = &mut view.banner;
        if capture(state, ctx.store) {
            state.cache = None;
        }
        advance_reveal(state, ctx);
        let Some(identity) = state.identity.as_ref() else {
            return;
        };
        let running;
        let built: &Built = match state.reveal {
            // Nothing to say before the host does.
            Reveal::Pending => return,
            Reveal::Running(started) => {
                let (typing, shimmer) = phases(ctx.now.saturating_duration_since(started));
                running = build(
                    ctx.theme,
                    area.width,
                    identity,
                    backlog.as_ref(),
                    &summary,
                    typing,
                    shimmer,
                );
                &running
            }
            Reveal::Done => {
                let key = Key::of(ctx.theme, area.width, backlog, summary.clone());
                if state
                    .cache
                    .as_ref()
                    .is_none_or(|(cached, _)| *cached != key)
                {
                    let built = build(
                        ctx.theme,
                        area.width,
                        identity,
                        backlog.as_ref(),
                        &summary,
                        1.0,
                        None,
                    );
                    state.cache = Some((key, built));
                }
                match state.cache.as_ref() {
                    Some((_, built)) => built,
                    None => return,
                }
            }
        };
        for (y, line) in (area.top()..area.bottom()).zip(built.lines.iter().skip(usize::from(skip)))
        {
            buf.set_line(area.x, y, line, area.width);
        }
        let Some((row, column, len)) = built.link else {
            return;
        };
        let Some(row) = row.checked_sub(usize::from(skip)) else {
            return;
        };
        let (Ok(row), Ok(column), Ok(len)) = (
            u16::try_from(row),
            u16::try_from(column),
            u16::try_from(len),
        ) else {
            return;
        };
        if row >= area.height {
            return;
        }
        let rect = Rect::new(
            area.x.saturating_add(column),
            area.y.saturating_add(row),
            len,
            1,
        )
        .intersection(area);
        if !rect.is_empty() {
            add_link(
                view,
                buf,
                rect,
                ISSUES_URL,
                ctx.store.session.meta.terminal.hyperlinks,
            );
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{BacklogStates, StartupInfo, StripEntry, WarningEntry, WarningFix};
    use crate::text::str_width;
    use ratatui::style::{Color, Modifier};

    fn store(startup: Option<(&str, bool)>) -> Store {
        let mut store = Store::new();
        store.app.focused = true;
        store.session.meta.version = "1.3.0".into();
        store.session.meta.cwd = "/home/me/code/app".into();
        store.session.meta.home = Some("/home/me".into());
        store.session.meta.startup = startup.map(|(reason, has)| StartupInfo {
            reason: reason.into(),
            has_messages: has,
            backlog: None,
            strip: Vec::new(),
        });
        store
    }

    fn settled() -> Store {
        store(Some(("resume", true)))
    }

    fn with_backlog(store: &mut Store, counts: BacklogCounts) {
        if let Some(startup) = store.session.meta.startup.as_mut() {
            startup.backlog = Some(counts);
        }
    }

    /// `[backlog, todo, ongoing, done]` for items and epics.
    fn counts(items: [u32; 4], epics: [u32; 4]) -> BacklogCounts {
        let states = |[backlog, todo, ongoing, done]: [u32; 4]| BacklogStates {
            backlog,
            todo,
            ongoing,
            done,
        };
        BacklogCounts {
            items: states(items),
            epics: states(epics),
            closed: 0,
        }
    }

    fn model(id: &str) -> crate::protocol::Model {
        serde_json::from_value(serde_json::json!({
            "provider": "p", "id": id, "name": id, "input": ["text"]
        }))
        .unwrap()
    }

    fn draw_with(
        store: &Store,
        theme: &Theme,
        view: &mut ViewState,
        width: u16,
        now: Instant,
    ) -> Buffer {
        let ctx = Ctx::new(store, theme, now, 0.0);
        let area = Rect::new(0, 0, width, 4);
        let mut buf = Buffer::empty(area);
        // Without the spacer row above the mark, which `the_banner_leads_with_one_blank_row` pins.
        Banner::draw(&ctx, area, 1, &mut buf, view);
        buf
    }

    fn draw(store: &Store, view: &mut ViewState, width: u16, now: Instant) -> Buffer {
        draw_with(store, &Theme::default(), view, width, now)
    }

    fn frame(store: &Store, view: &ViewState, now: Instant) -> Option<Duration> {
        Banner.next_frame_in(&Ctx::new(store, &Theme::default(), now, 0.0), view)
    }

    #[test]
    fn the_shimmer_asks_for_no_frames_where_no_blend_shows() {
        let store = Store::default();
        let now = Instant::now();
        let mut view = ViewState::new();
        view.banner.reveal = Reveal::Running(now);
        let due = |mode, at: Duration| {
            let theme = Theme::octocode_dark(mode);
            Banner.next_frame_in(&Ctx::new(&store, &theme, now + at, 0.0), &view)
        };
        let (typing, shimmer) = (REVEAL.mul_f32(0.5), REVEAL.mul_f32(0.9));
        assert!(due(ColorMode::TrueColor, shimmer).is_some());
        for mode in [ColorMode::NoColor, ColorMode::Ansi16] {
            assert!(due(mode, typing).is_some(), "{mode:?}: the art still types");
            assert_eq!(due(mode, shimmer), None, "{mode:?}");
        }
    }

    fn height(store: &Store) -> [u16; 3] {
        let theme = Theme::default();
        let ctx = Ctx::new(store, &theme, Instant::now(), 0.0);
        [5, 20, 120].map(|width| Banner.desired_height(&ctx, width))
    }

    /// The row as the terminal shows it: a wide grapheme hides the cells it covers.
    fn row(buf: &Buffer, y: u16) -> String {
        let mut out = String::new();
        let mut x = 0;
        while x < buf.area.width {
            let symbol = buf[(x, y)].symbol();
            out.push_str(symbol);
            x += u16::try_from(str_width(symbol).max(1)).unwrap();
        }
        out
    }

    fn rgb(color: Rgb) -> Color {
        Color::Rgb(color.0, color.1, color.2)
    }

    fn entry(severity: &str, title: &str, command: Option<&str>, seen: f64) -> WarningEntry {
        WarningEntry {
            id: title.into(),
            severity: severity.into(),
            title: title.into(),
            detail: vec![format!("{title} detail")],
            fix: command.map(|command| WarningFix {
                command: Some(command.into()),
                url: None,
            }),
            last_seen: seen,
            resolved: false,
        }
    }

    fn rows_of(store: &Store, width: u16) -> Vec<String> {
        let theme = Theme::default();
        let ctx = Ctx::new(store, &theme, Instant::now(), 0.0);
        let rows = Banner.desired_height(&ctx, width);
        let area = Rect::new(0, 0, width, rows);
        let mut buf = Buffer::empty(area);
        let mut view = ViewState::new();
        Banner::draw(&ctx, area, 0, &mut buf, &mut view);
        (0..rows)
            .map(|y| row(&buf, y).trim_end().to_string())
            .collect()
    }

    #[test]
    fn startup_at_120_columns_is_a_strip_and_one_summary_in_at_most_11_rows() {
        let mut store = settled();
        with_backlog(&mut store, counts([1, 2, 3, 4], [0, 1, 0, 0]));
        store.session.meta.warnings = vec![
            entry("warning", "skill clash", Some("/skills"), 1.0),
            entry("error", "⚠ settings broken", Some("/settings"), 2.0),
            entry("warning", "no fix here", None, 9.0),
            entry("info", "skipped duplicate", None, 9.0),
            WarningEntry {
                resolved: true,
                ..entry("error", "gone", Some("/gone"), 9.0)
            },
        ];
        let rows = rows_of(&store, 120);
        assert!(rows.len() <= 11, "{rows:#?}");
        // spacer, two rows of mark, the identity strip, backlog, the summary and its two entries
        assert_eq!(rows.len(), 8, "{rows:#?}");
        assert!(rows[3].starts_with("v1.3.0"), "{rows:#?}");
        assert_eq!(
            rows[5], "▲ 3 warnings (1 not shown) · /warnings · ctrl+o details",
            "{rows:#?}"
        );
        // errors first, a single mark when the title brings its own, and the fix command after the title
        assert_eq!(rows[6], "  ✗ settings broken · /settings", "{rows:#?}");
        assert_eq!(rows[7], "  ▲ skill clash · /skills", "{rows:#?}");
    }

    fn with_strip(store: &mut Store) {
        let entry = |label: &str, state: &str, count: Option<&str>, detail: &str| StripEntry {
            label: label.into(),
            state: state.into(),
            count: count.map(Into::into),
            detail: Some(detail.into()),
        };
        store.session.meta.startup.as_mut().expect("startup").strip = vec![
            entry("Context", "ready", None, "project 1"),
            entry("Skills", "ready", Some("17"), "global 3 · project 14"),
            entry("Keys", "attention", Some("2"), "1 duplicate"),
            entry("Model", "ready", None, "gpt-x · /model"),
        ];
    }

    #[test]
    fn the_status_strip_is_one_line_and_ctrl_o_lists_each_kind() {
        let mut store = settled();
        with_strip(&mut store);
        let rows = rows_of(&store, 120);
        assert_eq!(rows.len(), 5, "{rows:#?}");
        assert_eq!(
            rows[4], "Context ✓ · Skills ✓ 17 · Keys ▲ 2 · Model ✓",
            "{rows:#?}"
        );
        store.transcript.expand_all = true;
        let rows = rows_of(&store, 120);
        assert_eq!(rows.len(), 4 + 4, "{rows:#?}");
        assert_eq!(rows[5], "Skills ✓ 17  global 3 · project 14", "{rows:#?}");
        assert_eq!(rows[7], "Model ✓  gpt-x · /model", "{rows:#?}");
    }

    #[test]
    fn the_strip_and_summary_fit_11_rows_and_the_strip_truncates() {
        let mut store = settled();
        with_strip(&mut store);
        store.session.meta.warnings = vec![
            entry("warning", "a", Some("/a"), 1.0),
            entry("error", "b", Some("/b"), 2.0),
            entry("warning", "c", Some("/c"), 3.0),
        ];
        let rows = rows_of(&store, 120);
        assert!(rows.len() <= 11, "{rows:#?}");
        assert_eq!(rows.len(), 4 + 1 + 3, "{rows:#?}");
        assert!(rows[5].starts_with("▲ 3 warnings"), "{rows:#?}");
        let narrow = rows_of(&store, 30);
        assert!(narrow.iter().all(|row| str_width(row) <= 30), "{narrow:#?}");
    }

    #[test]
    fn a_long_warning_title_wraps_instead_of_being_cut_off() {
        let mut store = settled();
        let title =
            "Saved default model not used: provider off. Using another provider instead of it";
        store.session.meta.warnings = vec![entry("warning", title, Some("/fix"), 1.0)];
        let rows = rows_of(&store, 40);
        assert!(rows.iter().all(|row| str_width(row) <= 40), "{rows:#?}");
        assert!(rows[4..].iter().all(|row| !row.contains('…')), "{rows:#?}");
        let joined = rows[5..].join(" ");
        for word in title.split_whitespace() {
            assert!(joined.contains(word), "{word}: {rows:#?}");
        }
    }

    #[test]
    fn without_active_warnings_there_is_no_summary_row() {
        let mut store = settled();
        store.session.meta.warnings = vec![entry("info", "duplicate", None, 1.0)];
        assert_eq!(height(&store), [4, 4, 4]);
        assert_eq!(rows_of(&store, 120).len(), 4);
    }

    #[test]
    fn the_summary_updates_in_place_and_expands_with_ctrl_o() {
        let mut store = settled();
        store.session.meta.warnings = vec![entry("warning", "late", Some("/fix"), 1.0)];
        assert_eq!(
            rows_of(&store, 120)[4],
            "▲ 1 warning · /warnings · ctrl+o details"
        );
        store
            .session
            .meta
            .warnings
            .push(entry("warning", "plain", None, 2.0));
        assert_eq!(
            rows_of(&store, 120)[4],
            "▲ 2 warnings (1 not shown) · /warnings · ctrl+o details"
        );
        store.transcript.expand_all = true;
        let rows = rows_of(&store, 120);
        assert_eq!(rows.len(), 4 + 1 + 4, "{rows:#?}");
        assert!(
            rows.iter().any(|row| row == "    plain detail"),
            "{rows:#?}"
        );
    }

    #[test]
    fn settled_mark_and_identity_at_wide_width() {
        let store = settled();
        let mut view = ViewState::new();
        let buf = draw(&store, &mut view, 120, Instant::now());
        assert_eq!(row(&buf, 0).trim_end(), ART[0]);
        assert_eq!(row(&buf, 1).trim_end(), ART[1]);
        assert_eq!(
            row(&buf, 2).trim_end(),
            "v1.3.0 beta · ~/code/app · report issues: github.com/bgauryy/octocodecode/issues"
        );
        assert_eq!(row(&buf, 3).trim(), "");
        assert!(!view.banner.revealing());
        assert_eq!(frame(&store, &view, Instant::now()), None);
        assert_eq!(height(&store), [4, 4, 4]);
    }

    #[test]
    fn the_banner_leads_with_one_blank_row() {
        let store = settled();
        let mut view = ViewState::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let area = Rect::new(0, 0, 120, 4);
        let mut buf = Buffer::empty(area);
        Banner.render(&ctx, area, &mut buf, &mut view);
        assert_eq!(row(&buf, 0).trim(), "");
        assert_eq!(row(&buf, 1).trim_end(), ART[0]);
        assert!(row(&buf, 3).starts_with("v1.3.0 beta"));
        assert_eq!(Banner.desired_height(&ctx, 120), 4);
    }

    #[test]
    fn identity_ladder_drops_cwd_then_model_then_label() {
        let mut store = settled();
        store.session.model = Some(model("gpt-x"));
        let mut view = ViewState::new();
        let mut at = |width| row(&draw(&store, &mut view, width, Instant::now()), 2);
        // Full form: 88 cells; without the cwd 75; without the model 67; the link alone 52.
        let full = at(88);
        assert!(
            full.contains("gpt-x")
                && full.contains("~/code/app")
                && full.contains("report issues:")
        );
        let no_cwd = at(87);
        assert!(no_cwd.contains("gpt-x") && !no_cwd.contains("~/code"));
        assert!(no_cwd.contains("report issues:"));
        let no_model = at(74);
        assert!(!no_model.contains("gpt-x") && no_model.contains("report issues:"));
        let bare = at(66);
        assert_eq!(
            bare.trim_end(),
            "v1.3.0 beta · github.com/bgauryy/octocodecode/issues"
        );
        let cut = at(40);
        let cut = cut.trim_end();
        assert!(cut.ends_with('…'), "{cut:?}");
        assert!(str_width(cut) <= 40);
        assert!(cut.starts_with("v1.3.0 beta · github.com/"));
    }

    #[test]
    fn empty_model_and_version_leave_no_gap() {
        let mut store = settled();
        store.session.model = Some(model(""));
        store.session.meta.version = String::new();
        let mut view = ViewState::new();
        let identity = row(&draw(&store, &mut view, 120, Instant::now()), 2);
        assert!(identity.starts_with("~/code/app · report"), "{identity:?}");
    }

    #[test]
    fn narrow_width_shows_the_word_and_keeps_height() {
        let store = settled();
        let mut view = ViewState::new();
        let buf = draw(&store, &mut view, 20, Instant::now());
        assert_eq!(row(&buf, 0).trim_end(), "octocode");
        assert_eq!(row(&buf, 1).trim(), "");
        assert!(row(&buf, 2).starts_with("v1.3.0 beta"));
        assert!(row(&buf, 2).trim_end().ends_with('…'));
        let tiny = draw(&store, &mut view, 5, Instant::now());
        assert_eq!(row(&tiny, 0), "octoc");
        assert_eq!(row(&tiny, 2), "v1.3…");
        // One column short of the mark still gets the word; the mark's own width gets the art.
        assert_eq!(
            row(&draw(&store, &mut view, 35, Instant::now()), 0).trim_end(),
            "octocode"
        );
        assert_eq!(row(&draw(&store, &mut view, 36, Instant::now()), 0), ART[0]);
        assert_eq!(height(&store), [4, 4, 4]);
    }

    #[test]
    fn gradient_runs_left_to_right_bold_and_quantised() {
        let store = settled();
        let mut view = ViewState::new();
        let theme = Theme::default();
        let buf = draw_with(&store, &theme, &mut view, 80, Instant::now());
        let ramp = Ramp::of(&theme);
        // Column 0 is the ramp's start, column 35 its end.
        assert_eq!(buf[(0, 0)].fg, rgb(ramp.brand.color(0.0, 0.0)));
        assert_eq!(buf[(35, 0)].fg, rgb(ramp.brand.color(1.0, 0.0)));
        assert_ne!(buf[(0, 0)].fg, buf[(35, 0)].fg);
        for x in (0..36).filter(|x| buf[(*x, 0)].symbol() != " ") {
            assert!(buf[(x, 0)].modifier.contains(Modifier::BOLD), "column {x}");
        }
        // Columns 5 and 6 fall on step 5 of 32 and share one colour; column 7 is the next step.
        assert_eq!(buf[(5, 0)].fg, buf[(6, 0)].fg);
        assert_ne!(buf[(6, 0)].fg, buf[(7, 0)].fg);
        // A column has one colour on both rows.
        assert_eq!(buf[(1, 0)].fg, buf[(1, 1)].fg);
    }

    #[test]
    fn palette_and_no_colour_themes_still_draw_the_ramp() {
        let store = settled();
        let mut view = ViewState::new();
        let ansi = Theme::builtin("octocode-ansi", ColorMode::TrueColor).unwrap();
        let buf = draw_with(&store, &ansi, &mut view, 80, Instant::now());
        // `octocode-ansi` uses discrete palette indices (never `Color::Rgb`).
        for x in 0..36 {
            assert!(
                !matches!(buf[(x, 0)].fg, Color::Rgb(..)),
                "column {x} emitted Color::Rgb: {:?}",
                buf[(x, 0)].fg
            );
        }
        assert!(matches!(buf[(0, 0)].fg, Color::Indexed(0..=15)));
        assert_ne!(buf[(0, 0)].fg, buf[(35, 0)].fg);
        let ansi16 = Theme::builtin("octocode-ansi", ColorMode::Ansi16).unwrap();
        let buf = draw_with(&store, &ansi16, &mut view, 80, Instant::now());
        assert!(!matches!(
            buf[(0, 0)].fg,
            Color::Rgb(..) | Color::Indexed(16..)
        ));
        let plain = Theme::octocode_dark(ColorMode::NoColor);
        let buf = draw_with(&store, &plain, &mut view, 80, Instant::now());
        assert_eq!(buf[(0, 0)].fg, Color::Reset);
        assert!(buf[(0, 0)].modifier.contains(Modifier::BOLD));
    }

    #[test]
    fn reveal_types_columns_in_then_settles() {
        let store = store(Some(("startup", false)));
        let mut view = ViewState::new();
        let t0 = Instant::now();
        let buf = draw(&store, &mut view, 80, t0);
        // At t=0 nothing is revealed; identity row blank.
        assert_eq!(row(&buf, 0).trim(), "");
        assert_eq!(row(&buf, 2).trim(), "");
        assert!(view.banner.revealing());
        assert_eq!(frame(&store, &view, t0), Some(FRAME));

        let theme = Theme::default();
        let mid = draw(&store, &mut view, 80, t0 + Duration::from_millis(216));
        let shown = row(&mid, 0);
        let cursor = shown.chars().position(|c| c == CURSOR).unwrap();
        assert!(cursor > 5 && cursor < 36, "{shown:?}");
        // Typed columns left of the cursor, blank to its right.
        assert_eq!(
            shown.chars().take(cursor).collect::<String>(),
            ART[0].chars().take(cursor).collect::<String>()
        );
        assert_eq!(
            shown.chars().skip(cursor + 1).collect::<String>().trim(),
            ""
        );
        let ramp = Ramp::of(&theme);
        let x = u16::try_from(cursor).unwrap();
        assert_eq!(mid[(x, 0)].fg, rgb(ramp.brand.glow));
        assert!(mid[(x, 0)].modifier.contains(Modifier::BOLD));
        // The trail behind the frontier glows, mixed toward brandGlow in OKLCH (`mixColors`).
        let behind = (1..=2)
            .map(|back| x - back)
            .find(|column| mid[(*column, 0)].symbol() != " ")
            .unwrap();
        let glow = column_glow(usize::from(behind), cursor, None);
        assert!(glow >= 0.7);
        let t = (f32::from(behind) / 35.0 * STEPS).round() / STEPS;
        assert_eq!(mid[(behind, 0)].fg, rgb(ramp.brand.color(t, glow)));
        assert_eq!(row(&mid, 2).trim(), "");
        assert_eq!(
            frame(&store, &view, t0 + Duration::from_millis(590)),
            Some(Duration::from_millis(10))
        );

        // Shimmer phase: art whole, identity visible.
        let shimmer = draw(&store, &mut view, 80, t0 + Duration::from_millis(500));
        assert_eq!(row(&shimmer, 0).trim_end(), ART[0]);
        assert!(row(&shimmer, 2).starts_with("v1.3.0 beta"));

        let done = draw(&store, &mut view, 80, t0 + Duration::from_millis(700));
        assert!(!view.banner.revealing());
        assert_eq!(row(&done, 0).trim_end(), ART[0]);
        assert_eq!(frame(&store, &view, t0 + Duration::from_millis(700)), None);

        // Once per view: a later draw never restarts it.
        draw(&store, &mut view, 80, t0 + Duration::from_secs(5));
        assert!(!view.banner.revealing());
    }

    #[test]
    fn reveal_waits_for_the_host_and_never_flashes_the_settled_mark() {
        let mut store = Store::new();
        let mut view = ViewState::new();
        let t0 = Instant::now();
        let before = draw(&store, &mut view, 80, t0);
        for y in 0..4 {
            assert_eq!(row(&before, y).trim(), "", "row {y}");
        }
        assert_eq!(frame(&store, &view, t0), None);
        let fresh = self::store(Some(("startup", false)));
        store.session.meta = fresh.session.meta.clone();
        let first = draw(&store, &mut view, 80, t0 + Duration::from_millis(30));
        assert!(view.banner.revealing());
        assert_eq!(row(&first, 0).trim(), "");
    }

    #[test]
    fn meta_without_startup_settles_and_a_later_startup_never_reveals() {
        let mut store = store(None);
        let mut view = ViewState::new();
        let buf = draw(&store, &mut view, 80, Instant::now());
        assert_eq!(row(&buf, 0).trim_end(), ART[0]);
        store.session.meta.startup = Some(StartupInfo {
            reason: "startup".into(),
            ..StartupInfo::default()
        });
        let buf = draw(&store, &mut view, 80, Instant::now());
        assert!(!view.banner.revealing());
        assert_eq!(row(&buf, 0).trim_end(), ART[0]);
    }

    #[test]
    fn reveal_is_skipped_with_messages_resume_or_without_motion() {
        for startup in [
            ("startup", true),
            ("resume", false),
            ("new", false),
            ("fork", false),
        ] {
            let store = store(Some(startup));
            let mut view = ViewState::new();
            let buf = draw(&store, &mut view, 80, Instant::now());
            assert!(!view.banner.revealing(), "{startup:?}");
            assert_eq!(row(&buf, 0).trim_end(), ART[0]);
        }
        let mut reduced = store(Some(("startup", false)));
        reduced.session.meta.settings.reduced_motion = true;
        let mut screen_reader = store(Some(("startup", false)));
        screen_reader.session.meta.settings.screen_reader = true;
        for store in [reduced, screen_reader] {
            let mut view = ViewState::new();
            let buf = draw(&store, &mut view, 80, Instant::now());
            assert!(!view.banner.revealing());
            assert_eq!(row(&buf, 0).trim_end(), ART[0]);
            assert!(row(&buf, 2).starts_with("v1.3.0 beta"));
            assert_eq!(frame(&store, &view, Instant::now()), None);
        }
    }

    #[test]
    fn losing_motion_mid_reveal_settles_at_once() {
        let t0 = Instant::now();
        for lose in [
            (|store: &mut Store| store.session.meta.settings.reduced_motion = true)
                as fn(&mut Store),
            |store: &mut Store| store.session.meta.settings.screen_reader = true,
        ] {
            let mut store = store(Some(("startup", false)));
            let mut view = ViewState::new();
            draw(&store, &mut view, 80, t0);
            assert!(view.banner.revealing());
            lose(&mut store);
            let at = t0 + Duration::from_millis(100);
            let buf = draw(&store, &mut view, 80, at);
            assert!(!view.banner.revealing());
            assert_eq!(row(&buf, 0).trim_end(), ART[0]);
            assert!(row(&buf, 2).starts_with("v1.3.0 beta"));
            assert_eq!(frame(&store, &view, at), None);
        }
    }

    #[test]
    fn an_unfocused_terminal_skips_the_reveal() {
        let t0 = Instant::now();
        let mut store = store(Some(("startup", false)));
        store.app.focused = false;
        let mut view = ViewState::new();
        let done = draw(&store, &mut view, 80, t0);
        assert!(
            !view.banner.revealing(),
            "unfocused startup skips the reveal and settles at once"
        );
        assert_eq!(frame(&store, &view, t0), None);
        assert_eq!(row(&done, 0).trim_end(), ART[0]);
    }

    #[test]
    fn shimmer_glow_is_quantised_and_sweeps() {
        assert_eq!(column_glow(0, 36, None), 0.0);
        assert_eq!(column_glow(0, 36, Some(1.0)), 0.0);
        let peak = |shimmer| {
            (0..ART_WIDTH)
                .map(|column| (column_glow(column, 36, Some(shimmer)), column))
                .fold(
                    (0.0, 0),
                    |best, next| if next.0 > best.0 { next } else { best },
                )
        };
        let (early, early_at) = peak(0.3);
        let (late, late_at) = peak(0.7);
        assert!(early > 0.9 && late > 0.9);
        assert!(early_at < late_at, "the wave sweeps left to right");
        for column in 0..ART_WIDTH {
            let glow = column_glow(column, 36, Some(0.5));
            assert_eq!((glow * 10.0).round() / 10.0, glow);
        }
        // Typing trail: 1.0, 0.7, 0.3 behind the frontier, nothing further back or ahead.
        assert_eq!(column_glow(9, 10, None), 1.0);
        assert_eq!(column_glow(8, 10, None), 0.7);
        assert_eq!(column_glow(7, 10, None), 0.3);
        assert_eq!(column_glow(6, 10, None), 0.0);
        assert_eq!(column_glow(10, 10, None), 0.0);
        assert_eq!(column_glow(0, 0, None), 0.0);
    }

    #[test]
    fn identity_is_captured_once_per_session() {
        let mut store = settled();
        let mut view = ViewState::new();
        draw(&store, &mut view, 120, Instant::now());
        store.session.model = Some(model("first"));
        let first = row(&draw(&store, &mut view, 120, Instant::now()), 2);
        assert!(first.contains("first"));
        store.session.model = Some(model("second"));
        let after = row(&draw(&store, &mut view, 120, Instant::now()), 2);
        assert!(after.contains("first") && !after.contains("second"));
        // A new session (/new) reads the identity again.
        store.session.session_id = "next".into();
        let next = row(&draw(&store, &mut view, 120, Instant::now()), 2);
        assert!(next.contains("second") && !next.contains("first"));
    }

    #[test]
    fn link_covers_the_label_and_osc8_only_with_hyperlinks() {
        let mut store = settled();
        let mut view = ViewState::new();
        let plain = draw(&store, &mut view, 120, Instant::now());
        let (rect, url) = view
            .interact
            .links()
            .next()
            .map(|(rect, url)| (rect, url.to_string()))
            .unwrap();
        assert_eq!(url, ISSUES_URL);
        let identity = row(&plain, 2);
        let at = str_width(&identity[..identity.find("github.com").unwrap()]);
        assert_eq!(
            (rect.x, rect.y, rect.width),
            (u16::try_from(at).unwrap(), 2, 38)
        );
        assert!((0..120).all(|x| !plain[(x, 2)].symbol().contains('\x1b')));
        store.session.meta.terminal.hyperlinks = true;
        let mut view = ViewState::new();
        let buf = draw(&store, &mut view, 120, Instant::now());
        assert!(buf[(rect.x, 2)].symbol().contains("\x1b]8;"));
        assert!(buf[(rect.x + 37, 2)].symbol().contains("\x1b]8;"));
        assert!(!buf[(rect.x - 1, 2)].symbol().contains('\x1b'));
        // A cut link opens nothing: no region.
        let mut view = ViewState::new();
        draw(&store, &mut view, 40, Instant::now());
        assert_eq!(view.interact.links().count(), 0);
    }

    #[test]
    fn backlog_row_from_the_host_startup_counts() {
        let mut store = settled();
        // Items: 44 proposed, 3 ongoing, 100 done; epics: 1 open, 20 done.
        with_backlog(&mut store, counts([44, 0, 3, 100], [0, 1, 0, 20]));
        let mut view = ViewState::new();
        let buf = draw(&store, &mut view, 100, Instant::now());
        assert_eq!(
            row(&buf, 3).trim_end(),
            "Backlog  ▶ 3 ongoing · ⧗ 44 proposed · ◆ 1 epic · ✓ 120 done"
        );
        assert_eq!(height(&store), [5, 5, 5]);
        with_backlog(&mut store, counts([0, 6, 0, 0], [1, 0, 1, 0]));
        let buf = draw(&store, &mut view, 100, Instant::now());
        assert_eq!(row(&buf, 3).trim_end(), "Backlog  ☐ 6 to do · ◆ 2 epics");
    }

    #[test]
    fn backlog_row_is_left_out_when_nothing_shows() {
        let mut store = settled();
        with_backlog(
            &mut store,
            BacklogCounts {
                closed: 5,
                ..BacklogCounts::default()
            },
        );
        let mut view = ViewState::new();
        let buf = draw(&store, &mut view, 100, Instant::now());
        assert_eq!(row(&buf, 3).trim(), "");
        assert_eq!(height(&store), [4, 4, 4]);
    }

    #[test]
    fn backlog_row_is_cut_and_huge_counts_saturate() {
        let mut store = settled();
        with_backlog(
            &mut store,
            counts([1, 1, 1, u32::MAX], [u32::MAX, u32::MAX, 0, 1]),
        );
        let mut view = ViewState::new();
        let wide = draw(&store, &mut view, 120, Instant::now());
        let status = row(&wide, 3);
        assert!(
            status.contains(&format!("◆ {} epics", u32::MAX)),
            "{status:?}"
        );
        assert!(
            status.contains(&format!("✓ {} done", u32::MAX)),
            "{status:?}"
        );
        for width in [8u16, 30, 40] {
            let buf = draw(&store, &mut view, width, Instant::now());
            let cut = row(&buf, 3);
            let cut = cut.trim_end();
            assert!(str_width(cut) <= usize::from(width), "{cut:?}");
            if width == 8 {
                assert!(cut.ends_with('…'), "{cut:?}");
            } else {
                // Priority drop ladder drops lower-priority buckets instead of cutting mid-word, keeping `ongoing`.
                assert!(cut.contains("ongoing"), "{cut:?}");
            }
        }
    }

    #[test]
    fn backlog_row_stays_blank_until_the_typing_ends() {
        let mut store = store(Some(("startup", false)));
        with_backlog(&mut store, counts([0, 0, 2, 0], [0; 4]));
        let mut view = ViewState::new();
        let t0 = Instant::now();
        let typing = draw(&store, &mut view, 80, t0 + Duration::from_millis(1));
        assert!(view.banner.revealing());
        assert_eq!(row(&typing, 3).trim(), "");
        let shimmer = draw(&store, &mut view, 80, t0 + Duration::from_millis(500));
        assert_eq!(row(&shimmer, 3).trim_end(), "Backlog  ▶ 2 ongoing");
    }

    #[test]
    fn wide_characters_never_overflow_the_row() {
        let mut store = settled();
        store.session.meta.cwd = "/home/me/プロジェクト/😀".into();
        store.session.meta.version = "プレビュー".into();
        store.session.model = Some(model("模型-🚀"));
        let mut view = ViewState::new();
        for width in [1u16, 7, 15, 20, 35, 36, 45, 60, 70, 90, 120] {
            let buf = draw(&store, &mut view, width, Instant::now());
            for y in 0..4 {
                let shown = row(&buf, y);
                assert!(
                    str_width(&shown) <= usize::from(width),
                    "{width} {y}: {shown:?}"
                );
            }
            let identity = row(&buf, 2);
            // The cwd and model show whole or not at all; only the last form is cut.
            assert_eq!(
                identity.contains("プロジェクト"),
                identity.contains("~/プロジェクト/😀")
            );
            assert_eq!(identity.contains("模型"), identity.contains("模型-🚀"));
            if !identity.contains(ISSUES_LABEL) {
                assert!(identity.trim_end().ends_with('…'), "{width}: {identity:?}");
            }
        }
        let full = row(&draw(&store, &mut view, 120, Instant::now()), 2);
        assert!(
            full.starts_with("vプレビュー beta · 模型-🚀 · ~/プロジェクト/😀 · report issues:"),
            "{full:?}"
        );
    }

    #[test]
    fn settled_lines_are_cached_and_rebuilt_on_width_or_theme_change() {
        let store = settled();
        let mut view = ViewState::new();
        let built = |view: &ViewState| {
            view.banner
                .cache
                .as_ref()
                .map(|(_, built)| built.lines.as_ptr())
        };
        draw(&store, &mut view, 80, Instant::now());
        let first = built(&view);
        draw(&store, &mut view, 80, Instant::now());
        assert_eq!(built(&view), first);
        draw(&store, &mut view, 90, Instant::now());
        assert_ne!(built(&view), first);
        let dark = draw(&store, &mut view, 90, Instant::now());
        let light = Theme::builtin("octocode-light", ColorMode::TrueColor).unwrap();
        let after = draw_with(&store, &light, &mut view, 90, Instant::now());
        assert_ne!(dark[(0, 0)].fg, after[(0, 0)].fg);
        let start = Ramp::of(&light).brand.color(0.0, 0.0);
        assert_eq!(after[(0, 0)].fg, rgb(start));
    }

    #[test]
    fn small_areas_draw_what_fits() {
        let store = settled();
        let mut view = ViewState::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        for area in [Rect::new(0, 0, 0, 4), Rect::new(0, 0, 80, 0)] {
            let mut buf = Buffer::empty(Rect::new(0, 0, 80, 4));
            Banner.render(&ctx, area, &mut buf, &mut view);
            assert_eq!(row(&buf, 0).trim(), "");
        }
        let area = Rect::new(2, 1, 80, 2);
        let mut buf = Buffer::empty(Rect::new(0, 0, 90, 4));
        Banner.render(&ctx, area, &mut buf, &mut view);
        assert_eq!(row(&buf, 1).trim(), "", "the spacer row leads");
        assert_eq!(row(&buf, 2).trim(), ART[0]);
        assert_eq!(row(&buf, 3).trim(), "", "nothing draws past the area");
        assert_eq!(view.interact.links().count(), 0);
    }

    #[test]
    fn decodes_the_startup_backlog_from_host_meta() {
        let meta: HostMeta = serde_json::from_value(serde_json::json!({
            "version": "1.3.0",
            "cwd": "/w",
            "startup": { "reason": "startup", "hasMessages": false, "backlog": {
                "items": { "backlog": 44, "todo": 6, "ongoing": 3, "done": 100 },
                "epics": { "todo": 2, "done": 20 }, "closed": 7 } }
        }))
        .unwrap();
        let backlog = meta
            .startup
            .as_ref()
            .and_then(|startup| startup.backlog)
            .unwrap();
        assert_eq!(
            backlog,
            BacklogCounts {
                items: BacklogStates {
                    backlog: 44,
                    todo: 6,
                    ongoing: 3,
                    done: 100
                },
                epics: BacklogStates {
                    backlog: 0,
                    todo: 2,
                    ongoing: 0,
                    done: 20
                },
                closed: 7,
            }
        );
        let mut store = Store::new();
        store.session.meta = meta;
        let row = backlog_of(&store).unwrap();
        assert_eq!((row.epics, row.done), (2, 120));
    }
}
