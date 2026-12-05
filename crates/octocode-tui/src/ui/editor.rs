//! The prompt editor: the rounded box with its mode label, the buffer word-wrapped to the box, the cursor, the empty
//! prompt hint, scroll marks, and key, paste and pointer handling into `EditorAction`s.
//!
//! Ports `packages/tui/src/components/editor.ts` (frame, height cap,
//! scroll marks), `packages/coding-agent/src/octocode/ui/editor.ts` (the closed box `╭─╮ │ │ ╰─╯` at 24 columns or
//! more, the ` octocode ` / ` ! shell ` labels, the hint) and the input routing of `custom-editor.ts` and
//! `interactive-mode/input-handlers.ts` (escape chain, Ctrl+C, `?`, Shift+Tab, clipboard paste).
//!
//! The editor's data (buffer, history, kill ring, undo, pastes) is in `store/editor/`; here are the view, the editor
//! command map (`keymap`), the single-line input (`line`) and skill-word highlighting (`skill_words`).

pub mod keymap;
pub mod line;
pub mod skill_words;

use std::path::Path;
use std::time::{Duration, Instant};

use ratatui::buffer::Buffer;
use ratatui::crossterm::event::{KeyEvent, KeyEventKind};
use ratatui::layout::{Position, Rect};
use ratatui::style::{Modifier, Style};
use ratatui::text::{Line, Span};

use crate::keymap::{KeyContext, cmd};
use crate::protocol::RpcCommand;
use crate::store::{
    Action, EditorAction, EditorMode, NoticeLevel, Outgoing, OverlayAction, OverlayKind,
    PasteContext, Store,
};
use crate::text::str_width;
use crate::theme::Token;
use crate::ui::component::{Component, Ctx, KeyOutcome};
use crate::ui::interact::{Accepts, CursorHint, Region, Target};
use crate::ui::pointer::PointerEvent;
use crate::ui::{CursorRequest, ViewState, layers};

use self::keymap::{action_for, legacy_alias, shift_variant, typed_char};
use crate::store::editor::buffer::locate;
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
#[derive(Debug, Clone, Copy, Default)]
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

/// The scroll border: `" ↑ N more "` centred in `─`, shrinking to `"─── ↑ N more "`, then to an ellipsis
/// (`createScrollBorder`).
pub fn scroll_border(direction: char, hidden: usize, width: usize) -> String {
    let label = format!(" {direction} {hidden} more ");
    let label_width = str_width(&label);
    if label_width + 2 <= width {
        let left = (width - label_width) / 2;
        return format!(
            "{}{label}{}",
            "─".repeat(left),
            "─".repeat(width - left - label_width)
        );
    }
    let indicator = format!("─── {direction} {hidden} more ");
    let indicator_width = str_width(&indicator);
    if indicator_width <= width {
        return format!("{indicator}{}", "─".repeat(width - indicator_width));
    }
    let ellipsis = if width == 0 { "" } else { "…" };
    let room = width - str_width(ellipsis);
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
/// rule before, the label, the rule after. A label that does not fit is dropped.
pub fn labelled_rule(width: usize, label: &str) -> (usize, String, usize) {
    let room = width.saturating_sub(2);
    let label = if str_width(label) + 1 > room {
        ""
    } else {
        label
    };
    let gap = room.saturating_sub(str_width(label));
    (1, label.to_string(), gap + 1)
}

/// The empty-prompt hint for `width` columns: parts drop from the end until it fits; the first is cut last.
pub fn hint_text(width: usize) -> String {
    for count in (2..=HINT_PARTS.len()).rev() {
        let text = HINT_PARTS[..count].join(" · ");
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
            let mut spans = vec![Span::styled("─".repeat(before), style)];
            if !label.is_empty() {
                spans.push(Span::styled(label, ctx.theme.style(token)));
            }
            spans.push(Span::styled("─".repeat(after), style));
            spans
        }
        None => vec![Span::styled("─".repeat(width), style)],
    }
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
                "cleared · ↑ restores · "
            } else {
                ""
            };
            format!(
                "{restore}{} again to exit",
                ctx.store.keymap.shortcut_text(cmd::CLEAR)
            )
        })
    }
}

