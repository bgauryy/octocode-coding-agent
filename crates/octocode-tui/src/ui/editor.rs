//! The prompt editor: the rounded box with its mode label, the buffer word-wrapped to the box, the cursor, the empty
//! prompt hint, scroll marks, and key, paste and pointer handling into `EditorAction`s.
//!
//! Ports `packages/tui/src/components/editor.ts` (frame, height cap,
//! scroll marks), `packages/coding-agent/src/octocode/ui/editor.ts` (the closed box `╭─╮ │ │ ╰─╯` at 24 columns or
//! more, the ` octocode ` / ` ! shell ` labels, the hint) and the input routing of `custom-editor.ts` and
//! `interactive-mode/input-handlers.ts` (escape chain, Ctrl+C, `?`, Shift+Tab, clipboard paste).
//!
//! The editor's data (buffer, history, kill ring, undo, pastes) is in `store/editor/`; here are the view, the editor
//! command map (`keymap`) and the single-line input (`line`).

pub mod keymap;
pub mod line;

use crate::ui::design::Stress as _;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::{Duration, Instant};

use ratatui::buffer::Buffer;
use ratatui::crossterm::event::{KeyEvent, KeyEventKind};
use ratatui::layout::{Position, Rect};
use ratatui::style::Style;
use ratatui::text::{Line, Span};
use unicode_segmentation::UnicodeSegmentation;

use crate::clipboard::ImageRead;
use crate::keymap::{KeyContext, cmd};
use crate::protocol::{RpcCommand, SessionStatus};
use crate::store::{
    Action, EditorAction, EditorMode, NoticeLevel, Outgoing, OverlayAction, OverlayKind,
    PasteContext, Store,
};
use crate::text::str_width;
use crate::theme::{Token, glyphs};
use crate::ui::component::{Component, Ctx, KeyOutcome};
use crate::ui::interact::{Accepts, CursorHint, Region, Target};
use crate::ui::pointer::PointerEvent;
use crate::ui::{CursorRequest, ViewState, layers};

use self::keymap::{action_for, legacy_alias, shift_variant, typed_char};
use crate::store::editor::buffer::{VisualLine, locate};
use crate::store::editor::paste::{self, PasteBurst};

/// Below this width the box, labels and hint step aside and plain rules remain (`BOX_MIN_WIDTH`).
pub const BOX_MIN_WIDTH: u16 = 24;
/// Columns the closed box takes on each side: `│ ` and ` │`.
const BOX_INSET: u16 = 2;
/// How long a first Ctrl+C waits for a second (`EXIT_PRESS_WINDOW_MS`).
pub const EXIT_PRESS_WINDOW: Duration = Duration::from_millis(1000);
/// Esc presses this close are one gesture, and the burst after an abort (`ESCAPE_BURST_MS`).
pub const ESCAPE_WINDOW: Duration = Duration::from_millis(500);
/// The empty-prompt hint parts, most useful first.
const HINT_PARTS: [&str; 4] = ["Ask about any code", "/ commands", "@ files", "! shell"];

/// View state of the editor.
#[derive(Debug, Clone)]
pub struct EditorState {
    /// The box of the last draw (the popup anchors to it).
    pub area: Rect,
    /// The first visual row shown.
    pub scroll: usize,
    /// Where the first text row's first column was drawn.
    pub text_origin: Position,
    /// Text rows drawn.
    pub visible_rows: usize,
    /// Columns the text wrapped to.
    pub wrap_width: u16,
    /// A jump-to-character is waiting for its target: `true` forward.
    jump: Option<bool>,
    /// The first Esc of a possible double-Esc.
    escape_at: Option<Instant>,
    /// Esc presses before this are the tail of a burst that aborted something.
    escape_quiet_until: Option<Instant>,
    burst: PasteBurst,
    burst_detection: bool,
    /// View-side memo of wrapped visual lines keyed by `(buffer.text_rev(), wrap_width)`.
    visual_cache: Option<(u64, u16, Arc<Vec<VisualLine>>)>,
}

impl Default for EditorState {
    fn default() -> Self {
        Self {
            area: Rect::default(),
            scroll: 0,
            text_origin: Position::default(),
            visible_rows: 0,
            wrap_width: 0,
            jump: None,
            escape_at: None,
            escape_quiet_until: None,
            burst: PasteBurst::default(),
            burst_detection: true,
            visual_cache: None,
        }
    }
}

impl EditorState {
    fn visual_rows(
        &mut self,
        editor: &crate::store::editor::EditorSlice,
        wrap: u16,
    ) -> Arc<Vec<VisualLine>> {
        let wrap = wrap.max(1);
        let text_rev = editor.buffer.text_rev();
        if let Some((rev, width, rows)) = &self.visual_cache
            && *rev == text_rev
            && *width == wrap
        {
            return Arc::clone(rows);
        }
        let rows = editor.visual_rows(usize::from(wrap));
        self.visual_cache = Some((text_rev, wrap, Arc::clone(&rows)));
        rows
    }
}

/// The buffer as visual rows at `width`, and the cursor's (row, column). Hard line breaks and wide characters are
/// honoured; kept for callers that only have text.
#[cfg(test)]
pub fn visual_rows(text: &str, cursor: usize, width: u16) -> (Vec<String>, (usize, u16)) {
    let mut buffer = crate::store::editor::buffer::TextBuffer::new(text);
    buffer.restore(text.to_string(), cursor);
    let rows = buffer.visual_lines(usize::from(width.max(1)));
    let texts = rows
        .iter()
        .map(|row| buffer.text()[row.start..row.end].to_string())
        .collect();
    let (row, column) = buffer.cursor_cell(usize::from(width.max(1)));
    (texts, (row, u16::try_from(column).unwrap_or(u16::MAX)))
}

/// Where the box puts the text.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Geometry {
    pub boxed: bool,
    /// Columns inside the box (the whole width when not boxed).
    pub inner: u16,
    /// Columns before the text.
    pub padding: u16,
    /// Columns the text occupies (inner minus both paddings).
    pub content: u16,
    /// Columns text wraps to: one less than `content` without padding, which keeps the last column for the cursor.
    pub wrap: u16,
}

