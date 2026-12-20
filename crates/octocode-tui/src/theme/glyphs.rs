//! Glyphs and motion timings shared by every component: the mark sets (Unicode and ASCII), the spinner families, the
//! separator and the motion constants.
//!
//! The `const` marks below are the Unicode set. A locale without UTF-8 gets one ASCII
//! stand-in per mark (`GlyphSet::ascii`); components that must honour it read `set()`, and the functions `light`,
//! `state_glyph`, `spinner_frame`, `loader_indicator`, `tone_mark` and `title_mark` already do. Settings reach these
//! functions as arguments (`emoji` from `host.meta.settings.emojiMarks`, `still` from `!motion_allowed(ctx)`), never as
//! globals.

use std::sync::atomic::{AtomicU8, Ordering};
use std::time::Duration;

use crate::protocol::UiState;

/// The one animation step: every decoration (spinner, phase light, pulse, sparkle, snake, shimmer) advances on this
/// grid, so their redraw deadlines coincide.
pub const MOTION_STEP: Duration = Duration::from_millis(120);
/// Joins parts within a zone or a row: ` · `.
pub const SEPARATOR: &str = " · ";
/// `GLYPH.gutter`: result block gutter.
pub const GUTTER: &str = "⎿";
/// `GLYPH.reason`.
pub const REASON: &str = "↳";
/// `GLYPH.collapsed`.
pub const COLLAPSED: &str = "▸";
/// `GLYPH.expanded`.
pub const EXPANDED: &str = "▾";
/// `GLYPH.cursor`: list cursor.
pub const CURSOR: &str = "›";
/// `GLYPH.userBar`: user message bar.
pub const USER_BAR: &str = "▎";
/// `GLYPH.warning`.
pub const WARNING: &str = "▲";
/// `GLYPH.turn`.
pub const TURN: &str = "✻";
/// `GLYPH.message`.
pub const MESSAGE: &str = "✉";
/// The ellipsis.
pub const ELLIPSIS: &str = "…";

/// `SPINNER.braille`: 10 frames.
pub const SPINNER: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
/// The phase circle of a running light (plan steps and task lists).
pub const PHASE: [&str; 4] = ["◐", "◓", "◑", "◒"];
/// Step of the phase circle: the shared motion step.
pub const PHASE_FRAME: Duration = MOTION_STEP;
/// The pulse of waiting for a first token and of thinking.
pub const PULSE: [&str; 6] = ["·", "∙", "•", "●", "•", "∙"];
/// Step of the pulse.
pub const PULSE_FRAME: Duration = MOTION_STEP;
/// The sparkle of a streaming assistant header.
pub const SPARKLE: [&str; 4] = ["·", "✦", "✧", "✦"];
/// Step of the sparkle.
pub const SPARKLE_FRAME: Duration = MOTION_STEP;
/// The braille snake of indexing, LSP and background search.
pub const SNAKE: [&str; 10] = ["⠋", "⠙", "⠚", "⠞", "⠖", "⠦", "⠴", "⠲", "⠳", "⠓"];
/// Step of the snake.
pub const SNAKE_FRAME: Duration = MOTION_STEP;
/// The brand orbit of the working header and running subagent rows: eight-dot braille, 120 ms per frame.
pub const ORBIT: [&str; 8] = ["⣾", "⣽", "⣻", "⢿", "⡿", "⣟", "⣯", "⣷"];
/// `SPINNER.braille` in an ASCII locale.
pub const SPINNER_ASCII: [&str; 4] = ["|", "/", "-", "\\"];

/// Step of the braille spinner. Every decoration steps on this 120 ms grid so their redraws coincide.
pub const SPINNER_INTERVAL: Duration = MOTION_STEP;
/// `MOTION.spinnerDelayMs`: the spinner stays hidden this long after work starts.
pub const SPINNER_DELAY: Duration = Duration::from_millis(200);
/// `MOTION.flashMs`: how long a just-finished mark glows before it settles.
pub const FLASH: Duration = Duration::from_millis(450);
/// `MOTION.glowFrameMs`: frame interval of the done flash (`2 * MOTION_STEP`, aligned to the 120 ms grid).
pub const GLOW_FRAME: Duration = Duration::from_millis(240);
/// `MOTION.unfocusedDecorMs`: step of decoration while the terminal is unfocused.
pub const UNFOCUSED_DECOR: Duration = Duration::from_millis(500);
/// Step of decoration while the session only waits on background work (agents, jobs, a resume) and no reply streams:
/// about 1.7 frames a second instead of the motion step's 8.3.
pub const WAITING_STEP: Duration = Duration::from_millis(600);
/// `MOTION.bannerRevealMs`: total duration of the one-time startup banner reveal.
pub const BANNER_REVEAL: Duration = Duration::from_millis(600);
/// `MOTION.bannerFrameMs`: frame cadence of the startup banner reveal.
pub const BANNER_FRAME: Duration = Duration::from_millis(64);

/// 1 at `since`, easing to 0 after `duration` (ease-out quadratic): how much a just-finished mark still glows.
/// Times are milliseconds on one clock.
pub fn settle(now_ms: f64, since_ms: f64, duration: Duration) -> f32 {
    let t = ((now_ms - since_ms) / duration.as_secs_f64() / 1000.0).clamp(0.0, 1.0);
    ((1.0 - t) * (1.0 - t)) as f32
}

