//! The TUI design system: one owner for token taxonomy, state lights, semantic tones, spacing, border weights,
//! rules, selection styles, tree guides, separators, empty states and ASCII/`NO_COLOR`/16-colour fallbacks.
//!
//! ## Token Taxonomy (see [`crate::theme::Token`])
//! - **Surfaces**: `SelectedBg` (focused/hovered row), `UserMessageBg` (prompt band), `CustomMessageBg` (report/card
//!   band), `ToolPendingBg` / `ToolSuccessBg` / `ToolErrorBg` (tool state bands), `ThinkingBg`. Under `NO_COLOR`,
//!   surfaces degrade to `Color::Reset` and selection falls back to `Modifier::REVERSED` ([`selected_row_style`]).
//! - **Text & Muted**: `Text` (primary prose), `UserMessageText`, `CustomMessageText`, `Muted` (secondary copy,
//!   captions, summaries), `Dim` (timestamps, chrome separators, hints; carries `Modifier::DIM` without colour).
//! - **Accent & Brand**: `Accent` (interactive focus and choices), `BrandStart` → `BrandMid` → `BrandEnd` +
//!   `BrandGlow` (OKLCH ramp for wordmark and cosine-eased loaders), `BashMode`, `ThinkingOff..ThinkingXhigh`.
//! - **Borders**: `Border` ( subtle rules/ dividers), `BorderAccent` (user rail, active frame), `BorderMuted` (idle
//!   editor/modal chrome).
//! - **Semantic Status**: `Success` (settled done), `Warning` (attention/waiting/high context), `Error` (failures,
//!   context alarm; bold under `NO_COLOR`).
//! - **Code & Markdown**: `MdHeading`, `MdLink`, `MdLinkUrl`, `MdCode`, `MdCodeBlock`, `MdCodeBlockBorder`,
//!   `MdQuote`, `MdQuoteBorder`, `MdHr`, `MdListBullet`, `SyntaxComment..SyntaxPunctuation`.
//! - **Diff & Tools**: `ToolTitle`, `ToolOutput`, `ToolReason`, `ToolDiffAdded`, `ToolDiffRemoved`, `ToolDiffContext`
//!   ([`DiffRole`]); 24-bit/256-colour line & word tints fall back to foreground + bold words in 16-colour/`NO_COLOR`.
//!
//! ## Spinners & State Marks
//! - **Motion**: spinners step on the 120 ms motion grid (`glyphs::MOTION_STEP`), with calm waits at 240 ms. Thinking
//!   steps Braille, streaming steps Sparkle, tool/checklist headers and waits step Orbit (`Family::Orbit`, painted
//!   with the brand ramp), and running subagent rows step smooth Braille when focused; reduced motion or an unfocused
//!   terminal holds the still running light `◐`, ASCII uses `| / - \`.
//! - **Marks** come from the state table (`theme/state.rs`), never literals, and take [`state_token`]:
//!   `✓` Done in `Success` (label `Dim`), `◐` Running in `Running` (label `Text`; `●` is Done's light, not
//!   Running's), `◇` Waiting in `Warning`, `✗` Failed in `Error`, `⊘` Stopped in `Muted` (label `Muted`), `○`
//!   Pending in `Dim`. Rows and footers draw the *light*; finished results and checklist rows the *outcome* mark.
//! - Subagents appear once in the `octocode-agents` widget below the editor (`├─`/`└─` tree, `model:effort` badge, and
//!   flush-right `tokens · cost · time`); headless fallback checklists fold counts (`N/M steps · K active`) above the
//!   editor with `├─`/`└─` connectors.
//!
//! ## Spacing, Borders & Glyph Fallbacks
//! - **Spacing** ([`space`]): `GAP` (2 cells between columns/zones), `PAD` (1 cell frame inset), `INDENT` (2 cells
//!   nested continuation); `gutter`/`gutter_width`/`hang` derive the result gutter (`  ⎿  `) from the glyph width. `output_pad` shrinks symmetrically on narrow
//!   terminals before the last printable column disappears.
//! - **Borders**: [`border_symbols`] gives the rounded frame set for overlays and the editor; Markdown tables draw
//!   their own square grid from the glyph set. Both degrade to `+-|` in ASCII mode.
//! - **Glyphs & Colour Degradation** ([`crate::theme::glyphs::GlyphSet`], [`crate::theme::ColorMode`]): every surface
//!   reads `glyphs::set()` (`OCTOCODE_ASCII=1` / `TERM=dumb` switches to pure 7-bit ASCII) and `Theme` (OKLab
//!   perceptual nearest-palette degradation for 256-colour and 16-colour terminals; zero raw `Color::Rgb` in `ui/`).