/// The layout for a box `width` columns wide and a `padding_x` setting.
pub fn geometry(width: u16, padding_x: u16) -> Geometry {
    let boxed = width >= BOX_MIN_WIDTH;
    let inner = if boxed { width - BOX_INSET * 2 } else { width };
    let padding = padding_x.min(inner.saturating_sub(1) / 2);
    let content = inner.saturating_sub(padding * 2).max(1);
    let wrap = content.saturating_sub(u16::from(padding == 0)).max(1);
    Geometry {
        boxed,
        inner,
        padding,
        content,
        wrap,
    }
}

fn max_rows(store: &Store) -> usize {
    crate::store::editor::page_rows(store.app.rows)
}

/// The scroll border: `" ↑ N more "` centred in the active rule glyph, shrinking to `"─── ↑ N more "`, then to an
/// ellipsis (`createScrollBorder`).
pub fn scroll_border(direction: &str, hidden: usize, width: usize) -> String {
    let set = glyphs::set();
    let r = set.rule;
    let label = format!(" {direction} {hidden} more ");
    let label_width = str_width(&label);
    if label_width + 2 <= width {
        let left = (width - label_width) / 2;
        return format!(
            "{}{label}{}",
            r.repeat(left),
            r.repeat(width - left - label_width)
        );
    }
    let indicator = format!("{r}{r}{r} {direction} {hidden} more ");
    let indicator_width = str_width(&indicator);
    if indicator_width <= width {
        return format!("{indicator}{}", r.repeat(width - indicator_width));
    }
    let ellipsis = if width == 0 { "" } else { set.ellipsis };
    let room = width.saturating_sub(str_width(ellipsis));
    let mut kept = String::new();
    let mut used = 0;
    for ch in indicator.chars() {
        let cell = str_width(ch.encode_utf8(&mut [0; 4]));
        if used + cell > room {
            break;
        }
        kept.push(ch);
        used += cell;
    }
    format!("{kept}{ellipsis}")
}

/// A rule `width` columns wide with `label` set into it one rule column in from the left (`labelledRule`): the
/// rule before, the label, the rule after. A label that does not fit is truncated with the glyph set's ellipsis,
/// or dropped when too narrow for even an ellipsis.
pub fn labelled_rule(width: usize, label: &str) -> (usize, String, usize) {
    let room = width.saturating_sub(2);
    let max_label = room.saturating_sub(1);
    let ellipsis = glyphs::set().ellipsis;
    let label = if str_width(label) <= max_label {
        label.to_string()
    } else if max_label <= str_width(ellipsis) + 2 {
        String::new()
    } else if label.ends_with(' ') {
        let body = crate::text::truncate(label.trim_end(), max_label.saturating_sub(1));
        format!("{body} ")
    } else {
        crate::text::truncate(label, max_label).into_owned()
    };
    let gap = room.saturating_sub(str_width(&label));
    (1, label, gap + 1)
}

/// The empty-prompt hint for `width` columns: parts drop from the end until it fits; the first is cut last.
pub fn hint_text(width: usize) -> String {
    let sep = glyphs::set().sep;
    for count in (2..=HINT_PARTS.len()).rev() {
        let text = HINT_PARTS[..count].join(sep);
        if str_width(&text) <= width {
            return text;
        }
    }
    crate::text::truncate(HINT_PARTS[0], width).into_owned()
}

fn rule_line(
    ctx: &Ctx<'_>,
    border: Token,
    width: usize,
    label: Option<(&str, Token)>,
) -> Vec<Span<'static>> {
    let style = ctx.theme.style(border);
    match label {
        Some((text, token)) => {
            let (before, label, after) = labelled_rule(width, text);
            let mut spans = vec![Span::styled(glyphs::set().rule.repeat(before), style)];
            if !label.is_empty() {
                spans.push(Span::styled(label, ctx.theme.style(token)));
            }
            spans.push(Span::styled(glyphs::set().rule.repeat(after), style));
            spans
        }
        None => vec![Span::styled(glyphs::set().rule.repeat(width), style)],
    }
}

/// What the transcript above shows folded, so the border names the key that opens it.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Folds {
    pub cards: bool,
    pub thoughts: bool,
}

impl Folds {
    /// The folds drawn in `area`, read from its rows without per-row allocations; the last column is the scrollbar's.
    pub fn shown(ctx: &Ctx<'_>, area: Rect, buf: &Buffer) -> Self {
        let mut folds = Self::default();
        if !crate::ui::cells::notice::folds_are_marked(ctx) || area.width <= 1 || area.height == 0 {
            return folds;
        }
        let x_start = area.x;
        let x_end = area.right().saturating_sub(1);
        let fold_mark = crate::ui::cells::notice::fold_mark();
        let collapsed = crate::theme::glyphs::set().collapsed;
        let mut scratch = String::new();
        for y in area.y..area.bottom() {
            if !folds.cards {
                let mut rx = x_end;
                while rx > x_start && buf[(rx - 1, y)].symbol().trim().is_empty() {
                    rx -= 1;
                }
                if rx > x_start && buf[(rx - 1, y)].symbol() == fold_mark {
                    let prev = rx - 1;
                    if prev > x_start && buf[(prev - 1, y)].symbol().ends_with(' ') {
                        folds.cards = true;
                    }
                } else if fold_mark.chars().count() > 1 && rx > x_start {
                    // Multi-cell ASCII fold marks (`...` / `(ctrl+o to expand)`): inspect only non-empty rows.
                    scratch.clear();
                    for x in x_start..rx {
                        scratch.push_str(buf[(x, y)].symbol());
                    }
                    folds.cards |= crate::ui::cells::ends_in_fold_mark(&scratch);
                }
            }
            if !folds.thoughts {
                let mut lx = x_start;
                while lx < x_end && buf[(lx, y)].symbol().trim().is_empty() {
                    lx += 1;
                }
                if lx < x_end && buf[(lx, y)].symbol().starts_with(collapsed) {
                    scratch.clear();
                    for x in lx..x_end.min(lx.saturating_add(32)) {
                        scratch.push_str(buf[(x, y)].symbol());
                    }
                    folds.thoughts |= crate::ui::cells::is_hidden_thought(&scratch);
                }
            }
            if folds.cards && folds.thoughts {
                break;
            }
        }
        folds
    }

