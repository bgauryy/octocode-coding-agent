//! Queued messages above the editor (steering and follow-ups), and the queue list dialog.
//!
//! `QueueArea` is the pending-messages area: a
//! summary, the first 3 previews, `… N more queued` and a hint row, drawn from `host.queue`.
//! `QueueListLayer` is the list: the same snapshot supplies ids; edit holds the message through
//! `holdQueuedInput` / `releaseQueuedInput`, remove and move use `remove_queued` and `move_queued`. The editor binds Up
//! on an empty editor to `open_list` and Alt+Up to `restore_last`; both return an `Action` for its key outcome.

use std::cell::Cell;

use crate::ui::design::Stress as _;
use ratatui::buffer::Buffer;
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use ratatui::layout::{Position, Rect};
use ratatui::text::{Line, Span};
use ratatui::widgets::{Clear, Widget};
use serde_json::{Value, json};

use crate::keymap::{KeyContext, cmd, format_key_text};
use crate::protocol::{InvokeOp, QueueDirection, RpcCommand};
use crate::store::editor::buffer::{TextBuffer, locate};
use crate::store::queue::PREVIEWS;
use crate::store::status::{QueueAction, QueueMode, QueuedItem};
use crate::store::{Action, Outgoing, OverlayAction, OverlayKind, Store};
use crate::text::{plural, str_width, truncate_line};
use crate::theme::{Token, glyphs};
use crate::ui::component::{Component, Ctx, Hint, KeyOutcome, Layer};
use crate::ui::footer::parts::plain_row;
use crate::ui::interact::{Accepts, Region, Target};
use crate::ui::modals::list_kit::{
    VimStep, fit_hints, hint, hint_spans, key_text, move_key, vim_step,
};
use crate::ui::pointer::PointerEvent;
use crate::ui::{CursorRequest, ViewState};

/// Rows of the list shown at once; the window follows the selection.
const MAX_VISIBLE: usize = 8;
/// Rows of the inline editor shown at once.
const EDIT_ROWS: usize = 6;
/// The width under which the list title and counts shorten.
const NARROW: u16 = 48;

/// One line of a queued message (`oneLine`): terminal controls removed, each run of line breaks and tabs one space.
fn one_line(text: &str) -> String {
    let mut collapsed = String::with_capacity(text.len());
    let mut in_break = false;
    for ch in text.chars() {
        if matches!(ch, '\r' | '\n' | '\t' | '\u{2028}' | '\u{2029}') {
            if !in_break {
                collapsed.push(' ');
            }
            in_break = true;
        } else {
            collapsed.push(ch);
            in_break = false;
        }
    }
    plain_row(&collapsed)
}

/// The first key of a command as a hint prints it (`formatKeyText(getKeys(command)[0] ?? fallback)`).
fn first_key(store: &Store, command: &str, fallback: &str) -> String {
    let key = store
        .keymap
        .keys(command)
        .into_iter()
        .next()
        .unwrap_or_else(|| fallback.to_string());
    format_key_text(&key, store.keymap.platform())
}

/// Whether a list key is bound to a command of the list: the toggle key then gives way.
fn claimed(store: &Store, key: &str) -> bool {
    [
        cmd::SELECT_UP,
        cmd::SELECT_DOWN,
        cmd::SELECT_CONFIRM,
        cmd::SELECT_CANCEL,
    ]
    .iter()
    .any(|command| store.keymap.keys(command).iter().any(|bound| bound == key))
}

