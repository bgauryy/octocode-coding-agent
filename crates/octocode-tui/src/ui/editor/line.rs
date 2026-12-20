//! The single-line input dialogs use (prompt, secret mask, placeholder, horizontal scroll, single-line paste).
//!
//! Ports `packages/tui/src/components/input.ts` and
//! `components/input/{render,paste}.ts`: the same editing keys as the prompt (through the keymap's
//! `Editor` context), its own kill ring and undo, a secret mode that draws `*` per UTF-16 unit, a dim placeholder
//! whose first character carries the cursor, and a value scrolled so the cursor stays visible.
//!
//! The owner of the dialog routes keys here and acts on the [`LineEvent`]; drawing needs the theme and says where
//! the hardware cursor belongs.

use crate::ui::design::Stress as _;
use ratatui::buffer::Buffer;
use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyEventKind, KeyModifiers};
use ratatui::layout::{Position, Rect};
use ratatui::style::Style;
use unicode_segmentation::UnicodeSegmentation;

use super::keymap::legacy_alias;
use crate::keymap::{KeyContext, Keymap, cmd};
use crate::store::editor::buffer::TextBuffer;
use crate::store::editor::kill_ring::KillRing;
use crate::store::editor::paste::{decode_control_keys, is_dropped_control};
use crate::store::editor::undo::{Snapshot, UndoStack};
use crate::text::{grapheme_width, slice_columns, str_width};
use crate::theme::{Theme, Token};

/// What a key did to the input.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LineEvent {
    /// Nothing the input handles.
    Ignored,
    /// The value or the cursor changed.
    Changed,
    /// Enter: the value is final.
    Submit,
    /// Esc (the list's cancel key): the dialog should close.
    Cancel,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
enum Last {
    #[default]
    None,
    TypeWord,
    Kill,
    Yank,
}

/// A single-line text input.
#[derive(Debug, Clone, Default)]
pub struct LineInput {
    buffer: TextBuffer,
    secret: bool,
    prompt: String,
    placeholder: String,
    kill_ring: KillRing,
    undo: UndoStack,
    last: Last,
    /// The first value column drawn at the last render (clicks map through it).
    start_column: usize,
}

/// Pasted text for a single-line input: control keys decoded, line breaks dropped, tabs to four spaces, other
/// control characters removed (`singleLinePaste`).
pub fn single_line_paste(text: &str) -> String {
    decode_control_keys(text)
        .replace("\r\n", "")
        .replace(['\r', '\n'], "")
        .replace('\t', "    ")
        .chars()
        .filter(|ch| !is_dropped_control(*ch))
        .collect()
}

impl LineInput {
    pub fn new(prompt: impl Into<String>) -> Self {
        Self {
            prompt: prompt.into(),
            ..Self::default()
        }
    }

    /// Draws `*` for every character (a password).
    pub fn secret(mut self, secret: bool) -> Self {
        self.secret = secret;
        self
    }

    /// The dim text shown while the value is empty.
    pub fn placeholder(mut self, placeholder: impl Into<String>) -> Self {
        self.placeholder = placeholder.into();
        self
    }

    pub fn value(&self) -> &str {
        self.buffer.text()
    }

    /// Sets the value (a stored label or name); like typed text it keeps no control character.
    pub fn set_value(&mut self, value: &str) {
        let clean: String = value
            .replace("\r\n", " ")
            .replace(['\r', '\n'], " ")
            .replace('\t', "    ")
            .chars()
            .filter(|ch| !is_dropped_control(*ch))
            .collect();
        let cursor = self.buffer.cursor().min(clean.len());
        self.buffer.restore(clean, cursor);
    }

    /// Seeds the initial value with the cursor at the end (inline modal fields).
    pub fn with_value(mut self, value: &str) -> Self {
        self.set_value(value);
        self.buffer.move_end();
        self
    }

    #[cfg(test)]
    pub fn cursor(&self) -> usize {
        self.buffer.cursor()
    }

    fn snapshot(&self) -> Snapshot {
        Snapshot {
            text: self.buffer.text().to_string(),
            cursor: self.buffer.cursor(),
            pastes: Default::default(),
        }
    }

    fn push_undo(&mut self) {
        let before = self.snapshot();
        self.undo.record(before);
    }

    fn insert(&mut self, text: &str) {
        self.buffer.insert_str(text);
    }