    /// ` esc interrupt · ctrl+o expand · ctrl+t thoughts ` in `width` columns, with the user's own keys: the interrupt
    /// key while a run streams, the others while something is folded. Parts drop from the end until it fits; empty with
    /// nothing to name or no key bound.
    fn label(self, ctx: &Ctx<'_>, width: usize) -> String {
        let mut parts: Vec<String> = [
            (names_interrupt(ctx.store), cmd::INTERRUPT, "interrupt"),
            (self.cards, cmd::TOOLS_EXPAND, "expand"),
            (self.thoughts, cmd::THINKING_TOGGLE, "thoughts"),
        ]
        .into_iter()
        .filter(|(shown, ..)| *shown)
        .map(|(_, command, word)| (ctx.store.keymap.shortcut_text(command), word))
        .filter(|(key, _)| !key.is_empty() && key != "unbound")
        .map(|(key, word)| format!("{key} {word}"))
        .collect();
        while !parts.is_empty() {
            let label = format!(" {} ", parts.join(glyphs::set().sep));
            if str_width(&label) + RIGHT_LABEL_RULE <= width {
                return label;
            }
            parts.pop();
        }
        String::new()
    }
}

/// Whether the border names the interrupt key: during a run. A retry or a compaction names it in its own status.
fn names_interrupt(store: &Store) -> bool {
    store.session.streaming
        && !matches!(
            store.session.status,
            SessionStatus::Retrying | SessionStatus::Compacting
        )
}

/// The rule columns a right-aligned label leaves around itself.
const RIGHT_LABEL_RULE: usize = 4;

/// A rule with a right-aligned dim/muted label (`───...─── label ──`).
fn right_rule_line(
    ctx: &Ctx<'_>,
    border: Token,
    width: usize,
    text: &str,
    token: Token,
) -> Vec<Span<'static>> {
    let style = ctx.theme.style(border);
    let label_w = str_width(text);
    if label_w + RIGHT_LABEL_RULE > width {
        return rule_line(ctx, border, width, None);
    }
    let after = 2;
    let before = width - label_w - after;
    vec![
        Span::styled(glyphs::set().rule.repeat(before), style),
        Span::styled(text.to_string(), ctx.theme.style(token)),
        Span::styled(glyphs::set().rule.repeat(after), style),
    ]
}

/// The editor component.
pub struct Editor;

impl Editor {
    fn geometry(ctx: &Ctx<'_>, width: u16) -> Geometry {
        geometry(width, ctx.store.session.meta.settings.editor_padding_x)
    }

    /// Whether the ctrl+c exit note shows at `now` (`keyText("app.clear")` names every key of the binding).
    fn exit_note(ctx: &Ctx<'_>, view: &ViewState) -> Option<String> {
        let at = view.last_ctrl_c?;
        (ctx.now.saturating_duration_since(at) < EXIT_PRESS_WINDOW).then(|| {
            let restore = if view.ctrl_c_cleared {
                let set = glyphs::set();
                format!("cleared{sep}{} restores{sep}", set.arrow_up, sep = set.sep)
            } else {
                String::new()
            };
            format!(
                "{restore}{} again to exit",
                ctx.store.keymap.shortcut_text(cmd::CLEAR)
            )
        })
    }
}

/// Whether the conversation has started: the hint shows until then (`registerEditor`'s `started`: a message on the
/// branch, or a run began). Notices and errors drawn before the first prompt do not count.
fn conversation_started(store: &Store) -> bool {
    store
        .session
        .meta
        .startup
        .as_ref()
        .is_some_and(|startup| startup.has_messages)
        || store.session.is_busy()
        || store
            .transcript
            .cells()
            .iter()
            .any(|cell| cell.message().is_some() || cell.tool().is_some())
}

