//! The generic dialogs of `ui.request`: `select`, `confirm`, `input` and `editor`, and the multi-line [`TextArea`] the
//! editor dialog and the ask write-in share.
//!
//! The guard
//! confirms (`Running work`, `Request budget reached`, `Running agents`, `Switch permissions to <mode>?`) arrive as `confirm` requests and use the same layer.
//!
//! - A `select` is a numbered list, or, when its `ask` view names exactly its options, the ask card (a permission
//!   prompt is such a card with the warning border). It answers one of its `options` verbatim; Esc answers
//!   `cancelled`. A click on the selected row confirms unless the first answer is a safe one (`No`, `Cancel`,
//!   `Not now`).
//! - An `ask` whose one question is a permission prompt is that selector too, over the question's card
//!   (`askInTerminal.approve`): it answers `replies` with the option picked by id, and the deny-with-a-note row opens
//!   a one-line note that rides beside its pick. While a note or a message to the agent is typed, clicks do nothing.
//! - A `confirm` lists `No` first and answers `confirmed`; its timeout shows as `auto: No in Ns` that no key stops and
//!   answers No when it ends. It is the ask dialog's (`confirmInAsk`): `Question 1 of 1 · Choose one`, no vim keys.
//! - An `input` answers `value`; its `placeholder` is not drawn (the Node dialog ignores it). An `editor` answers
//!   `value`: Enter submits, Shift+Enter breaks the line, `ctrl+g` edits in `$EDITOR`.
//! - Timeouts are the host's too (it sends `ui.dismiss`); `Layer::tick` answers at the same deadline so a missed
//!   dismissal never leaves the question open.

use std::cell::{Cell, RefCell};
use std::time::{Duration, Instant};

use ratatui::buffer::Buffer;
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use ratatui::layout::Rect;
use ratatui::text::{Line, Span};
use unicode_segmentation::UnicodeSegmentation;

use crate::keymap::{KeyContext, Keymap, cmd};
use crate::protocol::{AskRequest, CancelReason, QuestionType, Reply, UiAnswer, UiRequest};
use crate::store::editor::buffer::TextBuffer;
use crate::store::{Action, OverlayAction, Store, TranscriptAction};
use crate::text::sanitize::sanitize_terminal_text;
use crate::text::{WrapOptions, str_width, wrap_line};
use crate::theme::Token;
use crate::ui::component::{Component, Ctx, Hint, KeyOutcome, Layer};
use crate::ui::editor::line::{LineEvent, LineInput};
use crate::ui::interact::{Accepts, Region, Target};
use crate::ui::pointer::PointerEvent;
use crate::ui::{CursorRequest, ViewState};

use super::approval;
use super::ask::{
    Card, CardState, CardView, Content, Countdown, DIALOG_WIDTH, click_may_confirm, content_width,
    countdown_text, has_more, paint_dialog, question_view_for_confirm, render_card, row_hits,
    start_row, view_of, view_of_ask, write_in_row,
};
use super::list_kit::{
    ListRow, ListState, RowStyle, VimStep, dialog_hints, frame, hint, hint_line, key_text,
    list_rows, modal_rect, move_key, vim_step,
};

// ---------------------------------------------------------------------------------------------------------------
// the multi-line text area
// ---------------------------------------------------------------------------------------------------------------

/// What a key did to a [`TextArea`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AreaEvent {
    Ignored,
    Changed,
    /// Enter: the text is final.
    Submit,
    /// Esc (the list's cancel key).
    Cancel,
    /// `ctrl+g`: edit in `$EDITOR`.
    External,
}

/// A multi-line text input: the editing keys of the prompt through the keymap, Enter submits, Shift+Enter (or
/// Ctrl+J) breaks the line, text wraps to the width and scrolls to keep the cursor in view.
#[derive(Debug, Clone, Default)]
pub struct TextArea {
    buffer: TextBuffer,
    /// The wrap width of the last draw (vertical moves use it).
    width: Cell<usize>,
}

impl TextArea {
    pub fn new(text: &str) -> Self {
        Self {
            buffer: TextBuffer::new(text),
            width: Cell::new(40),
        }
    }

    pub fn text(&self) -> &str {
        self.buffer.text()
    }

    /// Replaces the text; the cursor goes to the end.
    pub fn set(&mut self, text: &str) {
        self.buffer.set(text);
    }

    pub fn handle_key(&mut self, key: &KeyEvent, keymap: &Keymap) -> AreaEvent {
        if key.kind == KeyEventKind::Release {
            return AreaEvent::Ignored;
        }
        if keymap.command(KeyContext::List, key) == Some(cmd::SELECT_CANCEL) {
            return AreaEvent::Cancel;
        }
        if keymap.command(KeyContext::Global, key) == Some(cmd::EDITOR_EXTERNAL) {
            return AreaEvent::External;
        }
        let wrap = self.width.get().max(1);
        let Some(command) = keymap.command(KeyContext::Editor, key) else {
            return self.typed(key);
        };
        match command {
            cmd::SUBMIT => return AreaEvent::Submit,
            cmd::NEW_LINE => self.buffer.insert_str("\n"),
            cmd::DELETE_BACK => {
                self.buffer.backspace();
            }
            cmd::DELETE_FORWARD => {
                self.buffer.delete();
            }
            cmd::DELETE_WORD_BACK => {
                self.buffer.kill_word_back();
            }
            cmd::DELETE_WORD_FORWARD => {
                self.buffer.kill_word_forward();
            }
            cmd::DELETE_TO_LINE_START => {
                self.buffer.kill_to_line_start();
            }
            cmd::DELETE_TO_LINE_END => {
                self.buffer.kill_to_line_end();
            }
            cmd::CURSOR_LEFT => self.buffer.move_left(),
            cmd::CURSOR_RIGHT => self.buffer.move_right(),
            cmd::CURSOR_UP => {
                self.buffer.move_vertical(-1, wrap);
            }
            cmd::CURSOR_DOWN => {
                self.buffer.move_vertical(1, wrap);
            }
            cmd::LINE_START => self.buffer.move_home(),
            cmd::LINE_END => self.buffer.move_end(),
            cmd::WORD_LEFT => self.buffer.move_word_left(),
            cmd::WORD_RIGHT => self.buffer.move_word_right(),
            _ => return AreaEvent::Ignored,
        }
        AreaEvent::Changed
    }