    fn kill(&mut self, prepend: bool, kill: impl FnOnce(&mut TextBuffer) -> String) {
        let before = self.snapshot();
        let was_kill = self.last == Last::Kill;
        let killed = kill(&mut self.buffer);
        if killed.is_empty() {
            return;
        }
        self.undo.record(before);
        self.kill_ring.push(&killed, prepend, was_kill);
        self.last = Last::Kill;
    }

    /// A key press. `keymap` supplies the ids (`tui.editor.*`, `tui.input.submit`, `tui.select.cancel`).
    pub fn handle_key(&mut self, key: &KeyEvent, keymap: &Keymap) -> LineEvent {
        if key.kind == KeyEventKind::Release {
            return LineEvent::Ignored;
        }
        // A legacy `ctrl+-` (crossterm's Ctrl+7) is still undo.
        let resolved = match legacy_alias(key) {
            Some(alias) if keymap.command(KeyContext::Editor, key).is_none() => alias,
            _ => *key,
        };
        let key = &resolved;
        if keymap.command(KeyContext::List, key) == Some(cmd::SELECT_CANCEL) {
            return LineEvent::Cancel;
        }
        let ctrl_j = key.code == KeyCode::Char('j') && key.modifiers == KeyModifiers::CONTROL;
        let Some(command) = keymap.command(KeyContext::Editor, key) else {
            return self.typed(key);
        };
        match command {
            cmd::UNDO => {
                if let Some(previous) = self.undo.undo(self.snapshot()) {
                    self.buffer.restore(previous.text, previous.cursor);
                }
                self.last = Last::None;
            }
            cmd::SUBMIT => return LineEvent::Submit,
            cmd::NEW_LINE if ctrl_j => return LineEvent::Submit,
            cmd::DELETE_BACK => {
                self.last = Last::None;
                if self.buffer.cursor() > 0 {
                    self.push_undo();
                    self.buffer.backspace();
                }
            }
            cmd::DELETE_FORWARD => {
                self.last = Last::None;
                if self.buffer.cursor() < self.buffer.text().len() {
                    self.push_undo();
                    self.buffer.delete();
                }
            }
            cmd::DELETE_WORD_BACK => self.kill(true, TextBuffer::kill_word_back),
            cmd::DELETE_WORD_FORWARD => self.kill(false, TextBuffer::kill_word_forward),
            cmd::DELETE_TO_LINE_START => self.kill(true, TextBuffer::kill_to_line_start),
            cmd::DELETE_TO_LINE_END => self.kill(false, TextBuffer::kill_to_line_end),
            cmd::YANK => {
                if let Some(text) = self.kill_ring.peek().map(str::to_string) {
                    self.push_undo();
                    self.insert(&text);
                    self.last = Last::Yank;
                }
            }
            cmd::YANK_POP => {
                if self.last == Last::Yank
                    && self.kill_ring.len() > 1
                    && let Some(previous) = self.kill_ring.peek().map(str::len)
                {
                    self.push_undo();
                    self.buffer.delete_before(previous);
                    self.kill_ring.rotate();
                    if let Some(text) = self.kill_ring.peek().map(str::to_string) {
                        self.insert(&text);
                    }
                    self.last = Last::Yank;
                }
            }
            cmd::CURSOR_LEFT => self.step(TextBuffer::move_left),
            cmd::CURSOR_RIGHT => self.step(TextBuffer::move_right),
            cmd::LINE_START => self.step(TextBuffer::move_home),
            cmd::LINE_END => self.step(TextBuffer::move_end),
            cmd::WORD_LEFT => self.step(TextBuffer::move_word_left),
            cmd::WORD_RIGHT => self.step(TextBuffer::move_word_right),
            _ => return LineEvent::Ignored,
        }
        LineEvent::Changed
    }

    fn step(&mut self, movement: impl FnOnce(&mut TextBuffer)) {
        self.last = Last::None;
        movement(&mut self.buffer);
    }

    /// A printable key; control characters never enter the value.
    fn typed(&mut self, key: &KeyEvent) -> LineEvent {
        if key
            .modifiers
            .intersects(KeyModifiers::CONTROL | KeyModifiers::ALT | KeyModifiers::SUPER)
        {
            return LineEvent::Ignored;
        }
        let KeyCode::Char(ch) = key.code else {
            return LineEvent::Ignored;
        };
        if ch.is_control() {
            return LineEvent::Ignored;
        }
        // A word shares one undo step; each space and the first character after another action start one.
        if ch.is_whitespace() || self.last != Last::TypeWord {
            self.push_undo();
        }
        self.last = Last::TypeWord;
        self.buffer.insert_char(ch);
        LineEvent::Changed
    }