use std::time::Duration;

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;
use ratatui::style::{Modifier, Style};
use ratatui::symbols::border;
use ratatui::text::Span;
use ratatui::widgets::{Block, Borders};

use crate::protocol::{StatusTone, Tone, UiState};
use crate::theme::color_mode::ColorMode;
use crate::theme::effects::{self, LightOptions, state_token};
use crate::theme::{Theme, Token, glyphs};

/// Shared by messages, reports, tools and their animation-only updates. Shrink
/// both margins together before the last printable column disappears.
pub fn output_pad(ctx: &super::component::Ctx<'_>, width: u16) -> u16 {
    ctx.store
        .session
        .meta
        .settings
        .output_pad
        .min(width.saturating_sub(1) / 2)
}

/// A state mark inside a checklist, distinct from the animated light of its parent card.
pub fn item_mark(theme: &Theme, state: &UiState) -> Span<'static> {
    Span::styled(
        format!("{} ", glyphs::state_glyph(state)),
        theme.style(state_token(state)),
    )
}

/// Completion stays readable without colour. User-authored Markdown preserves its literal boxes.
pub fn checkbox(checked: bool) -> &'static str {
    let set = glyphs::set();
    if checked {
        set.checkbox_done
    } else {
        set.checkbox_todo
    }
}

/// Reserve room for editing and recent output before placing optional panels.
/// Additional status and completion rows can use the remaining space.
/// Rows available for above/below editor widgets after reserving editor, popup, working, queue, and 1 transcript row.
#[allow(dead_code)]
pub fn panel_budget(available: u16, editor: u16, popup: u16, working: u16, queue: u16) -> u16 {
    let reserved = editor
        .saturating_add(popup)
        .saturating_add(working)
        .saturating_add(queue);
    let free = available.saturating_sub(reserved);
    free.saturating_sub(1)
}

// ---------------------------------------------------------------------------------------------------------------
// State lights & semantic tones
// ---------------------------------------------------------------------------------------------------------------

/// The state light span (`○ ◐ ◇ ● ✗ ⊘` in Unicode, `o * ? + x #` in ASCII); a running light steps the phase circle,
/// a fresh done light settles (`effects::light_style`). The one light of footer, tool, agent, work and page rows.
#[cfg(test)]
pub fn state_light(theme: &Theme, state: &UiState, options: LightOptions) -> Span<'static> {
    Span::styled(
        effects::light_glyph(state, options),
        effects::light_style(theme, state, options),
    )
}

/// Like [`state_light`], indexing a running phase light by `glyphs::decor_every(focused, glyphs::PHASE_FRAME)` so
/// unfocused 500 ms ticks advance sequentially without `500 / 120` aliasing.
pub fn state_light_for(
    theme: &Theme,
    state: &UiState,
    options: LightOptions,
    focused: bool,
) -> Span<'static> {
    let every = glyphs::decor_every(focused, glyphs::PHASE_FRAME);
    Span::styled(
        effects::light_glyph_at(state, options, every),
        effects::light_style(theme, state, options),
    )
}

/// A static (still) state light for non-animated surfaces (trees, lists, legends, static cards).
pub fn state_light_static(theme: &Theme, state: &UiState) -> Span<'static> {
    Span::styled(glyphs::light(state), theme.style(state_token(state)))
}

/// When a state light next needs a frame (`None` when still).
pub fn state_light_frame_in(state: &UiState, options: LightOptions) -> Option<Duration> {
    effects::light_frame_in(state, options)
}

/// The one semantic tone a host value names, whatever field carried it (a display `Tone`, a footer `StatusTone`, a
/// chip or `Σ` run's tone string). [`tone_token`] is the one place a tone picks its colour token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ToneKey {
    Accent,
    Running,
    Muted,
    Dim,
    Text,
    Success,
    Warning,
    Error,
}