/// Whether the terminal cannot show the design marks: `OCTOCODE_ASCII` is truthy (`1`/`true`/`yes`), `TERM=dumb`, or
/// the locale (`LC_ALL`, `LC_CTYPE`, `LANG`) names no UTF-8 charset. With none of those set the glyphs stay: containers
/// and SSH sessions often set no locale while their terminal draws UTF-8.
pub fn is_ascii_locale(env: impl Fn(&str) -> Option<String>) -> bool {
    if env("OCTOCODE_ASCII").is_some_and(|value| {
        matches!(
            value.trim().to_ascii_lowercase().as_str(),
            "1" | "true" | "yes"
        )
    }) {
        return true;
    }
    if env("TERM").is_some_and(|term| term.trim().eq_ignore_ascii_case("dumb")) {
        return true;
    }
    let locale = ["LC_ALL", "LC_CTYPE", "LANG"]
        .iter()
        .find_map(|name| env(name).filter(|value| !value.is_empty()));
    match locale {
        None => false,
        Some(locale) => {
            let lower = locale.to_lowercase();
            !(lower.contains("utf8") || lower.contains("utf-8"))
        }
    }
}

/// Every mark of `GLYPH` and `LIGHT_GLYPH`, `SPINNER`, `TONE` and the title glyph, as one set.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct GlyphSet {
    pub message: &'static str,
    pub warning: &'static str,
    pub turn: &'static str,
    pub collapsed: &'static str,
    pub expanded: &'static str,
    pub cursor: &'static str,
    pub gutter: &'static str,
    pub reason: &'static str,
    pub user_bar: &'static str,
    /// `GLYPH.none`: the mark of a feature that is off.
    pub none: &'static str,
    /// The state table, in the order pending, running, waiting, done, failed, stopped: the one owner of state marks.
    /// `lights` are the timeline marks of rows and footers; `outcomes` the assertion marks of finished results.
    pub lights: [&'static str; 6],
    pub outcomes: [&'static str; 6],
    /// The phase circle a running light steps through (`◐◓◑◒`; the ASCII spinner in an ASCII locale).
    pub phase: &'static [&'static str],
    pub spinner: &'static [&'static str],
    /// Thinking (reasoning) mark: `∴`.
    pub thinking: &'static str,
    /// Tool, MCP or shell call mark: `▸`.
    pub tool: &'static str,
    /// Subagent mark: `◈`.
    pub subagent: &'static str,
    /// The git branch mark in the footer: `⎇`.
    pub branch: &'static str,
    /// Waiting for the first token and thinking: a pulse (`· ∙ • ● • ∙`).
    pub pulse: &'static [&'static str],
    /// The streaming assistant header: a sparkle (`· ✦ ✧ ✦`).
    pub sparkle: &'static [&'static str],
    /// Indexing, LSP and background search: a braille snake.
    pub snake: &'static [&'static str],
    /// The working header with a live checklist and running subagent rows: the braille orbit (`⣾⣽⣻⢿⡿⣟⣯⣷`).
    pub orbit: &'static [&'static str],
    /// The search field's mark (`⌕`).
    pub search: &'static str,
    /// The text caret drawn at the end of a typed query (`▏`).
    pub caret: &'static str,
    /// Joins the ends of a range: `1–5/20`.
    pub range_dash: &'static str,
    /// The dash that sets a description off (`—`; `-` in ASCII).
    pub em_dash: &'static str,
    /// The minus of a removed count: `−12` (`-12` in ASCII).
    pub minus: &'static str,
    /// The footer's cost total mark (`Σ` / `Sum`).
    pub sigma: &'static str,
    /// An estimate's prefix (`≈` / `~`).
    pub approx: &'static str,
    /// Joins parts within a zone or a row (` · ` / ` | `).
    pub sep: &'static str,
    /// Ellipsis (`…` / `...`).
    pub ellipsis: &'static str,
    /// Horizontal rule (`─` / `-`).
    pub rule: &'static str,
    /// Vertical bar: box sides, scrollbar track and quote continuation (`│` / `|`).
    pub border_v: &'static str,
    /// Box corners (rounded in Unicode, `+` in ASCII).
    pub corner_tl: &'static str,
    pub corner_tr: &'static str,
    pub corner_bl: &'static str,
    pub corner_br: &'static str,
    /// Square table grid: corners, tees and crossing (`┌┬┐├┼┤└┴┘`; `+` in ASCII).
    pub grid_tl: &'static str,
    pub grid_tt: &'static str,
    pub grid_tr: &'static str,
    pub grid_ml: &'static str,
    pub grid_mm: &'static str,
    pub grid_mr: &'static str,
    pub grid_bl: &'static str,
    pub grid_bt: &'static str,
    pub grid_br: &'static str,
    /// Tree fold marks: a folded branch and a foldable open one (`⊞` / `⊟`; `+` / `-`).
    pub fold_closed: &'static str,
    pub fold_open: &'static str,
    /// Tree branch guides (`│  `, `├─ `, `└─ `).
    pub tree_pipe: &'static str,
    pub tree_tee: &'static str,
    pub tree_elbow: &'static str,
    /// Progress/gauge fill and track segments (`▰`, `▱`).
    pub bar_full: &'static str,
    pub bar_empty: &'static str,
    /// Scrollbar hovered/dragged thumb (`█`); the track is `border_v`; the resting thumb (`┃` / `#`) repeats `bar_heavy` in Unicode only.
    pub scroll_thumb: &'static str,
    pub scroll_thumb_active: &'static str,
    /// List bullet (`•` / `*`).
    pub bullet: &'static str,
    /// Highlight/recommended star (`★` / `*`).
    pub star: &'static str,
    /// Active/epic diamond (`◆` / `*`).
    pub diamond: &'static str,
    /// Task/backlog checkboxes (`✔`, `☐`).
    pub checkbox_done: &'static str,
    pub checkbox_todo: &'static str,
    /// Backlog ongoing play and proposed hourglass (`▶`, `⧗`).
    pub play: &'static str,
    pub hourglass: &'static str,
    /// Directional arrows (`↑`, `↓`, `←`, `→`).
    pub arrow_up: &'static str,
    pub arrow_down: &'static str,
    pub arrow_left: &'static str,
    pub arrow_right: &'static str,
    /// Markdown alert badges (`ℹ`, `✦`, `‼`, `⚠`, `⊘`).
    pub alert_note: &'static str,
    pub alert_tip: &'static str,
    pub alert_important: &'static str,
    /// Heavy vertical alert bar (`┃` / `|`).
    pub bar_heavy: &'static str,
    /// Repeat count multiplier (`×` / `x`).
    pub times: &'static str,
    /// The mark of a session picked for deletion (not a state).
    pub mark_delete: &'static str,
    /// The mark of the current/selected row in a list (not a state): an alias of `diamond`.
    pub mark_selected: &'static str,
    /// The Caution alert (not a state).
    pub alert_caution: &'static str,
    /// Folded line-break mark (`⏎` / `\n`).
    pub return_mark: &'static str,
    /// Free-text edit badge (`✎` / `[edit]`).
    pub edit: &'static str,
}