    /// A bracketed paste.
    pub fn handle_paste(&mut self, text: &str) {
        self.last = Last::None;
        self.push_undo();
        let clean = single_line_paste(text);
        self.insert(&clean);
    }

    /// The string drawn for the value: itself, or `*` per UTF-16 unit when secret.
    fn shown(&self) -> String {
        if self.secret {
            "*".repeat(self.buffer.text().encode_utf16().count())
        } else {
            self.buffer.text().to_string()
        }
    }

    /// The cursor as an index into [`Self::shown`] (bytes of the drawn string).
    fn shown_cursor(&self) -> usize {
        let before = &self.buffer.text()[..self.buffer.cursor()];
        if self.secret {
            before.encode_utf16().count()
        } else {
            before.len()
        }
    }

    /// A click `x` columns from the left edge of the line: the cursor goes under it (`handleMouse`).
    pub fn click(&mut self, x: usize) {
        let column = self.start_column + x.saturating_sub(str_width(&self.prompt));
        let text = self.buffer.text();
        let target = if self.secret {
            let units = column.min(text.encode_utf16().count());
            let mut seen = 0;
            let mut offset = text.len();
            for (index, ch) in text.char_indices() {
                if seen >= units {
                    offset = index;
                    break;
                }
                seen += ch.len_utf16();
            }
            offset
        } else {
            let mut seen = 0;
            let mut offset = text.len();
            for (index, grapheme) in text.grapheme_indices(true) {
                let next = seen + grapheme_width(grapheme);
                if column < next {
                    offset = index;
                    break;
                }
                seen = next;
            }
            offset
        };
        self.buffer.move_to(target);
        self.last = Last::None;
    }