impl ToneKey {
    /// The tone a wire word names (`"accent"`, `"running"`, `"muted"`, `"dim"`, `"text"`, `"success"`, `"warning"`, `"error"`).
    pub fn parse(name: &str) -> Option<Self> {
        Some(match name {
            "accent" => Self::Accent,
            "running" => Self::Running,
            "muted" => Self::Muted,
            "dim" => Self::Dim,
            "text" => Self::Text,
            "success" => Self::Success,
            "warning" => Self::Warning,
            "error" => Self::Error,
            _ => return None,
        })
    }

    pub const fn token(self) -> Token {
        match self {
            Self::Accent => Token::Accent,
            Self::Running => Token::Running,
            Self::Muted => Token::Muted,
            Self::Dim => Token::Dim,
            Self::Text => Token::Text,
            Self::Success => Token::Success,
            Self::Warning => Token::Warning,
            Self::Error => Token::Error,
        }
    }
}

/// A host value that names a tone.
pub trait ToneSource {
    /// The tone it names; `None` leaves the surface's own fallback.
    fn tone_key(&self) -> Option<ToneKey>;
}

impl ToneSource for str {
    fn tone_key(&self) -> Option<ToneKey> {
        ToneKey::parse(self)
    }
}

impl ToneSource for String {
    fn tone_key(&self) -> Option<ToneKey> {
        ToneKey::parse(self)
    }
}

impl ToneSource for Tone {
    /// `Normal` and unknown tones keep the fallback.
    fn tone_key(&self) -> Option<ToneKey> {
        match self {
            Self::Muted => Some(ToneKey::Muted),
            Self::Success => Some(ToneKey::Success),
            Self::Warning => Some(ToneKey::Warning),
            Self::Error => Some(ToneKey::Error),
            Self::Normal | Self::Other(_) => None,
        }
    }
}

impl ToneSource for StatusTone {
    /// An unknown status tone reads muted.
    fn tone_key(&self) -> Option<ToneKey> {
        Some(match self {
            Self::Accent => ToneKey::Accent,
            Self::Muted | Self::Other(_) => ToneKey::Muted,
            Self::Dim => ToneKey::Dim,
            Self::Success => ToneKey::Success,
            Self::Warning => ToneKey::Warning,
            Self::Error => ToneKey::Error,
        })
    }
}

/// The colour token of a host tone, `fallback` when there is none or it names no tone.
pub fn tone_token<T: ToneSource + ?Sized>(tone: Option<&T>, fallback: Token) -> Token {
    tone_key_token(tone).unwrap_or(fallback)
}

/// The colour token of a host tone, `None` when there is none or it names no tone (the surface keeps its style).
pub fn tone_key_token<T: ToneSource + ?Sized>(tone: Option<&T>) -> Option<Token> {
    tone.and_then(ToneSource::tone_key).map(ToneKey::token)
}

// ---------------------------------------------------------------------------------------------------------------
// Scales
// ---------------------------------------------------------------------------------------------------------------

/// The spacing scale, in cells: the gap between columns and zones, the padding inside a frame and the indent of
/// nested content. Surfaces read these instead of keeping private constants.
pub mod space {
    /// Between columns, zones and table cells.
    pub const GAP: usize = 2;
    /// Inside a frame or a diagram box.
    pub const PAD: usize = 1;
    /// Continuation and nested content.
    pub const INDENT: usize = 2;

    /// The `⎿` gutter that leads an outcome row: `INDENT` spaces, the glyph set's gutter mark, one space
    /// (`  ⎿ `, ASCII `  | `).
    ///
    /// With one space after the glyph, so a card's result, its output and its reason all start in one column.
    pub fn gutter() -> String {
        let pad = " ".repeat(INDENT);
        format!("{pad}{} ", crate::theme::glyphs::set().gutter)
    }

    /// Display columns of [`gutter`], measured from the glyph, never its byte length.
    pub fn gutter_width() -> usize {
        INDENT + 1 + crate::text::str_width(crate::theme::glyphs::set().gutter)
    }