    fn typed(&mut self, key: &KeyEvent) -> AreaEvent {
        if key
            .modifiers
            .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER)
        {
            return AreaEvent::Ignored;
        }
        match key.code {
            KeyCode::Char(ch) if !ch.is_control() => {
                self.buffer.insert_char(ch);
                AreaEvent::Changed
            }
            _ => AreaEvent::Ignored,
        }
    }

    /// A bracketed paste: line breaks stay, tabs become spaces, other control characters go.
    pub fn handle_paste(&mut self, text: &str) {
        let clean: String = crate::store::editor::buffer::normalize(text)
            .chars()
            .filter(|ch| *ch == '\n' || !ch.is_control())
            .collect();
        self.buffer.insert_str(&clean);
    }

    /// The text as at most `max_rows` rows at `width`, scrolled to keep the cursor in view, and the cursor's row
    /// and column among them.
    pub fn lines(
        &self,
        ctx: &Ctx<'_>,
        width: u16,
        max_rows: usize,
    ) -> (Vec<Line<'static>>, (usize, u16)) {
        let wrap = usize::from(width).saturating_sub(1).max(1);
        self.width.set(wrap);
        let rows = self.buffer.visual_lines_arc(wrap);
        let (row, column) = self.buffer.cursor_cell(wrap);
        let max_rows = max_rows.max(1);
        let top = (row + 1).saturating_sub(max_rows);
        let style = ctx.theme.style(Token::Text);
        let text = self.buffer.text();
        let mut lines: Vec<Line<'static>> = rows
            .iter()
            .skip(top)
            .take(max_rows)
            .map(|visual| {
                Line::from(Span::styled(
                    text[visual.start..visual.end].to_string(),
                    style,
                ))
            })
            .collect();
        if lines.is_empty() {
            lines.push(Line::default());
        }
        (
            lines,
            (row - top, u16::try_from(column).unwrap_or(u16::MAX)),
        )
    }
}

// ---------------------------------------------------------------------------------------------------------------
// shared pieces
// ---------------------------------------------------------------------------------------------------------------

fn clean_line(text: &str) -> String {
    sanitize_terminal_text(text).replace(['\r', '\n'], " ")
}

/// The title of a plain dialog: its lines in accent bold, wrapped (`plainTitle` may carry several lines).
pub(super) fn heading_lines(
    ctx: &Ctx<'_>,
    title: &str,
    suffix: &str,
    width: u16,
) -> Vec<Line<'static>> {
    let style = ctx.theme.bold(Token::Accent);
    let cleaned = sanitize_terminal_text(title).into_owned();
    let mut lines = Vec::new();
    let count = cleaned.split('\n').count();
    for (index, line) in cleaned.split('\n').enumerate() {
        let text = if index + 1 == count {
            format!("{line}{suffix}")
        } else {
            line.to_string()
        };
        let wrapped = wrap_line(
            &Line::from(Span::styled(text, style)),
            width.max(1),
            &WrapOptions::default(),
        );
        if wrapped.is_empty() {
            lines.push(Line::default());
        } else {
            lines.extend(wrapped);
        }
    }
    lines
}

fn seconds_of(ms: u64) -> u64 {
    ms.div_ceil(1000)
}

/// The text a typed key adds to a write-in (`typedText`): none for control keys.
fn typed_char(key: &KeyEvent) -> Option<char> {
    if key
        .modifiers
        .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER)
    {
        return None;
    }
    match key.code {
        KeyCode::Char(ch) if !ch.is_control() => Some(ch),
        _ => None,
    }
}

fn pop_grapheme(text: &mut String) {
    if let Some((index, _)) = text.grapheme_indices(true).next_back() {
        text.truncate(index);
    }
}

/// A bracketed paste as the selector types it (`typedText`): each run of line breaks, with the blanks around it,
/// becomes one space; a paste that still holds a control character (a tab, an escape) is no text.
fn pasted_line(text: &str) -> Option<String> {
    let mut out = String::new();
    let mut gap = false;
    for ch in text.chars() {
        if matches!(ch, '\r' | '\n') {
            while out.ends_with(char::is_whitespace) {
                out.pop();
            }
            gap = true;
            continue;
        }
        if gap && ch.is_whitespace() {
            continue;
        }
        if gap {
            out.push(' ');
            gap = false;
        }
        out.push(ch);
    }
    if gap {
        out.push(' ');
    }
    (!out.is_empty() && !out.chars().any(char::is_control)).then_some(out)
}

// ---------------------------------------------------------------------------------------------------------------
// select and confirm
// ---------------------------------------------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ChoiceKind {
    Select,
    Confirm,
    /// An `ask` request whose one question is a permission prompt: drawn as the terminal draws it
    /// (`askInTerminal.approve`, the selector over the question's card) and answered with `replies`.
    Approval,
}

/// The question an [`ChoiceKind::Approval`] dialog answers: its id and the option id of each row.
#[derive(Debug, Clone)]
struct ApprovalAsk {
    question_id: String,
    option_ids: Vec<String>,
}

/// Whether `ask` is one permission prompt, which the selector draws, not the tabbed dialog.
pub fn is_lone_approval(ask: &AskRequest) -> bool {
    matches!(ask.questions.as_slice(), [question] if question.kind == QuestionType::Approval)
}

/// A `select` or `confirm` dialog, or a lone approval `ask`.
pub struct ChoiceLayer {
    id: u64,
    request_id: String,
    kind: ChoiceKind,
    approval_ask: Option<ApprovalAsk>,
    title: String,
    approval: bool,
    options: Vec<String>,
    /// The ask card, when the dialog draws one.
    card: Option<CardView>,
    cursor: usize,
    expanded: bool,
    /// The write-in's text while it is open (card mode).
    writing: Option<String>,
    countdown: Option<Countdown>,
    scroll: Cell<usize>,
    page: Cell<usize>,
    click_confirms: bool,
    answered: bool,
    /// A dialog that opens mid-run keeps what the person types: Enter sends it as a message.
    message_mode: bool,
    draft: String,
}

impl ChoiceLayer {
    pub fn new(id: u64, request_id: &str, store: &Store) -> Option<Self> {
        let request = store.overlay.ui_request(request_id)?;
        let now = store.now;
        let layer = match request {
            UiRequest::Select(select) => {
                let card = select.ask.as_ref().filter(|ask| {
                    ask.options.len() == select.options.len()
                        && ask
                            .options
                            .iter()
                            .zip(&select.options)
                            .all(|(option, label)| &option.label == label)
                });
                let card = card.map(view_of_ask);
                let cursor = card.as_ref().map_or(0, start_row);
                Self {
                    id,
                    request_id: request_id.to_string(),
                    kind: ChoiceKind::Select,
                    approval_ask: None,
                    title: select.title.clone(),
                    approval: select.approval == Some(true) || select.permission.is_some(),
                    options: select.options.clone(),
                    click_confirms: click_may_confirm(
                        select.options.first().map(String::as_str),
                        false,
                    ),
                    card,
                    cursor,
                    expanded: false,
                    writing: None,
                    countdown: select
                        .timeout
                        .filter(|ms| *ms > 0)
                        .map(|ms| Countdown::new(now, seconds_of(ms))),
                    scroll: Cell::new(0),
                    page: Cell::new(8),
                    answered: false,
                    message_mode: store.session.streaming,
                    draft: String::new(),
                }
            }
            UiRequest::Ask(ask) if is_lone_approval(ask) => {
                let question = ask.questions.first()?;
                let options: Vec<String> = question
                    .options
                    .iter()
                    .map(|option| option.label.clone())
                    .collect();
                // The question's card when its rows are exactly the options (the deny-with-a-note option is the
                // write-in row), else the plain title over a numbered list (`DialogSelectorComponent`).
                let view = view_of(question);
                let card = (view.options.len() == options.len()
                    && view
                        .options
                        .iter()
                        .zip(&options)
                        .all(|(option, label)| &option.label == label))
                .then_some(view);
                let cursor = card.as_ref().map_or(0, start_row);
                Self {
                    id,
                    request_id: request_id.to_string(),
                    kind: ChoiceKind::Approval,
                    approval_ask: Some(ApprovalAsk {
                        question_id: question.id.clone(),
                        option_ids: question
                            .options
                            .iter()
                            .map(|option| option.id.clone())
                            .collect(),
                    }),
                    title: approval::plain_title(question),
                    approval: true,
                    click_confirms: click_may_confirm(options.first().map(String::as_str), false),
                    options,
                    card,
                    cursor,
                    expanded: false,
                    writing: None,
                    countdown: ask
                        .timeout
                        .filter(|ms| *ms > 0)
                        .map(|ms| Countdown::new(now, seconds_of(ms))),
                    scroll: Cell::new(0),
                    page: Cell::new(8),
                    answered: false,
                    message_mode: store.session.streaming,
                    draft: String::new(),
                }
            }
            UiRequest::Confirm(confirm) => Self {
                id,
                request_id: request_id.to_string(),
                kind: ChoiceKind::Confirm,
                approval_ask: None,
                title: confirm.title.clone(),
                approval: false,
                options: vec!["No".to_string(), "Yes".to_string()],
                card: Some(question_view_for_confirm(&confirm.title, &confirm.message)),
                cursor: 0,
                expanded: false,
                writing: None,
                countdown: confirm
                    .timeout
                    .filter(|ms| *ms > 0)
                    .map(|ms| Countdown::new(now, seconds_of(ms))),
                scroll: Cell::new(0),
                page: Cell::new(8),
                click_confirms: false,
                answered: false,
                message_mode: false,
                draft: String::new(),
            },
            _ => return None,
        };
        Some(layer)
    }