    /// Draws the line into one row of `area` and returns where the hardware cursor belongs. The cursor cell is
    /// reverse video, except on a `focused` input whose owner shows the terminal's own cursor there (`fake_cursor`
    /// false: `showHardwareCursor`); an unfocused input keeps the reversed cell, as `resolveFakeCursors` does.
    pub fn render(
        &mut self,
        theme: &Theme,
        buf: &mut Buffer,
        area: Rect,
        focused: bool,
        fake_cursor: bool,
    ) -> Option<Position> {
        if area.width == 0 || area.height == 0 {
            return None;
        }
        let width = usize::from(area.width);
        let prompt_width = str_width(&self.prompt);
        let text_style = theme.style(Token::Text);
        buf.set_stringn(area.x, area.y, &self.prompt, width, text_style);
        let available = width.saturating_sub(prompt_width);
        if available == 0 {
            return None;
        }
        let origin = area.x + u16::try_from(prompt_width).unwrap_or(0);
        let cursor_style = if focused && !fake_cursor {
            Style::default()
        } else {
            Style::default().emphasize(crate::ui::design::Emphasis::Reverse)
        };
        let mark = |buf: &mut Buffer, x: u16, columns: usize| {
            for offset in 0..u16::try_from(columns.max(1)).unwrap_or(1) {
                if x + offset < area.right() {
                    buf[(x + offset, area.y)].set_style(cursor_style);
                }
            }
        };

        if self.buffer.is_empty() && !self.placeholder.is_empty() {
            let placeholder = slice_columns(&self.placeholder, 0, available);
            buf.set_stringn(
                origin,
                area.y,
                &placeholder,
                available,
                theme.style(Token::Dim),
            );
            let first = placeholder.graphemes(true).next().map_or(1, grapheme_width);
            mark(buf, origin, first);
            self.start_column = 0;
            return Some(Position {
                x: origin,
                y: area.y,
            });
        }

        let shown = self.shown();
        let cursor = self.shown_cursor().min(shown.len());
        let total = str_width(&shown);
        let mut start = 0;
        let visible = if total < available {
            shown.clone()
        } else {
            // Scroll so the cursor stays in view; keep a column for it at the end.
            let scroll = if cursor == shown.len() {
                available - 1
            } else {
                available
            };
            let cursor_column = str_width(&shown[..cursor]);
            if scroll > 0 {
                let half = scroll / 2;
                start = if cursor_column < half {
                    0
                } else if cursor_column > total.saturating_sub(half) {
                    total.saturating_sub(scroll)
                } else {
                    cursor_column.saturating_sub(half)
                };
                slice_columns(&shown, start, start + scroll)
            } else {
                String::new()
            }
        };
        self.start_column = start;
        buf.set_stringn(origin, area.y, &visible, available, text_style);
        // The cursor sits after the whole graphemes drawn before it: a wide character cut by `start` is not drawn,
        // so the drawn prefix, not `cursor_column - start`, gives its column (`cursorDisplay`).
        let cursor_column = str_width(&shown[..cursor]);
        let column = if start == 0 {
            cursor_column
        } else {
            str_width(&slice_columns(
                &shown,
                start,
                start + cursor_column.saturating_sub(start),
            ))
        };
        let x = origin + u16::try_from(column.min(available.saturating_sub(1))).unwrap_or(0);
        let under = shown[cursor..]
            .graphemes(true)
            .next()
            .map_or(1, grapheme_width);
        mark(buf, x, under);
        Some(Position { x, y: area.y })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::style::Modifier;

    fn press(input: &mut LineInput, code: KeyCode, mods: KeyModifiers) -> LineEvent {
        input.handle_key(&KeyEvent::new(code, mods), &Keymap::defaults())
    }

    fn type_str(input: &mut LineInput, text: &str) {
        for ch in text.chars() {
            press(input, KeyCode::Char(ch), KeyModifiers::NONE);
        }
    }

    fn row(buf: &Buffer) -> String {
        let mut line = String::new();
        let mut x = 0;
        while x < buf.area.width {
            let symbol = buf[(x, 0)].symbol();
            line.push_str(symbol);
            x += u16::try_from(str_width(symbol).max(1)).unwrap_or(1);
        }
        line
    }

    fn draw(input: &mut LineInput, width: u16) -> (Buffer, Option<Position>) {
        let theme = Theme::default();
        let mut buf = Buffer::empty(Rect::new(0, 0, width, 1));
        let cursor = input.render(&theme, &mut buf, Rect::new(0, 0, width, 1), true, true);
        (buf, cursor)
    }

    #[test]
    fn edits_submits_and_cancels() {
        let mut input = LineInput::new("> ");
        type_str(&mut input, "héllo 🦀");
        assert_eq!(input.value(), "héllo 🦀");
        press(&mut input, KeyCode::Backspace, KeyModifiers::NONE);
        assert_eq!(input.value(), "héllo ");
        press(&mut input, KeyCode::Char('w'), KeyModifiers::CONTROL);
        assert_eq!(input.value(), "");
        press(&mut input, KeyCode::Char('y'), KeyModifiers::CONTROL);
        assert_eq!(input.value(), "héllo ");
        assert_eq!(
            press(&mut input, KeyCode::Enter, KeyModifiers::NONE),
            LineEvent::Submit
        );
        assert_eq!(
            press(&mut input, KeyCode::Esc, KeyModifiers::NONE),
            LineEvent::Cancel
        );
        assert_eq!(
            press(&mut input, KeyCode::Char('j'), KeyModifiers::CONTROL),
            LineEvent::Submit
        );
        assert_eq!(
            press(&mut input, KeyCode::Up, KeyModifiers::NONE),
            LineEvent::Ignored
        );
        // Control characters never enter the value.
        assert_eq!(
            press(&mut input, KeyCode::Char('\u{7}'), KeyModifiers::NONE),
            LineEvent::Ignored
        );
    }

    #[test]
    fn a_word_is_one_undo_step() {
        let mut input = LineInput::new("");
        type_str(&mut input, "ab cd");
        press(&mut input, KeyCode::Char('-'), KeyModifiers::CONTROL);
        assert_eq!(input.value(), "ab");
        press(&mut input, KeyCode::Char('-'), KeyModifiers::CONTROL);
        assert_eq!(input.value(), "");
    }

    #[test]
    fn pastes_lose_line_breaks_and_controls() {
        let mut input = LineInput::new("> ");
        input.handle_paste("one\r\ntwo\tthree\x07\n");
        assert_eq!(input.value(), "onetwo    three");
        input.set_value("a\nb\u{7}c");
        assert_eq!(input.value(), "a bc");
    }

    #[test]
    fn draws_the_prompt_value_and_a_reverse_cursor() {
        let mut input = LineInput::new("> ");
        type_str(&mut input, "abc");
        let (buf, cursor) = draw(&mut input, 20);
        assert!(row(&buf).starts_with("> abc"));
        assert_eq!(cursor, Some(Position { x: 5, y: 0 }));
        assert!(buf[(5, 0)].modifier.contains(Modifier::REVERSED));
        press(&mut input, KeyCode::Left, KeyModifiers::NONE);
        let (buf, cursor) = draw(&mut input, 20);
        assert_eq!(cursor, Some(Position { x: 4, y: 0 }));
        assert!(buf[(4, 0)].modifier.contains(Modifier::REVERSED));
    }

    #[test]
    fn a_secret_draws_stars_per_utf16_unit() {
        let mut input = LineInput::new("key: ").secret(true);
        type_str(&mut input, "pa🦀");
        assert_eq!(input.value(), "pa🦀");
        let (buf, _) = draw(&mut input, 20);
        assert!(row(&buf).starts_with("key: ****"), "{}", row(&buf));
        assert!(!row(&buf).contains('p'));
    }

    #[test]
    fn the_placeholder_is_dim_and_carries_the_cursor() {
        let mut input = LineInput::new("> ").placeholder("type here");
        let (buf, cursor) = draw(&mut input, 20);
        assert!(row(&buf).starts_with("> type here"));
        assert_eq!(cursor, Some(Position { x: 2, y: 0 }));
        assert!(buf[(2, 0)].modifier.contains(Modifier::REVERSED));
        let theme = Theme::default();
        assert_eq!(buf[(5, 0)].style().fg, theme.style(Token::Dim).fg);
    }

    #[test]
    fn long_values_scroll_to_keep_the_cursor_in_view() {
        let mut input = LineInput::new("> ");
        type_str(&mut input, &"0123456789".repeat(3));
        let (buf, cursor) = draw(&mut input, 14);
        // 12 columns for text: the end of the value and the cursor column remain.
        assert!(row(&buf).trim_end().ends_with("89"), "{}", row(&buf));
        assert_eq!(cursor.map(|p| p.x), Some(13));
        press(&mut input, KeyCode::Home, KeyModifiers::NONE);
        let (buf, _) = draw(&mut input, 14);
        assert!(row(&buf).starts_with("> 0123"));
        // Clicks map through the scroll offset and wide characters.
        let mut wide = LineInput::new("> ");
        type_str(&mut wide, "你好世界abc");
        draw(&mut wide, 20);
        wide.click(2 + 3);
        assert_eq!(wide.cursor(), "你".len());
    }

    #[test]
    fn a_scrolled_wide_value_puts_the_cursor_on_its_grapheme() {
        let mut input = LineInput::new("> ");
        type_str(&mut input, "你好世界你好世界");
        press(&mut input, KeyCode::Home, KeyModifiers::NONE);
        for _ in 0..4 {
            press(&mut input, KeyCode::Right, KeyModifiers::NONE);
        }
        // Ten value columns: the window starts at column 3, inside `好`, which is not drawn.
        let (buf, cursor) = draw(&mut input, 12);
        assert_eq!(row(&buf), "> 世界你好  ");
        assert_eq!(cursor, Some(Position { x: 6, y: 0 }));
        assert_eq!(buf[(6, 0)].symbol(), "你");
        assert!(buf[(6, 0)].modifier.contains(Modifier::REVERSED));
        assert_eq!(buf[(8, 0)].symbol(), "好");
        assert!(!buf[(8, 0)].modifier.contains(Modifier::REVERSED));
        // Narrow and wide widths keep the row inside the area.
        for width in [3u16, 6, 40] {
            let (buf, _) = draw(&mut input, width);
            assert_eq!(str_width(&row(&buf)), usize::from(width));
        }
    }

    #[test]
    fn an_unfocused_input_keeps_a_reversed_cursor() {
        let mut input = LineInput::new("> ");
        type_str(&mut input, "ab");
        let theme = Theme::default();
        let area = Rect::new(0, 0, 10, 1);
        let mut buf = Buffer::empty(area);
        input.render(&theme, &mut buf, area, false, false);
        assert!(buf[(4, 0)].modifier.contains(Modifier::REVERSED));
        assert!(!buf[(4, 0)].modifier.contains(Modifier::UNDERLINED));
        // Focused with the terminal's cursor shown there, the cell is plain.
        let mut buf = Buffer::empty(area);
        input.render(&theme, &mut buf, area, true, false);
        assert!(!buf[(4, 0)].modifier.contains(Modifier::REVERSED));
    }

    #[test]
    fn a_legacy_ctrl_minus_undoes() {
        let mut input = LineInput::new("");
        type_str(&mut input, "ab cd");
        // Crossterm reads the legacy 0x1f byte as Ctrl+7.
        press(&mut input, KeyCode::Char('7'), KeyModifiers::CONTROL);
        assert_eq!(input.value(), "ab");
    }
}