    /// Blank lead as wide as [`gutter`]: output and continuation rows hang under the outcome row.
    pub fn hang() -> String {
        " ".repeat(gutter_width())
    }
}

/// `left`, then `right` flush at column `width`, at least [`space::GAP`] cells after it. `left` must already be cut to
/// [`beside`] cells; `right` stays the last span, so a clock can be repainted alone.
pub fn right_column(
    mut left: Vec<Span<'static>>,
    right: Span<'static>,
    width: usize,
) -> Vec<Span<'static>> {
    let used: usize = left
        .iter()
        .chain(std::iter::once(&right))
        .map(|span| crate::text::str_width(&span.content))
        .sum();
    left.push(Span::raw(
        " ".repeat(width.saturating_sub(used).max(space::GAP)),
    ));
    left.push(right);
    left
}

/// `left` with its dim `time` in the right column. The time follows the words instead for a screen reader, which would
/// read the padding, and where `left` fills or wraps past the row.
pub fn with_time(
    ctx: &super::component::Ctx<'_>,
    mut left: Vec<Span<'static>>,
    time: Option<&str>,
    width: usize,
) -> Vec<Span<'static>> {
    let Some(time) = time else { return left };
    let style = ctx.theme.style(Token::Dim);
    let used: usize = left
        .iter()
        .map(|span| crate::text::str_width(&span.content))
        .sum();
    if ctx.screen_reader || used > beside(time, width) {
        left.push(Span::styled(format!("{}{time}", glyphs::set().sep), style));
        return left;
    }
    right_column(left, Span::styled(time.to_string(), style), width)
}

/// The cells [`right_column`] leaves for its left side.
pub fn beside(right: &str, width: usize) -> usize {
    width.saturating_sub(crate::text::str_width(right) + space::GAP)
}

/// What a diff line is, independent of colour: the one place a diff role picks its token.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DiffRole {
    Added,
    Removed,
    Context,
    /// A hunk or file head.
    Hunk,
    /// Metadata between hunks (`index`, mode lines).
    Meta,
}

impl DiffRole {
    pub const fn token(self) -> Token {
        match self {
            Self::Added => Token::ToolDiffAdded,
            Self::Removed => Token::ToolDiffRemoved,
            Self::Context => Token::ToolDiffContext,
            Self::Hunk => Token::Accent,
            Self::Meta => Token::Muted,
        }
    }
}

/// The overlay width scale (cells): a prompt, a dialog, a picker or page.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Overlay {
    Small,
    Medium,
    Large,
}

impl Overlay {
    /// The widest this overlay grows; the terminal narrows it.
    pub const fn width(self) -> u16 {
        match self {
            Self::Small => 60,
            Self::Medium => 84,
            Self::Large => 110,
        }
    }
}

/// Typography as a token: how a span is stressed, independent of colour. `Emphasis::style` is the one place a
/// text modifier is chosen.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Emphasis {
    Strong,
    Italic,
    Underline,
    Strike,
    Reverse,
    Dim,
}

impl Emphasis {
    pub const fn modifier(self) -> Modifier {
        match self {
            Self::Strong => Modifier::BOLD,
            Self::Italic => Modifier::ITALIC,
            Self::Underline => Modifier::UNDERLINED,
            Self::Strike => Modifier::CROSSED_OUT,
            Self::Reverse => Modifier::REVERSED,
            Self::Dim => Modifier::DIM,
        }
    }
}

/// Dims every cell of `area` (the first step of a cell's fade-in): colour-free, so it holds in every colour mode.
pub fn dim_area(buf: &mut Buffer, area: Rect) {
    let area = area.intersection(buf.area);
    for y in area.top()..area.bottom() {
        for x in area.left()..area.right() {
            buf[(x, y)].modifier.insert(Emphasis::Dim.modifier());
        }
    }
}

/// Adds an `Emphasis` to a `Style`; the one way surfaces stress text.
pub trait Stress {
    fn emphasize(self, emphasis: Emphasis) -> Self;
}