/// One row of the area (`TruncatedText(text, 1, 0)`): a column of padding each side, the text cut with `…` between.
fn padded(spans: Vec<Span<'static>>, width: u16) -> Line<'static> {
    let room = usize::from(width).saturating_sub(2).max(1);
    let mut out = vec![Span::raw(" ")];
    out.extend(truncate_line(&Line::from(spans), room).spans);
    truncate_line(&Line::from(out), usize::from(width))
}

/// The lines of the pending-messages area: nothing when nothing waits.
fn area_lines(ctx: &Ctx<'_>, width: u16) -> Vec<Line<'static>> {
    let store = ctx.store;
    let view = &store.status.queue_view;
    let Some(summary) = view.summary() else {
        return Vec::new();
    };
    let theme = ctx.theme;
    let mut lines = vec![Line::default()];
    lines.push(padded(
        vec![Span::styled(summary, theme.style(Token::Muted))],
        width,
    ));
    for (index, preview) in view.previews().take(PREVIEWS).enumerate() {
        lines.push(padded(
            vec![
                Span::styled(
                    format!("{}. {}: ", index + 1, preview.mode.label()),
                    theme.style(Token::Muted),
                ),
                Span::styled(one_line(preview.text), theme.style(Token::Text)),
            ],
            width,
        ));
    }
    if let Some(more) = view.overflow() {
        lines.push(padded(
            vec![Span::styled(more, theme.style(Token::Muted))],
            width,
        ));
    }
    let mut hints = Vec::new();
    if view.enter_sends() {
        hints.push(("enter".to_string(), "sends"));
    }
    hints.extend([
        (glyphs::set().arrow_up.to_string(), "manage"),
        (key_text(store, cmd::MESSAGE_DEQUEUE), "restores last"),
        (
            key_text(store, cmd::INTERRUPT),
            if store.session.streaming {
                "stops & restores"
            } else {
                "restores all"
            },
        ),
    ]);
    let mut spans = vec![Span::styled(
        format!("{} ", glyphs::set().reason),
        theme.style(Token::Muted),
    )];
    for (index, (key, label)) in hints.into_iter().enumerate() {
        if index > 0 {
            spans.push(crate::ui::design::sep(theme));
        }
        spans.push(Span::styled(key, theme.style(Token::Dim)));
        spans.push(Span::styled(format!(" {label}"), theme.style(Token::Muted)));
    }
    if view.waiting_for_compaction() {
        spans.push(Span::styled(
            format!("{}waiting for compaction", crate::theme::glyphs::set().sep),
            theme.style(Token::Dim),
        ));
    }
    lines.push(padded(spans, width));
    lines
}

/// The pending-messages area component.
pub struct QueueArea;

impl Component for QueueArea {
    fn desired_height(&self, ctx: &Ctx<'_>, _width: u16) -> u16 {
        let total = ctx.store.status.queue_view.total();
        // The list replaces the previews. Leaving them underneath shows a second,
        // partly covered copy of the same messages above a short list.
        if total == 0 || ctx.store.overlay.is_open(&OverlayKind::QueueList) {
            return 0;
        }
        // Spacer, summary, previews, optional overflow and hints.
        u16::try_from(3 + total.min(PREVIEWS) + usize::from(total > PREVIEWS)).unwrap_or(0)
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        if area.height == 0 || area.width == 0 || ctx.store.overlay.is_open(&OverlayKind::QueueList)
        {
            return;
        }
        let lines = area_lines(ctx, area.width);
        let shown = ctx.store.status.queue_view.total().min(PREVIEWS);
        for (index, line) in lines.iter().enumerate().take(usize::from(area.height)) {
            let y = area.y + u16::try_from(index).unwrap_or(0);
            buf.set_line(area.x, y, line, area.width);
            // Rows 2.. are the previews (row 0 is the spacer, row 1 the summary).
            if (2..2 + shown).contains(&index) {
                view.interact.add(
                    Region::new(
                        Rect {
                            y,
                            height: 1,
                            ..area
                        },
                        Target::QueueItem(index - 2),
                    )
                    .accepts(Accepts::CLICK | Accepts::HOVER)
                    .tooltip(format!(
                        "Click or {} in an empty editor manages queued messages",
                        glyphs::set().arrow_up
                    )),
                );
            }
        }
    }
}

/// Up on an empty editor: opens the queue list on its last message when messages wait. `None` when nothing
/// is queued, so Up goes on to the history.
pub fn open_list(store: &Store) -> Option<Action> {
    (!store.status.queue_view.is_empty()).then_some(Action::Queue(QueueAction::Open { last: true }))
}

/// Alt+Up (`alt+q` on Windows): puts the last queued message back in the editor ahead of the draft. The
/// reducer removes the last message of the published queue and restores it, or says why it cannot.
pub fn restore_last() -> Action {
    Action::Queue(QueueAction::Restore)
}

// ---------------------------------------------------------------------------------------------------------------
// The inline editor
// ---------------------------------------------------------------------------------------------------------------

/// The message being edited.
#[derive(Debug, Clone, PartialEq)]
struct Editing {
    id: String,
    number: usize,
    mode: QueueMode,
    edit: TextBuffer,
}

// ---------------------------------------------------------------------------------------------------------------
// Drawing inside a rectangle
// ---------------------------------------------------------------------------------------------------------------

/// Writes lines top-down inside `rect` and never outside it: a row past its bottom is dropped.
struct Rows {
    rect: Rect,
    y: u16,
}

impl Rows {
    fn new(rect: Rect) -> Self {
        Self { rect, y: rect.y }
    }

    /// Puts `line` on the next row; the row's `y`, or `None` when the rectangle is full.
    fn put(&mut self, buf: &mut Buffer, line: Line<'_>) -> Option<u16> {
        if self.y >= self.rect.bottom() || self.rect.width == 0 {
            return None;
        }
        let y = self.y;
        buf.set_line(
            self.rect.x,
            y,
            &truncate_line(&line, usize::from(self.rect.width)),
            self.rect.width,
        );
        self.y += 1;
        Some(y)
    }
}

/// How the rows of a short rectangle are shared: the body keeps at least one row, then the chrome rows come back in
/// the order a reader needs them (hints, title, the rest).
fn body_rows(height: usize, wanted: usize, chrome: usize) -> (usize, usize) {
    let body = wanted.min(height.saturating_sub(chrome).max(1)).min(height);
    (body, height - body)
}

// ---------------------------------------------------------------------------------------------------------------
// The queue list layer
// ---------------------------------------------------------------------------------------------------------------

/// The queue list dialog (`/queue`, Up on an empty editor).
pub struct QueueListLayer {
    pub id: u64,
    pub selected: usize,
    selected_id: Option<String>,
    seen_held_rev: u64,
    /// The first rows arrived and the selection was placed (on the last message when Up opened the list).
    placed: bool,
    /// A hold was requested for this message and its answer is awaited.
    pending_edit: Option<(String, usize)>,
    editing: Option<Editing>,
    /// Last rendered inner edit width (from `area.width`), avoiding `store.app.cols`.
    edit_width: Cell<usize>,
}

impl QueueListLayer {
    pub fn new(id: u64) -> Self {
        Self {
            id,
            selected: 0,
            selected_id: None,
            seen_held_rev: 0,
            placed: false,
            pending_edit: None,
            editing: None,
            edit_width: Cell::new(0),
        }
    }

    fn clamp(&mut self, count: usize) {
        self.selected = self.selected.min(count.saturating_sub(1));
    }

    fn remember(&mut self, store: &Store) {
        self.selected_id = queue_items(store)
            .get(self.selected)
            .map(|item| item.id.clone());
    }

    fn selected_item<'a>(&self, store: &'a Store) -> Option<&'a QueuedItem> {
        queue_items(store).get(self.selected)
    }

    fn move_cursor(&mut self, store: &Store, delta: isize) {
        let count = queue_items(store).len();
        if count == 0 {
            return;
        }
        let next = self.selected.saturating_add_signed(delta).min(count - 1);
        self.selected = next;
        self.remember(store);
    }

    fn rpc(command: RpcCommand) -> KeyOutcome {
        KeyOutcome::action(Action::Send(Outgoing::Rpc(command)))
    }

    fn finish_edit(&mut self, text: Option<String>) -> KeyOutcome {
        let Some(editing) = self.editing.take() else {
            return KeyOutcome::consumed();
        };
        self.selected_id = Some(editing.id.clone());
        let mut args = vec![json!(editing.id)];
        if let Some(text) = text {
            args.push(Value::String(text));
        }
        KeyOutcome::action(Action::Send(Outgoing::Invoke {
            op: InvokeOp::ReleaseQueuedInput,
            args,
        }))
    }

    fn handle_edit_key(&mut self, key: &KeyEvent, store: &Store, width: usize) -> KeyOutcome {
        if key.kind == KeyEventKind::Release {
            return KeyOutcome::consumed();
        }
        let Some(editing) = self.editing.as_mut() else {
            return KeyOutcome::consumed();
        };
        let keymap = &store.keymap;
        if keymap.command(KeyContext::List, key) == Some(cmd::SELECT_CANCEL)
            || key.code == KeyCode::Esc
        {
            return self.finish_edit(None);
        }
        let shifted = key
            .modifiers
            .intersects(KeyModifiers::SHIFT | KeyModifiers::ALT);
        let ctrl_j = key.code == KeyCode::Char('j') && key.modifiers == KeyModifiers::CONTROL;
        if ctrl_j || (key.code == KeyCode::Enter && shifted) {
            editing.edit.insert_char('\n');
            return KeyOutcome::consumed();
        }
        if let Some(command) = keymap.command(KeyContext::Editor, key) {
            match command {
                cmd::SUBMIT => {
                    let text = editing.edit.take();
                    return self.finish_edit(Some(text));
                }
                cmd::NEW_LINE => editing.edit.insert_char('\n'),
                cmd::CURSOR_LEFT => editing.edit.move_left(),
                cmd::CURSOR_RIGHT => editing.edit.move_right(),
                cmd::WORD_LEFT => editing.edit.move_word_left(),
                cmd::WORD_RIGHT => editing.edit.move_word_right(),
                cmd::LINE_START => editing.edit.move_home(),
                cmd::LINE_END => editing.edit.move_end(),
                cmd::CURSOR_UP => {
                    if !editing.edit.move_vertical(-1, width) {
                        editing.edit.move_home();
                    }
                }
                cmd::CURSOR_DOWN => {
                    if !editing.edit.move_vertical(1, width) {
                        editing.edit.move_end();
                    }
                }
                cmd::DELETE_BACK => {
                    editing.edit.backspace();
                }
                cmd::DELETE_FORWARD => {
                    editing.edit.delete();
                }
                cmd::DELETE_WORD_BACK => {
                    editing.edit.kill_word_back();
                }
                cmd::DELETE_WORD_FORWARD => {
                    editing.edit.kill_word_forward();
                }
                cmd::DELETE_TO_LINE_START => {
                    editing.edit.kill_to_line_start();
                }
                cmd::DELETE_TO_LINE_END => {
                    editing.edit.kill_to_line_end();
                }
                _ => {}
            }
            return KeyOutcome::consumed();
        }
        match key.code {
            KeyCode::Enter => {
                let text = editing.edit.take();
                return self.finish_edit(Some(text));
            }
            KeyCode::Char(ch)
                if !key
                    .modifiers
                    .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT)
                    && !ch.is_control() =>
            {
                editing.edit.insert_char(ch);
            }
            _ => {}
        }
        KeyOutcome::consumed()
    }

    /// The edit view: rule, title, description, the text, hints, rule; a short rectangle drops the rules, the
    /// description and the title before the text.
    fn render_edit(
        ctx: &Ctx<'_>,
        editing: &Editing,
        rect: Rect,
        buf: &mut Buffer,
        view: &mut ViewState,
    ) {
        let theme = ctx.theme;
        let width = usize::from(rect.width);
        let inner = width.saturating_sub(2).max(1);
        let edit = &editing.edit;
        let wrapped = edit.visual_lines(inner);
        let cursor_row = locate(&wrapped, edit.cursor());
        let cursor_col = wrapped.get(cursor_row).map_or(0, |row| {
            let before = &edit.text()[row.start..edit.cursor().clamp(row.start, row.end)];
            str_width(&plain_row(&before.replace('\t', " ")))
        });
        let (visible, spare) = body_rows(usize::from(rect.height), EDIT_ROWS, 5);
        let (hints_row, title_row, note_row, bottom_rule, top_rule) =
            (spare >= 1, spare >= 2, spare >= 3, spare >= 4, spare >= 5);
        let mut out = Rows::new(rect);
        if top_rule {
            out.put(buf, rule(ctx, width));
        }
        if title_row {
            out.put(
                buf,
                Line::from(vec![
                    Span::raw(" "),
                    Span::styled(
                        format!(
                            "Edit queued message {}{}{}",
                            editing.number,
                            crate::theme::glyphs::set().sep,
                            editing.mode.label()
                        ),
                        theme
                            .style(Token::Accent)
                            .emphasize(crate::ui::design::Emphasis::Strong),
                    ),
                ]),
            );
        }
        if note_row {
            out.put(
                buf,
                Line::from(vec![
                    Span::raw(" "),
                    Span::styled(
                        "Held while you edit, so it is not sent. Empty text removes it.",
                        theme.style(Token::Muted),
                    ),
                ]),
            );
        }
        let start = (cursor_row + 1).saturating_sub(visible);
        for index in start..start + visible {
            let text = wrapped.get(index).map_or_else(String::new, |row| {
                plain_row(&edit.text()[row.start..row.end].replace('\t', " "))
            });
            let Some(y) = out.put(
                buf,
                Line::from(vec![
                    Span::raw(" "),
                    Span::styled(text, theme.style(Token::Text)),
                ]),
            ) else {
                break;
            };
            if index == cursor_row {
                let x = rect
                    .x
                    .saturating_add(1)
                    .saturating_add(u16::try_from(cursor_col).unwrap_or(u16::MAX))
                    .min(rect.right().saturating_sub(1));
                let hardware = ctx.focused && ctx.store.session.meta.settings.show_hardware_cursor;
                if !hardware && buf.area.contains(Position::new(x, y)) {
                    let style = buf[(x, y)]
                        .style()
                        .emphasize(crate::ui::design::Emphasis::Reverse);
                    buf[(x, y)].set_style(style);
                }
                if ctx.focused {
                    view.cursor = Some(CursorRequest {
                        position: Position::new(x, y),
                    });
                }
            }
        }
        if hints_row {
            let hints = vec![
                hint("enter", "save", 0),
                hint("esc", "cancel", 1),
                hint("shift+enter", "newline", 2),
            ];
            let hints = fit_hints(hints, width.saturating_sub(2));
            let mut spans = vec![Span::raw(" ")];
            spans.extend(hint_spans(ctx, &hints));
            out.put(buf, Line::from(spans));
        }
        if bottom_rule {
            out.put(buf, rule(ctx, width));
        }
    }
}