    fn answer_action(&self, answer: UiAnswer) -> Action {
        Action::Overlay(OverlayAction::AnswerUi {
            request_id: self.request_id.clone(),
            answer,
        })
    }

    /// The answer for the highlighted row.
    fn selected_answer(&self) -> Option<UiAnswer> {
        match self.kind {
            ChoiceKind::Select => self
                .options
                .get(self.cursor)
                .map(|option| UiAnswer::Value(option.clone())),
            ChoiceKind::Confirm => Some(UiAnswer::Confirmed(self.cursor == 1)),
            ChoiceKind::Approval => self.approval_reply(None),
        }
    }

    /// An approval's answer: the highlighted option by id, and the note typed in its write-in beside it (no note is a plain pick).
    fn approval_reply(&self, note: Option<String>) -> Option<UiAnswer> {
        let ask = self.approval_ask.as_ref()?;
        let pick = ask.option_ids.get(self.cursor)?;
        Some(UiAnswer::Replies(vec![Reply::Answer {
            id: ask.question_id.clone(),
            picks: vec![pick.clone()],
            text: note.filter(|note| !note.is_empty()),
            auto: None,
        }]))
    }

    /// The answer the write-in's Enter sends: the write-in row with the note typed (`onWriteIn`, then the row).
    fn write_in_answer(&self, note: &str) -> Option<UiAnswer> {
        match self.kind {
            ChoiceKind::Approval => self.approval_reply(Some(note.trim().to_string())),
            _ => self.selected_answer(),
        }
    }

    /// What the timeout answers: a select is cancelled, a confirmation says No, an approval times out.
    fn expiry_answer(&self) -> UiAnswer {
        match (self.kind, &self.approval_ask) {
            (ChoiceKind::Confirm, _) => UiAnswer::Confirmed(false),
            (ChoiceKind::Approval, Some(ask)) => UiAnswer::Replies(vec![Reply::Cancelled {
                id: ask.question_id.clone(),
                cancelled: CancelReason::Timeout,
            }]),
            _ => UiAnswer::Cancelled(true),
        }
    }

    /// Enter: the write-in row opens its editor, any other row answers.
    fn confirm(&mut self) -> Vec<Action> {
        if let Some(card) = &self.card
            && write_in_row(card) == Some(self.cursor)
        {
            self.writing = Some(String::new());
            return Vec::new();
        }
        self.selected_answer()
            .map(|answer| vec![self.answer_action(answer)])
            .unwrap_or_default()
    }

    fn step(&mut self, delta: isize) {
        let last = self.options.len().saturating_sub(1);
        self.cursor = self.cursor.saturating_add_signed(delta).min(last);
    }

    fn keys(&mut self, key: &KeyEvent, store: &Store) -> Vec<Action> {
        if let Some(text) = &mut self.writing {
            // The write-in: typed text, Backspace, Esc back, Enter sends. The host takes the row's label.
            if store.keymap.command(KeyContext::List, key) == Some(cmd::SELECT_CANCEL) {
                self.writing = None;
            } else if store.keymap.command(KeyContext::List, key) == Some(cmd::SELECT_CONFIRM) {
                let note = std::mem::take(text);
                self.writing = None;
                return self
                    .write_in_answer(&note)
                    .map(|answer| vec![self.answer_action(answer)])
                    .unwrap_or_default();
            } else if key.code == KeyCode::Backspace {
                pop_grapheme(text);
            } else if let Some(ch) = typed_char(key) {
                text.push(ch);
            }
            return Vec::new();
        }
        let count = self.options.len();
        let list = store.keymap.command(KeyContext::List, key);
        let plain = key.modifiers.is_empty();
        // The card's own keys come first: tab shows the details, a digit moves the cursor while no message is typed.
        if self.card.is_some() {
            match key.code {
                KeyCode::Tab if plain => {
                    self.expanded = !self.expanded;
                    return Vec::new();
                }
                KeyCode::Char(digit @ '1'..='9')
                    if plain
                        && self.draft.is_empty()
                        && usize::from(digit as u8 - b'0') <= count =>
                {
                    self.cursor = usize::from(digit as u8 - b'1');
                    return Vec::new();
                }
                _ if list == Some(cmd::SELECT_CONFIRM)
                    && self.draft.is_empty()
                    && self
                        .card
                        .as_ref()
                        .is_some_and(|card| write_in_row(card) == Some(self.cursor)) =>
                {
                    self.writing = Some(String::new());
                    return Vec::new();
                }
                _ => {}
            }
        }
        if self.message_mode
            && let Some(actions) = self.draft_key(key, store)
        {
            return actions;
        }
        // A confirmation is the ask dialog's (`confirmInAsk`): no vim keys and no tool toggle there.
        let selector = self.kind != ChoiceKind::Confirm;
        let vim = !self.message_mode && selector;
        if selector && store.keymap.command(KeyContext::Global, key) == Some(cmd::TOOLS_EXPAND) {
            return vec![Action::Transcript(TranscriptAction::ToggleExpandAll)];
        }
        match (list, key.code) {
            (Some(cmd::SELECT_CANCEL), _) => {
                return vec![self.answer_action(UiAnswer::Cancelled(true))];
            }
            (Some(cmd::SELECT_CONFIRM), _) => return self.confirm(),
            (Some(cmd::SELECT_UP), _) => self.step(-1),
            (Some(cmd::SELECT_DOWN), _) => self.step(1),
            _ if vim_step(key, !vim) == Some(VimStep::Up) => self.step(-1),
            _ if vim_step(key, !vim) == Some(VimStep::Down) => self.step(1),
            (_, KeyCode::Char(digit @ '1'..='9'))
                if plain && self.card.is_none() && usize::from(digit as u8 - b'0') <= count =>
            {
                self.cursor = usize::from(digit as u8 - b'1');
            }
            (Some(cmd::SELECT_PAGE_UP), _) if self.card.is_none() => {
                self.step(-(self.page.get() as isize));
            }
            (Some(cmd::SELECT_PAGE_DOWN), _) if self.card.is_none() => {
                self.step(self.page.get() as isize);
            }
            (Some(cmd::SELECT_HOME), _) if self.card.is_none() => self.cursor = 0,
            (Some(cmd::SELECT_END), _) if self.card.is_none() => {
                self.cursor = count.saturating_sub(1);
            }
            _ => {}
        }
        Vec::new()
    }