impl Stress for Style {
    fn emphasize(self, emphasis: Emphasis) -> Self {
        self.add_modifier(emphasis.modifier())
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Shared chrome primitives
// ---------------------------------------------------------------------------------------------------------------

/// The canonical border glyph set: rounded corners (`╭╮╰╯─│`) in Unicode locales, plain ASCII (`++++-|`) in ASCII.
pub fn border_symbols() -> border::Set<'static> {
    border_symbols_for(glyphs::set())
}

/// Border glyph set for an explicit `GlyphSet` (used by tests and ASCII verification).
pub fn border_symbols_for(set: &glyphs::GlyphSet) -> border::Set<'static> {
    border::Set {
        top_left: set.corner_tl,
        top_right: set.corner_tr,
        bottom_left: set.corner_bl,
        bottom_right: set.corner_br,
        vertical_left: set.border_v,
        vertical_right: set.border_v,
        horizontal_top: set.rule,
        horizontal_bottom: set.rule,
    }
}

/// A framed overlay `Block` (modals, popups, pointer context menu): unified rounded borders and optional bold title.
pub fn frame_block(theme: &Theme, title: Option<&str>, border_token: Token) -> Block<'static> {
    let mut block = Block::default()
        .borders(Borders::ALL)
        .border_set(border_symbols())
        .border_style(theme.style(border_token));
    if let Some(title) = title.filter(|t| !t.is_empty()) {
        block = block.title(Span::styled(format!(" {title} "), theme.bold(border_token)));
    }
    block
}

/// The standard inline separator (` · ` in Unicode, ` | ` in ASCII) styled with `Token::Dim`.
pub fn sep(theme: &Theme) -> Span<'static> {
    Span::styled(glyphs::set().sep, theme.style(Token::Dim))
}

/// Selected list/menu row background style: uses `Token::SelectedBg` in colour modes, and falls back to
/// `Modifier::REVERSED` under `NO_COLOR` (or when `SelectedBg` resolves to `Color::Reset`) so the active row is
/// never invisible.
pub fn selected_row_style(theme: &Theme) -> Style {
    let bg = theme.bg(Token::SelectedBg);
    if theme.mode == ColorMode::NoColor || !crate::theme::is_set_color(bg) {
        Style::default().add_modifier(Modifier::REVERSED)
    } else {
        Style::default().bg(bg)
    }
}

/// Shared loader glyph + trailing space in `Running` (`None` for screen readers; still `◐ ` when reduced motion is
/// active).
pub fn loader_span(
    ctx: &crate::ui::component::Ctx<'_>,
    family: glyphs::Family,
) -> Option<Span<'static>> {
    if ctx.screen_reader {
        return None;
    }
    if !crate::ui::accessibility::motion_allowed(ctx) {
        return Some(Span::styled(
            format!("{} ", glyphs::set().light(&UiState::Running)),
            ctx.theme.style(Token::Running),
        ));
    }
    let set = glyphs::set();
    let frames = family.frames(set);
    if frames.is_empty() {
        return None;
    }
    let every = glyphs::decor_every(ctx.focused, family.interval()).as_secs_f64() * 1000.0;
    let index = (ctx.wall_ms.max(0.0) / every) as usize % frames.len();
    Some(Span::styled(
        format!("{} ", frames[index]),
        ctx.theme.style(Token::Running),
    ))
}

/// Next frame wakeup for [`loader_span`]: slows to `UNFOCUSED_DECOR` (500ms) when unfocused, `None` when motion
/// is off or under a screen reader.
pub fn loader_frame_in(
    ctx: &crate::ui::component::Ctx<'_>,
    family: glyphs::Family,
) -> Option<Duration> {
    if !crate::ui::accessibility::motion_allowed(ctx) {
        return None;
    }
    let every = glyphs::decor_every(ctx.focused, family.interval());
    Some(glyphs::next_step(ctx.wall_ms.max(0.0), every))
}