impl GlyphSet {
    /// The Unicode set.
    pub const fn unicode() -> Self {
        Self {
            message: MESSAGE,
            warning: WARNING,
            turn: TURN,
            collapsed: COLLAPSED,
            expanded: EXPANDED,
            cursor: CURSOR,
            gutter: GUTTER,
            reason: REASON,
            user_bar: USER_BAR,
            none: "∅",
            lights: super::state::lights(false),
            outcomes: super::state::outcomes(false),
            phase: &PHASE,
            spinner: &SPINNER,
            thinking: "∴",
            tool: "▸",
            subagent: "◈",
            branch: "⎇",
            pulse: &PULSE,
            sparkle: &SPARKLE,
            snake: &SNAKE,
            orbit: &ORBIT,
            search: "⌕",
            caret: "▏",
            range_dash: "–",
            em_dash: "—",
            minus: "−",
            sigma: "Σ",
            approx: "≈",
            sep: SEPARATOR,
            ellipsis: ELLIPSIS,
            rule: "─",
            border_v: "│",
            corner_tl: "╭",
            corner_tr: "╮",
            corner_bl: "╰",
            corner_br: "╯",
            grid_tl: "┌",
            grid_tt: "┬",
            grid_tr: "┐",
            grid_ml: "├",
            grid_mm: "┼",
            grid_mr: "┤",
            grid_bl: "└",
            grid_bt: "┴",
            grid_br: "┘",
            fold_closed: "⊞",
            fold_open: "⊟",
            tree_pipe: "│  ",
            tree_tee: "├─ ",
            tree_elbow: "└─ ",
            bar_full: "▰",
            bar_empty: "▱",
            scroll_thumb: "┃",
            scroll_thumb_active: "█",
            bullet: "•",
            star: "★",
            diamond: "◆",
            checkbox_done: "✔",
            checkbox_todo: "☐",
            play: "▶",
            hourglass: "⧗",
            arrow_up: "↑",
            arrow_down: "↓",
            arrow_left: "←",
            arrow_right: "→",
            alert_note: "ℹ",
            alert_tip: "✦",
            alert_important: "‼",
            bar_heavy: "┃",
            times: "×",
            mark_delete: "✗",
            mark_selected: "◆",
            alert_caution: "✗",
            return_mark: "⏎",
            edit: "✎",
        }
    }

    /// One ASCII stand-in per mark, so every state keeps its own.
    /// Whether this is the 7-bit ASCII set (`OCTOCODE_ASCII=1`, `TERM=dumb`).
    pub fn is_ascii(&self) -> bool {
        *self == Self::ascii()
    }

    pub const fn ascii() -> Self {
        Self {
            message: "=",
            warning: "!",
            turn: "~",
            collapsed: ">",
            expanded: "v",
            cursor: ">",
            gutter: "|",
            reason: "L",
            user_bar: "|",
            none: "-",
            lights: super::state::lights(true),
            outcomes: super::state::outcomes(true),
            phase: &SPINNER_ASCII,
            spinner: &SPINNER_ASCII,
            thinking: ":",
            tool: ">",
            subagent: "&",
            branch: "@",
            pulse: &SPINNER_ASCII,
            sparkle: &SPINNER_ASCII,
            snake: &SPINNER_ASCII,
            orbit: &SPINNER_ASCII,
            search: "?",
            caret: "|",
            range_dash: "-",
            em_dash: "-",
            minus: "-",
            sigma: "Sum",
            approx: "~",
            sep: " | ",
            ellipsis: "...",
            rule: "-",
            border_v: "|",
            corner_tl: "+",
            corner_tr: "+",
            corner_bl: "+",
            corner_br: "+",
            grid_tl: "+",
            grid_tt: "+",
            grid_tr: "+",
            grid_ml: "+",
            grid_mm: "+",
            grid_mr: "+",
            grid_bl: "+",
            grid_bt: "+",
            grid_br: "+",
            fold_closed: "+",
            fold_open: "-",
            tree_pipe: "|  ",
            tree_tee: "|- ",
            tree_elbow: "`- ",
            bar_full: "#",
            bar_empty: "-",
            scroll_thumb: "#",
            scroll_thumb_active: "#",
            bullet: "*",
            star: "*",
            diamond: "*",
            checkbox_done: "[x]",
            checkbox_todo: "[ ]",
            play: ">",
            hourglass: "~",
            arrow_up: "^",
            arrow_down: "v",
            arrow_left: "<",
            arrow_right: ">",
            alert_note: "i",
            alert_tip: "*",
            alert_important: "!",
            bar_heavy: "|",
            times: "x",
            mark_delete: "x",
            mark_selected: "*",
            alert_caution: "x",
            return_mark: "\\n",
            edit: "[edit]",
        }
    }