    /// The message typed while a run goes on (`handleDraftInput`): `None` when the key is not the draft's.
    fn draft_key(&mut self, key: &KeyEvent, store: &Store) -> Option<Vec<Action>> {
        let list = store.keymap.command(KeyContext::List, key);
        if let Some(ch) = typed_char(key) {
            self.draft.push(ch);
        } else if self.draft.is_empty() {
            return None;
        } else if key.code == KeyCode::Backspace {
            pop_grapheme(&mut self.draft);
        } else if list == Some(cmd::SELECT_CANCEL)
            || store.keymap.command(KeyContext::Editor, key) == Some(cmd::DELETE_TO_LINE_START)
        {
            self.draft.clear();
        } else if list == Some(cmd::SELECT_CONFIRM) {
            let text = std::mem::take(&mut self.draft).trim().to_string();
            if text.is_empty() {
                return Some(Vec::new());
            }
            // Submitted as if typed in the prompt: the draft already there is put back afterwards.
            let before = store.editor.text().to_string();
            return Some(vec![
                Action::Editor(crate::store::EditorAction::SetText(text)),
                Action::Submit(crate::store::SubmitKind::Default),
                Action::Editor(crate::store::EditorAction::SetText(before)),
            ]);
        } else {
            return None;
        }
        Some(Vec::new())
    }