/// `word → skill` for the word at the cursor (`octocode/ui/editor.ts` `wordHint`).
fn skill_hint(store: &Store) -> Option<String> {
    let buffer = &store.editor.buffer;
    let text = buffer.text();
    let cursor = buffer.cursor().min(text.len());
    let line_start = text[..cursor].rfind('\n').map_or(0, |at| at + 1);
    let line_end = text[cursor..]
        .find('\n')
        .map_or(text.len(), |at| cursor + at);
    let column = text[line_start..cursor].chars().count();
    skill_words::hint_at(&text[line_start..line_end], column, &store.session.commands)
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
        // The box is `accent`; a `!` draft keeps the shell tone (`borderTint`).
        let border = if mode == EditorMode::Prompt {
            Token::Accent
        } else {
            Token::BashMode
        };
        let border_style = theme.style(border);

        // Layout, scroll and the visible window (`editor.ts:155-184`).
        let rows = editor.visual_rows(usize::from(geometry.wrap));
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
        // the mode label in the rule; a running status that has no width leaves the plain rule (no label).
        let inner = usize::from(geometry.inner);
        let top_spans =
            if let Some(spans) = super::working::top_border(ctx, inner, scroll, border_style) {
                spans
            } else if scroll > 0 {
                vec![Span::styled(
                    scroll_border('↑', scroll, inner),
                    border_style,
                )]
            } else if geometry.boxed && !super::working::is_active(ctx) {
                let (label, token) = match mode {
                    EditorMode::Prompt => (" octocode ", Token::Accent),
                    EditorMode::Shell => (" ! shell ", Token::BashMode),
                    EditorMode::ShellNoContext => (" !! shell · no context ", Token::BashMode),
                };
                rule_line(ctx, border, inner, Some((label, token)))
            } else {
                rule_line(ctx, border, inner, None)
            };
        let bottom_spans = if below > 0 {
            vec![Span::styled(scroll_border('↓', below, inner), border_style)]
        } else if geometry.boxed
            && let Some(note) = Self::exit_note(ctx, view).or_else(|| skill_hint(ctx.store))
        {
            rule_line(
                ctx,
                border,
                inner,
                Some((&format!(" {note} "), Token::Muted)),
            )
        } else {
            rule_line(ctx, border, inner, None)
        };
        let bottom_y = area.y + area.height - 1;
        let (top_left, top_right, bottom_left, bottom_right) = if geometry.boxed {
            ("╭─", "─╮", "╰─", "─╯")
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
        for index in 0..usize::from(area.height - 2) {
            let y = first_row + u16::try_from(index).unwrap_or(0);
            if geometry.boxed {
                buf.set_stringn(area.x, y, "│", 1, border_style);
                buf.set_stringn(area.x + area.width - 1, y, "│", 1, border_style);
            }
            let Some(row) = rows.get(scroll + index).filter(|_| index < shown) else {
                continue;
            };
            let text = &editor.buffer.text()[row.start..row.end];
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
            // Reverse video marks the cursor unless the terminal's own cursor stands there: only while focused with
            // `showHardwareCursor` (`resolveFakeCursors`); unfocused, the cell stays reversed as in Node.
            let hardware = ctx.focused && ctx.store.session.meta.settings.show_hardware_cursor;
            let cursor_style = if hardware {
                Style::default()
            } else {
                Style::default().add_modifier(Modifier::REVERSED)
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
            // The suggestion's untyped rest, dimmed after the cursor cell.
            if let Some(rest) = ctx
                .store
                .extension
                .ghost(editor.buffer.text(), editor.buffer.cursor())
            {
                let from = cursor_x.saturating_add(1);
                let room = usize::from(right.saturating_sub(from));
                if room > 0 {
                    buf.set_stringn(from, cursor_y, rest, room, theme.style(Token::Dim));
                }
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

/// Ctrl+C: stops a run like Esc, else clears the draft; a second within a second exits (`handleCtrlC`).
fn ctrl_c(view: &mut ViewState, store: &Store, now: Instant) -> KeyOutcome {
    let again = view
        .last_ctrl_c
        .is_some_and(|at| now.saturating_duration_since(at) < EXIT_PRESS_WINDOW);
    if again {
        view.last_ctrl_c = None;
        return KeyOutcome::action(Action::Quit);
    }
    view.last_ctrl_c = Some(now);
    view.ctrl_c_cleared = false;
    match abort_actions(view, store, now) {
        Some(actions) => KeyOutcome::Consumed(actions),
        None if store.editor.is_empty() => KeyOutcome::consumed(),
        // The store records the cleared draft in history (`EditorAction::Clear`).
        None => {
            view.ctrl_c_cleared = true;
            KeyOutcome::action(Action::Editor(EditorAction::Clear))
        }
    }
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
        if view.editor.burst_detection && view.editor.burst.in_burst(now) {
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

    // One read of ESC ESC is two presses in Node (`double-escape.ts`), but crossterm already folds those bytes into a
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

/// The text around the cursor that a ctrl+v file list is spaced from.
fn paste_context(store: &Store) -> PasteContext {
    let buffer = &store.editor.buffer;
    let text = buffer.text();
    let cursor = buffer.cursor().min(text.len());
    PasteContext {
        shell: store.editor.mode() != EditorMode::Prompt,
        before: text[..cursor].chars().next_back().filter(|ch| *ch != '\n'),
        after: text[cursor..].chars().next().filter(|ch| *ch != '\n'),
    }
}

/// Ctrl+V, on a blocking task (`Effect::PasteClipboard`): file paths on the clipboard (a Finder copy) are inserted as
/// text; else an image goes to a private temp file whose path is inserted (the host attaches it when the prompt is
/// sent); else the clipboard text is inserted (`handleClipboardPaste`). The temp file is always a PNG: the clipboard
/// hands over decoded pixels.
pub fn clipboard_paste(context: &PasteContext) -> Vec<Action> {
    let failed = |error: String| {
        vec![Action::Notice {
            level: NoticeLevel::Error,
            text: format!("Failed to paste from clipboard: {error}"),
        }]
    };
    let mut clipboard = match arboard::Clipboard::new() {
        Ok(clipboard) => clipboard,
        Err(error) => return failed(error.to_string()),
    };
    if let Ok(paths) = clipboard.get().file_list()
        && !paths.is_empty()
    {
        let paths: Vec<String> = paths
            .iter()
            .map(|path| path.display().to_string())
            .collect();
        return match file_paths_text(&paths, context.shell, context.before, context.after) {
            Ok(text) => vec![Action::Editor(EditorAction::InsertStr(text))],
            Err(error) => failed(error),
        };
    }
    if let Ok(image) = clipboard.get_image() {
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
        return match write_private_temp(&png) {
            Ok(path) => vec![Action::Editor(EditorAction::InsertStr(path))],
            Err(error) => failed(error),
        };
    }
    match clipboard.get_text() {
        Ok(text) if !text.is_empty() => vec![Action::Editor(EditorAction::InsertStr(text))],
        Ok(_) => Vec::new(),
        Err(error) => failed(error.to_string()),
    }
}

/// Writes `bytes` to `octocode-clipboard-<unique>.png` in the temp dir, mode 0600, never overwriting.
fn write_private_temp(bytes: &[u8]) -> Result<String, String> {
    use std::io::Write;
    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| elapsed.as_nanos());
    let path = std::env::temp_dir().join(format!(
        "octocode-clipboard-{}-{nanos}.png",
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
    let state = &view.editor;
    if state.visible_rows == 0
        || pos.y < state.text_origin.y
        || usize::from(pos.y - state.text_origin.y) >= state.visible_rows
    {
        return Vec::new();
    }
    let rows = store
        .editor
        .visual_rows(usize::from(state.wrap_width.max(1)));
    let index = state.scroll + usize::from(pos.y - state.text_origin.y);
    let Some(row) = rows.get(index) else {
        return Vec::new();
    };
    let column = usize::from(pos.x.saturating_sub(state.text_origin.x));
    let offset = store.editor.buffer.click_offset(row, column);
    vec![Action::Editor(EditorAction::SetCursor(offset))]
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::reduce;
    use crate::theme::Theme;
    use ratatui::crossterm::event::{KeyCode, KeyModifiers};

    struct Fixture {
        store: Store,
        view: ViewState,
        theme: Theme,
    }

    impl Fixture {
        fn new(rows: u16) -> Self {
            let mut store = Store::new();
            store.app.rows = rows;
            Self {
                store,
                view: ViewState::new(),
                theme: Theme::default(),
            }
        }

        fn render(&mut self, width: u16) -> Buffer {
            let ctx = Ctx::new(&self.store, &self.theme, Instant::now(), 0.0);
            let height = Editor.desired_height(&ctx, width);
            let area = Rect::new(0, 0, width, height);
            let mut buf = Buffer::empty(area);
            self.view.interact = Default::default();
            Editor.render(&ctx, area, &mut buf, &mut self.view);
            buf
        }

        fn text(&mut self, text: &str) {
            self.apply(vec![Action::Editor(EditorAction::SetText(
                text.to_string(),
            ))]);
        }

        fn apply(&mut self, actions: Vec<Action>) {
            for action in actions {
                reduce(&mut self.store, action);
            }
        }

        fn key_at(
            &mut self,
            code: KeyCode,
            mods: KeyModifiers,
            kind: KeyEventKind,
            now: Instant,
        ) -> Vec<Action> {
            let event = KeyEvent::new_with_kind(code, mods, kind);
            match handle_key_at(&mut self.view, &event, &self.store, now) {
                KeyOutcome::Consumed(actions) => {
                    self.apply(actions.clone());
                    actions
                }
                KeyOutcome::Pass => Vec::new(),
            }
        }

        fn key(&mut self, code: KeyCode, mods: KeyModifiers) -> Vec<Action> {
            self.key_at(code, mods, KeyEventKind::Press, Instant::now())
        }

        fn type_str(&mut self, text: &str) {
            for ch in text.chars() {
                self.key(KeyCode::Char(ch), KeyModifiers::NONE);
            }
        }
    }

    #[test]
    fn a_frame_wraps_the_draft_once_and_an_edit_or_a_new_width_wraps_it_again() {
        let mut fixture = Fixture::new(40);
        fixture.text("alpha beta gamma delta epsilon zeta eta theta iota kappa");
        let start = fixture.store.editor.row_builds();
        fixture.render(20);
        assert_eq!(
            fixture.store.editor.row_builds() - start,
            1,
            "size and draw share one wrap"
        );
        fixture.render(20);
        assert_eq!(
            fixture.store.editor.row_builds() - start,
            1,
            "a still frame wraps nothing"
        );
        fixture.render(30);
        assert_eq!(
            fixture.store.editor.row_builds() - start,
            2,
            "a new width wraps again"
        );
        fixture.type_str("!");
        let narrow = rows(&fixture.render(30));
        assert_eq!(
            fixture.store.editor.row_builds() - start,
            3,
            "an edit wraps again"
        );
        assert!(
            narrow.iter().any(|row| row.contains("kappa!")),
            "{narrow:?}"
        );
        let wrapped = fixture.store.editor.buffer.visual_lines(26);
        assert_eq!(
            *fixture.store.editor.visual_rows(26),
            wrapped,
            "the memo holds what a wrap gives"
        );
    }

    /// A still frame with a 10,000-line draft: `cargo test -p octocode-tui ten_thousand_line_draft -- --ignored
    /// --nocapture`. Prints the wrapped-row builds a frame costs and the wall time of 100 frames.
    #[test]
    #[ignore = "measurement, run explicitly"]
    fn ten_thousand_line_draft_frame_cost() {
        let mut fixture = Fixture::new(40);
        let text = (0..10_000)
            .map(|line| format!("line {line} of a long draft with some words to wrap"))
            .collect::<Vec<_>>()
            .join("\n");
        fixture.text(&text);
        fixture.render(80);
        let before = fixture.store.editor.row_builds();
        fixture.render(80);
        let passes = fixture.store.editor.row_builds() - before;
        let start = Instant::now();
        for _ in 0..100 {
            fixture.render(80);
        }
        let total = start.elapsed();
        eprintln!(
            "10k-line draft: {passes} wrapped-row builds per frame, 100 frames in {total:?} ({:?} per frame)",
            total / 100
        );
    }

    /// The screen rows as text; the cell after a wide character belongs to it.
    fn rows(buf: &Buffer) -> Vec<String> {
        (0..buf.area.height)
            .map(|y| {
                let mut line = String::new();
                let mut x = 0;
                while x < buf.area.width {
                    let symbol = buf[(x, y)].symbol();
                    line.push_str(symbol);
                    x += u16::try_from(str_width(symbol).max(1)).unwrap_or(1);
                }
                line
            })
            .collect()
    }

    #[test]
    fn draws_the_closed_box_with_its_label_and_hint() {
        let mut fixture = Fixture::new(30);
        let screen = rows(&fixture.render(60));
        assert_eq!(screen.len(), 3);
        assert!(screen[0].starts_with("╭── octocode ─"), "{}", screen[0]);
        assert!(screen[0].ends_with("──╮"));
        assert!(screen[1].starts_with("│ ") && screen[1].ends_with(" │"));
        assert!(screen[1].contains("Ask about any code · / commands · @ files · ! shell"));
        assert!(screen[2].starts_with("╰─") && screen[2].ends_with("─╯"));
        // The hint drops parts from the end to fit.
        let narrow = rows(&fixture.render(40));
        assert!(narrow[1].contains("Ask about any code · / commands"));
        assert!(!narrow[1].contains("@ files"));
        // Typing removes it.
        fixture.type_str("x");
        assert!(!rows(&fixture.render(60))[1].contains("Ask about"));
    }

    #[test]
    fn below_24_columns_plain_rules_remain() {
        let mut fixture = Fixture::new(30);
        let screen = rows(&fixture.render(20));
        assert_eq!(screen[0], "─".repeat(20));
        assert_eq!(screen[2], "─".repeat(20));
        assert!(!screen[1].contains("Ask about"));
        let boxed = rows(&fixture.render(24));
        assert!(boxed[0].starts_with("╭─"));
    }

    #[test]
    fn shell_drafts_are_labelled_and_tinted() {
        let mut fixture = Fixture::new(30);
        fixture.text("!ls");
        let buf = fixture.render(60);
        assert!(rows(&buf)[0].contains(" ! shell "));
        let expected = fixture.theme.style(Token::BashMode).fg;
        assert_eq!(buf[(0, 0)].style().fg, expected);
        fixture.text("!!ls");
        assert!(rows(&fixture.render(60))[0].contains(" !! shell · no context "));
        fixture.text("hi");
        assert_eq!(
            fixture.render(60)[(0, 0)].style().fg,
            fixture.theme.style(Token::Accent).fg
        );
    }

    #[test]
    fn wraps_words_and_wide_characters_inside_the_box() {
        let mut fixture = Fixture::new(40);
        fixture.text("hello wide world 你好世界 and more words after that");
        for width in [24u16, 30, 60] {
            let screen = rows(&fixture.render(width));
            assert!(screen.len() >= 3);
            for line in &screen {
                assert_eq!(str_width(line), usize::from(width), "{line:?}");
            }
        }
        let screen = rows(&fixture.render(24));
        assert!(screen[1].contains("hello"));
        assert!(screen.iter().any(|line| line.contains("好世界")));
        // The box grows with the text up to the row cap, then scrolls.
        let ctx_rows = screen.len();
        fixture.text(&"word ".repeat(100));
        assert!(rows(&fixture.render(24)).len() > ctx_rows);
    }

    #[test]
    fn long_drafts_scroll_with_marks_in_the_borders() {
        let mut fixture = Fixture::new(24);
        let text = (0..12)
            .map(|n| format!("line {n}"))
            .collect::<Vec<_>>()
            .join("\n");
        fixture.text(&text);
        let screen = rows(&fixture.render(40));
        // 30% of 24 rows is 7 text rows; the cursor is at the end.
        assert_eq!(screen.len(), 9);
        assert!(screen[0].contains("↑ 5 more"), "{}", screen[0]);
        assert!(screen[1].contains("line 5"));
        assert!(screen[7].contains("line 11"));
        assert!(screen[8].starts_with("╰─") && !screen[8].contains("more"));
        fixture.apply(vec![Action::Editor(EditorAction::SetCursor(0))]);
        fixture.view.editor.scroll = 0;
        let screen = rows(&fixture.render(40));
        assert!(screen[0].contains("octocode"));
        assert!(screen[8].contains("↓ 5 more"), "{}", screen[8]);
        // At least five rows however short the terminal.
        let mut short = Fixture::new(10);
        short.text(&text);
        assert_eq!(rows(&short.render(40)).len(), 7);
    }

    #[test]
    fn a_running_status_takes_the_top_border_in_place_of_the_label() {
        let mut fixture = Fixture::new(30);
        fixture.store.session.streaming = true;
        fixture.store.status.working = Some(crate::store::status::Working {
            run_id: None,
            started: Instant::now(),
            started_wall: None,
        });
        let screen = rows(&fixture.render(60));
        assert_eq!(screen.len(), 3, "no row of its own above the box");
        assert!(screen[0].starts_with("╭──"), "{}", screen[0]);
        assert!(
            screen[0].contains("Working (0s)") && screen[0].ends_with("──╮"),
            "{}",
            screen[0]
        );
        assert!(!screen[0].contains("octocode"), "{}", screen[0]);
        // Scrolled-off rows show as the overflow label next to it.
        let text = (0..12)
            .map(|n| format!("line {n}"))
            .collect::<Vec<_>>()
            .join("\n");
        fixture.text(&text);
        let screen = rows(&fixture.render(60));
        assert!(
            screen[0].contains("Working")
                && screen[0].contains(" ↑ ")
                && screen[0].contains(" more "),
            "{}",
            screen[0]
        );
        // The run ends: the label returns.
        fixture.store.session.streaming = false;
        fixture.store.status.working = None;
        fixture.view.editor.scroll = 0;
        fixture.apply(vec![Action::Editor(EditorAction::SetCursor(0))]);
        assert!(rows(&fixture.render(60))[0].contains("octocode"));
        // The phase line (no run of the session's own) has its own row above: the border keeps its label.
        fixture.text("");
        fixture.store.session.phase = Some(crate::protocol::Phase::Waiting(
            crate::protocol::PhaseWaiting {
                agents: 2,
                queued: 0,
                bash: 0,
                external: 0,
                names: None,
                words: Some("Waiting on 2 agents".to_string()),
            },
        ));
        let top = &rows(&fixture.render(60))[0];
        assert!(
            top.starts_with("╭── octocode ─") && !top.contains("Waiting"),
            "{top}"
        );
    }

    #[test]
    fn scroll_borders_shrink_to_fit() {
        assert_eq!(
            scroll_border('↑', 3, 20),
            format!("{}{}{}", "─".repeat(5), " ↑ 3 more ", "─".repeat(5))
        );
        assert_eq!(str_width(&scroll_border('↓', 12, 12)), 12);
        assert!(scroll_border('↓', 12, 12).starts_with("─── ↓ 12"));
        let tiny = scroll_border('↓', 12, 6);
        assert_eq!(str_width(&tiny), 6);
        assert!(tiny.ends_with('…'));
        assert_eq!(scroll_border('↓', 1, 0), "");
    }

    #[test]
    fn the_cursor_is_reverse_video_under_the_text_or_after_it() {
        let mut fixture = Fixture::new(30);
        fixture.text("abc");
        let buf = fixture.render(40);
        assert!(
            buf[(5, 1)].modifier.contains(Modifier::REVERSED),
            "cursor after the text"
        );
        fixture.apply(vec![Action::Editor(EditorAction::Left)]);
        let buf = fixture.render(40);
        assert!(buf[(4, 1)].modifier.contains(Modifier::REVERSED));
        assert!(!buf[(5, 1)].modifier.contains(Modifier::REVERSED));
        assert!(fixture.view.cursor.is_some());
        // A wide character is reversed over both cells.
        fixture.text("你b");
        fixture.apply(vec![Action::Editor(EditorAction::Home)]);
        let buf = fixture.render(40);
        assert!(buf[(2, 1)].modifier.contains(Modifier::REVERSED));
        assert!(buf[(3, 1)].modifier.contains(Modifier::REVERSED));
    }

    #[test]
    fn the_cursor_stays_reversed_while_the_terminal_is_unfocused() {
        let mut fixture = Fixture::new(30);
        fixture.text("abc");
        fixture.store.app.focused = false;
        let buf = fixture.render(40);
        assert!(buf[(5, 1)].modifier.contains(Modifier::REVERSED));
        assert!(!buf[(5, 1)].modifier.contains(Modifier::UNDERLINED));
        assert!(
            fixture.view.cursor.is_none(),
            "no hardware cursor unfocused"
        );
        // Focused with the terminal's own cursor shown, the cell is left plain and the cursor is placed.
        fixture.store.app.focused = true;
        fixture.store.session.meta.settings.show_hardware_cursor = true;
        let buf = fixture.render(40);
        assert!(!buf[(5, 1)].modifier.contains(Modifier::REVERSED));
        assert_eq!(
            fixture.view.cursor.map(|cursor| cursor.position),
            Some(Position { x: 5, y: 1 })
        );
    }

    #[test]
    fn the_hint_outlives_notices_and_leaves_with_the_conversation() {
        let mut fixture = Fixture::new(30);
        fixture
            .store
            .notice(NoticeLevel::Warning, "Using the fallback model");
        assert!(rows(&fixture.render(60))[1].contains("Ask about any code"));
        // A run hides it, and so does a message.
        fixture.store.session.streaming = true;
        assert!(!rows(&fixture.render(60))[1].contains("Ask about"));
        fixture.store.session.streaming = false;
        let message: crate::protocol::Message = serde_json::from_value(serde_json::json!({
            "id": "m1", "role": "user", "text": "hi", "complete": true
        }))
        .expect("a message");
        let key = fixture.store.transcript.key_after_last();
        fixture.store.transcript.upsert(
            crate::store::CellId::Message("m1".to_string()),
            key,
            crate::store::CellBody::Message(Box::new(message)),
        );
        assert!(!rows(&fixture.render(60))[1].contains("Ask about"));
    }

    #[test]
    fn the_hint_keeps_inside_the_box_with_padding() {
        let mut fixture = Fixture::new(30);
        fixture.store.session.meta.settings.editor_padding_x = 3;
        for width in [24u16, 30, 60] {
            let screen = rows(&fixture.render(width));
            assert!(screen[1].ends_with(" │"), "{width}: {:?}", screen[1]);
            assert!(screen[1].contains("Ask about"), "{width}: {:?}", screen[1]);
            assert_eq!(str_width(&screen[1]), usize::from(width));
        }
    }

    #[test]
    fn clicks_on_a_marker_wider_than_the_row_land_on_its_start() {
        let mut fixture = Fixture::new(30);
        let big = (0..40)
            .map(|n| format!("line {n}"))
            .collect::<Vec<_>>()
            .join("\n");
        fixture.apply(vec![Action::Editor(EditorAction::Paste(big))]);
        fixture.type_str("z");
        // At 24 columns the text wraps to 19: `[paste #1 +40 lines]` (20 wide) takes two rows.
        let screen = rows(&fixture.render(24));
        assert!(screen.len() >= 4, "{screen:?}");
        let click = |x, y| PointerEvent::Click {
            target: Target::Editor,
            pos: Position { x, y },
        };
        for (x, y) in [(3, 1), (10, 1), (2, 2), (4, 2)] {
            let actions = handle_pointer(&mut fixture.view, &click(x, y), &fixture.store);
            assert_eq!(
                actions,
                vec![Action::Editor(EditorAction::SetCursor(0))],
                "({x}, {y})"
            );
        }
        // The text after the marker on its last row is still addressable.
        let marker = "[paste #1 +40 lines]".len();
        let after = screen[2].find('z').map(|at| str_width(&screen[2][..at]));
        let column = u16::try_from(after.unwrap_or(0)).unwrap_or(0);
        let actions = handle_pointer(&mut fixture.view, &click(column, 2), &fixture.store);
        assert_eq!(
            actions,
            vec![Action::Editor(EditorAction::SetCursor(marker))]
        );
    }

    /// Ctrl+C on a draft clears it and says how to get it back; on an empty editor only the exit note shows.
    #[test]
    fn ctrl_c_on_a_draft_says_up_restores_it() {
        let mut fixture = Fixture::new(30);
        fixture.text("line one\nline two");
        fixture.key(KeyCode::Char('c'), KeyModifiers::CONTROL);
        assert!(fixture.store.editor.is_empty());
        let screen = rows(&fixture.render(60));
        assert!(
            screen
                .iter()
                .any(|row| row.contains(" cleared · ↑ restores · ctrl+c again to exit ")),
            "{screen:?}"
        );
        fixture.view.last_ctrl_c = None;
        fixture.key(KeyCode::Up, KeyModifiers::NONE);
        assert_eq!(fixture.store.editor.text(), "line one\nline two");
        fixture.apply(vec![Action::Editor(EditorAction::Clear)]);
        fixture.view.last_ctrl_c = None;
        let actions = fixture.key(KeyCode::Char('c'), KeyModifiers::CONTROL);
        assert!(actions.is_empty(), "{actions:?}");
        let screen = rows(&fixture.render(60));
        assert!(
            screen
                .iter()
                .any(|row| row.contains(" ctrl+c again to exit ") && !row.contains("cleared")),
            "{screen:?}"
        );
    }

    #[test]
    fn the_exit_note_takes_the_bottom_rule_for_a_second() {
        let mut fixture = Fixture::new(30);
        fixture.view.last_ctrl_c = Some(Instant::now());
        let screen = rows(&fixture.render(50));
        assert!(
            screen[2].contains(" ctrl+c again to exit "),
            "{}",
            screen[2]
        );
        let ctx = Ctx::new(&fixture.store, &fixture.theme, Instant::now(), 0.0);
        assert!(Editor.next_frame_in(&ctx, &fixture.view).is_some());
        fixture.view.last_ctrl_c = Some(Instant::now() - Duration::from_millis(1500));
        let screen = rows(&fixture.render(50));
        assert!(!screen[2].contains("again"));
        let ctx = Ctx::new(&fixture.store, &fixture.theme, Instant::now(), 0.0);
        assert_eq!(Editor.next_frame_in(&ctx, &fixture.view), None);
    }

    #[test]
    fn a_skill_word_at_the_cursor_names_its_skill_in_the_bottom_rule() {
        let mut fixture = Fixture::new(30);
        fixture.store.session.commands = vec![crate::protocol::CommandEntry {
            name: "octocode-debugging".to_string(),
            source: crate::protocol::CommandSource::Skill,
            triggers: vec!["crash".to_string()],
            ..Default::default()
        }];
        fixture.text("please debug");
        let screen = rows(&fixture.render(60));
        assert!(
            screen[2].contains(" debug → octocode-debugging "),
            "{}",
            screen[2]
        );
        // The ctrl+c note takes the rule first.
        fixture.view.last_ctrl_c = Some(Instant::now());
        let screen = rows(&fixture.render(60));
        assert!(screen[2].contains("again to exit"), "{}", screen[2]);
        fixture.view.last_ctrl_c = None;
        // Moving off the word clears it.
        fixture.apply(vec![Action::Editor(EditorAction::SetCursor(0))]);
        assert!(!rows(&fixture.render(60))[2].contains('→'));
    }

    #[test]
    fn clipboard_file_paths_are_joined_quoted_and_spaced_from_the_text_around_them() {
        let paths = ["/a/b.png".to_string(), "/a b/c.txt".to_string()];
        assert_eq!(
            file_paths_text(&paths, false, None, None).as_deref(),
            Ok("/a/b.png\n/a b/c.txt")
        );
        // A `!` draft takes them quoted on one line.
        assert_eq!(
            file_paths_text(&paths, true, None, None).as_deref(),
            Ok("/a/b.png '/a b/c.txt'")
        );
        // A space separates them from a word on either side, not from a blank.
        assert_eq!(
            file_paths_text(&paths[..1], false, Some('x'), Some('y')).as_deref(),
            Ok(" /a/b.png ")
        );
        assert_eq!(
            file_paths_text(&paths[..1], false, Some(' '), None).as_deref(),
            Ok("/a/b.png")
        );
        assert!(file_paths_text(&["/a\u{1b}b".to_string()], false, None, None).is_err());
    }

    #[test]
    fn ctrl_v_asks_for_the_clipboard_off_the_event_loop() {
        let mut fixture = Fixture::new(30);
        fixture.type_str("ab");
        fixture.apply(vec![Action::Editor(EditorAction::SetCursor(1))]);
        let context = PasteContext {
            shell: false,
            before: Some('a'),
            after: Some('b'),
        };
        // The key only asks: the clipboard is read where the effect runs, never in the key handler.
        assert_eq!(
            fixture.key(KeyCode::Char('v'), KeyModifiers::CONTROL),
            vec![Action::PasteClipboard(context.clone())]
        );
        assert_eq!(fixture.store.editor.buffer.text(), "ab");
        assert_eq!(
            crate::store::reduce(&mut fixture.store, Action::PasteClipboard(context.clone())),
            vec![crate::store::Effect::PasteClipboard(context)]
        );
    }

    #[test]
    fn clicks_place_the_cursor_on_the_grapheme_under_the_pointer() {
        let mut fixture = Fixture::new(30);
        fixture.text("ab\n你好");
        fixture.render(40);
        let region = fixture
            .view
            .interact
            .by_target(&Target::Editor)
            .map(|region| region.rect);
        assert!(region.is_some());
        let click = |x, y| PointerEvent::Click {
            target: Target::Editor,
            pos: Position { x, y },
        };
        // Row 0 is `ab`, columns start at x = 2.
        let actions = handle_pointer(&mut fixture.view, &click(3, 1), &fixture.store);
        assert_eq!(actions, vec![Action::Editor(EditorAction::SetCursor(1))]);
        // The second cell of a wide character belongs to it.
        let actions = handle_pointer(&mut fixture.view, &click(5, 2), &fixture.store);
        assert_eq!(actions, vec![Action::Editor(EditorAction::SetCursor(6))]);
        // Past the end of the row: the end of the text.
        let actions = handle_pointer(&mut fixture.view, &click(30, 1), &fixture.store);
        assert_eq!(actions, vec![Action::Editor(EditorAction::SetCursor(2))]);
        // Outside the text rows nothing moves.
        assert!(handle_pointer(&mut fixture.view, &click(3, 0), &fixture.store).is_empty());
    }

    #[test]
    fn typing_moves_and_the_question_mark_follow_the_node_rules() {
        let mut fixture = Fixture::new(30);
        let opened = fixture.key(KeyCode::Char('?'), KeyModifiers::SHIFT);
        assert!(matches!(
            opened.as_slice(),
            [Action::Overlay(OverlayAction::Open(OverlayKind::Hotkeys))]
        ));
        assert!(fixture.store.editor.is_empty());
        fixture.type_str("why");
        fixture.key(KeyCode::Char('?'), KeyModifiers::SHIFT);
        assert_eq!(fixture.store.editor.text(), "why?");
        // Shift+Space types a space; an Alt chord inserts nothing.
        fixture.key(KeyCode::Char(' '), KeyModifiers::SHIFT);
        fixture.key(KeyCode::Char('z'), KeyModifiers::ALT);
        assert_eq!(fixture.store.editor.text(), "why? ");
    }

    #[test]
    fn enter_submits_but_a_trailing_backslash_makes_a_newline() {
        let mut fixture = Fixture::new(30);
        fixture.type_str("one\\");
        let actions = fixture.key(KeyCode::Enter, KeyModifiers::NONE);
        assert_eq!(actions.len(), 2);
        assert_eq!(fixture.store.editor.text(), "one\n");
        fixture.type_str("two");
        let actions = fixture.key(KeyCode::Enter, KeyModifiers::NONE);
        assert!(matches!(
            actions.as_slice(),
            [Action::Submit(crate::store::SubmitKind::Default)]
        ));
        let follow = fixture.key(KeyCode::Enter, KeyModifiers::ALT);
        assert!(matches!(
            follow.as_slice(),
            [Action::Submit(crate::store::SubmitKind::FollowUp)]
        ));
        // Shift+Enter and Ctrl+J are newlines.
        fixture.type_str("a");
        fixture.key(KeyCode::Enter, KeyModifiers::SHIFT);
        fixture.key(KeyCode::Char('j'), KeyModifiers::CONTROL);
        assert_eq!(fixture.store.editor.text(), "a\n\n");
    }

    #[test]
    fn a_burst_of_keys_ending_in_enter_is_a_paste() {
        let mut fixture = Fixture::new(30);
        let start = Instant::now();
        // Off by default: Enter submits.
        for (n, ch) in "abcdefgh".chars().enumerate() {
            fixture.key_at(
                KeyCode::Char(ch),
                KeyModifiers::NONE,
                KeyEventKind::Press,
                start + Duration::from_millis(n as u64),
            );
        }
        let actions = fixture.key_at(
            KeyCode::Enter,
            KeyModifiers::NONE,
            KeyEventKind::Press,
            start + Duration::from_millis(9),
        );
        assert!(matches!(actions.as_slice(), [Action::Submit(_)]));
        fixture.view.editor.burst_detection = true;
        for (n, ch) in "abcdefgh".chars().enumerate() {
            fixture.key_at(
                KeyCode::Char(ch),
                KeyModifiers::NONE,
                KeyEventKind::Press,
                start + Duration::from_millis(100 + n as u64),
            );
        }
        fixture.key_at(
            KeyCode::Enter,
            KeyModifiers::NONE,
            KeyEventKind::Press,
            start + Duration::from_millis(109),
        );
        assert_eq!(fixture.store.editor.text(), "abcdefgh\n");
        // A human pause then Enter submits.
        let actions = fixture.key_at(
            KeyCode::Enter,
            KeyModifiers::NONE,
            KeyEventKind::Press,
            start + Duration::from_millis(900),
        );
        assert!(matches!(actions.as_slice(), [Action::Submit(_)]));
    }

    #[test]
    fn the_escape_chain() {
        let mut fixture = Fixture::new(30);
        let start = Instant::now();
        let esc = |fixture: &mut Fixture, at: Duration| {
            fixture.key_at(
                KeyCode::Esc,
                KeyModifiers::NONE,
                KeyEventKind::Press,
                start + at,
            )
        };
        // Empty editor: one Esc does nothing, a second within 500 ms opens the tree (the default).
        assert!(esc(&mut fixture, Duration::ZERO).is_empty());
        let second = esc(&mut fixture, Duration::from_millis(300));
        assert!(matches!(
            second.as_slice(),
            [Action::Overlay(OverlayAction::Open(
                OverlayKind::TreePicker
            ))]
        ));
        // A third press starts over.
        assert!(esc(&mut fixture, Duration::from_millis(400)).is_empty());
        // Presses further apart than 500 ms are no gesture.
        assert!(esc(&mut fixture, Duration::from_millis(1500)).is_empty());
        // `fork` and `none`.
        fixture.store.session.meta.settings.double_escape_action = "fork".to_string();
        esc(&mut fixture, Duration::from_millis(3000));
        let fork = esc(&mut fixture, Duration::from_millis(3100));
        assert!(matches!(
            fork.as_slice(),
            [Action::Overlay(OverlayAction::Open(
                OverlayKind::ForkPicker
            ))]
        ));
        fixture.store.session.meta.settings.double_escape_action = "none".to_string();
        esc(&mut fixture, Duration::from_millis(5000));
        assert!(esc(&mut fixture, Duration::from_millis(5100)).is_empty());
        // A draft is left alone, shell mode is left by Esc.
        fixture.store.session.meta.settings.double_escape_action = "tree".to_string();
        fixture.text("!ls");
        esc(&mut fixture, Duration::from_millis(7000));
        assert!(fixture.store.editor.is_empty());
        fixture.type_str("draft");
        esc(&mut fixture, Duration::from_millis(8000));
        assert!(esc(&mut fixture, Duration::from_millis(8100)).is_empty());
        assert_eq!(fixture.store.editor.text(), "draft");
    }

    #[test]
    fn an_alt_escape_chord_is_no_double_escape() {
        let mut fixture = Fixture::new(30);
        let start = Instant::now();
        // Kitty reports Alt+Esc as a chord; Node binds nothing to it, so it neither interrupts nor opens the tree.
        let chord = fixture.key_at(KeyCode::Esc, KeyModifiers::ALT, KeyEventKind::Press, start);
        assert!(chord.is_empty(), "{chord:?}");
        let first = fixture.key_at(KeyCode::Esc, KeyModifiers::NONE, KeyEventKind::Press, start);
        assert!(first.is_empty());
        let second = fixture.key_at(
            KeyCode::Esc,
            KeyModifiers::NONE,
            KeyEventKind::Press,
            start + Duration::from_millis(100),
        );
        assert!(matches!(
            second.as_slice(),
            [Action::Overlay(OverlayAction::Open(
                OverlayKind::TreePicker
            ))]
        ));
    }

    #[test]
    fn a_legacy_ctrl_minus_undoes_and_a_legacy_ctrl_bracket_jumps() {
        let mut fixture = Fixture::new(30);
        fixture.type_str("ab cd");
        // Without the kitty protocol 0x1f arrives as Ctrl+7: Node's `ctrl+-`.
        fixture.key(KeyCode::Char('7'), KeyModifiers::CONTROL);
        assert_eq!(fixture.store.editor.text(), "ab");
        // ESC 0x1d is Alt+Ctrl+5: `ctrl+alt+]`, the backward jump.
        fixture.key(
            KeyCode::Char('5'),
            KeyModifiers::CONTROL | KeyModifiers::ALT,
        );
        fixture.key(KeyCode::Char('a'), KeyModifiers::NONE);
        assert_eq!(fixture.store.editor.buffer.cursor(), 0);
        assert_eq!(fixture.store.editor.text(), "ab");
    }

    /// Esc with `fixture`'s queue: the `clear_queue` request it sends, by id.
    fn escape_clear_request(fixture: &mut Fixture) -> String {
        let event = KeyEvent::new_with_kind(KeyCode::Esc, KeyModifiers::NONE, KeyEventKind::Press);
        let KeyOutcome::Consumed(actions) =
            handle_key_at(&mut fixture.view, &event, &fixture.store, Instant::now())
        else {
            panic!("Esc passed");
        };
        let mut cleared = None;
        for action in actions {
            for effect in reduce(&mut fixture.store, action) {
                if let crate::store::Effect::Send(crate::protocol::ClientFrame::Rpc {
                    id,
                    command: RpcCommand::ClearQueue,
                }) = effect
                {
                    cleared = Some(id);
                }
            }
        }
        cleared.expect("Esc sends clear_queue")
    }

    fn host(fixture: &mut Fixture, frame: serde_json::Value) {
        let frame: crate::protocol::HostFrame = serde_json::from_value(frame).expect("host frame");
        reduce(&mut fixture.store, Action::Host(frame));
    }

    #[test]
    fn a_stop_of_a_preparing_prompt_puts_what_it_withdrew_before_the_draft() {
        // No run id yet: Esc asks the host to stop the session's work, and its answer carries the withdrawn texts.
        for answer in [
            serde_json::json!({"withdrawn": ["first", "second"]}),
            serde_json::json!({"withdrawn": ["first", "second"], "extra": 1}),
        ] {
            let mut fixture = Fixture::new(30);
            fixture.store.session.session_id = "s1".to_string();
            fixture.store.session.phase = Some(crate::protocol::Phase::Working(
                crate::protocol::PhaseWorking {
                    activity: None,
                    words: None,
                },
            ));
            fixture.text("draft");
            let effects = reduce(&mut fixture.store, Action::Interrupt);
            let Some(crate::store::Effect::Send(crate::protocol::ClientFrame::Invoke {
                id,
                op,
                ..
            })) = effects.into_iter().next()
            else {
                panic!("no stop");
            };
            assert_eq!(op, crate::protocol::InvokeOp::StopActiveWork);
            host(
                &mut fixture,
                serde_json::json!({"type": "response", "id": id, "ok": true, "data": answer}),
            );
            assert_eq!(fixture.store.editor.text(), "first\n\nsecond\n\ndraft");
        }
        // An answer without texts (a null, an empty list) leaves the draft alone.
        for answer in [
            serde_json::Value::Null,
            serde_json::json!({"withdrawn": []}),
        ] {
            let mut fixture = Fixture::new(30);
            fixture.store.session.session_id = "s1".to_string();
            fixture.store.session.phase = Some(crate::protocol::Phase::Working(
                crate::protocol::PhaseWorking {
                    activity: None,
                    words: None,
                },
            ));
            fixture.text("draft");
            let effects = reduce(&mut fixture.store, Action::Interrupt);
            let Some(crate::store::Effect::Send(crate::protocol::ClientFrame::Invoke {
                id, ..
            })) = effects.into_iter().next()
            else {
                panic!("no stop");
            };
            host(
                &mut fixture,
                serde_json::json!({"type": "response", "id": id, "ok": true, "data": answer}),
            );
            assert_eq!(fixture.store.editor.text(), "draft");
            assert!(
                !fixture.store.transcript.visible().any(|cell| matches!(
                    &cell.body,
                    crate::store::transcript::CellBody::Notice(notice)
                        if notice.level == crate::store::transcript::NoticeLevel::Error
                )),
                "a null answer is accepted without an error"
            );
        }
    }

    #[test]
    fn escape_restores_every_queued_message_whole() {
        // Twelve queued: eleven in the session (one longer than a preview carries) and one the bridge holds.
        let long = "long ".repeat(400);
        let mut steering: Vec<String> = (1..=8).map(|n| format!("steer {n}")).collect();
        steering[2] = long.clone();
        let follow_up: Vec<String> = (1..=3).map(|n| format!("follow {n}")).collect();
        let held = "held during compaction".to_string();

        let mut fixture = Fixture::new(30);
        fixture.store.session.streaming = true;
        let item = |id: String, mode: &str, text: &String| {
            serde_json::json!({
                "id": id, "mode": mode, "text": text, "imageCount": 0, "source": "interactive", "carried": false
            })
        };
        let items: Vec<serde_json::Value> = steering
            .iter()
            .enumerate()
            .map(|(n, text)| item(format!("s{n}"), "steer", text))
            .chain(std::iter::once(item("held-1".to_string(), "steer", &held)))
            .chain(
                follow_up
                    .iter()
                    .enumerate()
                    .map(|(n, text)| item(format!("f{n}"), "followUp", text)),
            )
            .collect();
        host(
            &mut fixture,
            serde_json::json!({ "type": "host.queue", "items": items, "compacting": false }),
        );
        fixture.text("draft");

        let id = escape_clear_request(&mut fixture);
        assert_eq!(fixture.store.editor.text(), "draft");
        // The host's answer: its queues, then the held lines of each kind.
        let mut cleared = steering.clone();
        cleared.push(held.clone());
        host(
            &mut fixture,
            serde_json::json!({
                "type": "response", "id": id, "ok": true,
                "data": {"steering": cleared, "followUp": follow_up}
            }),
        );

        let mut expected = cleared;
        expected.extend(follow_up);
        assert_eq!(expected.len(), 12);
        expected.push("draft".to_string());
        let restored = fixture.store.editor.expanded_text();
        assert_eq!(restored, expected.join("\n\n"));
        assert!(restored.contains(long.trim_end()) && !restored.contains("preview shortened"));
    }

    #[test]
    fn escape_takes_back_a_line_only_the_bridge_holds() {
        let mut fixture = Fixture::new(30);
        host(
            &mut fixture,
            serde_json::json!({
                "type": "host.queue", "compacting": false,
                "items": [{"id": "held-1", "mode": "followUp", "text": "carried over", "imageCount": 0, "source": "interactive", "carried": true}]
            }),
        );
        let id = escape_clear_request(&mut fixture);
        host(
            &mut fixture,
            serde_json::json!({
                "type": "response", "id": id, "ok": true,
                "data": {"steering": [], "followUp": ["carried over"]}
            }),
        );
        assert_eq!(fixture.store.editor.text(), "carried over");
    }

    #[test]
    fn a_stop_that_withdrew_the_queue_puts_it_before_the_draft() {
        // The Stop reached the host before `clear_queue`: its receipt carries the session's messages.
        let mut fixture = Fixture::new(30);
        fixture.store.session.session_id = "s1".to_string();
        fixture.store.session.streaming = true;
        fixture.store.session.run_id = Some("run-1".to_string());
        fixture.text("draft");
        let effects = reduce(&mut fixture.store, Action::Interrupt);
        let Some(crate::store::Effect::Send(crate::protocol::ClientFrame::App { id, .. })) =
            effects.into_iter().next()
        else {
            panic!("no abort");
        };
        host(
            &mut fixture,
            serde_json::json!({
                "type": "response", "id": id, "ok": true,
                "data": {"id": id, "status": "completed", "withdrawn": ["first", "second"]}
            }),
        );
        assert_eq!(fixture.store.editor.text(), "first\n\nsecond\n\ndraft");
    }

    #[test]
    fn escape_interrupts_a_run_and_the_burst_after_it_is_no_gesture() {
        let mut fixture = Fixture::new(30);
        fixture.store.session.streaming = true;
        fixture.store.status.queue_view = crate::store::queue::QueueView::of_texts(&["next"], &[]);
        let start = Instant::now();
        let actions = fixture.key_at(KeyCode::Esc, KeyModifiers::NONE, KeyEventKind::Press, start);
        assert!(actions.contains(&Action::Interrupt));
        assert!(actions.contains(&Action::Send(Outgoing::Rpc(RpcCommand::ClearQueue))));
        // The previews are never what is restored: the text comes with the host's answer.
        assert_eq!(fixture.store.editor.text(), "");
        // The run stopped; Esc presses right after belong to the burst.
        fixture.store.session.streaming = false;
        fixture.store.status.queue_view = crate::store::queue::QueueView::default();
        fixture.apply(vec![Action::Editor(EditorAction::Clear)]);
        for step in [100, 250, 400] {
            let actions = fixture.key_at(
                KeyCode::Esc,
                KeyModifiers::NONE,
                KeyEventKind::Press,
                start + Duration::from_millis(step),
            );
            assert!(actions.is_empty(), "{actions:?}");
        }
    }

    #[test]
    fn ctrl_c_clears_or_interrupts_and_a_second_press_exits() {
        let mut fixture = Fixture::new(30);
        let start = Instant::now();
        fixture.type_str("draft");
        let first = fixture.key_at(
            KeyCode::Char('c'),
            KeyModifiers::CONTROL,
            KeyEventKind::Press,
            start,
        );
        assert!(fixture.store.editor.is_empty());
        assert!(
            first
                .iter()
                .any(|a| matches!(a, Action::Editor(EditorAction::Clear)))
        );
        let second = fixture.key_at(
            KeyCode::Char('c'),
            KeyModifiers::CONTROL,
            KeyEventKind::Press,
            start + Duration::from_millis(800),
        );
        assert_eq!(second, vec![Action::Quit]);
        // Further apart than a second it starts over.
        let late = fixture.key_at(
            KeyCode::Char('c'),
            KeyModifiers::CONTROL,
            KeyEventKind::Press,
            start + Duration::from_millis(3000),
        );
        assert!(!late.contains(&Action::Quit));
        // During a run the first press interrupts.
        fixture.store.session.streaming = true;
        let run = fixture.key_at(
            KeyCode::Char('c'),
            KeyModifiers::CONTROL,
            KeyEventKind::Press,
            start + Duration::from_millis(9000),
        );
        assert!(run.contains(&Action::Interrupt));
    }

    #[test]
    fn ctrl_d_exits_only_on_an_empty_editor() {
        let mut fixture = Fixture::new(30);
        assert!(
            fixture
                .key(KeyCode::Char('d'), KeyModifiers::CONTROL)
                .is_empty(),
            "passes to the global exit"
        );
        fixture.type_str("ab");
        fixture.key(KeyCode::Home, KeyModifiers::NONE);
        fixture.key(KeyCode::Char('d'), KeyModifiers::CONTROL);
        assert_eq!(fixture.store.editor.text(), "b");
    }

    #[test]
    fn shift_tab_cycles_the_permission_once_per_press() {
        let mut fixture = Fixture::new(30);
        let press = fixture.key(KeyCode::BackTab, KeyModifiers::SHIFT);
        assert!(matches!(
            press.as_slice(),
            [Action::Send(Outgoing::PermissionCycle)]
        ));
        let held = fixture.key_at(
            KeyCode::BackTab,
            KeyModifiers::SHIFT,
            KeyEventKind::Repeat,
            Instant::now(),
        );
        assert!(held.is_empty());
        let released = fixture.key_at(
            KeyCode::BackTab,
            KeyModifiers::SHIFT,
            KeyEventKind::Release,
            Instant::now(),
        );
        assert!(released.is_empty());
        // A held Ctrl+T is swallowed; a press passes on to the global toggle.
        let repeat = KeyEvent::new_with_kind(
            KeyCode::Char('t'),
            KeyModifiers::CONTROL,
            KeyEventKind::Repeat,
        );
        assert!(matches!(
            handle_key_at(&mut fixture.view, &repeat, &fixture.store, Instant::now()),
            KeyOutcome::Consumed(actions) if actions.is_empty()
        ));
        let press = KeyEvent::new(KeyCode::Char('t'), KeyModifiers::CONTROL);
        assert_eq!(
            handle_key_at(&mut fixture.view, &press, &fixture.store, Instant::now()),
            KeyOutcome::Pass
        );
    }

    #[test]
    fn jump_to_character_takes_the_next_key() {
        let mut fixture = Fixture::new(30);
        fixture.text("hello world");
        fixture.apply(vec![Action::Editor(EditorAction::Home)]);
        fixture.key(KeyCode::Char(']'), KeyModifiers::CONTROL);
        fixture.key(KeyCode::Char('o'), KeyModifiers::NONE);
        assert_eq!(fixture.store.editor.buffer.cursor(), 4);
        assert_eq!(fixture.store.editor.text(), "hello world");
        // The trigger again cancels; a control key cancels and acts.
        fixture.key(KeyCode::Char(']'), KeyModifiers::CONTROL);
        fixture.key(KeyCode::Char(']'), KeyModifiers::CONTROL);
        fixture.key(KeyCode::Char('o'), KeyModifiers::NONE);
        assert_eq!(fixture.store.editor.text(), "helloo world");
        fixture.key(
            KeyCode::Char(']'),
            KeyModifiers::CONTROL | KeyModifiers::ALT,
        );
        fixture.key(KeyCode::Char('h'), KeyModifiers::NONE);
        assert_eq!(fixture.store.editor.buffer.cursor(), 0);
    }

    #[test]
    fn a_shell_command_is_refused_while_another_runs() {
        let mut fixture = Fixture::new(30);
        fixture.text("!sleep 1");
        fixture.store.session.phase = Some(crate::protocol::Phase::Waiting(
            crate::protocol::PhaseWaiting {
                bash: 1,
                ..Default::default()
            },
        ));
        let actions = fixture.key(KeyCode::Enter, KeyModifiers::NONE);
        assert!(matches!(
            actions.as_slice(),
            [Action::Notice { level: NoticeLevel::Warning, text }] if text.contains("already running")
        ));
        assert_eq!(fixture.store.editor.text(), "!sleep 1");
        // Esc aborts that command (and nothing else).
        let esc = fixture.key(KeyCode::Esc, KeyModifiers::NONE);
        assert_eq!(
            esc,
            vec![Action::Send(Outgoing::Rpc(RpcCommand::AbortBash))]
        );
    }

    #[test]
    fn a_paste_of_image_paths_attaches_them_when_the_model_takes_images() {
        let dir = std::env::temp_dir().join(format!("octocode-tui-editor-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let image = dir.join("a b.png");
        let _ = std::fs::write(&image, b"png-bytes");
        let mut fixture = Fixture::new(30);
        fixture.store.session.meta.cwd = dir.display().to_string();
        let text = format!("'{}'", image.display());
        // Without image input the path stays text and a warning says why.
        let refused = handle_paste(&mut fixture.view, text.clone(), &fixture.store);
        assert!(matches!(
            &refused[0],
            Action::Notice {
                level: NoticeLevel::Warning,
                ..
            }
        ));
        assert_eq!(
            refused[1],
            Action::Editor(EditorAction::Paste(text.clone()))
        );
        fixture.store.session.model = Some(crate::protocol::Model {
            provider: "p".to_string(),
            id: "m".to_string(),
            name: "m".to_string(),
            input: vec!["text".to_string(), "image".to_string()],
            thinking_level: None,
            thinking_levels: None,
            billing: None,
            kind: None,
        });
        // With image input the paste becomes the quoted absolute path; the host attaches it at send, so nothing
        // uploads here (an upload too would attach the image twice).
        let actions = handle_paste(&mut fixture.view, text, &fixture.store);
        let quoted = paste::quote_if_needed(&image.display().to_string());
        assert_eq!(actions.len(), 2, "{actions:?}");
        assert_eq!(actions[0], Action::Editor(EditorAction::Paste(quoted)));
        assert!(
            matches!(&actions[1], Action::Notice { text, .. } if text == "1 image attaches when you send.")
        );
        assert!(
            !actions
                .iter()
                .any(|action| matches!(action, Action::Send(_)))
        );
        // Two dropped files are two paths and the plural status.
        let second = dir.join("b.jpg");
        let _ = std::fs::write(&second, b"jpg-bytes");
        let both = format!("'{}' {}", image.display(), second.display());
        let actions = handle_paste(&mut fixture.view, both, &fixture.store);
        assert!(
            matches!(&actions[1], Action::Notice { text, .. } if text == "2 images attach when you send.")
        );
        // Prose is an ordinary paste.
        let plain = handle_paste(&mut fixture.view, "just words".to_string(), &fixture.store);
        assert_eq!(
            plain,
            vec![Action::Editor(EditorAction::Paste(
                "just words".to_string()
            ))]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_viewport_follows_the_drawn_width_before_a_vertical_move() {
        let mut fixture = Fixture::new(30);
        fixture.text("abcdefghijklmnopqrstuvwxyz0123456789");
        fixture.render(24);
        assert_eq!(fixture.view.editor.wrap_width, 19);
        let actions = fixture.key(KeyCode::Up, KeyModifiers::NONE);
        assert_eq!(
            actions[0],
            Action::Editor(EditorAction::Viewport { width: 19 })
        );
        assert_eq!(fixture.store.editor.layout_width, 19);
        // Up moved to the row above, not to the line start.
        assert_eq!(fixture.store.editor.buffer.cursor(), 17);
    }

    #[test]
    fn markers_draw_as_one_unit_and_survive_narrow_widths() {
        let mut fixture = Fixture::new(30);
        let big = (0..40)
            .map(|n| format!("line {n}"))
            .collect::<Vec<_>>()
            .join("\n");
        fixture.apply(vec![Action::Editor(EditorAction::Paste(big))]);
        let wide = rows(&fixture.render(50));
        assert!(wide[1].contains("[paste #1 +40 lines]"));
        let narrow = rows(&fixture.render(24));
        assert!(narrow.len() >= 3);
        for line in &narrow {
            assert_eq!(str_width(line), 24);
        }
        fixture.apply(vec![Action::Editor(EditorAction::Backspace)]);
        assert!(fixture.store.editor.is_empty());
    }

    #[test]
    fn visual_rows_keeps_working_for_plain_callers() {
        let (rows, cursor) = visual_rows("abcdef\ngh", 9, 4);
        assert_eq!(rows, vec!["abcd", "ef", "gh"]);
        assert_eq!(cursor, (2, 2));
        let (_, start) = visual_rows("abc", 0, 10);
        assert_eq!(start, (0, 0));
    }
}