/// Indented modal/list loading row (`  ⠋ Loading…`) using [`loader_span`] and `Token::Muted` text.
pub fn loading_line(
    ctx: &crate::ui::component::Ctx<'_>,
    indent: usize,
    text: &str,
) -> ratatui::text::Line<'static> {
    let mut spans = Vec::with_capacity(3);
    if indent > 0 {
        spans.push(Span::raw(" ".repeat(indent)));
    }
    if let Some(loader) = loader_span(ctx, glyphs::Family::Braille) {
        spans.push(loader);
    }
    spans.push(Span::styled(
        text.to_string(),
        ctx.theme.style(Token::Muted),
    ));
    ratatui::text::Line::from(spans)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn state_token_is_consistent_for_all_six_states() {
        assert_eq!(state_token(&UiState::Pending), Token::Dim);
        assert_eq!(state_token(&UiState::Running), Token::Running);
        assert_eq!(state_token(&UiState::Waiting), Token::Warning);
        assert_eq!(state_token(&UiState::Done), Token::Success);
        assert_eq!(state_token(&UiState::Failed), Token::Error);
        assert_eq!(state_token(&UiState::Stopped), Token::Muted);
    }

    #[test]
    fn a_checklist_mark_follows_the_state_table() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        for state in [
            UiState::Pending,
            UiState::Running,
            UiState::Waiting,
            UiState::Done,
            UiState::Failed,
            UiState::Stopped,
            UiState::Other("unknown".to_string()),
        ] {
            let row = crate::theme::state::spec(&state);
            let mark = item_mark(&theme, &state);
            assert_eq!(mark.content.trim_end(), row.outcome, "{state:?}");
            assert_eq!(mark.style, theme.style(row.token), "{state:?}");
        }
    }

    #[test]
    fn every_tone_source_resolves_through_one_table() {
        assert_eq!(tone_token(Some("error"), Token::Muted), Token::Error);
        assert_eq!(tone_token(Some("success"), Token::Muted), Token::Success);
        assert_eq!(tone_token(Some("text"), Token::Muted), Token::Text);
        assert_eq!(tone_token(Some("running"), Token::Muted), Token::Running);
        assert_eq!(tone_token(Some("bogus"), Token::Muted), Token::Muted);
        assert_eq!(tone_token(None::<&str>, Token::Accent), Token::Accent);
        assert_eq!(tone_token(Some(&Tone::Error), Token::Accent), Token::Error);
        assert_eq!(
            tone_token(Some(&Tone::Normal), Token::Accent),
            Token::Accent
        );
        assert_eq!(
            tone_key_token(Some(&StatusTone::Other("x".into()))),
            Some(Token::Muted)
        );
        assert_eq!(tone_key_token(None::<&StatusTone>), None);
        assert_eq!(
            tone_key_token(Some(&StatusTone::Accent)),
            Some(Token::Accent)
        );
    }

    #[test]
    fn scales_are_fixed() {
        assert_eq!(
            [Overlay::Small, Overlay::Medium, Overlay::Large].map(Overlay::width),
            [60, 84, 110]
        );
        assert_eq!(
            Style::default().emphasize(Emphasis::Strong),
            Style::default().add_modifier(Modifier::BOLD)
        );
    }

    #[test]
    fn selected_row_style_uses_reversed_under_no_color_and_selected_bg_in_color() {
        let color_theme = Theme::octocode_dark(ColorMode::TrueColor);
        assert_eq!(
            selected_row_style(&color_theme).bg,
            Some(color_theme.bg(Token::SelectedBg))
        );
        let no_color = Theme::octocode_dark(ColorMode::NoColor);
        assert!(
            selected_row_style(&no_color)
                .add_modifier
                .contains(Modifier::REVERSED)
        );
    }

    #[test]
    fn border_symbols_honour_ascii_glyph_set() {
        let ascii = glyphs::GlyphSet::ascii();
        let border = border_symbols_for(&ascii);
        assert_eq!(border.top_left, "+");
        assert_eq!(border.horizontal_top, "-");
        assert_eq!(border.vertical_left, "|");
    }

    #[test]
    fn state_lights_match_across_design_and_effects() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let opts = LightOptions {
            now_ms: 0.0,
            since_ms: None,
            reduced_motion: true,
        };
        for state in [
            UiState::Pending,
            UiState::Running,
            UiState::Waiting,
            UiState::Done,
            UiState::Failed,
            UiState::Stopped,
        ] {
            let animated = state_light(&theme, &state, opts);
            let still = state_light_static(&theme, &state);
            assert_eq!(animated.content, still.content);
            assert_eq!(animated.style, still.style);
        }
    }
}