    /// The set for a locale.
    #[cfg(test)]
    pub fn for_locale(env: impl Fn(&str) -> Option<String>) -> Self {
        if is_ascii_locale(env) {
            Self::ascii()
        } else {
            Self::unicode()
        }
    }

    /// The outcome glyph of a state (`GLYPH[state]`): `✓ ✗ ⊘`; waiting is `◇`.
    pub fn state(&self, state: &UiState) -> &'static str {
        self.outcomes[super::state::slot(state)]
    }

    /// The branch stem of a tree connector, without its dash (`├` / `└`; `|` / `` ` `` in ASCII).
    pub fn tree_stem(&self, last: bool) -> &'static str {
        let guide = if last { self.tree_elbow } else { self.tree_tee };
        guide
            .get(..guide.chars().next().map_or(0, char::len_utf8))
            .unwrap_or("")
    }

    /// The state light of a state (`LIGHT_GLYPH[state]`).
    pub fn light(&self, state: &UiState) -> &'static str {
        self.lights[super::state::slot(state)]
    }
}

const UNSET: u8 = 0;
const UNICODE: u8 = 1;
const ASCII: u8 = 2;
static CHARSET: AtomicU8 = AtomicU8::new(UNSET);

#[cfg(test)]
thread_local! {
    /// The set a test forces on its own thread (`with_ascii`); other threads keep the Unicode set.
    static FORCED: std::cell::Cell<u8> = const { std::cell::Cell::new(UNSET) };
}

/// Runs `body` with the ASCII set active on this thread, so surface tests render real ASCII cells.
#[cfg(test)]
pub fn with_ascii<R>(body: impl FnOnce() -> R) -> R {
    struct Restore(u8);
    impl Drop for Restore {
        fn drop(&mut self) {
            FORCED.with(|forced| forced.set(self.0));
        }
    }
    let _restore = Restore(FORCED.with(|forced| forced.replace(ASCII)));
    body()
}

/// The active mark set. It is decided once per process from the terminal's locale
/// (`LC_ALL`, `LC_CTYPE`, `LANG`), which the client inherits from the host. Under `cfg(test)` it is always the Unicode set; a test that needs the ASCII
/// marks wraps its render in `with_ascii`.
pub fn set() -> &'static GlyphSet {
    static UNICODE_SET: GlyphSet = GlyphSet::unicode();
    static ASCII_SET: GlyphSet = GlyphSet::ascii();
    #[cfg(test)]
    if FORCED.with(std::cell::Cell::get) == ASCII {
        return &ASCII_SET;
    }
    let mut charset = CHARSET.load(Ordering::Relaxed);
    if charset == UNSET {
        charset = if !cfg!(test) && is_ascii_locale(|name| std::env::var(name).ok()) {
            ASCII
        } else {
            UNICODE
        };
        CHARSET.store(charset, Ordering::Relaxed);
    }
    if charset == ASCII {
        &ASCII_SET
    } else {
        &UNICODE_SET
    }
}

/// The mark beside a failed state: `◆` (ASCII `!`), or `🦈` with `emoji` (`host.meta.settings.emojiMarks`, off by
/// default; emoji width varies by terminal). Always `"!"` in ASCII.
pub fn problem_mark(emoji: bool) -> &'static str {
    let glyphs = set();
    if glyphs.is_ascii() {
        "!"
    } else if emoji {
        "🦈"
    } else {
        glyphs.diamond
    }
}

/// The cadence of a decoration that steps every `every`: no faster than `UNFOCUSED_DECOR` without terminal focus.
/// Motion slows when the terminal is unfocused and only reduced motion (or a screen reader) stops it.
pub fn decor_every(focused: bool, every: Duration) -> Duration {
    if focused {
        every
    } else {
        every.max(UNFOCUSED_DECOR)
    }
}

/// `decor_every`, slowed further to `WAITING_STEP` while the session only waits on background work
/// (`SessionSlice::background_only`); a streaming reply or a foreground run keeps the motion step.
pub fn session_decor_every(focused: bool, background_only: bool, every: Duration) -> Duration {
    let every = decor_every(focused, every);
    if background_only {
        every.max(WAITING_STEP)
    } else {
        every
    }
}

/// Milliseconds as an exact `Duration`.
pub fn millis(ms: f64) -> Duration {
    Duration::from_nanos((ms * 1_000_000.0).round() as u64)
}

/// Time from `wall_ms` to the next step of an `every` cadence on the wall clock.
pub fn next_step(wall_ms: f64, every: Duration) -> Duration {
    let every = (every.as_secs_f64() * 1000.0).max(1.0);
    millis((every - wall_ms.rem_euclid(every)).max(1.0))
}

/// Snaps `delay` (from `wall_ms`) up to the next `grid` tick so 1 Hz clocks share wakeups with active spinners.
pub fn snap_to_grid(wall_ms: f64, delay: Duration, grid: Duration) -> Duration {
    let step = (grid.as_secs_f64() * 1000.0).max(1.0);
    let target = wall_ms + delay.as_secs_f64() * 1000.0;
    let rem = target.rem_euclid(step);
    let snapped = if rem <= 1e-6 {
        target
    } else {
        target + (step - rem)
    };
    millis((snapped - wall_ms).max(1.0))
}