/// The queue with ids, as `host.queue` last published it.
fn queue_items(store: &Store) -> &[QueuedItem] {
    store.status.queue_view.items()
}

fn rule(ctx: &Ctx<'_>, width: usize) -> Line<'static> {
    Line::from(Span::styled(
        crate::theme::glyphs::set().rule.repeat(width.max(1)),
        ctx.theme.style(Token::Border),
    ))
}

impl Component for QueueListLayer {
    fn desired_height(&self, ctx: &Ctx<'_>, _width: u16) -> u16 {
        let rows = if self.editing.is_some() {
            EDIT_ROWS + 5
        } else {
            queue_items(ctx.store).len().clamp(1, MAX_VISIBLE) + 4
        };
        u16::try_from(rows).unwrap_or(u16::MAX)
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        if area.width == 0 || area.height == 0 {
            return;
        }
        let theme = ctx.theme;
        let all = queue_items(ctx.store);
        let list_rows = all.len().clamp(1, MAX_VISIBLE);
        // The list takes the editor's place above the footer.
        let bottom = area.bottom().saturating_sub(view.footer.rows);
        let height = self
            .desired_height(ctx, area.width)
            .min(bottom.saturating_sub(area.y));
        if height == 0 {
            return;
        }
        let rect = Rect {
            x: area.x,
            y: bottom.saturating_sub(height),
            width: area.width,
            height,
        };
        Clear.render(rect, buf);
        let width = usize::from(rect.width);
        if let Some(editing) = &self.editing {
            self.edit_width.set(width.saturating_sub(2).max(1));
            Self::render_edit(ctx, editing, rect, buf, view);
            return;
        }
        let (body, spare) = body_rows(usize::from(rect.height), list_rows, 4);
        let (hints_row, title_row, bottom_rule, top_rule) =
            (spare >= 1, spare >= 2, spare >= 3, spare >= 4);
        let narrow = rect.width < NARROW;
        let steering = ctx.store.status.queue_view.next_turn();
        let after = all.len() - steering;
        let mut out = Rows::new(rect);
        if top_rule {
            out.put(buf, rule(ctx, width));
        }
        if title_row {
            out.put(
                buf,
                Line::from(vec![
                    Span::raw(" "),
                    Span::styled(
                        if narrow { "Queued" } else { "Queued messages" },
                        theme
                            .style(Token::Accent)
                            .emphasize(crate::ui::design::Emphasis::Strong),
                    ),
                    Span::styled(
                        if narrow {
                            format!(
                                "{}{steering} next{}{after} after",
                                crate::theme::glyphs::set().sep,
                                crate::theme::glyphs::set().sep
                            )
                        } else {
                            format!(
                                "{}{steering} next turn{}{after} after run",
                                crate::theme::glyphs::set().sep,
                                crate::theme::glyphs::set().sep
                            )
                        },
                        theme.style(Token::Muted),
                    ),
                ]),
            );
        }
        let cancel = first_key(ctx.store, cmd::SELECT_CANCEL, "q");
        let confirm = first_key(ctx.store, cmd::SELECT_CONFIRM, "e");
        let body_top = out.y;
        if all.is_empty() {
            out.put(
                buf,
                Line::from(vec![
                    Span::raw("  "),
                    Span::styled("No queued messages", theme.style(Token::Muted)),
                    crate::ui::design::sep(theme),
                    Span::styled(cancel.clone(), theme.style(Token::Dim)),
                    Span::styled(" close", theme.style(Token::Muted)),
                ]),
            );
        } else {
            // The window follows the selection.
            let start = (self.selected + 1)
                .saturating_sub(body)
                .min(all.len().saturating_sub(body));
            for (offset, row) in all.iter().enumerate().skip(start).take(body) {
                let selected = offset == self.selected;
                let label_token = if row.mode == QueueMode::Steer {
                    Token::Accent
                } else {
                    Token::Muted
                };
                let text_style = if selected {
                    theme
                        .style(Token::Text)
                        .emphasize(crate::ui::design::Emphasis::Strong)
                } else {
                    theme.style(Token::Text)
                };
                let mut spans = vec![
                    crate::ui::list_row::cursor(theme, selected),
                    Span::styled(format!("{}.", offset + 1), theme.style(Token::Dim)),
                    Span::raw(" "),
                    Span::styled(row.mode.label(), theme.style(label_token)),
                    Span::raw("  "),
                    Span::styled(one_line(&row.text).trim().to_string(), text_style),
                ];
                let mut notes = Vec::new();
                if row.image_count > 0 {
                    notes.push(plural(row.image_count, "attachment"));
                }
                if row.is_feature() {
                    notes.push("feature".to_string());
                }
                if !notes.is_empty() {
                    spans.push(Span::styled(
                        format!(" ({})", notes.join(", ")),
                        theme.style(Token::Dim),
                    ));
                }
                let Some(y) = out.put(buf, Line::from(spans)) else {
                    break;
                };
                let row_rect = Rect {
                    x: rect.x,
                    y,
                    width: rect.width,
                    height: 1,
                };
                if selected {
                    crate::ui::list_row::fill_selected(theme, buf, row_rect);
                }
                view.interact.add(
                    crate::ui::list_row::region(
                        row_rect,
                        Target::ListRow {
                            layer: self.id,
                            index: offset,
                        },
                    )
                    .accepts(Accepts::CLICK | Accepts::HOVER | Accepts::SCROLL),
                );
            }
        }
        let body_bottom = out.y;
        if body_bottom > body_top {
            view.interact.add(
                Region::new(
                    Rect {
                        x: rect.x,
                        y: body_top,
                        width: rect.width,
                        height: body_bottom - body_top,
                    },
                    Target::LayerBody { layer: self.id },
                )
                .accepts(Accepts::SCROLL),
            );
        }
        if hints_row {
            let mut hints: Vec<Hint> = Vec::new();
            if all.len() > 1 {
                hints.push(hint(move_key(ctx.store), "move", 5));
            }
            if !all.is_empty() {
                let set = glyphs::set();
                hints.push(hint(
                    format!("shift+{}{}", set.arrow_up, set.arrow_down),
                    "reorder",
                    4,
                ));
                hints.push(hint(confirm, "edit", 2));
                if !claimed(ctx.store, "s") {
                    // What `s` switches the selected message to.
                    let label = match all.get(self.selected).map(|row| row.mode) {
                        Some(QueueMode::FollowUp) => "next turn",
                        _ => "after run",
                    };
                    hints.push(hint("s", label, 3));
                }
                hints.push(hint("d", "delete", 1));
            }
            hints.push(hint(cancel, "close", 0));
            let hints = fit_hints(hints, width.saturating_sub(1));
            let mut spans = vec![Span::raw(" ")];
            spans.extend(hint_spans(ctx, &hints));
            out.put(buf, Line::from(spans));
        }
        if bottom_rule {
            out.put(buf, rule(ctx, width));
        }
    }
}

impl Layer for QueueListLayer {
    fn handle_key(&mut self, key: &KeyEvent, store: &Store) -> KeyOutcome {
        if self.editing.is_some() {
            let width = match self.edit_width.get() {
                0 => usize::from(store.app.cols.saturating_sub(2)).max(1),
                w => w,
            };
            return self.handle_edit_key(key, store, width);
        }
        let id = self.id;
        let close = move || KeyOutcome::action(Action::Overlay(OverlayAction::Close(id)));
        let command = store.keymap.command(KeyContext::List, key);
        let plain = !key
            .modifiers
            .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT);
        let vim = vim_step(key, false);
        let cancel = command == Some(cmd::SELECT_CANCEL) || vim == Some(VimStep::Cancel);
        // Nothing to act on yet, or a hold on its way: only closing works, so one message is held at a time.
        if self.pending_edit.is_some() || queue_items(store).is_empty() {
            return if cancel {
                close()
            } else {
                KeyOutcome::consumed()
            };
        }
        let shift = key.modifiers.contains(KeyModifiers::SHIFT);
        let page = isize::try_from(MAX_VISIBLE).unwrap_or(8);
        match key.code {
            _ if command == Some(cmd::SELECT_CONFIRM) => return self.begin_edit(store),
            _ if cancel => return close(),
            KeyCode::Up if shift => return self.move_item(store, QueueDirection::Up),
            KeyCode::Down if shift => return self.move_item(store, QueueDirection::Down),
            KeyCode::Char('K') => return self.move_item(store, QueueDirection::Up),
            KeyCode::Char('J') => return self.move_item(store, QueueDirection::Down),
            KeyCode::Enter | KeyCode::Char('e') if plain => return self.begin_edit(store),
            KeyCode::Char('d') | KeyCode::Delete | KeyCode::Backspace if plain => {
                if let Some(item) = self.selected_item(store) {
                    return Self::rpc(RpcCommand::RemoveQueued {
                        queue_id: item.id.clone(),
                    });
                }
            }
            // Read before the cursor keys, as in the Node list: a binding of `s` hides only its hint.
            KeyCode::Char('s') if plain => return self.toggle_mode(store),
            _ if command == Some(cmd::SELECT_UP) => self.move_cursor(store, -1),
            _ if command == Some(cmd::SELECT_DOWN) => self.move_cursor(store, 1),
            _ if command == Some(cmd::SELECT_PAGE_UP) => self.move_cursor(store, -page),
            _ if command == Some(cmd::SELECT_PAGE_DOWN) => self.move_cursor(store, page),
            _ if command == Some(cmd::SELECT_HOME) => self.move_cursor(store, isize::MIN / 2),
            _ if command == Some(cmd::SELECT_END) => self.move_cursor(store, isize::MAX / 2),
            _ if vim == Some(VimStep::Up) => self.move_cursor(store, -1),
            _ if vim == Some(VimStep::Down) => self.move_cursor(store, 1),
            _ => {}
        }
        KeyOutcome::consumed()
    }

    fn handle_pointer(&mut self, event: &PointerEvent, store: &Store) -> KeyOutcome {
        if self.editing.is_some() {
            return KeyOutcome::consumed();
        }
        match event {
            // A click selects the message; Enter or `e` edits it.
            PointerEvent::Click {
                target: Target::ListRow { layer, index },
                ..
            } if *layer == self.id => {
                self.selected = (*index).min(queue_items(store).len().saturating_sub(1));
                self.remember(store);
            }
            // The wheel moves the cursor one row.
            PointerEvent::Scroll { dy, .. } if *dy != 0 => {
                self.move_cursor(store, if *dy > 0 { 1 } else { -1 });
            }
            _ => {}
        }
        KeyOutcome::consumed()
    }

    fn handle_paste(&mut self, text: &str, _store: &Store) -> KeyOutcome {
        if let Some(editing) = self.editing.as_mut() {
            let cursor = editing.edit.cursor();
            let text = text.replace("\r\n", "\n");
            editing
                .edit
                .splice(cursor..cursor, &text, cursor + text.len());
        }
        KeyOutcome::consumed()
    }

    fn sync(&mut self, store: &Store) {
        if store.status.held_rev != self.seen_held_rev {
            self.seen_held_rev = store.status.held_rev;
            match (&self.pending_edit, store.status.held.as_ref()) {
                // The host held the message this list asked for: edit it.
                (Some((id, number)), Some(held)) if &held.id == id => {
                    // Preserve the host's original bytes, including tabs, on save.
                    let mut edit = TextBuffer::default();
                    edit.restore(held.text.clone(), held.text.len());
                    self.editing = Some(Editing {
                        id: id.clone(),
                        number: *number,
                        mode: held.mode,
                        edit,
                    });
                    self.pending_edit = None;
                }
                // Refused (its delivery began): the list acts again.
                (Some(_), None) => self.pending_edit = None,
                _ => {}
            }
        }
        // The queue is whatever `host.queue` last published: place the cursor on every sync.
        let items = queue_items(store);
        if !self.placed && !items.is_empty() {
            self.placed = true;
            if store.status.list_focus_last == Some(self.id) {
                self.selected = items.len() - 1;
            }
        } else if self.selected_id.is_some()
            && self.selected_id.as_ref() == items.get(self.selected).map(|item| &item.id)
        {
            return;
        } else if let Some(found) = self
            .selected_id
            .as_ref()
            .and_then(|id| items.iter().position(|item| &item.id == id))
        {
            // Follow the same message when the order changed; keep the place when it left.
            self.selected = found;
        }
        self.clamp(items.len());
        self.remember(store);
    }
}