impl Component for Editor {
    fn desired_height(&self, ctx: &Ctx<'_>, width: u16) -> u16 {
        let geometry = Self::geometry(ctx, width);
        let rows = ctx
            .store
            .editor
            .visual_rows(usize::from(geometry.wrap))
            .len();
        u16::try_from(rows.clamp(1, max_rows(ctx.store))).unwrap_or(1) + 2
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        if area.height < 3 || area.width < 4 {
            return;
        }
        let theme = ctx.theme;
        let editor = &ctx.store.editor;
        let geometry = Self::geometry(ctx, area.width);
        let mode = editor.mode();
        // The frame is quiet: the cursor says where typing goes. A `!` draft keeps the shell tone (`borderTint`).
        let border = if !ctx.focused {
            Token::BorderMuted
        } else if mode == EditorMode::Prompt {
            Token::Border
        } else {
            Token::BashMode
        };
        let border_style = theme.style(border);
        let folds = view.folds;

        // Layout, scroll and the visible window (`editor.ts:155-184`).
        let rows = view.editor.visual_rows(editor, geometry.wrap);
        let cursor_row = locate(&rows, editor.buffer.cursor());
        let visible_max = usize::from(area.height - 2).min(max_rows(ctx.store)).max(1);
        let state = &mut view.editor;
        if cursor_row < state.scroll {
            state.scroll = cursor_row;
        } else if cursor_row >= state.scroll + visible_max {
            state.scroll = cursor_row + 1 - visible_max;
        }
        state.scroll = state.scroll.min(rows.len().saturating_sub(visible_max));
        let scroll = state.scroll;
        let shown = rows.len().saturating_sub(scroll).min(visible_max);
        let below = rows.len() - (scroll + shown);

        // Content origin: `│ ` then the padding.
        let content_x = area.x + if geometry.boxed { BOX_INSET } else { 0 } + geometry.padding;
        let first_row = area.y + 1;
        state.area = area;
        state.text_origin = Position {
            x: content_x,
            y: first_row,
        };
        state.visible_rows = shown;
        state.wrap_width = geometry.wrap;

        // Top border: the working status (with the scroll mark as its overflow label), else the scroll mark, else
        // the mode label in the rule; a `!`/`!!` shell badge stays visible even while a run is active.
        let inner = usize::from(geometry.inner);
        let shell_badge = match mode {
            EditorMode::Prompt => None,
            EditorMode::Shell => Some(" ! "),
            EditorMode::ShellNoContext => Some(" !! no-ctx "),
        };
        let top_spans = if let Some(badge) = shell_badge.filter(|_| geometry.boxed)
            && let badge_w = str_width(badge)
            && inner >= badge_w + 8
            && let Some(mut working_spans) =
                super::working::top_border(ctx, inner - badge_w, scroll, border_style)
        {
            let mut combined = Vec::with_capacity(working_spans.len() + 1);
            combined.push(Span::styled(badge, theme.style(Token::BashMode)));
            combined.append(&mut working_spans);
            combined
        } else if let Some(spans) = super::working::top_border(ctx, inner, scroll, border_style) {
            spans
        } else if scroll > 0 {
            vec![Span::styled(
                scroll_border(glyphs::set().arrow_up, scroll, inner),
                border_style,
            )]
        } else if geometry.boxed && (mode != EditorMode::Prompt || !super::working::is_active(ctx))
        {
            let (label, token) = match mode {
                EditorMode::Prompt => (" octocode ".to_string(), Token::Muted),
                EditorMode::Shell => (" ! shell ".to_string(), Token::BashMode),
                EditorMode::ShellNoContext => (
                    format!(" !! shell{}no context ", glyphs::set().sep),
                    Token::BashMode,
                ),
            };
            rule_line(ctx, border, inner, Some((&label, token)))
        } else {
            rule_line(ctx, border, inner, None)
        };
        let bottom_spans = if below > 0 {
            vec![Span::styled(
                scroll_border(glyphs::set().arrow_down, below, inner),
                border_style,
            )]
        } else if geometry.boxed
            && let Some(note) = Self::exit_note(ctx, view)
        {
            rule_line(
                ctx,
                border,
                inner,
                Some((&format!(" {note} "), Token::Muted)),
            )
        } else if geometry.boxed
            && ctx.store.session.streaming
            && ctx.focused
            && !editor.is_empty()
            && area.width >= 60
        {
            let hint = format!(" enter steer{}alt+enter follow-up ", glyphs::set().sep);
            right_rule_line(ctx, border, inner, &hint, Token::Dim)
        } else {
            let label = if geometry.boxed {
                folds.label(ctx, inner)
            } else {
                String::new()
            };
            if label.is_empty() {
                rule_line(ctx, border, inner, None)
            } else {
                right_rule_line(ctx, border, inner, &label, Token::Dim)
            }
        };
        let bottom_y = area.y + area.height - 1;
        let set = glyphs::set();
        let (tl, tr, bl, br) = (
            format!("{}{}", set.corner_tl, set.rule),
            format!("{}{}", set.rule, set.corner_tr),
            format!("{}{}", set.corner_bl, set.rule),
            format!("{}{}", set.rule, set.corner_br),
        );
        let (top_left, top_right, bottom_left, bottom_right) = if geometry.boxed {
            (tl.as_str(), tr.as_str(), bl.as_str(), br.as_str())
        } else {
            ("", "", "", "")
        };
        let draw_rule =
            |buf: &mut Buffer, y: u16, left: &str, spans: Vec<Span<'static>>, right: &str| {
                let mut x = area.x;
                buf.set_stringn(x, y, left, usize::from(area.width), border_style);
                x += u16::try_from(str_width(left)).unwrap_or(0);
                let line = Line::from(spans);
                buf.set_line(x, y, &line, geometry.inner);
                x += geometry.inner;
                buf.set_stringn(x, y, right, usize::from(area.width), border_style);
            };
        draw_rule(buf, area.y, top_left, top_spans, top_right);
        draw_rule(buf, bottom_y, bottom_left, bottom_spans, bottom_right);

        // Side bars of the box, text rows.
        let text_style = theme.style(Token::Text);
        let full_text = editor.buffer.text();
        for index in 0..usize::from(area.height - 2) {
            let y = first_row + u16::try_from(index).unwrap_or(0);
            if geometry.boxed {
                buf.set_stringn(area.x, y, set.border_v, 1, border_style);
                buf.set_stringn(area.x + area.width - 1, y, set.border_v, 1, border_style);
            }
            let Some(row) = rows.get(scroll + index).filter(|_| index < shown) else {
                continue;
            };
            let text = &full_text[row.start..row.end];
            buf.set_stringn(
                content_x,
                y,
                text,
                usize::from(geometry.content),
                text_style,
            );
        }

        // The hint, before the conversation starts (boxed only): one column after the cursor cell, in the room left
        // of the inner width (`withHint`: `width - used - 1`, `used` being the padding and the cursor).
        if geometry.boxed && editor.is_empty() && !conversation_started(ctx.store) {
            let room =
                usize::from(geometry.inner).saturating_sub(usize::from(geometry.padding) + 2);
            if room >= 4 {
                let hint = hint_text(room);
                buf.set_stringn(
                    content_x + 2,
                    first_row,
                    &hint,
                    room,
                    theme.style(Token::Muted),
                );
            }
        }

        // The cursor: reverse video on the unit under it (or a space at the end).
        let cursor_in_view = cursor_row >= scroll && cursor_row < scroll + shown;
        let cursor_y = first_row + u16::try_from(cursor_row.saturating_sub(scroll)).unwrap_or(0);
        if cursor_in_view && let Some(row) = rows.get(cursor_row) {
            let column = str_width(
                &editor.buffer.text()[row.start..editor.buffer.cursor().clamp(row.start, row.end)],
            );
            let cursor_x = content_x + u16::try_from(column).unwrap_or(0);
            let unit = editor.buffer.segment_at_cursor();
            let right = content_x + geometry.content;
            // Reverse video marks the cursor while focused unless the terminal's own hardware cursor stands there;
            // unfocused, step down to a dim underline so multi-pane layouts show which pane owns keyboard focus.
            let hardware = ctx.focused && ctx.store.session.meta.settings.show_hardware_cursor;
            let cursor_style = if hardware {
                Style::default()
            } else if !ctx.focused {
                theme
                    .style(Token::Dim)
                    .emphasize(crate::ui::design::Emphasis::Underline)
            } else {
                Style::default().emphasize(crate::ui::design::Emphasis::Reverse)
            };
            let mark = |buf: &mut Buffer, from: u16, width: usize, style: Style| {
                for x in from..from
                    .saturating_add(u16::try_from(width).unwrap_or(1))
                    .min(right.max(from + 1))
                {
                    if buf.area.contains(Position { x, y: cursor_y }) {
                        buf[(x, cursor_y)].set_style(style);
                    }
                }
            };
            let ghost = ctx
                .store
                .extension
                .ghost(editor.buffer.text(), editor.buffer.cursor());
            if let Some(rest) = ghost {
                // Draw the first ghost grapheme at `cursor_x` (with cursor style when software cursor is active,
                // or dim under hardware cursor) and continue immediately after it so `hel` -> `hello` has no gap.
                if let Some(first) = rest.graphemes(true).next()
                    && cursor_x < right
                    && unit.is_empty()
                {
                    let first_w = str_width(first).max(1);
                    let first_style = if hardware {
                        theme.style(Token::Dim)
                    } else {
                        theme.style(Token::Dim).patch(cursor_style)
                    };
                    let room_first = usize::from(right.saturating_sub(cursor_x));
                    buf.set_stringn(cursor_x, cursor_y, first, room_first, first_style);
                    let tail = &rest[first.len()..];
                    if !tail.is_empty() {
                        let from = cursor_x.saturating_add(u16::try_from(first_w).unwrap_or(1));
                        let room = usize::from(right.saturating_sub(from));
                        if room > 0 {
                            buf.set_stringn(from, cursor_y, tail, room, theme.style(Token::Dim));
                        }
                    }
                } else {
                    if unit.is_empty() {
                        mark(buf, cursor_x, 1, cursor_style);
                    } else {
                        mark(
                            buf,
                            cursor_x,
                            str_width(&editor.buffer.text()[unit]),
                            cursor_style,
                        );
                    }
                    let next_y = cursor_y.saturating_add(1);
                    let box_bottom = area.bottom().saturating_sub(u16::from(geometry.boxed));
                    if next_y < box_bottom && cursor_row + 1 >= rows.len() && geometry.content > 0 {
                        buf.set_stringn(
                            content_x,
                            next_y,
                            rest,
                            usize::from(geometry.content),
                            theme.style(Token::Dim),
                        );
                    }
                }
            } else if unit.is_empty() {
                mark(buf, cursor_x, 1, cursor_style);
            } else {
                mark(
                    buf,
                    cursor_x,
                    str_width(&editor.buffer.text()[unit]),
                    cursor_style,
                );
            }
            if ctx.focused {
                view.cursor = Some(CursorRequest {
                    position: Position {
                        x: cursor_x.min(area.right().saturating_sub(1)),
                        y: cursor_y,
                    },
                });
            }
        }