/// The frame of a looping animation at `now_ms` on the shared clock (`spinnerFrame`): it steps once per `every`, so
/// every spinner on screen shows the same frame and none keeps a counter. `None` for no frames.
pub fn frame_at<T>(frames: &[T], now_ms: f64, every: Duration) -> Option<&T> {
    if frames.is_empty() {
        return None;
    }
    let every = (every.as_millis() as f64).max(1.0);
    let step = (now_ms / every).floor();
    let index = if step.is_finite() {
        step.rem_euclid(frames.len() as f64) as usize
    } else {
        0
    };
    frames.get(index.min(frames.len() - 1))
}

/// The braille (ASCII `|/-\`) spinner frame at `now_ms` on the shared clock, one step per 200 ms.
#[cfg(test)]
pub fn spinner_frame(now_ms: f64) -> &'static str {
    frame_at(set().spinner, now_ms, SPINNER_INTERVAL)
        .copied()
        .unwrap_or("")
}

/// A spinner family: which motion a phase of work uses (spec: braille for tools, phase circle for plan steps, pulse
/// while waiting for the first token or thinking, sparkle on the streaming header, snake for indexing and search).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Family {
    Braille,
    Phase,
    Pulse,
    Sparkle,
    Snake,
    Orbit,
}

impl Family {
    /// The frames of this family in `set`.
    pub fn frames(self, set: &GlyphSet) -> &'static [&'static str] {
        match self {
            Self::Braille => set.spinner,
            Self::Phase => set.phase,
            Self::Pulse => set.pulse,
            Self::Sparkle => set.sparkle,
            Self::Snake => set.snake,
            Self::Orbit => set.orbit,
        }
    }

    /// The step of this family, at most 16 Hz.
    pub const fn interval(self) -> Duration {
        match self {
            Self::Braille => SPINNER_INTERVAL,
            Self::Phase => PHASE_FRAME,
            Self::Pulse => PULSE_FRAME,
            Self::Sparkle => SPARKLE_FRAME,
            Self::Snake => SNAKE_FRAME,
            Self::Orbit => SPINNER_INTERVAL,
        }
    }

    /// The frame at `now_ms` on the shared clock; `still` (reduced motion) holds the first frame.
    #[allow(dead_code)]
    pub fn frame(self, now_ms: f64, still: bool) -> &'static str {
        self.frame_every(now_ms, still, self.interval())
    }

    /// The frame at `now_ms` stepping at `every` (pass `decor_every(focused, self.interval())` so unfocused 500 ms
    /// ticks advance sequentially without `500 / 120` aliasing).
    pub fn frame_every(self, now_ms: f64, still: bool, every: Duration) -> &'static str {
        let frames = self.frames(set());
        if still {
            return frames.first().copied().unwrap_or("");
        }
        frame_at(frames, now_ms, every).copied().unwrap_or("")
    }

    /// Time to the next frame, `None` while still.
    pub fn frame_in(self, now_ms: f64, still: bool) -> Option<Duration> {
        Self::frame_in_every(now_ms, still, self.interval())
    }

    /// Time to the next frame at `every`, `None` while still.
    pub fn frame_in_every(now_ms: f64, still: bool, every: Duration) -> Option<Duration> {
        (!still).then(|| next_step(now_ms, every))
    }
}

/// What a loader draws in its indicator cell (`Loader.getRenderedIndicator`).
///
/// - `custom`: frames a feature set (`setWorkingIndicator`), `None` for the default spinner; an empty list hides it.
/// - `interval`: the frame interval (`intervalMs`, the default 200 ms when the feature gives none or 0).
/// - `age`: time since the loader started; a moving indicator stays hidden for `delay` (`MOTION.spinnerDelayMs`
///   for the working row, zero for a plain loader).
/// - `still`: reduced motion (`!motion_allowed(ctx)` in Rust; an unfocused terminal only slows, see `decor_every`): the default spinner
///   shows the running mark `◐` (ASCII `*`), custom frames their first.
/// - `screen_reader`: a screen reader hears the message, not a glyph.
pub fn loader_indicator(
    custom: Option<&[String]>,
    now_ms: f64,
    interval: Duration,
    age: Duration,
    delay: Duration,
    still: bool,
    screen_reader: bool,
) -> &str {
    let glyphs = set();
    let count = custom.map_or(glyphs.spinner.len(), <[String]>::len);
    let animated = count > 1 && !still && !screen_reader;
    if (animated && age < delay) || screen_reader {
        return "";
    }
    let interval = if interval.is_zero() {
        SPINNER_INTERVAL
    } else {
        interval
    };
    match custom {
        None if still => glyphs.light(&UiState::Running),
        None => frame_at(glyphs.spinner, now_ms, interval)
            .copied()
            .unwrap_or(""),
        Some(frames) => {
            let frame = if still {
                frames.first()
            } else {
                frame_at(frames, now_ms, interval)
            };
            frame.map_or("", String::as_str)
        }
    }
}

/// `LIGHT_GLYPH`: the state light of a row.
pub fn light(state: &UiState) -> &'static str {
    set().light(state)
}