impl QueueListLayer {
    fn move_item(&mut self, store: &Store, direction: QueueDirection) -> KeyOutcome {
        match self.selected_item(store) {
            Some(item) => {
                self.selected_id = Some(item.id.clone());
                Self::rpc(RpcCommand::MoveQueued {
                    queue_id: item.id.clone(),
                    direction,
                })
            }
            None => KeyOutcome::consumed(),
        }
    }

    /// `s`: next turn <-> after run; the message goes last among its new kind, and the selection follows it.
    fn toggle_mode(&mut self, store: &Store) -> KeyOutcome {
        let Some(item) = self.selected_item(store) else {
            return KeyOutcome::consumed();
        };
        let mode = match item.mode {
            QueueMode::Steer => "followUp",
            QueueMode::FollowUp => "steer",
        };
        self.selected_id = Some(item.id.clone());
        KeyOutcome::action(Action::Send(Outgoing::Invoke {
            op: InvokeOp::SetQueuedInputMode,
            args: vec![json!(item.id), json!(mode)],
        }))
    }

    fn begin_edit(&mut self, store: &Store) -> KeyOutcome {
        let Some(item) = self.selected_item(store) else {
            return KeyOutcome::consumed();
        };
        self.pending_edit = Some((item.id.clone(), self.selected + 1));
        KeyOutcome::action(Action::Send(Outgoing::Invoke {
            op: InvokeOp::HoldQueuedInput,
            args: vec![json!(item.id)],
        }))
    }
}