        // Clicks and drags land in the text rows (and the box's padding around them).
        let region = Rect {
            x: area.x + u16::from(geometry.boxed),
            y: first_row,
            width: area.width.saturating_sub(2 * u16::from(geometry.boxed)),
            height: u16::try_from(shown.max(1)).unwrap_or(1),
        };
        view.interact.add(
            Region::new(region, Target::Editor)
                .accepts(Accepts::CLICK | Accepts::DRAG)
                .cursor(CursorHint::Text),
        );
    }

    fn next_frame_in(&self, ctx: &Ctx<'_>, view: &ViewState) -> Option<Duration> {
        // The exit note ends by itself; a timer pauses while the terminal is unfocused.
        if !ctx.focused {
            return None;
        }
        let at = view.last_ctrl_c?;
        let elapsed = ctx.now.saturating_duration_since(at);
        (elapsed < EXIT_PRESS_WINDOW).then(|| EXIT_PRESS_WINDOW - elapsed)
    }
}

// ---- input -----------------------------------------------------------------------------------------------------

/// The `Viewport` action to send ahead of `actions` when the wrap width changed since the store last heard it.
fn with_viewport(view: &ViewState, store: &Store, mut actions: Vec<Action>) -> KeyOutcome {
    let width = view.editor.wrap_width;
    if width != 0 && usize::from(width) != store.editor.layout_width {
        actions.insert(0, Action::Editor(EditorAction::Viewport { width }));
    }
    KeyOutcome::Consumed(actions)
}

fn edit(view: &ViewState, store: &Store, action: EditorAction) -> KeyOutcome {
    with_viewport(view, store, vec![Action::Editor(action)])
}

/// Whether a user `!` command is running: the host counts background bash jobs in the waiting phase.
fn bash_running(store: &Store) -> bool {
    matches!(
        store.session.phase.as_ref(),
        Some(crate::protocol::Phase::Waiting(waiting)) if waiting.bash > 0
    )
}

/// Whether anything waits: the session's queues or a line the bridge holds.
fn has_queued(store: &Store) -> bool {
    !store.status.queue_view.is_empty()
}

/// Takes every queued message back (`restoreQueuedMessagesToEditor`): the host empties its queues and the lines it
/// holds, and its answer carries their whole texts, which the reducer puts before the draft. The previews the client
/// shows are shortened, so they are never what is restored.
fn restore_queued() -> Action {
    Action::Send(Outgoing::Rpc(RpcCommand::ClearQueue))
}

/// Esc stopped something: later Esc presses inside the window are no double-Esc.
fn quiet_escapes(view: &mut ViewState, now: Instant) {
    view.editor.escape_quiet_until = Some(now + ESCAPE_WINDOW);
}

/// Whether Esc has something to stop: a run, or a running `!` command.
pub(super) fn can_interrupt(store: &Store) -> bool {
    store.session.is_busy() || bash_running(store)
}

/// What an interrupt stops: the run (restoring queued messages), else a running `!` command; `None` when idle.
fn abort_actions(view: &mut ViewState, store: &Store, now: Instant) -> Option<Vec<Action>> {
    if store.session.is_busy() {
        quiet_escapes(view, now);
        let mut actions = Vec::new();
        if has_queued(store) {
            actions.push(restore_queued());
        }
        actions.push(Action::Interrupt);
        return Some(actions);
    }
    if bash_running(store) {
        quiet_escapes(view, now);
        return Some(vec![Action::Send(Outgoing::Rpc(RpcCommand::AbortBash))]);
    }
    None
}

/// The Esc chain (`input-handlers.ts:66-93`): abort the run, abort a `!` command, leave shell mode, restore carried
/// queued messages, then a double Esc on an empty editor runs `doubleEscapeAction`.
fn escape(view: &mut ViewState, store: &Store, now: Instant) -> KeyOutcome {
    if let Some(actions) = abort_actions(view, store, now) {
        return KeyOutcome::Consumed(actions);
    }
    if store.editor.mode() != EditorMode::Prompt {
        return KeyOutcome::action(Action::Editor(EditorAction::Clear));
    }
    if has_queued(store) {
        return KeyOutcome::action(restore_queued());
    }
    let state = &mut view.editor;
    let in_burst = state.escape_quiet_until.is_some_and(|until| now < until);
    if in_burst {
        state.escape_quiet_until = Some(now + ESCAPE_WINDOW);
        state.escape_at = None;
    } else if store.editor.text().trim().is_empty() {
        let kind = match store.session.meta.settings.double_escape_action.as_str() {
            "tree" => Some(OverlayKind::TreePicker),
            "fork" => Some(OverlayKind::ForkPicker),
            _ => None,
        };
        if let Some(kind) = kind {
            let completes = state
                .escape_at
                .is_some_and(|at| now.saturating_duration_since(at) < ESCAPE_WINDOW);
            state.escape_at = if completes { None } else { Some(now) };
            if completes {
                return KeyOutcome::action(Action::Overlay(OverlayAction::Open(kind)));
            }
        }
    }
    KeyOutcome::consumed()
}