    /// The `Message:` line and the cursor column it puts the caret at.
    fn message_line(&self, ctx: &Ctx<'_>) -> Line<'static> {
        if self.draft.is_empty() {
            Line::from(Span::styled(
                " Type to message the agent; Enter sends it and does not select.",
                ctx.theme.style(Token::Dim),
            ))
        } else {
            Line::from(vec![
                Span::styled(" Message: ", ctx.theme.style(Token::Dim)),
                Span::styled(clean_line(&self.draft), ctx.theme.style(Token::Text)),
            ])
        }
    }

    // ---- drawing -------------------------------------------------------------------------------------------------

    fn frame_title(&self) -> (String, Token) {
        match (self.kind, self.approval) {
            (ChoiceKind::Approval, _) | (_, true) => approval::decorate("Permission", true),
            (ChoiceKind::Confirm, false) => approval::decorate("Confirm", false),
            (ChoiceKind::Select, false) => approval::decorate("Select", false),
        }
    }

    /// The line above a confirmation's card: the ask dialog's `Question 1 of 1 · Choose one`.
    fn lead_lines(&self, ctx: &Ctx<'_>, width: u16) -> Vec<Line<'static>> {
        if self.kind != ChoiceKind::Confirm {
            return Vec::new();
        }
        vec![crate::text::truncate_line(
            &Line::from(Span::styled(
                format!(
                    " Question 1 of 1{}Choose one",
                    crate::theme::glyphs::set().sep
                ),
                ctx.theme.style(Token::Muted),
            )),
            usize::from(width),
        )]
    }

    fn scrolled_write_in(title: &str, text: &str, width: u16) -> (String, String) {
        use unicode_segmentation::UnicodeSegmentation as _;
        let prefix = format!("{}: ", clean_line(title));
        let clean = clean_line(text);
        // Leave 1 leading margin column and 1 trailing cursor column inside `width`.
        let budget = usize::from(width).saturating_sub(str_width(&prefix) + 2);
        if budget == 0 || str_width(&clean) <= budget {
            return (prefix, clean);
        }
        let ell = crate::theme::glyphs::set().ellipsis;
        let ell_w = str_width(ell);
        if budget <= ell_w {
            return (prefix, ell.to_string());
        }
        let mut tail: Vec<&str> = Vec::new();
        let mut used = 0usize;
        for g in clean.graphemes(true).rev() {
            let gw = crate::text::grapheme_width(g);
            if used + gw > budget - ell_w {
                break;
            }
            tail.push(g);
            used += gw;
        }
        tail.reverse();
        (prefix, format!("{ell}{}", tail.concat()))
    }

    fn card_state(&self, ctx: &Ctx<'_>, width: u16) -> CardState {
        let now = ctx.now;
        let countdown = self
            .countdown
            .as_ref()
            .filter(|_| self.kind == ChoiceKind::Confirm)
            .filter(|countdown| countdown.running(now))
            .map(|countdown| countdown_text(&["No".to_string()], countdown.remaining(now)));
        let editor = self.writing.as_ref().map(|text| {
            let title = self
                .card
                .as_ref()
                .and_then(|card| card.write_in.as_ref())
                .map_or("Write", |write_in| write_in.title.as_str());
            let (prefix, shown) = Self::scrolled_write_in(title, text, width);
            vec![Line::from(vec![
                Span::styled(prefix, ctx.theme.style(Token::Dim)),
                Span::styled(shown, ctx.theme.style(Token::Text)),
            ])]
        });
        CardState {
            cursor: self.cursor,
            expanded: self.expanded,
            countdown,
            editor,
            ..CardState::default()
        }
    }

    fn card_content(&self, ctx: &Ctx<'_>, card_view: &CardView, width: u16) -> Content {
        let state = self.card_state(ctx, width);
        let card: Card = render_card(ctx, card_view, &state, width);
        let mut lines = self.lead_lines(ctx, width);
        let base = lines.len();
        let mut content = Content {
            hits: if self.writing.is_none() {
                row_hits(&card, self.id, base, width)
            } else {
                Vec::new()
            },
            focus: card
                .rows
                .get(self.cursor)
                .zip(card.rows.get(self.cursor + 1))
                .map(|(start, end)| (base + *start, base + *end)),
            ..Content::default()
        };
        lines.extend(card.lines);
        content.lines = lines;
        if let Some(text) = &self.writing {
            let title = card_view
                .write_in
                .as_ref()
                .map_or("Write", |write_in| write_in.title.as_str());
            let (prefix, shown) = Self::scrolled_write_in(title, text, width);
            let col = str_width(&prefix) + str_width(&shown) + 1;
            content.cursor = Some((
                content.lines.len().saturating_sub(1),
                u16::try_from(col).unwrap_or(u16::MAX),
            ));
        }
        if self.kind != ChoiceKind::Confirm
            && let Some(countdown) = self.countdown.as_ref().filter(|c| c.running(ctx.now))
        {
            content.lines.push(Line::from(Span::styled(
                format!(" {}s left", countdown.remaining(ctx.now)),
                ctx.theme.style(Token::Dim),
            )));
        }
        if self.message_mode && self.writing.is_none() {
            content.lines.push(Line::default());
            content.lines.push(self.message_line(ctx));
            if !self.draft.is_empty() {
                let col = str_width(" Message: ") + str_width(&clean_line(&self.draft));
                content.cursor = Some((
                    content.lines.len() - 1,
                    u16::try_from(col).unwrap_or(u16::MAX),
                ));
            }
        }
        content
    }

    fn card_hints(&self, store: &Store, card: &CardView, width: u16) -> Vec<Hint> {
        let confirm = key_text(store, cmd::SELECT_CONFIRM);
        let cancel = key_text(store, cmd::SELECT_CANCEL);
        if self.writing.is_some() {
            return vec![hint(confirm, "send", 1), hint(cancel, "back", 0)];
        }
        let more = has_more(card, usize::from(width));
        match self.kind {
            // The ask dialog's hints (`askHints`): tab shows all, Enter selects.
            ChoiceKind::Confirm => {
                let mut hints = vec![
                    hint(format!("{}/1-9", move_key(store)), "move", 2),
                    hint(confirm, "select", 0),
                ];
                if more {
                    hints.push(hint(
                        "tab",
                        if self.expanded { "less" } else { "show all" },
                        4,
                    ));
                }
                hints.push(hint(cancel, "cancel", 1));
                hints
            }
            ChoiceKind::Select | ChoiceKind::Approval => {
                let tab = |rank| {
                    more.then(|| hint("tab", if self.expanded { "less" } else { "details" }, rank))
                };
                let verb = if write_in_row(card) == Some(self.cursor) {
                    "write"
                } else {
                    "confirm"
                };
                let mut hints = vec![
                    hint(format!("1-{}", self.options.len().min(9)), "pick", 3),
                    hint(confirm, verb, 1),
                ];
                hints.extend(tab(2));
                hints.push(hint(cancel, "cancel", 0));
                hints
            }
        }
    }

    fn render_list(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        let width = content_width(area);
        let suffix = self
            .countdown
            .as_ref()
            .filter(|countdown| countdown.running(ctx.now))
            .map(|countdown| format!(" ({}s)", countdown.remaining(ctx.now)))
            .unwrap_or_default();
        let heading = heading_lines(ctx, &self.title, &suffix, width);
        let head = heading.len();
        let budget = list_rows(area.height, u16::try_from(head).unwrap_or(0) + 6, 12, 3);
        let shown = self.options.len().min(budget).max(1);
        let message_rows = if self.message_mode { 2 } else { 0 };
        let height = u16::try_from(head + 1 + shown + message_rows + 1 + 1 + 2).unwrap_or(u16::MAX);
        let rect = modal_rect(area, DIALOG_WIDTH, height);
        view.interact.add(
            Region::scrollable(rect, Target::LayerBody { layer: self.id }).accepts(Accepts::SCROLL),
        );
        let (title, border) = self.frame_title();
        let inner = frame(ctx, rect, &title, border, buf);
        // Everything but the hint line; a short terminal cuts the dialog here, never outside its frame.
        let body_bottom = inner.bottom().saturating_sub(1);
        let row_y = |offset: usize| {
            u16::try_from(offset)
                .ok()
                .map(|offset| inner.y.saturating_add(offset))
                .filter(|y| *y < body_bottom)
        };
        for (offset, line) in heading.iter().enumerate() {
            if let Some(y) = row_y(offset) {
                buf.set_line(inner.x, y, line, inner.width);
            }
        }
        let list_top = row_y(head + 1).unwrap_or(body_bottom);
        let list_area = Rect {
            x: inner.x,
            y: list_top,
            width: inner.width,
            height: u16::try_from(shown)
                .unwrap_or(1)
                .min(body_bottom.saturating_sub(list_top)),
        };
        let rows: Vec<ListRow> = self.options.iter().map(ListRow::new).collect();
        let visible: Vec<usize> = (0..rows.len()).collect();
        let mut list = ListState {
            selected: self.cursor,
            scroll: self.scroll.get(),
            ..ListState::default()
        };
        let style = RowStyle {
            numbered: true,
            empty: Some("No answers".to_string()),
            foot_in_hint: true,
            ..RowStyle::default()
        };
        list.render_styled(ctx, list_area, &rows, &visible, self.id, buf, view, &style);
        self.scroll.set(list.scroll);
        self.page.set(list.page);
        let pos = super::list_kit::position(list.window_position(visible.len()), visible.len());
        view.cursor = None;
        if self.message_mode
            && let Some(y) = list_area
                .bottom()
                .checked_add(1)
                .filter(|y| *y < body_bottom)
        {
            buf.set_line(inner.x, y, &self.message_line(ctx), inner.width);
            if !self.draft.is_empty() {
                let col = str_width(" Message: ") + str_width(&clean_line(&self.draft));
                view.cursor = Some(CursorRequest {
                    position: ratatui::layout::Position {
                        x: (inner.x + u16::try_from(col).unwrap_or(0))
                            .min(inner.right().saturating_sub(1)),
                        y,
                    },
                });
            }
        }
        let hints = dialog_hints(ctx.store, "select", "cancel");
        buf.set_line(
            inner.x,
            inner.bottom().saturating_sub(1),
            &hint_line(ctx, &hints, usize::from(inner.width), pos.as_deref()),
            inner.width,
        );
    }
}

impl Component for ChoiceLayer {
    fn desired_height(&self, _ctx: &Ctx<'_>, _width: u16) -> u16 {
        u16::try_from(self.options.len().min(12) + 6).unwrap_or(18)
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        match &self.card {
            Some(card) => {
                let width = content_width(area);
                let content = self.card_content(ctx, card, width);
                let (title, border) = self.frame_title();
                paint_dialog(
                    ctx,
                    area,
                    &title,
                    border,
                    self.id,
                    &content,
                    self.card_hints(ctx.store, card, width),
                    buf,
                    view,
                );
            }
            None => self.render_list(ctx, area, buf, view),
        }
    }

    fn next_frame_in(&self, ctx: &Ctx<'_>, _view: &ViewState) -> Option<Duration> {
        if !ctx.focused {
            return None;
        }
        self.countdown.as_ref()?.next_in(ctx.now)
    }
}

impl Layer for ChoiceLayer {
    fn handle_key(&mut self, key: &KeyEvent, store: &Store) -> KeyOutcome {
        if key.kind == KeyEventKind::Release || self.answered {
            return KeyOutcome::consumed();
        }
        let actions = self.keys(key, store);
        self.answered |= !actions.is_empty() && actions.iter().any(is_answer);
        KeyOutcome::Consumed(actions)
    }

    fn handle_pointer(&mut self, event: &PointerEvent, _store: &Store) -> KeyOutcome {
        // While a write-in note or a message to the agent is typed the mouse does nothing (`handleMouse`): a stray
        // click must not answer the prompt under the text.
        if self.writing.is_some() || !self.draft.is_empty() || self.answered {
            return KeyOutcome::consumed();
        }
        let count = self.options.len();
        match event {
            PointerEvent::Click {
                target: Target::ListRow { index, .. },
                ..
            } if *index < count => {
                let was_selected = *index == self.cursor;
                self.cursor = *index;
                if was_selected && self.click_confirms {
                    let actions = self.confirm();
                    self.answered |= actions.iter().any(is_answer);
                    return KeyOutcome::Consumed(actions);
                }
            }
            PointerEvent::DoubleClick {
                target: Target::ListRow { index, .. },
                ..
            } if *index < count && self.click_confirms => {
                self.cursor = *index;
                let actions = self.confirm();
                self.answered |= actions.iter().any(is_answer);
                return KeyOutcome::Consumed(actions);
            }
            PointerEvent::Scroll { dy, .. } if *dy != 0 => {
                self.step(if *dy < 0 { -1 } else { 1 });
            }
            _ => {}
        }
        KeyOutcome::consumed()
    }

    fn handle_paste(&mut self, text: &str, _store: &Store) -> KeyOutcome {
        if self.answered {
            return KeyOutcome::consumed();
        }
        let Some(line) = pasted_line(text) else {
            return KeyOutcome::consumed();
        };
        if let Some(writing) = &mut self.writing {
            writing.push_str(&line);
        } else if self.message_mode {
            // A paste mid-run is part of the message.
            self.draft.push_str(&line);
        }
        KeyOutcome::consumed()
    }

    fn tick(&mut self, now: Instant, _store: &Store) -> Vec<Action> {
        if self.answered {
            return Vec::new();
        }
        match &self.countdown {
            Some(countdown) if countdown.expired(now) => {
                self.answered = true;
                vec![self.answer_action(self.expiry_answer())]
            }
            _ => Vec::new(),
        }
    }

    fn next_deadline(&self, _store: &Store) -> Option<Instant> {
        (!self.answered)
            .then(|| self.countdown.as_ref().map(Countdown::expiry_deadline))
            .flatten()
    }
}

fn is_answer(action: &Action) -> bool {
    matches!(action, Action::Overlay(OverlayAction::AnswerUi { .. }))
}

// ---------------------------------------------------------------------------------------------------------------
// input
// ---------------------------------------------------------------------------------------------------------------

/// The text input dialog.
pub struct InputLayer {
    id: u64,
    request_id: String,
    title: String,
    input: RefCell<LineInput>,
    countdown: Option<Countdown>,
    /// Where the input row was drawn (clicks place the cursor).
    row: Cell<Rect>,
    answered: bool,
}

impl InputLayer {
    pub fn new(id: u64, request_id: &str, store: &Store) -> Option<Self> {
        let Some(UiRequest::Input(input)) = store.overlay.ui_request(request_id) else {
            return None;
        };
        Some(Self {
            id,
            request_id: request_id.to_string(),
            title: input.title.clone(),
            input: RefCell::new(
                LineInput::new("> ")
                    .secret(input.secret)
                    .placeholder(input.placeholder.as_deref().unwrap_or_default()),
            ),
            countdown: input
                .timeout
                .filter(|ms| *ms > 0)
                .map(|ms| Countdown::new(store.now, seconds_of(ms))),
            row: Cell::new(Rect::default()),
            answered: false,
        })
    }

    fn answer_action(&self, answer: UiAnswer) -> Action {
        Action::Overlay(OverlayAction::AnswerUi {
            request_id: self.request_id.clone(),
            answer,
        })
    }
}

impl Component for InputLayer {
    fn desired_height(&self, _ctx: &Ctx<'_>, _width: u16) -> u16 {
        8
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        let width = content_width(area);
        let suffix = self
            .countdown
            .as_ref()
            .filter(|countdown| countdown.running(ctx.now))
            .map(|countdown| format!(" ({}s)", countdown.remaining(ctx.now)))
            .unwrap_or_default();
        let heading = heading_lines(ctx, &self.title, &suffix, width);
        let head = u16::try_from(heading.len()).unwrap_or(1);
        let rect = modal_rect(area, crate::ui::design::Overlay::Small.width(), head + 6);
        view.interact.add(
            Region::scrollable(rect, Target::LayerBody { layer: self.id }).accepts(Accepts::SCROLL),
        );
        let inner = frame(ctx, rect, "Input", Token::BorderAccent, buf);
        // Everything but the hint line; on a short terminal the title gives way to the input row.
        let body_bottom = inner.bottom().saturating_sub(1);
        let row_y = (inner.y + head + 1)
            .min(body_bottom.saturating_sub(1))
            .max(inner.y);
        for (offset, line) in heading.iter().enumerate() {
            let y = inner
                .y
                .saturating_add(u16::try_from(offset).unwrap_or(u16::MAX));
            if y < row_y {
                buf.set_line(inner.x, y, line, inner.width);
            }
        }
        view.cursor = None;
        if row_y < body_bottom && inner.width > 0 {
            let row = Rect {
                x: inner.x,
                y: row_y,
                width: inner.width,
                height: 1,
            };
            self.row.set(row);
            view.interact.add(
                Region::new(row, Target::LayerBody { layer: self.id })
                    .accepts(Accepts::CLICK)
                    .cursor(crate::ui::interact::CursorHint::Text),
            );
            let hardware = ctx.focused && ctx.store.session.meta.settings.show_hardware_cursor;
            let position =
                self.input
                    .borrow_mut()
                    .render(ctx.theme, buf, row, ctx.focused, !hardware);
            view.cursor = position
                .filter(|_| hardware)
                .map(|position| CursorRequest { position });
        }
        let hints = vec![
            hint(key_text(ctx.store, cmd::SELECT_CONFIRM), "submit", 1),
            hint(key_text(ctx.store, cmd::SELECT_CANCEL), "cancel", 0),
        ];
        buf.set_line(
            inner.x,
            inner.bottom().saturating_sub(1),
            &hint_line(ctx, &hints, usize::from(inner.width), None),
            inner.width,
        );
    }

    fn next_frame_in(&self, ctx: &Ctx<'_>, _view: &ViewState) -> Option<Duration> {
        if !ctx.focused {
            return None;
        }
        self.countdown.as_ref()?.next_in(ctx.now)
    }
}

impl Layer for InputLayer {
    fn handle_key(&mut self, key: &KeyEvent, store: &Store) -> KeyOutcome {
        if key.kind == KeyEventKind::Release || self.answered {
            return KeyOutcome::consumed();
        }
        let event = self.input.get_mut().handle_key(key, &store.keymap);
        let answer = match event {
            LineEvent::Submit => UiAnswer::Value(self.input.borrow().value().to_string()),
            LineEvent::Cancel => UiAnswer::Cancelled(true),
            LineEvent::Changed | LineEvent::Ignored => return KeyOutcome::consumed(),
        };
        self.answered = true;
        KeyOutcome::action(self.answer_action(answer))
    }

    fn handle_pointer(&mut self, event: &PointerEvent, _store: &Store) -> KeyOutcome {
        if let PointerEvent::Click { pos, .. } = event {
            let row = self.row.get();
            if row.width > 0 && pos.y == row.y && pos.x >= row.x {
                self.input.get_mut().click(usize::from(pos.x - row.x));
            }
        }
        KeyOutcome::consumed()
    }

    fn handle_paste(&mut self, text: &str, _store: &Store) -> KeyOutcome {
        self.input.get_mut().handle_paste(text);
        KeyOutcome::consumed()
    }

    fn tick(&mut self, now: Instant, _store: &Store) -> Vec<Action> {
        match &self.countdown {
            Some(countdown) if !self.answered && countdown.expired(now) => {
                self.answered = true;
                vec![self.answer_action(UiAnswer::Cancelled(true))]
            }
            _ => Vec::new(),
        }
    }

    fn next_deadline(&self, _store: &Store) -> Option<Instant> {
        (!self.answered)
            .then(|| self.countdown.as_ref().map(Countdown::expiry_deadline))
            .flatten()
    }
}

// ---------------------------------------------------------------------------------------------------------------
// editor
// ---------------------------------------------------------------------------------------------------------------

/// The multi-line editor dialog.
pub struct EditorLayer {
    id: u64,
    request_id: String,
    title: String,
    area: TextArea,
    notice: String,
    seen_external: u64,
    answered: bool,
}

/// Rows of text the editor dialog shows at once.
const EDITOR_ROWS: usize = 10;

impl EditorLayer {
    pub fn new(id: u64, request_id: &str, store: &Store) -> Option<Self> {
        let Some(UiRequest::Editor(editor)) = store.overlay.ui_request(request_id) else {
            return None;
        };
        Some(Self {
            id,
            request_id: request_id.to_string(),
            title: editor.title.clone(),
            area: TextArea::new(editor.prefill.as_deref().unwrap_or("")),
            notice: String::new(),
            seen_external: store
                .overlay
                .external
                .as_ref()
                .map_or(0, |external| external.seq),
            answered: false,
        })
    }

    fn answer_action(&self, answer: UiAnswer) -> Action {
        Action::Overlay(OverlayAction::AnswerUi {
            request_id: self.request_id.clone(),
            answer,
        })
    }

    fn content(&self, ctx: &Ctx<'_>, width: u16) -> Content {
        let mut content = Content {
            lines: heading_lines(ctx, &self.title, "", width),
            ..Content::default()
        };
        content.lines.push(Line::default());
        let (rows, (row, col)) = self.area.lines(ctx, width, EDITOR_ROWS);
        let top = content.lines.len();
        content.cursor = Some((top + row, col));
        content.focus = Some((top + row, top + row + 1));
        content.lines.extend(rows);
        if !self.notice.is_empty() {
            content.lines.push(Line::default());
            content.lines.push(Line::from(Span::styled(
                clean_line(&self.notice),
                ctx.theme.style(Token::Error),
            )));
        }
        content
    }
}

impl Component for EditorLayer {
    fn desired_height(&self, _ctx: &Ctx<'_>, _width: u16) -> u16 {
        14
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        let content = self.content(ctx, content_width(area));
        let store = ctx.store;
        let hints = vec![
            hint(key_text(store, cmd::SELECT_CONFIRM), "submit", 1),
            hint(key_text(store, cmd::NEW_LINE), "newline", 3),
            hint(key_text(store, cmd::SELECT_CANCEL), "cancel", 0),
            hint(key_text(store, cmd::EDITOR_EXTERNAL), "external editor", 4),
        ];
        paint_dialog(
            ctx,
            area,
            "Editor",
            Token::BorderAccent,
            self.id,
            &content,
            hints,
            buf,
            view,
        );
    }
}

impl Layer for EditorLayer {
    fn handle_key(&mut self, key: &KeyEvent, store: &Store) -> KeyOutcome {
        if key.kind == KeyEventKind::Release || self.answered {
            return KeyOutcome::consumed();
        }
        match self.area.handle_key(key, &store.keymap) {
            AreaEvent::Submit => {
                self.answered = true;
                KeyOutcome::action(
                    self.answer_action(UiAnswer::Value(self.area.text().to_string())),
                )
            }
            AreaEvent::Cancel => {
                self.answered = true;
                KeyOutcome::action(self.answer_action(UiAnswer::Cancelled(true)))
            }
            AreaEvent::External => {
                self.notice.clear();
                KeyOutcome::action(Action::Overlay(OverlayAction::EditExternally {
                    request_id: self.request_id.clone(),
                    text: self.area.text().to_string(),
                }))
            }
            AreaEvent::Changed | AreaEvent::Ignored => KeyOutcome::consumed(),
        }
    }

    fn handle_paste(&mut self, text: &str, _store: &Store) -> KeyOutcome {
        self.area.handle_paste(text);
        KeyOutcome::consumed()
    }

    fn sync(&mut self, store: &Store) {
        let Some(external) = store.overlay.external.as_ref() else {
            return;
        };
        if external.seq <= self.seen_external || external.request_id != self.request_id {
            return;
        }
        self.seen_external = external.seq;
        match &external.result {
            Ok(text) => self.area.set(text.strip_suffix('\n').unwrap_or(text)),
            Err(error) => self.notice = format!("External editor failed: {error}"),
        }
    }
}

/// The layer for the dialog `request_id`: select, confirm, input, editor, ask or trust.
pub fn build(id: u64, request_id: &str, store: &Store) -> Option<Box<dyn Layer>> {
    Some(match store.overlay.ui_request(request_id)? {
        UiRequest::Select(_) | UiRequest::Confirm(_) => {
            Box::new(ChoiceLayer::new(id, request_id, store)?)
        }
        // One permission prompt is the terminal's selector over its card; every other batch is the tabbed dialog.
        UiRequest::Ask(ask) if is_lone_approval(ask) => {
            Box::new(ChoiceLayer::new(id, request_id, store)?)
        }
        UiRequest::Input(_) => Box::new(InputLayer::new(id, request_id, store)?),
        UiRequest::Editor(_) => Box::new(EditorLayer::new(id, request_id, store)?),
        UiRequest::Ask(_) => Box::new(super::ask::AskLayer::new(id, request_id, store)?),
        UiRequest::Trust(_) => Box::new(super::trust::TrustLayer::new(id, request_id, store)?),
        UiRequest::ThemeSelect(_) => Box::new(super::theme_select::ThemeSelectLayer::new(
            id, request_id, store,
        )?),
        _ => return None,
    })
}

/// A `TestBackend` rig the dialog tests share: a store, the layer stack, real input routing and a real draw.
#[cfg(test)]
pub(crate) mod testing {
    use std::time::Instant;

    use ratatui::Terminal;
    use ratatui::backend::TestBackend;
    use ratatui::crossterm::event::{
        Event, KeyCode, KeyEvent, KeyModifiers, MouseButton, MouseEvent, MouseEventKind,
    };
    use serde_json::{Value, json};

    use crate::app::input;
    use crate::protocol::{ClientFrame, UiResponse, decode_host_line};
    use crate::store::{Action, Effect, Store, reduce};
    use crate::theme::Theme;
    use crate::ui::{ViewState, draw};

    pub struct Rig {
        pub store: Store,
        pub view: ViewState,
        pub timing: crate::app::timing::InputTiming,
        pub theme: Theme,
        pub terminal: Terminal<TestBackend>,
        pub effects: Vec<Effect>,
    }

    impl Rig {
        pub fn new(width: u16, height: u16) -> Self {
            let mut store = Store::new();
            store.app.cols = width;
            store.app.rows = height;
            let mut view = ViewState::new();
            view.layers.sync(&store);
            Self {
                store,
                view,
                timing: crate::app::timing::InputTiming::default(),
                theme: Theme::default(),
                terminal: Terminal::new(TestBackend::new(width, height)).expect("backend"),
                effects: Vec::new(),
            }
        }

        /// Feeds one host frame.
        pub fn host(&mut self, frame: Value) {
            let frame = decode_host_line(&frame.to_string()).expect("a decodable frame");
            self.apply(vec![Action::Host(frame)]);
        }

        /// A `ui.request` with `method` and the fields of `request`.
        pub fn request(&mut self, mut request: Value) {
            request["type"] = json!("extension_ui_request");
            self.host(json!({ "type": "ui.request", "request": request }));
        }

        pub fn apply(&mut self, actions: Vec<Action>) {
            for action in actions {
                self.effects.extend(reduce(&mut self.store, action));
            }
            self.view.layers.sync(&self.store);
        }

        pub fn draw(&mut self) {
            let (store, theme, view) = (&self.store, &self.theme, &mut self.view);
            self.terminal
                .draw(|frame| {
                    draw(
                        frame,
                        store,
                        theme,
                        view,
                        Instant::now(),
                        1_700_000_000_000.0,
                    );
                })
                .expect("draw");
        }

        /// Row `y` of the last draw as text (a wide character's second cell skipped).
        pub fn row(&self, y: u16) -> String {
            let buffer = self.terminal.backend().buffer();
            let mut out = String::new();
            let mut x = 0;
            while x < buffer.area.width {
                let symbol = buffer[(x, y)].symbol();
                out.push_str(symbol);
                x += u16::try_from(crate::text::str_width(symbol).max(1)).unwrap_or(1);
            }
            out.trim_end().to_string()
        }

        pub fn screen(&self) -> String {
            let height = self.terminal.backend().buffer().area.height;
            (0..height)
                .map(|y| self.row(y))
                .collect::<Vec<_>>()
                .join("\n")
        }

        /// The screen position of the first row containing `text` (ASCII only).
        pub fn find(&self, text: &str) -> Option<(u16, u16)> {
            let height = self.terminal.backend().buffer().area.height;
            (0..height).find_map(|y| {
                self.row(y).find(text).map(|byte| {
                    (
                        u16::try_from(self.row(y)[..byte].chars().count()).unwrap_or(0),
                        y,
                    )
                })
            })
        }

        fn event(&mut self, event: Event) {
            let outcome = input::handle_event(
                event,
                &mut self.view,
                &mut self.timing,
                &self.store,
                self.store.now,
            );
            self.apply(outcome.actions);
        }

        pub fn key(&mut self, code: KeyCode) {
            self.key_mod(code, KeyModifiers::NONE);
        }

        pub fn key_mod(&mut self, code: KeyCode, modifiers: KeyModifiers) {
            self.event(Event::Key(KeyEvent::new(code, modifiers)));
        }

        pub fn type_text(&mut self, text: &str) {
            for ch in text.chars() {
                self.key(KeyCode::Char(ch));
            }
        }

        /// A bracketed paste, routed as the terminal delivers it.
        pub fn paste(&mut self, text: &str) {
            self.event(Event::Paste(text.to_string()));
        }

        pub fn click(&mut self, x: u16, y: u16) {
            for kind in [
                MouseEventKind::Down(MouseButton::Left),
                MouseEventKind::Up(MouseButton::Left),
            ] {
                self.event(Event::Mouse(MouseEvent {
                    kind,
                    column: x,
                    row: y,
                    modifiers: KeyModifiers::NONE,
                }));
            }
        }

        pub fn wheel(&mut self, x: u16, y: u16, down: bool) {
            self.event(Event::Mouse(MouseEvent {
                kind: if down {
                    MouseEventKind::ScrollDown
                } else {
                    MouseEventKind::ScrollUp
                },
                column: x,
                row: y,
                modifiers: KeyModifiers::NONE,
            }));
        }

        /// Draws and returns the delay the draw asked for its next frame.
        pub fn draw_report(&mut self) -> Option<std::time::Duration> {
            let (store, theme, view) = (&self.store, &self.theme, &mut self.view);
            let mut report = None;
            self.terminal
                .draw(|frame| {
                    report = draw(
                        frame,
                        store,
                        theme,
                        view,
                        Instant::now(),
                        1_700_000_000_000.0,
                    )
                    .next_frame_in;
                })
                .expect("draw");
            report
        }

        /// Every `ui.response` sent so far.
        pub fn responses(&self) -> Vec<UiResponse> {
            self.effects
                .iter()
                .filter_map(|effect| match effect {
                    Effect::Send(ClientFrame::UiResponse { response }) => Some(response.clone()),
                    _ => None,
                })
                .collect()
        }

        /// Every `ui.hold` id sent so far.
        pub fn holds(&self) -> Vec<String> {
            self.effects
                .iter()
                .filter_map(|effect| match effect {
                    Effect::Send(ClientFrame::UiHold { id }) => Some(id.clone()),
                    _ => None,
                })
                .collect()
        }
    }
}

#[cfg(test)]
mod tests;

#[cfg(test)]
mod v10_deadline_tests {
    use super::*;
    use crate::protocol::{ConfirmRequest, HostFrame, UiRequest, UiRequestFrame};
    use crate::store::{Action, OverlayAction, Store, reduce};
    use crate::theme::Theme;
    use crate::ui::ViewState;
    use crate::ui::component::Ctx;

    #[test]
    fn v10_unfocused_choice_layer_exposes_next_deadline_and_expires_without_intermediate_frames() {
        let t0 = Instant::now();
        let mut store = Store::new();
        store.app.focused = false;
        store.now = t0;
        let _ = reduce(
            &mut store,
            Action::Host(HostFrame::UiRequest(Box::new(UiRequestFrame {
                request: UiRequest::Confirm(ConfirmRequest {
                    id: "req-v10".into(),
                    title: "Proceed?".into(),
                    message: "Confirm action".into(),
                    timeout: Some(3_000),
                }),
            }))),
        );
        let mut view = ViewState::new();
        view.layers.sync(&store);
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, t0, 0.0);

        // Unfocused: visual next_frame_in is None (zero unnecessary intermediate redraws).
        for (_, layer) in view.layers.iter() {
            assert_eq!(layer.next_frame_in(&ctx, &view), None);
        }
        // Functional deadline is exposed directly to the event loop wake timer.
        let due = view
            .layers
            .next_deadline(&store)
            .expect("ChoiceLayer with timeout must expose next_deadline");
        assert_eq!(due, t0 + Duration::from_millis(3_000));

        // Before deadline: tick emits nothing.
        assert!(
            view.layers
                .tick(t0 + Duration::from_millis(2_999), &store)
                .is_empty()
        );
        // At deadline: tick emits the timeout UiResponse immediately.
        let actions = view.layers.tick(t0 + Duration::from_millis(3_000), &store);
        assert_eq!(actions.len(), 1);
        assert!(matches!(
            &actions[0],
            Action::Overlay(OverlayAction::AnswerUi { request_id, .. }) if request_id == "req-v10"
        ));
    }
}