#[cfg(test)]
mod tests {
    use std::time::Instant;

    use serde_json::json;

    use super::*;
    use crate::text::line_width as width_of;
    use crate::theme::{ColorMode, Theme};

    /// A store whose queue is what a `host.queue` frame with these items published.
    fn publish(store: &mut Store, items: Value) {
        let frame = serde_json::from_value(json!({ "items": items })).expect("host.queue");
        store.status.queue_view.apply(frame);
    }

    fn store_with(items: Value) -> Store {
        let mut store = Store::new();
        publish(&mut store, items);
        store
    }

    fn sample() -> Value {
        json!([
            {"id": "1", "mode": "steer", "text": "fix the tests", "imageCount": 0},
            {"id": "2", "mode": "followUp", "text": "then\nrelease 🦀 日本語", "imageCount": 2},
            {"id": "3", "mode": "followUp", "text": "third", "imageCount": 0, "source": "feature"},
            {"id": "4", "mode": "followUp", "text": "fourth", "imageCount": 0},
        ])
    }

    fn text_of(buf: &Buffer, area: Rect) -> Vec<String> {
        (area.y..area.bottom())
            .map(|y| {
                let mut row = String::new();
                let mut x = area.x;
                while x < area.right() {
                    let symbol = buf[(x, y)].symbol();
                    x += u16::try_from(crate::text::str_width(symbol).max(1)).unwrap_or(1);
                    row.push_str(symbol);
                }
                row
            })
            .collect()
    }

    fn key(code: KeyCode) -> KeyEvent {
        KeyEvent::new(code, KeyModifiers::NONE)
    }

    fn sends(outcome: &KeyOutcome) -> Vec<Outgoing> {
        match outcome {
            KeyOutcome::Consumed(actions) => actions
                .iter()
                .filter_map(|action| match action {
                    Action::Send(outgoing) => Some(outgoing.clone()),
                    _ => None,
                })
                .collect(),
            KeyOutcome::Pass => Vec::new(),
        }
    }