/// Ctrl+C: a draft is cleared first (never aborting or quitting); an empty editor stops a run or `!` command;
/// when idle, a second press within a second exits (`handleCtrlC`).
fn ctrl_c(view: &mut ViewState, store: &Store, now: Instant) -> KeyOutcome {
    if !store.editor.is_empty() {
        view.last_ctrl_c = None;
        view.ctrl_c_cleared = true;
        // The store records the cleared draft in history (`EditorAction::Clear`).
        return KeyOutcome::action(Action::Editor(EditorAction::Clear));
    }
    view.ctrl_c_cleared = false;
    if let Some(actions) = abort_actions(view, store, now) {
        view.last_ctrl_c = None;
        return KeyOutcome::Consumed(actions);
    }
    let again = view
        .last_ctrl_c
        .is_some_and(|at| now.saturating_duration_since(at) < EXIT_PRESS_WINDOW);
    if again {
        view.last_ctrl_c = None;
        return KeyOutcome::action(Action::Quit);
    }
    view.last_ctrl_c = Some(now);
    KeyOutcome::consumed()
}

/// Enter and Alt+Enter: `\` + Enter is a newline, so is Enter inside a paste burst; a busy `!` shell refuses.
fn submit(view: &mut ViewState, store: &Store, now: Instant, follow_up: bool) -> KeyOutcome {
    let editor = &store.editor;
    if !follow_up {
        if editor.buffer.char_before() == Some('\\') {
            return with_viewport(
                view,
                store,
                vec![
                    Action::Editor(EditorAction::Backspace),
                    Action::Editor(EditorAction::Newline),
                ],
            );
        }
        let is_single_line_slash = {
            let trimmed = editor.text().trim_start();
            trimmed.starts_with('/') && !trimmed.contains('\n')
        };
        if !is_single_line_slash && view.editor.burst_detection && view.editor.burst.in_burst(now) {
            return edit(view, store, EditorAction::Newline);
        }
    }
    view.editor.burst.reset();
    let shell = editor.mode() != EditorMode::Prompt;
    if shell
        && bash_running(store)
        && editor.text().trim_start().trim_start_matches('!').trim() != ""
    {
        return KeyOutcome::action(Action::Notice {
            level: NoticeLevel::Warning,
            text: "A bash command is already running. Press Esc to cancel it first.".to_string(),
        });
    }
    KeyOutcome::action(layers::submit_action(follow_up))
}

/// Editor keys. Typed characters insert; editor commands map through `editor::keymap`.
pub fn handle_key_at(
    view: &mut ViewState,
    key: &KeyEvent,
    store: &Store,
    now: Instant,
) -> KeyOutcome {
    if key.kind == KeyEventKind::Release {
        return KeyOutcome::Pass;
    }
    let keymap = &store.keymap;
    // A legacy control byte crossterm reads as a digit (`ctrl+7` for `ctrl+-`) means what Node reads it as, unless
    // the digit chord itself is bound.
    let resolved = match legacy_alias(key) {
        Some(alias)
            if keymap.command(KeyContext::Editor, key).is_none()
                && keymap.command(KeyContext::Global, key).is_none() =>
        {
            alias
        }
        _ => *key,
    };
    let key = &resolved;
    let global = keymap.command(KeyContext::Global, key);

    // Held keys act once: Shift+Tab and Ctrl+T ignore repeats.
    if key.kind == KeyEventKind::Repeat
        && matches!(global, Some(cmd::PERMISSION_CYCLE | cmd::THINKING_TOGGLE))
    {
        return KeyOutcome::consumed();
    }

    // A pending jump-to-character takes the next printable key; a control key cancels it and acts normally.
    if let Some(forward) = view.editor.jump.take() {
        if keymap.is(cmd::JUMP_FORWARD, key) || keymap.is(cmd::JUMP_BACKWARD, key) {
            return KeyOutcome::consumed();
        }
        if let Some(ch) = typed_char(key) {
            return edit(view, store, EditorAction::Jump { ch, forward });
        }
    }

    if let Some(outcome) = super::next_steps::handle_key(view, key, store) {
        view.editor.burst.reset();
        return outcome;
    }

    // One read of ESC ESC is two presses in Node, but crossterm already folds those bytes into a
    // single Esc (see `app/input.rs`), so nothing here splits it. An Alt+Esc chord (kitty) is not an interrupt.

    match global {
        Some(cmd::PERMISSION_CYCLE) => {
            return KeyOutcome::action(Action::Send(Outgoing::PermissionCycle));
        }
        Some(cmd::CLEAR) => return ctrl_c(view, store, now),
        Some(cmd::INTERRUPT) => return escape(view, store, now),
        _ => {}
    }

    let editor = &store.editor;
    if let Some(command) = keymap.command(KeyContext::Editor, key) {
        // Right or End at the end of the draft takes the ghost text; word-right takes its next word.
        if matches!(command, cmd::CURSOR_RIGHT | cmd::LINE_END | cmd::WORD_RIGHT)
            && let Some(rest) = store.extension.ghost(editor.text(), editor.buffer.cursor())
        {
            let text = if command == cmd::WORD_RIGHT {
                crate::store::extension::next_word(rest)
            } else {
                rest
            };
            let end = editor.text().len();
            return KeyOutcome::action(Action::Editor(EditorAction::ReplaceRange {
                start: end,
                end,
                text: text.to_string(),
            }));
        }
        if command != cmd::SUBMIT {
            view.editor.burst.reset();
        }
        return match command {
            cmd::SUBMIT => submit(view, store, now, false),
            cmd::MESSAGE_FOLLOW_UP => submit(view, store, now, true),
            cmd::JUMP_FORWARD | cmd::JUMP_BACKWARD => {
                view.editor.jump = Some(command == cmd::JUMP_FORWARD);
                KeyOutcome::consumed()
            }
            cmd::PASTE_IMAGE => {
                KeyOutcome::Consumed(vec![Action::PasteClipboard(paste_context(store))])
            }
            // Ctrl+D on an empty editor exits (global); with text it deletes forward.
            cmd::DELETE_FORWARD if editor.is_empty() => KeyOutcome::Pass,
            // Alt+Up: the last queued message back in the editor.
            cmd::MESSAGE_DEQUEUE => KeyOutcome::action(crate::ui::queue::restore_last()),
            // Up on an empty editor manages the queue when messages wait, before the history.
            cmd::CURSOR_UP if editor.is_empty() && crate::ui::queue::open_list(store).is_some() => {
                KeyOutcome::Consumed(crate::ui::queue::open_list(store).into_iter().collect())
            }
            command => match action_for(command) {
                Some(action) => edit(view, store, action),
                None => KeyOutcome::Pass,
            },
        };
    }
    if let Some(action) = shift_variant(key) {
        return edit(view, store, action);
    }
    // A typed key is inserted only when no app binding takes it.
    if global.is_some() {
        return KeyOutcome::Pass;
    }
    match typed_char(key) {
        Some('?') if editor.is_empty() => {
            KeyOutcome::action(Action::Overlay(OverlayAction::Open(OverlayKind::Hotkeys)))
        }
        Some(ch) => {
            if view.editor.burst_detection {
                view.editor.burst.note_char(now);
            }
            edit(view, store, EditorAction::Insert(ch))
        }
        None => KeyOutcome::Pass,
    }
}