/// `GLYPH[state]`: the outcome mark of a state (`✓ ✗ ⊘`; waiting is `◇`).
pub fn state_glyph(state: &UiState) -> &'static str {
    set().state(state)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A spinner steps every 80–120 ms: fast enough to read as alive, slow enough to stay calm.
    #[test]
    fn every_spinner_family_steps_between_80_and_120_ms() {
        for family in [
            Family::Braille,
            Family::Phase,
            Family::Pulse,
            Family::Sparkle,
            Family::Snake,
            Family::Orbit,
        ] {
            let step = family.interval();
            assert!(
                (Duration::from_millis(80)..=Duration::from_millis(120)).contains(&step),
                "{family:?} steps every {step:?}"
            );
        }
    }

    fn env<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |name| {
            pairs
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| (*value).to_string())
        }
    }

    #[test]
    fn cycles_spinner_frames_every_120ms() {
        assert_eq!(spinner_frame(0.0), "⠋");
        assert_eq!(spinner_frame(119.0), "⠋");
        assert_eq!(spinner_frame(120.0), "⠙");
        assert_eq!(spinner_frame(1_200.0), "⠋");
        // The shared wall clock: two spinners at one instant show one frame, whenever they started.
        let now = 1_733_000_000_123.0;
        assert_eq!(spinner_frame(now), spinner_frame(now));
        assert_eq!(
            spinner_frame(now),
            SPINNER[((now / 120.0).floor() as u64 % 10) as usize]
        );
        // A clock before the epoch, NaN and infinity never panic.
        assert_eq!(spinner_frame(-120.0), "⠏");
        assert_eq!(spinner_frame(f64::NAN), "⠋");
        assert_eq!(spinner_frame(f64::INFINITY), "⠋");
        let none: [&str; 0] = [];
        assert_eq!(frame_at(&none, 0.0, SPINNER_INTERVAL), None);
        // A zero interval counts as 1 ms.
        assert_eq!(frame_at(&["a", "b"], 3.0, Duration::ZERO), Some(&"b"));
    }

    #[test]
    fn the_loader_follows_the_typescript_indicator_rules() {
        let custom: Vec<String> = ["◐", "◓", "◑", "◒"]
            .iter()
            .map(|s| (*s).to_string())
            .collect();
        let empty: Vec<String> = Vec::new();
        let single = vec!["•".to_string()];
        let ms = Duration::from_millis;
        let show = |frames: Option<&[String]>, now: f64, age: u64, still: bool, reader: bool| {
            loader_indicator(frames, now, ms(0), ms(age), SPINNER_DELAY, still, reader).to_string()
        };
        // The default spinner on the shared clock, hidden for the first 200 ms.
        assert_eq!(show(None, 400.0, 50, false, false), "");
        assert_eq!(show(None, 240.0, 200, false, false), "⠹");
        // Reduced motion: the running mark, never hidden.
        assert_eq!(show(None, 400.0, 50, true, false), "◐");
        // Custom frames: their own cycle on the same clock, their first frame when still.
        assert_eq!(show(Some(&custom), 420.0, 500, false, false), "◒");
        assert_eq!(show(Some(&custom), 420.0, 500, true, false), "◐");
        assert_eq!(show(Some(&custom), 420.0, 10, false, false), "");
        assert_eq!(
            loader_indicator(
                Some(&custom),
                600.0,
                ms(100),
                ms(500),
                SPINNER_DELAY,
                false,
                false
            ),
            "◑"
        );
        // An empty list hides the indicator; a single frame never moves and is never delayed.
        assert_eq!(show(Some(&empty), 420.0, 500, false, false), "");
        assert_eq!(show(Some(&single), 420.0, 0, false, false), "•");
        // A screen reader hears the message, not a glyph.
        assert_eq!(show(None, 420.0, 500, false, true), "");
        assert_eq!(show(Some(&single), 420.0, 500, true, true), "");
    }

    #[test]
    fn spinner_families_step_single_cells_within_16_hz() {
        let set = GlyphSet::unicode();
        for family in [
            Family::Braille,
            Family::Phase,
            Family::Pulse,
            Family::Sparkle,
            Family::Snake,
            Family::Orbit,
        ] {
            assert!(family.interval() >= Duration::from_millis(62), "{family:?}");
            for mark in family.frames(&set) {
                assert_eq!(crate::text::str_width(mark), 1, "{family:?} {mark}");
            }
            assert_eq!(family.frame(1e9, true), family.frames(&set)[0]);
            assert!(family.frame_in(1e9, true).is_none());
            assert!(family.frame_in(1e9, false).is_some());
        }
        assert_eq!(Family::Pulse.frame(0.0, false), "·");
        assert_eq!(Family::Pulse.frame(420.0, false), "●");
        assert_eq!(Family::Sparkle.frame(160.0, false), "✦");
        assert_eq!(Family::Snake.frame(240.0, false), "⠚");
        assert_eq!(Family::Orbit.frame(0.0, false), "⣾");
        assert_eq!(Family::Orbit.interval(), MOTION_STEP);
        let ascii = GlyphSet::ascii();
        for family in [Family::Pulse, Family::Sparkle, Family::Snake, Family::Orbit] {
            assert!(family.frames(&ascii).iter().all(|mark| mark.is_ascii()));
        }
    }

    #[test]
    fn every_ascii_mark_is_ascii() {
        let g = GlyphSet::ascii();
        let marks = [
            g.message,
            g.warning,
            g.turn,
            g.collapsed,
            g.expanded,
            g.cursor,
            g.gutter,
            g.reason,
            g.user_bar,
            g.none,
            g.thinking,
            g.tool,
            g.subagent,
            g.branch,
            g.search,
            g.caret,
            g.range_dash,
            g.em_dash,
            g.minus,
            g.sigma,
            g.approx,
            g.sep,
            g.ellipsis,
            g.rule,
            g.border_v,
            g.corner_tl,
            g.corner_tr,
            g.corner_bl,
            g.corner_br,
            g.grid_tl,
            g.grid_tt,
            g.grid_tr,
            g.grid_ml,
            g.grid_mm,
            g.grid_mr,
            g.grid_bl,
            g.grid_bt,
            g.grid_br,
            g.fold_closed,
            g.fold_open,
            g.tree_pipe,
            g.tree_tee,
            g.tree_elbow,
            g.bar_full,
            g.bar_empty,
            g.scroll_thumb,
            g.scroll_thumb_active,
            g.bullet,
            g.star,
            g.diamond,
            g.checkbox_done,
            g.checkbox_todo,
            g.play,
            g.hourglass,
            g.arrow_up,
            g.arrow_down,
            g.arrow_left,
            g.arrow_right,
            g.alert_note,
            g.alert_tip,
            g.alert_important,
            g.bar_heavy,
            g.times,
            g.return_mark,
            g.edit,
        ];
        for mark in marks.into_iter().chain(g.lights).chain(g.outcomes) {
            assert!(mark.is_ascii(), "{mark:?} is not ASCII");
        }
        for frames in [g.phase, g.spinner, g.pulse, g.sparkle, g.snake] {
            assert!(frames.iter().all(|mark| mark.is_ascii()));
        }
        assert_eq!(g.tree_stem(true), "`");
        assert_eq!(GlyphSet::unicode().tree_stem(false), "├");
    }

    #[test]
    fn the_unicode_set_repeats_no_mark_except_declared_aliases() {
        let g = GlyphSet::unicode();
        let marks = [
            ("message", g.message),
            ("warning", g.warning),
            ("turn", g.turn),
            ("collapsed", g.collapsed),
            ("expanded", g.expanded),
            ("cursor", g.cursor),
            ("gutter", g.gutter),
            ("reason", g.reason),
            ("user_bar", g.user_bar),
            ("none", g.none),
            ("thinking", g.thinking),
            ("subagent", g.subagent),
            ("search", g.search),
            ("caret", g.caret),
            ("range_dash", g.range_dash),
            ("ellipsis", g.ellipsis),
            ("rule", g.rule),
            ("border_v", g.border_v),
            ("tree_pipe", g.tree_pipe),
            ("tree_tee", g.tree_tee),
            ("tree_elbow", g.tree_elbow),
            ("bar_full", g.bar_full),
            ("bar_empty", g.bar_empty),
            ("scroll_thumb_active", g.scroll_thumb_active),
            ("bullet", g.bullet),
            ("star", g.star),
            ("diamond", g.diamond),
            ("checkbox_done", g.checkbox_done),
            ("checkbox_todo", g.checkbox_todo),
            ("play", g.play),
            ("hourglass", g.hourglass),
            ("arrow_up", g.arrow_up),
            ("arrow_down", g.arrow_down),
            ("arrow_left", g.arrow_left),
            ("arrow_right", g.arrow_right),
            ("alert_note", g.alert_note),
            ("alert_tip", g.alert_tip),
            ("alert_important", g.alert_important),
            ("bar_heavy", g.bar_heavy),
            ("fold_closed", g.fold_closed),
            ("fold_open", g.fold_open),
            ("grid_tl", g.grid_tl),
            ("grid_tt", g.grid_tt),
            ("grid_tr", g.grid_tr),
            ("grid_ml", g.grid_ml),
            ("grid_mm", g.grid_mm),
            ("grid_mr", g.grid_mr),
            ("grid_bl", g.grid_bl),
            ("grid_bt", g.grid_bt),
            ("grid_br", g.grid_br),
        ];
        for (i, (a, x)) in marks.iter().enumerate() {
            for (b, y) in &marks[i + 1..] {
                assert_ne!(x, y, "{a} and {b} are one mark");
            }
        }
        // The one alias the spec requires: a tool call and a collapsed block share `▸`.
        assert_eq!(g.tool, g.collapsed);
        // The selected-row mark names the diamond's role.
        assert_eq!(g.mark_selected, g.diamond);
        // The scrollbar thumb keeps its own field because ASCII needs `#` where the alert bar is `|`.
        assert_eq!(g.scroll_thumb, g.bar_heavy);
        // No mark repeats a state light or outcome.
        for (name, mark) in &marks {
            assert!(
                !g.lights.contains(mark) && !g.outcomes.contains(mark),
                "{name} repeats a state mark"
            );
        }
    }

    #[test]
    fn the_tones_follow_the_emoji_setting() {
        assert_eq!(problem_mark(false), "◆");
        assert_eq!(problem_mark(true), "🦈");
        // Every glyph mark is one cell; the emoji take two.
        for mark in ["◆", "◈", "∴", "▸"] {
            assert_eq!(crate::text::str_width(mark), 1, "{mark}");
        }
        for mark in ["🐚", "🦀", "🦈", "🦑"] {
            assert_eq!(crate::text::str_width(mark), 2, "{mark}");
        }
    }

    #[test]
    fn the_unicode_set_matches_the_design_tokens() {
        let glyphs = GlyphSet::unicode();
        let states = [
            UiState::Pending,
            UiState::Running,
            UiState::Waiting,
            UiState::Done,
            UiState::Failed,
            UiState::Stopped,
        ];
        let lights: Vec<&str> = states.iter().map(|state| glyphs.light(state)).collect();
        assert_eq!(lights, ["○", "◐", "◇", "●", "✗", "⊘"]);
        let outcomes: Vec<&str> = states.iter().map(|state| glyphs.state(state)).collect();
        assert_eq!(outcomes, ["○", "◐", "◇", "✓", "✗", "⊘"]);
        assert_eq!(light(&UiState::Done), "●");
        // Every mark is one cell and every state is distinct (legible under NO_COLOR).
        for marks in [&glyphs.lights, &glyphs.outcomes] {
            for mark in marks.iter() {
                assert_eq!(crate::text::str_width(mark), 1, "{mark}");
            }
        }
        for mark in glyphs.phase {
            assert_eq!(crate::text::str_width(mark), 1, "{mark}");
        }
        let mut unique = glyphs.lights.to_vec();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), 6);
        assert_eq!(state_glyph(&UiState::Waiting), "◇");
    }

    #[test]
    fn the_ascii_set_gives_every_state_its_own_mark() {
        let glyphs = GlyphSet::ascii();
        let lights: Vec<&str> = glyphs.lights.to_vec();
        assert_eq!(lights, ["o", "*", "?", "+", "x", "#"]);
        let mut unique = lights.clone();
        unique.sort_unstable();
        unique.dedup();
        assert_eq!(unique.len(), 6);
        assert_eq!(glyphs.spinner, ["|", "/", "-", "\\"]);
        assert_eq!(glyphs.arrow_right, ">");
        assert_eq!(glyphs.diamond, "*");
        // Every ASCII mark is plain ASCII and one cell wide, except the arrow.
        for mark in [
            glyphs.gutter,
            glyphs.reason,
            glyphs.user_bar,
            glyphs.cursor,
            glyphs.collapsed,
            glyphs.expanded,
            glyphs.message,
            glyphs.warning,
            glyphs.turn,
            glyphs.thinking,
            glyphs.tool,
            glyphs.subagent,
        ] {
            assert!(mark.is_ascii() && mark.len() == 1, "{mark}");
        }
    }

    #[test]
    fn the_locale_picks_the_set() {
        assert!(is_ascii_locale(env(&[("LANG", "C")])));
        assert!(is_ascii_locale(env(&[
            ("LC_ALL", "en_US.ISO-8859-1"),
            ("LANG", "en_US.UTF-8")
        ])));
        assert!(!is_ascii_locale(env(&[("LANG", "en_US.UTF-8")])));
        assert!(!is_ascii_locale(env(&[("LC_ALL", "C.utf8")])));
        assert!(!is_ascii_locale(env(&[])));
        // An empty variable is skipped, as in the TypeScript lookup.
        assert!(!is_ascii_locale(env(&[
            ("LC_ALL", ""),
            ("LANG", "de_DE.UTF-8")
        ])));
        assert_eq!(
            GlyphSet::for_locale(env(&[("LANG", "POSIX")])),
            GlyphSet::ascii()
        );
        assert_eq!(GlyphSet::for_locale(env(&[])), GlyphSet::unicode());
    }

    #[test]
    fn settle_eases_out_over_the_flash() {
        assert_eq!(settle(1000.0, 1000.0, FLASH), 1.0);
        assert!((settle(1225.0, 1000.0, FLASH) - 0.25).abs() < 1e-6);
        assert_eq!(settle(1450.0, 1000.0, FLASH), 0.0);
        assert_eq!(settle(9000.0, 1000.0, FLASH), 0.0);
        assert_eq!(settle(900.0, 1000.0, FLASH), 1.0);
    }

    #[test]
    fn every_family_steps_on_the_motion_grid() {
        let grid = MOTION_STEP.as_millis();
        for family in [
            Family::Braille,
            Family::Phase,
            Family::Pulse,
            Family::Sparkle,
            Family::Snake,
            Family::Orbit,
        ] {
            assert_eq!(family.interval().as_millis() % grid, 0, "{family:?}");
        }
        assert_eq!(240 % grid, 0);
        assert_eq!(super::super::effects::SHIMMER_FRAME, MOTION_STEP);
    }

    #[test]
    fn motion_timings_follow_the_design_tokens() {
        assert_eq!(
            (
                SPINNER_INTERVAL.as_millis(),
                SPINNER_DELAY.as_millis(),
                GLOW_FRAME.as_millis()
            ),
            (120, 200, 240)
        );
        assert_eq!(FLASH.as_millis(), 450);
        assert_eq!(UNFOCUSED_DECOR.as_millis(), 500);
        assert_eq!(WAITING_STEP.as_millis(), 600);
    }

    #[test]
    fn background_only_waiting_steps_at_the_calm_cadence() {
        assert_eq!(session_decor_every(true, false, MOTION_STEP), MOTION_STEP);
        assert_eq!(session_decor_every(true, true, MOTION_STEP), WAITING_STEP);
        assert_eq!(session_decor_every(false, true, MOTION_STEP), WAITING_STEP);
        assert_eq!(
            session_decor_every(false, false, MOTION_STEP),
            UNFOCUSED_DECOR
        );
    }

    #[test]
    fn octocode_ascii_and_term_dumb_force_ascii_and_problem_mark_stays_ascii() {
        for truthy in ["1", "true", "TRUE", "yes", " Yes "] {
            assert!(is_ascii_locale(|k| match k {
                "OCTOCODE_ASCII" => Some(truthy.to_string()),
                "LANG" => Some("en_US.UTF-8".to_string()),
                _ => None,
            }));
        }
        assert!(!is_ascii_locale(|k| match k {
            "OCTOCODE_ASCII" => Some("0".to_string()),
            "LANG" => Some("en_US.UTF-8".to_string()),
            _ => None,
        }));
        assert!(is_ascii_locale(|k| match k {
            "TERM" => Some("dumb".to_string()),
            "LANG" => Some("en_US.UTF-8".to_string()),
            _ => None,
        }));
        with_ascii(|| {
            assert_eq!(problem_mark(true), "!");
            assert_eq!(problem_mark(false), "!");
        });
    }
}