    #[test]
    fn the_area_summarises_previews_and_hints() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let store = store_with(sample());
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let height = QueueArea.desired_height(&ctx, 80);
        // spacer, summary, 3 previews, "… 1 more queued", hints
        assert_eq!(height, 7);
        let area = Rect::new(0, 0, 80, height);
        let mut buf = Buffer::empty(area);
        let mut view = ViewState::new();
        QueueArea.render(&ctx, area, &mut buf, &mut view);
        let rows = text_of(&buf, area);
        assert_eq!(rows[0].trim(), "");
        assert_eq!(rows[1].trim(), "4 queued · 1 next turn · 3 after run");
        assert_eq!(rows[2].trim(), "1. Next turn: fix the tests");
        assert_eq!(rows[3].trim(), "2. After run: then release 🦀 日本語");
        assert_eq!(rows[5].trim(), "… 1 more queued");
        assert!(rows[6].contains("↑ manage"), "{rows:?}");
        assert!(rows[6].contains("alt+up restores last"), "{rows:?}");
        assert!(rows[6].contains("esc restores all"), "{rows:?}");
        assert!(view.interact.by_target(&Target::QueueItem(0)).is_some());
        assert!(view.interact.by_target(&Target::QueueItem(3)).is_none());
    }

    /// Sizing a long queue's list: `cargo test -p octocode-tui queue_height_cost -- --ignored --nocapture`.
    #[test]
    #[ignore = "measurement, run explicitly"]
    fn queue_height_cost_with_a_long_queue() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let items: Vec<Value> = (0..5_000)
            .map(|n| json!({"id": n.to_string(), "mode": "followUp", "text": format!("queued message number {n} with some words in it to clone"), "imageCount": 0}))
            .collect();
        let store = store_with(Value::Array(items));
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let list = QueueListLayer::new(1);
        let start = Instant::now();
        let mut height = 0;
        for _ in 0..1_000 {
            height = list.desired_height(&ctx, 80);
        }
        let list_time = start.elapsed();
        let start = Instant::now();
        for _ in 0..1_000 {
            QueueArea.desired_height(&ctx, 80);
        }
        eprintln!(
            "1000 desired_height calls, 5000 queued: list {list_time:?} (height {height}), area {:?}",
            start.elapsed()
        );
    }

    #[test]
    fn area_height_matches_drawn_rows_across_preview_limit() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        for count in 0..=PREVIEWS + 1 {
            let mut store = Store::new();
            store.status.queue_view =
                crate::store::queue::QueueView::of_texts(&vec!["x"; count], &[]);
            let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
            for width in [0, 1, 80] {
                assert_eq!(
                    usize::from(QueueArea.desired_height(&ctx, width)),
                    area_lines(&ctx, width).len()
                );
            }
        }
    }

    #[test]
    fn an_empty_queue_takes_no_rows() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let store = Store::new();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        assert_eq!(QueueArea.desired_height(&ctx, 80), 0);
        assert!(open_list(&store).is_none());
    }

    #[test]
    fn the_area_never_overflows_a_narrow_width() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let store = store_with(sample());
        for width in [1u16, 6, 12, 24, 40] {
            let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
            for line in area_lines(&ctx, width) {
                assert!(width_of(&line) <= usize::from(width).max(1), "{width}");
            }
        }
    }

    #[test]
    fn compaction_adds_a_waiting_note() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut store = store_with(sample());
        store.status.queue_view.compacting = true;
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let lines = area_lines(&ctx, 120);
        let last: String = lines
            .last()
            .map(|line| {
                line.spans
                    .iter()
                    .map(|span| span.content.as_ref())
                    .collect()
            })
            .unwrap_or_default();
        assert!(last.contains("waiting for compaction"), "{last}");
    }

    #[test]
    fn up_opens_the_list_on_its_last_message() {
        let mut store = store_with(sample());
        let open = open_list(&store);
        assert_eq!(open, Some(Action::Queue(QueueAction::Open { last: true })));
        let Some(action) = open else { return };
        let effects = crate::store::reduce(&mut store, action);
        assert!(effects.is_empty(), "the list reads the published queue");
        let id = store
            .overlay
            .stack()
            .iter()
            .find(|entry| entry.kind == OverlayKind::QueueList)
            .map_or(0, |entry| entry.id);
        let mut layer = QueueListLayer::new(id);
        layer.sync(&store);
        assert_eq!(layer.selected, 3);
        // `/queue` opens on the first.
        let mut other = QueueListLayer::new(id + 1);
        other.sync(&store);
        assert_eq!(other.selected, 0);
        assert_eq!(restore_last(), Action::Queue(QueueAction::Restore));
    }

    fn queue_changed(store: &mut Store, sequence: u64, steering: &[&str]) {
        let cursor = json!({ "sessionId": "s1", "epoch": "e1", "sequence": sequence });
        let frame = |value: Value| serde_json::from_value(value).expect("host frame");
        if sequence == 1 {
            crate::store::reduce(
                store,
                Action::Host(frame(json!({
                    "type": "snapshot", "protocolVersion": 1,
                    "cursor": { "sessionId": "s1", "epoch": "e1", "sequence": 0 }, "at": 0,
                    "snapshot": { "sessionId": "s1", "streaming": false, "steering": [], "followUp": [],
                        "receipts": [], "capabilities": [], "messages": [], "tools": [] }
                }))),
            );
        }
        crate::store::reduce(
            store,
            Action::Host(frame(json!({
                "type": "event", "protocolVersion": 1, "cursor": cursor, "at": 0,
                "event": { "type": "queue.changed", "steering": steering, "followUp": [] }
            }))),
        );
    }

    #[test]
    fn the_list_and_the_area_take_the_queue_from_host_queue_and_ignore_queue_changed() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut store = store_with(sample());
        // The event arrives in sequence and says something else entirely: nothing of it reaches the queue.
        queue_changed(&mut store, 1, &["from the event"]);
        assert!(!store.session.resyncing, "the event applied in sequence");
        let ids: Vec<&str> = queue_items(&store)
            .iter()
            .map(|item| item.id.as_str())
            .collect();
        assert_eq!(ids, ["1", "2", "3", "4"]);
        assert!(
            queue_items(&store)
                .iter()
                .all(|row| row.text != "from the event")
        );
        let mut layer = QueueListLayer::new(1);
        layer.sync(&store);
        let removal = sends(&layer.handle_key(&key(KeyCode::Char('d')), &store));
        assert!(matches!(
            removal.as_slice(),
            [Outgoing::Rpc(RpcCommand::RemoveQueued { queue_id })] if queue_id == "1"
        ));
        assert!(
            sends(&layer.handle_key(&key(KeyCode::Down), &store)).is_empty(),
            "no queue is fetched: the list reads the published one"
        );

        // The queue moved on: the next `host.queue` is what the area and the list show.
        publish(
            &mut store,
            json!([{"id": "9", "mode": "followUp", "text": "only one left", "imageCount": 0}]),
        );
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let lines: Vec<String> = area_lines(&ctx, 80)
            .iter()
            .map(|line| {
                line.spans
                    .iter()
                    .map(|span| span.content.as_ref())
                    .collect()
            })
            .collect();
        assert_eq!(lines[1].trim(), "1 queued · 0 next turn · 1 after run");
        assert_eq!(lines[2].trim(), "1. After run: only one left");
        assert_eq!(lines.len(), 4, "{lines:?}");
        layer.sync(&store);
        let removal = sends(&layer.handle_key(&key(KeyCode::Char('d')), &store));
        assert!(matches!(
            removal.as_slice(),
            [Outgoing::Rpc(RpcCommand::RemoveQueued { queue_id })] if queue_id == "9"
        ));

        // Another event does not touch it either.
        queue_changed(&mut store, 2, &[]);
        assert_eq!(queue_items(&store).len(), 1);
        publish(&mut store, json!([]));
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        assert_eq!(QueueArea.desired_height(&ctx, 80), 0);
    }

    #[test]
    fn previews_drop_terminal_controls_and_join_lines() {
        assert_eq!(one_line("a\u{1b}[31mred\u{1b}[0m\n\n b\tc"), "ared  b c");
        assert_eq!(one_line("x\u{1b}]0;title\u{7}y"), "xy");
    }

    #[test]
    fn a_short_terminal_never_draws_outside_the_list() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut store = store_with(sample());
        store.overlay.push(OverlayKind::QueueList);
        for editing in [false, true] {
            for height in 1u16..=14 {
                for width in [1u16, 8, 30, 80] {
                    let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
                    let area = Rect::new(0, 0, width, height);
                    let mut buf = Buffer::empty(area);
                    let footer = 2.min(height);
                    for y in height - footer..height {
                        for x in 0..width {
                            buf[(x, y)].set_symbol("F");
                        }
                    }
                    let mut view = ViewState::new();
                    view.footer.rows = footer;
                    let mut layer = QueueListLayer::new(9);
                    layer.sync(&store);
                    layer.selected = 3;
                    if editing {
                        layer.editing = Some(Editing {
                            id: "1".to_string(),
                            number: 1,
                            mode: QueueMode::Steer,
                            edit: TextBuffer::new("one\ntwo\nthree\nfour\nfive\nsix\nseven"),
                        });
                    }
                    layer.render(&ctx, area, &mut buf, &mut view);
                    for y in height - footer..height {
                        for x in 0..width {
                            assert_eq!(buf[(x, y)].symbol(), "F", "{editing} {width}x{height}");
                        }
                    }
                    if let Some(cursor) = view.cursor {
                        assert!(cursor.position.y < height - footer, "{width}x{height}");
                        assert!(cursor.position.x < width, "{width}x{height}");
                    }
                    if !editing && height - footer >= 1 {
                        // The selected (last) message stays on screen however short the list is.
                        let joined = text_of(&buf, area).join("\n");
                        assert!(
                            joined.contains("4.") || width < 8,
                            "{width}x{height}\n{joined}"
                        );
                    }
                }
            }
        }
    }

    #[test]
    fn a_hold_on_its_way_blocks_other_actions() {
        let mut store = store_with(sample());
        store.overlay.push(OverlayKind::QueueList);
        let mut layer = QueueListLayer::new(5);
        layer.sync(&store);
        let hold = layer.handle_key(&key(KeyCode::Enter), &store);
        assert_eq!(sends(&hold).len(), 1);
        // A second Enter or a delete waits for the host's answer.
        assert!(sends(&layer.handle_key(&key(KeyCode::Enter), &store)).is_empty());
        assert!(sends(&layer.handle_key(&key(KeyCode::Char('d')), &store)).is_empty());
        // Refused: the list acts again.
        crate::store::status::on_invoke(&mut store, InvokeOp::HoldQueuedInput, &Value::Null);
        layer.sync(&store);
        assert!(layer.editing.is_none());
        assert_eq!(
            sends(&layer.handle_key(&key(KeyCode::Char('d')), &store)),
            vec![Outgoing::Rpc(RpcCommand::RemoveQueued {
                queue_id: "1".to_string()
            })]
        );
        // Escape still closes while a hold is pending.
        layer.handle_key(&key(KeyCode::Enter), &store);
        assert_eq!(
            layer.handle_key(&key(KeyCode::Esc), &store),
            KeyOutcome::action(Action::Overlay(OverlayAction::Close(5)))
        );
    }

    #[test]
    fn hint_keys_follow_the_host_platform() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut store = store_with(sample());
        store.keymap = std::sync::Arc::new(crate::keymap::Keymap::for_host(
            Some("darwin"),
            &std::collections::BTreeMap::new(),
        ));
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let last: String = area_lines(&ctx, 120)
            .last()
            .map(|line| {
                line.spans
                    .iter()
                    .map(|span| span.content.as_ref())
                    .collect()
            })
            .unwrap_or_default();
        assert!(last.contains("option+up restores last"), "{last}");
        assert!(last.contains("esc restores all"), "{last}");
    }

    #[test]
    fn the_list_renders_rows_titles_and_hints_at_several_widths() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let store = store_with(sample());
        for width in [20u16, 47, 48, 80] {
            let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
            let area = Rect::new(0, 0, width, 20);
            let mut buf = Buffer::empty(area);
            let mut view = ViewState::new();
            view.footer.rows = 2;
            let mut layer = QueueListLayer::new(7);
            layer.sync(&store);
            layer.render(&ctx, area, &mut buf, &mut view);
            let rows = text_of(&buf, area);
            let joined = rows.join("\n");
            assert!(
                joined.contains(if width < NARROW {
                    "Queued"
                } else {
                    "Queued messages"
                }),
                "{width}"
            );
            if width >= NARROW {
                assert!(
                    joined.contains("1 next turn · 3 after run"),
                    "{width}\n{joined}"
                );
            } else if width >= 36 {
                assert!(joined.contains("1 next · 3 after"), "{width}\n{joined}");
            }
            assert!(joined.contains("fix the tests") || width < 30, "{width}");
            // The hint row always keeps `close`.
            assert!(joined.contains("close"), "{width}\n{joined}");
            assert!(
                view.interact
                    .by_target(&Target::ListRow { layer: 7, index: 0 })
                    .is_some()
            );
            // The footer rows stay free.
            assert!(
                rows[18..].iter().all(|row| row.trim().is_empty()),
                "{width}"
            );
        }
    }

    #[test]
    fn rows_show_notes_for_attachments_and_features() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let store = store_with(sample());
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let area = Rect::new(0, 0, 100, 20);
        let mut buf = Buffer::empty(area);
        let mut view = ViewState::new();
        QueueListLayer::new(1).render(&ctx, area, &mut buf, &mut view);
        let joined = text_of(&buf, area).join("\n");
        assert!(joined.contains("(2 attachments)"), "{joined}");
        assert!(joined.contains("(feature)"), "{joined}");
        assert!(joined.contains("2. After run  then release"), "{joined}");
    }

    #[test]
    fn keys_move_remove_reorder_and_close() {
        let store = store_with(sample());
        let mut layer = QueueListLayer::new(3);
        layer.sync(&store);
        layer.handle_key(&key(KeyCode::Down), &store);
        assert_eq!(layer.selected, 1);
        layer.handle_key(&key(KeyCode::Char('j')), &store);
        assert_eq!(layer.selected, 2);
        layer.handle_key(&key(KeyCode::Char('k')), &store);
        assert_eq!(layer.selected, 1);
        layer.handle_key(&key(KeyCode::End), &store);
        assert_eq!(layer.selected, 3);
        layer.handle_key(&key(KeyCode::Home), &store);
        assert_eq!(layer.selected, 0);

        let remove = layer.handle_key(&key(KeyCode::Char('d')), &store);
        assert_eq!(
            sends(&remove),
            vec![Outgoing::Rpc(RpcCommand::RemoveQueued {
                queue_id: "1".to_string()
            })]
        );
        let up = layer.handle_key(&KeyEvent::new(KeyCode::Up, KeyModifiers::SHIFT), &store);
        assert_eq!(
            sends(&up),
            vec![Outgoing::Rpc(RpcCommand::MoveQueued {
                queue_id: "1".to_string(),
                direction: QueueDirection::Up
            })]
        );
        let down = layer.handle_key(&key(KeyCode::Char('J')), &store);
        assert!(matches!(
            sends(&down).as_slice(),
            [Outgoing::Rpc(RpcCommand::MoveQueued {
                direction: QueueDirection::Down,
                ..
            })]
        ));
        let close = layer.handle_key(&key(KeyCode::Esc), &store);
        assert_eq!(
            close,
            KeyOutcome::action(Action::Overlay(OverlayAction::Close(3)))
        );
        let close = layer.handle_key(&key(KeyCode::Char('q')), &store);
        assert_eq!(
            close,
            KeyOutcome::action(Action::Overlay(OverlayAction::Close(3)))
        );
    }

    #[test]
    fn an_unbound_list_key_does_nothing_in_the_queue_list() {
        let mut store = store_with(sample());
        let overrides = std::collections::BTreeMap::from([
            ("tui.select.cancel".to_string(), Vec::new()),
            ("tui.select.up".to_string(), Vec::new()),
            ("tui.select.pageDown".to_string(), Vec::new()),
        ]);
        store.keymap =
            std::sync::Arc::new(crate::keymap::Keymap::for_host(Some("darwin"), &overrides));
        let mut layer = QueueListLayer::new(3);
        layer.sync(&store);
        layer.handle_key(&key(KeyCode::Down), &store);
        assert_eq!(layer.selected, 1);
        assert_eq!(
            layer.handle_key(&key(KeyCode::Esc), &store),
            KeyOutcome::consumed()
        );
        layer.handle_key(&key(KeyCode::Up), &store);
        layer.handle_key(&key(KeyCode::PageDown), &store);
        assert_eq!(layer.selected, 1);
        // The vim alias stays: no search line here.
        assert_eq!(
            layer.handle_key(&key(KeyCode::Char('q')), &store),
            KeyOutcome::action(Action::Overlay(OverlayAction::Close(3)))
        );
    }

    #[test]
    fn s_switches_the_selected_message_to_the_other_kind_and_the_hint_names_it() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let store = store_with(sample());
        let mut layer = QueueListLayer::new(3);
        layer.sync(&store);
        let hint_row = |layer: &QueueListLayer| -> String {
            let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
            let area = Rect::new(0, 0, 100, 20);
            let mut buf = Buffer::empty(area);
            let mut view = ViewState::new();
            view.footer.rows = 2;
            layer.render(&ctx, area, &mut buf, &mut view);
            text_of(&buf, area).join("\n")
        };
        // A next-turn message offers the move to after the run, and the other way round.
        assert!(hint_row(&layer).contains("s after run"));
        let toggled = layer.handle_key(&key(KeyCode::Char('s')), &store);
        assert_eq!(
            sends(&toggled),
            vec![Outgoing::Invoke {
                op: InvokeOp::SetQueuedInputMode,
                args: vec![json!("1"), json!("followUp")],
            }]
        );
        layer.handle_key(&key(KeyCode::Down), &store);
        assert!(hint_row(&layer).contains("s next turn"));
        let toggled = layer.handle_key(&key(KeyCode::Char('s')), &store);
        assert_eq!(
            sends(&toggled),
            vec![Outgoing::Invoke {
                op: InvokeOp::SetQueuedInputMode,
                args: vec![json!("2"), json!("steer")],
            }]
        );
        // The selection follows the message when it lands last among its new kind.
        assert_eq!(layer.selected_id.as_deref(), Some("2"));
    }

    #[test]
    fn s_bound_to_a_list_command_hides_its_hint_and_still_switches_the_message() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let mut store = store_with(sample());
        let overrides = std::collections::BTreeMap::from([(
            cmd::SELECT_UP.to_string(),
            vec!["up".to_string(), "s".to_string()],
        )]);
        store.keymap = std::sync::Arc::new(crate::keymap::Keymap::with_overrides(&overrides));
        let mut layer = QueueListLayer::new(3);
        layer.sync(&store);
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let area = Rect::new(0, 0, 100, 20);
        let mut buf = Buffer::empty(area);
        let mut view = ViewState::new();
        view.footer.rows = 2;
        layer.render(&ctx, area, &mut buf, &mut view);
        let shown = text_of(&buf, area).join("\n");
        assert!(shown.contains("d delete"), "{shown}");
        assert!(!shown.contains("after run ·"), "{shown}");
        assert!(!shown.contains(" s "), "{shown}");
        // As in the Node list, `s` is read before the cursor keys: it switches the message rather than moving.
        layer.handle_key(&key(KeyCode::Down), &store);
        let toggled = layer.handle_key(&key(KeyCode::Char('s')), &store);
        assert_eq!(
            sends(&toggled),
            vec![Outgoing::Invoke {
                op: InvokeOp::SetQueuedInputMode,
                args: vec![json!("2"), json!("steer")],
            }]
        );
        assert_eq!(layer.selected, 1);
    }

    #[test]
    fn the_ascii_set_replaces_the_queue_marks() {
        assert_eq!(
            glyphs::with_ascii(|| crate::ui::list_row::cursor_text(true)),
            format!("{} ", glyphs::GlyphSet::ascii().cursor)
        );
        assert_ne!(
            glyphs::GlyphSet::ascii().cursor,
            glyphs::GlyphSet::unicode().cursor
        );
        assert_eq!(
            glyphs::with_ascii(|| crate::ui::list_row::cursor_text(false)),
            "  "
        );
    }

    #[test]
    fn an_empty_list_only_closes() {
        let store = Store::new();
        let mut layer = QueueListLayer::new(2);
        assert_eq!(
            layer.handle_key(&key(KeyCode::Char('d')), &store),
            KeyOutcome::consumed()
        );
        assert_eq!(
            layer.handle_key(&key(KeyCode::Esc), &store),
            KeyOutcome::action(Action::Overlay(OverlayAction::Close(2)))
        );
    }

    #[test]
    fn editing_holds_then_releases_the_message() {
        let mut store = store_with(sample());
        store.overlay.push(OverlayKind::QueueList);
        let mut layer = QueueListLayer::new(5);
        layer.sync(&store);
        layer.handle_key(&key(KeyCode::Down), &store);
        let hold = layer.handle_key(&key(KeyCode::Enter), &store);
        assert!(matches!(
            sends(&hold).as_slice(),
            [Outgoing::Invoke {
                op: InvokeOp::HoldQueuedInput,
                ..
            }]
        ));
        // The host answers with the held message.
        crate::store::status::on_invoke(
            &mut store,
            InvokeOp::HoldQueuedInput,
            &json!({"id": "2", "mode": "followUp", "text": "then", "imageCount": 0, "held": true}),
        );
        layer.sync(&store);
        assert!(layer.editing.is_some());
        layer.handle_key(&key(KeyCode::Char('!')), &store);
        layer.handle_key(&key(KeyCode::Left), &store);
        layer.handle_key(&key(KeyCode::Backspace), &store);
        layer.handle_paste(" 🦀", &store);
        let save = layer.handle_key(&key(KeyCode::Enter), &store);
        match sends(&save).as_slice() {
            [
                Outgoing::Invoke {
                    op: InvokeOp::ReleaseQueuedInput,
                    args,
                },
            ] => {
                assert_eq!(args[0], json!("2"));
                assert_eq!(args[1], json!("the 🦀!"));
            }
            other => panic!("unexpected {other:?}"),
        }
        assert!(layer.editing.is_none());
    }

    #[test]
    fn escape_releases_an_edit_unchanged() {
        let mut store = store_with(sample());
        store.overlay.push(OverlayKind::QueueList);
        let mut layer = QueueListLayer::new(5);
        layer.sync(&store);
        layer.handle_key(&key(KeyCode::Enter), &store);
        crate::store::status::on_invoke(
            &mut store,
            InvokeOp::HoldQueuedInput,
            &json!({"id": "1", "mode": "steer", "text": "fix the tests", "imageCount": 0}),
        );
        layer.sync(&store);
        let cancel = layer.handle_key(&key(KeyCode::Esc), &store);
        assert!(matches!(
            sends(&cancel).as_slice(),
            [Outgoing::Invoke { op: InvokeOp::ReleaseQueuedInput, args }] if args.len() == 1
        ));
    }

    #[test]
    fn editing_uses_visual_rows_and_deletes_a_combining_sequence_as_one() {
        let store = store_with(sample());
        let mut layer = QueueListLayer::new(5);
        layer.editing = Some(Editing {
            id: "1".to_string(),
            number: 1,
            mode: QueueMode::Steer,
            edit: TextBuffer::new("abcdef"),
        });
        let mut store = store;
        store.app.cols = 6;
        for code in [
            KeyCode::Up,
            KeyCode::Char('e'),
            KeyCode::Char('\u{301}'),
            KeyCode::Backspace,
        ] {
            layer.handle_key(&key(code), &store);
        }
        let edit = &layer.editing.as_ref().expect("still held").edit;
        assert_eq!(edit.text(), "abcdef");
        assert_eq!(edit.cursor(), 2);
    }

    #[test]
    fn the_edit_view_draws_the_text_and_places_the_cursor() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let store = store_with(sample());
        let mut layer = QueueListLayer::new(5);
        layer.editing = Some(Editing {
            id: "1".to_string(),
            number: 1,
            mode: QueueMode::Steer,
            edit: TextBuffer::new("日本語 text\nsecond"),
        });
        for width in [24u16, 60] {
            let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
            assert_eq!(
                usize::from(layer.desired_height(&ctx, width)),
                EDIT_ROWS + 5
            );
            let area = Rect::new(0, 0, width, 20);
            let mut buf = Buffer::empty(area);
            let mut view = ViewState::new();
            layer.render(&ctx, area, &mut buf, &mut view);
            let joined = text_of(&buf, area).join("\n");
            assert!(joined.contains("Edit queued"), "{joined}");
            assert!(joined.contains("second"), "{joined}");
            let cursor = view.cursor.map(|cursor| cursor.position);
            assert!(cursor.is_some_and(|position| position.x < width));
        }
    }

    #[test]
    fn clicks_select_and_the_wheel_moves_the_cursor() {
        let store = store_with(sample());
        let mut layer = QueueListLayer::new(4);
        layer.sync(&store);
        layer.handle_pointer(
            &PointerEvent::Click {
                target: Target::ListRow { layer: 4, index: 2 },
                pos: Position::new(1, 1),
            },
            &store,
        );
        assert_eq!(layer.selected, 2);
        layer.handle_pointer(
            &PointerEvent::Scroll {
                target: Some(Target::LayerBody { layer: 4 }),
                pos: Position::new(1, 1),
                dx: 0,
                dy: 3,
            },
            &store,
        );
        assert_eq!(layer.selected, 3);
        layer.handle_pointer(
            &PointerEvent::Scroll {
                target: None,
                pos: Position::new(1, 1),
                dx: 0,
                dy: -1,
            },
            &store,
        );
        assert_eq!(layer.selected, 2);
    }

    #[test]
    fn the_selection_follows_a_message_when_the_order_changes() {
        let mut store = store_with(sample());
        let mut layer = QueueListLayer::new(4);
        layer.sync(&store);
        layer.handle_key(&key(KeyCode::Down), &store);
        assert_eq!(layer.selected_id.as_deref(), Some("2"));
        publish(
            &mut store,
            json!([
                {"id": "2", "mode": "steer", "text": "then", "imageCount": 0},
                {"id": "1", "mode": "steer", "text": "fix", "imageCount": 0},
            ]),
        );
        layer.sync(&store);
        assert_eq!(layer.selected, 0);
    }

    #[test]
    fn hints_drop_the_least_needed_first() {
        let hints = |keep: usize| -> Vec<String> {
            fit_hints(
                vec![
                    hint("↑↓", "move", 5),
                    hint("shift+↑↓", "reorder", 4),
                    hint("enter", "edit", 2),
                    hint("d", "delete", 1),
                    hint("esc", "close", 0),
                ],
                keep,
            )
            .into_iter()
            .map(|hint| hint.label.to_string())
            .collect()
        };
        assert_eq!(hints(200).len(), 5);
        assert_eq!(hints(34), vec!["edit", "delete", "close"]);
        assert_eq!(hints(30), vec!["delete", "close"]);
        assert_eq!(hints(5), vec!["close"]);
    }

    #[test]
    fn long_messages_are_cut_to_the_row_with_an_ellipsis() {
        let theme = Theme::octocode_dark(ColorMode::TrueColor);
        let store = store_with(json!([
            {"id": "1", "mode": "steer", "text": "日本語のとても長いメッセージ 🦀 ".repeat(8), "imageCount": 0},
        ]));
        for width in [12u16, 30, 60] {
            let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
            let area = Rect::new(0, 0, width, 10);
            let mut buf = Buffer::empty(area);
            let mut view = ViewState::new();
            let mut layer = QueueListLayer::new(1);
            layer.sync(&store);
            layer.render(&ctx, area, &mut buf, &mut view);
            let rows = text_of(&buf, area);
            let row = rows.iter().find(|row| row.starts_with("› 1.")).cloned();
            assert!(
                row.as_deref()
                    .is_some_and(|row| row.trim_end().ends_with('…')),
                "{width}: {rows:?}"
            );
            for line in area_lines(&ctx, width) {
                assert!(width_of(&line) <= usize::from(width), "{width}");
            }
        }
    }
}