// ---- paste -----------------------------------------------------------------------------------------------------

/// Routes a bracketed paste: a paste that is only existing image files becomes their quoted absolute paths (when the
/// model takes images; `rewritePastedImagePaths`); anything else is inserted, large pastes as markers. The host
/// attaches the images those paths name when the prompt is sent (`attachImagePaths`), so nothing is uploaded here:
/// an upload as well would attach each image twice.
pub fn handle_paste(view: &mut ViewState, text: String, store: &Store) -> Vec<Action> {
    view.editor.burst.reset();
    let cwd = Path::new(store.session.cwd());
    let Some(paths) = paste::pasted_image_paths(&text, cwd) else {
        return vec![Action::Editor(EditorAction::Paste(text))];
    };
    let takes_images = store
        .session
        .model
        .as_ref()
        .is_some_and(crate::protocol::Model::accepts_images);
    if !takes_images {
        return vec![
            Action::Notice {
                level: NoticeLevel::Warning,
                text: "This model cannot take images: the pasted path stays text.".to_string(),
            },
            Action::Editor(EditorAction::Paste(text)),
        ];
    }
    let rewritten = paths
        .iter()
        .map(|path| paste::quote_if_needed(&path.display().to_string()))
        .collect::<Vec<_>>()
        .join(" ");
    let status = if paths.len() == 1 {
        "1 image attaches when you send.".to_string()
    } else {
        format!("{} images attach when you send.", paths.len())
    };
    vec![
        Action::Editor(EditorAction::Paste(rewritten)),
        Action::Notice {
            level: NoticeLevel::Info,
            text: status,
        },
    ]
}

/// What a clipboard file copy inserts: the paths one per line, quoted and space-joined in a `!` draft, with a space
/// kept between them and the text around the cursor (`handleClipboardPaste`).
fn file_paths_text(
    paths: &[String],
    shell: bool,
    before: Option<char>,
    after: Option<char>,
) -> Result<String, String> {
    if paths.iter().any(|path| path.chars().any(char::is_control)) {
        return Err("Clipboard file path contains control characters".to_string());
    }
    let joined = if shell {
        paths
            .iter()
            .map(|path| paste::quote_if_needed(path))
            .collect::<Vec<_>>()
            .join(" ")
    } else {
        paths.join("\n")
    };
    let lead = if before.is_some_and(|ch| !ch.is_whitespace()) {
        " "
    } else {
        ""
    };
    let trail = if after.is_some_and(|ch| !ch.is_whitespace()) {
        " "
    } else {
        ""
    };
    Ok(format!("{lead}{joined}{trail}"))
}

/// The text around the cursor that a ctrl+v file list is spaced from, plus whether the model accepts images.
fn paste_context(store: &Store) -> PasteContext {
    let buffer = &store.editor.buffer;
    let text = buffer.text();
    let cursor = buffer.cursor().min(text.len());
    let takes_images = store
        .session
        .model
        .as_ref()
        .is_some_and(crate::protocol::Model::accepts_images);
    PasteContext {
        shell: store.editor.mode() != EditorMode::Prompt,
        before: text[..cursor].chars().next_back().filter(|ch| *ch != '\n'),
        after: text[cursor..].chars().next().filter(|ch| *ch != '\n'),
        takes_images,
    }
}

fn image_attach_notice(count: usize) -> String {
    if count == 1 {
        "1 image attaches when you send.".to_string()
    } else {
        format!("{count} images attach when you send.")
    }
}

/// Pure routing for a clipboard file list (`Ctrl+V`): quotes & spaces paths, gates image files on `takes_images`,
/// and emits the attachment notice when vision attachments will be sent.
fn clipboard_file_list_actions(paths: &[PathBuf], context: &PasteContext) -> Vec<Action> {
    let failed = |error: String| {
        vec![Action::Notice {
            level: NoticeLevel::Error,
            text: format!("Failed to paste from clipboard: {error}"),
        }]
    };
    let path_strings: Vec<String> = paths
        .iter()
        .map(|path| path.display().to_string())
        .collect();
    let image_count = paths
        .iter()
        .filter(|path| paste::has_image_extension(path))
        .count();
    if !context.shell && image_count > 0 {
        if !context.takes_images {
            return match file_paths_text(
                &path_strings,
                context.shell,
                context.before,
                context.after,
            ) {
                Ok(text) => vec![
                    Action::Notice {
                        level: NoticeLevel::Warning,
                        text: "This model cannot take images: the pasted path stays text."
                            .to_string(),
                    },
                    Action::Editor(EditorAction::InsertStr(text)),
                ],
                Err(error) => failed(error),
            };
        }
        return match file_paths_text(&path_strings, true, context.before, context.after) {
            Ok(text) => vec![
                Action::Editor(EditorAction::InsertStr(text)),
                Action::Notice {
                    level: NoticeLevel::Info,
                    text: image_attach_notice(image_count),
                },
            ],
            Err(error) => failed(error),
        };
    }
    match file_paths_text(&path_strings, context.shell, context.before, context.after) {
        Ok(text) => vec![Action::Editor(EditorAction::InsertStr(text))],
        Err(error) => failed(error),
    }
}

/// Pure routing for a clipboard PNG screenshot path (`Ctrl+V`).
fn clipboard_image_path_actions(path: String, context: &PasteContext) -> Vec<Action> {
    match file_paths_text(&[path], true, context.before, context.after) {
        Ok(text) => vec![
            Action::Editor(EditorAction::InsertStr(text)),
            Action::Notice {
                level: NoticeLevel::Info,
                text: image_attach_notice(1),
            },
        ],
        Err(error) => vec![Action::Notice {
            level: NoticeLevel::Error,
            text: format!("Failed to paste from clipboard: {error}"),
        }],
    }
}

/// Pure routing for plain clipboard text (`Ctrl+V`): goes through `EditorAction::Paste` so control/ANSI bytes
/// are sanitized and large pastes fold into `[paste #1 +N lines]`.
fn clipboard_text_actions(text: String) -> Vec<Action> {
    if text.is_empty() {
        Vec::new()
    } else {
        vec![Action::Editor(EditorAction::Paste(text))]
    }
}

/// Ctrl+V, on a blocking task (`Effect::PasteClipboard`): an image the Linux helpers find (`wl-paste`, `xclip`, WSL's
/// PowerShell: `clipboard::read_image`) or file paths on the clipboard (a Finder copy) are inserted as text; else an
/// image from `arboard` goes to a private temp file whose path is inserted (the host attaches it when the prompt is
/// sent); else the clipboard text goes through `EditorAction::Paste` (`handleClipboardPaste`). The temp file keeps the
/// helper's format (PNG, JPEG, GIF or WebP) and is a PNG when `arboard` hands over decoded pixels.
pub fn clipboard_paste(context: &PasteContext) -> Vec<Action> {
    let failed = |error: String| {
        vec![Action::Notice {
            level: NoticeLevel::Error,
            text: format!("Failed to paste from clipboard: {error}"),
        }]
    };
    let helpers = crate::clipboard::read_image();
    if let ImageRead::Found(image) = &helpers {
        return clipboard_image_actions(&image.bytes, image.extension, context);
    }
    let mut clipboard = match arboard::Clipboard::new() {
        Ok(clipboard) => clipboard,
        Err(_) if helpers == ImageRead::Empty => {
            return vec![Action::Notice {
                level: NoticeLevel::Warning,
                text: "The clipboard holds no image.".to_string(),
            }];
        }
        Err(error) => return failed(error.to_string()),
    };
    if let Ok(paths) = clipboard.get().file_list()
        && !paths.is_empty()
    {
        return clipboard_file_list_actions(&paths, context);
    }
    // An empty answer from the helpers is final: `arboard` would read a stale X11 selection.
    if helpers != ImageRead::Empty
        && let Ok(image) = clipboard.get_image()
    {
        let (Ok(width), Ok(height)) = (u32::try_from(image.width), u32::try_from(image.height))
        else {
            return failed("the clipboard image is too large".to_string());
        };
        let Some(pixels) = image::RgbaImage::from_raw(width, height, image.bytes.into_owned())
        else {
            return failed("the clipboard image is malformed".to_string());
        };
        let mut png = Vec::new();
        if let Err(error) =
            pixels.write_to(&mut std::io::Cursor::new(&mut png), image::ImageFormat::Png)
        {
            return failed(error.to_string());
        }
        return clipboard_image_actions(&png, "png", context);
    }
    match clipboard.get_text() {
        Ok(text) => clipboard_text_actions(text),
        Err(error) => failed(error.to_string()),
    }
}

/// An image off the clipboard: to a private temp file whose path is inserted, or a notice when the model takes no
/// images.
fn clipboard_image_actions(bytes: &[u8], extension: &str, context: &PasteContext) -> Vec<Action> {
    if !context.takes_images {
        return vec![Action::Notice {
            level: NoticeLevel::Warning,
            text: "This model cannot take images: the pasted path stays text.".to_string(),
        }];
    }
    match write_private_temp(bytes, extension) {
        Ok(path) => clipboard_image_path_actions(path, context),
        Err(error) => vec![Action::Notice {
            level: NoticeLevel::Error,
            text: format!("Failed to paste from clipboard: {error}"),
        }],
    }
}

/// Writes `bytes` to `octocode-clipboard-<unique>.<extension>` in the temp dir, mode 0600, never overwriting.
fn write_private_temp(bytes: &[u8], extension: &str) -> Result<String, String> {
    use std::io::Write;
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_nanos());
    let path = std::env::temp_dir().join(format!(
        "octocode-clipboard-{}-{nanos}.{extension}",
        std::process::id()
    ));
    let mut options = std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = options.open(&path).map_err(|error| error.to_string())?;
    file.write_all(bytes).map_err(|error| error.to_string())?;
    Ok(path.display().to_string())
}

// ---- pointer ---------------------------------------------------------------------------------------------------

/// A pointer event on the editor: a click puts the cursor under the pointer (`handleEditorMouse`).
pub fn handle_pointer(view: &mut ViewState, event: &PointerEvent, store: &Store) -> Vec<Action> {
    let PointerEvent::Click {
        target: Target::Editor,
        pos,
    } = event
    else {
        return Vec::new();
    };
    let (visible_rows, text_origin, wrap_width, scroll) = (
        view.editor.visible_rows,
        view.editor.text_origin,
        view.editor.wrap_width,
        view.editor.scroll,
    );
    if visible_rows == 0
        || pos.y < text_origin.y
        || usize::from(pos.y - text_origin.y) >= visible_rows
    {
        return Vec::new();
    }
    let rows = view.editor.visual_rows(&store.editor, wrap_width.max(1));
    let index = scroll + usize::from(pos.y - text_origin.y);
    let Some(row) = rows.get(index) else {
        return Vec::new();
    };
    let column = usize::from(pos.x.saturating_sub(text_origin.x));
    let offset = store.editor.buffer.click_offset(row, column);
    vec![Action::Editor(EditorAction::SetCursor(offset))]
}

#[cfg(test)]
mod tests;
