//! `EditorSlice`: the prompt editor's state — buffer, cursor, history, kill ring, undo, pastes — and
//! `EditorAction`, applied by `reduce`.
//!
//! The data types are the submodules `buffer`, `history`, `kill_ring`, `undo` and `paste` (pure logic, no ratatui);
//! the view is `ui/editor.rs`. Submitting is routed by the core reducer (`store.rs`, `submit`), which calls `take_submission`.
//! Behaviour ported from `packages/tui/src/components/editor/{editing,kill-yank,history,movement}.ts`.

pub mod buffer;
pub mod history;
pub mod kill_ring;
pub mod paste;
pub mod undo;

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use self::buffer::{TextBuffer, VisualLine};
use self::history::{History, HistoryEntry, Shown};
use self::kill_ring::KillRing;
use self::paste::PasteStore;
use self::undo::{Snapshot, UndoStack};

use super::Store;
use super::effect::Effect;

/// What the editor's text starts with decides its mode.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum EditorMode {
    Prompt,
    /// `!command`: runs in the shell, output joins the context.
    Shell,
    /// `!!command`: runs in the shell, kept out of the context.
    ShellNoContext,
}

/// Editor input.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum EditorAction {
    /// A typed character (control characters are dropped).
    Insert(char),
    /// Programmatic insertion at the cursor; one undo step.
    InsertStr(String),
    /// A bracketed paste (large pastes become markers).
    Paste(String),
    Newline,
    Backspace,
    Delete,
    Left,
    Right,
    WordLeft,
    WordRight,
    Home,
    End,
    /// Up: previous visual row, else the start of the line, else the previous history entry.
    Up,
    /// Down: next visual row, else the end of the line, else the next history entry.
    Down,
    /// Page Up and Down: `max(5, 30% of rows)` visual rows.
    PageUp,
    PageDown,
    /// The dedicated history keys: always browse.
    HistoryPrevious,
    HistoryNext,
    KillLineBack,
    KillLineForward,
    KillWordBack,
    KillWordForward,
    Yank,
    YankPop,
    Undo,
    /// Empties the draft (Ctrl+C, Esc in shell mode); undoable, and recorded in history so Up restores it.
    Clear,
    /// Replaces the draft (host, history, `$EDITOR`); undoable.
    SetText(String),
    /// Replace a byte range (popup acceptance).
    ReplaceRange {
        start: usize,
        end: usize,
        text: String,
    },
    /// The width the editor wrapped to at its last draw; vertical moves use it.
    Viewport {
        width: u16,
    },
    /// Jump to the next (or previous) occurrence of a character.
    Jump {
        ch: char,
        forward: bool,
    },
    /// Put the cursor at a byte offset (a click).
    SetCursor(usize),
    /// Put text before the draft, a blank line between them (restored queued messages).
    PrependText(String),
    /// The submit was refused: put the text back (whole, with markers and undo history, when it is what was sent).
    RestoreSubmitted(String),
}

/// What the last edit was, for undo and kill coalescing.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum LastAction {
    #[default]
    None,
    TypeWord,
    Kill,
    Yank,
}

/// The draft the last submit cleared.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Submitted {
    /// The text that was sent (markers expanded, trimmed).
    pub text: String,
    pub draft: Snapshot,
    pub undo: UndoStack,
}

type WrappedRows = (usize, u64, Arc<Vec<VisualLine>>);

/// The wrapped rows of the draft at the last width asked for, kept until the draft changes (`EditorSlice::rev`): the
/// frame asks for them to size the box, draw it and place clicks, and a long draft is not wrapped each time.
#[derive(Debug, Default)]
pub struct RowsMemo {
    /// `(width, draft revision, rows)`.
    rows: Mutex<Option<WrappedRows>>,
    /// Times the rows were wrapped (tests assert a frame wraps once).
    pub builds: AtomicU64,
}

impl Clone for RowsMemo {
    fn clone(&self) -> Self {
        let cached = self
            .rows
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone();
        Self {
            rows: Mutex::new(cached),
            builds: AtomicU64::new(self.builds.load(Ordering::Relaxed)),
        }
    }
}

/// The editor slice.
#[derive(Debug, Clone, Default)]
pub struct EditorSlice {
    pub buffer: TextBuffer,
    pub history: History,
    pub kill_ring: KillRing,
    pub undo: UndoStack,
    pub pastes: PasteStore,
    /// Bumps on every change (the popup and the view re-derive from it).
    pub rev: u64,
    rows: RowsMemo,
    pub last_action: LastAction,
    /// Columns the editor wrapped to at its last draw (0 before the first draw: no wrapping).
    pub layout_width: usize,
    /// The draft the last submit sent, kept so a refused submit can restore it.
    pub submitted: Option<Submitted>,
}

/// Rows a page moves: `max(5, floor(rows * 0.3))` (`movement.ts:226`).
pub fn page_rows(terminal_rows: u16) -> usize {
    (usize::from(terminal_rows) * 3 / 10).max(5)
}

impl EditorSlice {
    /// The draft wrapped to `width` columns, wrapped again only when the width or the draft text/markers changed.
    pub fn visual_rows(&self, width: usize) -> Arc<Vec<VisualLine>> {
        let text_rev = self.buffer.text_rev();
        let mut memo = self
            .rows
            .rows
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner);
        if let Some((known, rev, rows)) = memo.as_ref()
            && *known == width
            && *rev == text_rev
        {
            return rows.clone();
        }
        self.rows.builds.fetch_add(1, Ordering::Relaxed);
        let rows = self.buffer.visual_lines_arc(width);
        *memo = Some((width, text_rev, rows.clone()));
        rows
    }

    /// Times `visual_rows` wrapped the draft.
    #[cfg(test)]
    pub fn row_builds(&self) -> u64 {
        self.rows.builds.load(Ordering::Relaxed)
    }

    pub fn text(&self) -> &str {
        self.buffer.text()
    }

    pub fn is_empty(&self) -> bool {
        self.buffer.is_empty()
    }

    /// The text with every paste marker expanded (the external editor, follow-ups).
    pub fn expanded_text(&self) -> String {
        self.pastes.expand(self.buffer.text())
    }

    /// `!` / `!!` mode: decided by the draft with its leading whitespace removed.
    pub fn mode(&self) -> EditorMode {
        let text = self.buffer.text().trim_start();
        if text.starts_with("!!") {
            EditorMode::ShellNoContext
        } else if text.starts_with('!') {
            EditorMode::Shell
        } else {
            EditorMode::Prompt
        }
    }

    fn snapshot(&self) -> Snapshot {
        Snapshot {
            text: self.buffer.text().to_string(),
            cursor: self.buffer.cursor(),
            pastes: self.pastes.clone(),
        }
    }

    fn push_undo(&mut self) {
        let before = self.snapshot();
        self.undo.record(before);
    }

    fn restore(&mut self, snapshot: Snapshot) {
        self.pastes = snapshot.pastes;
        self.buffer.restore(snapshot.text, snapshot.cursor);
    }

    /// Keeps the buffer's atomic markers in step with the paste registry and bumps the revision.
    fn changed(&mut self) {
        self.buffer.set_markers(self.pastes.ids());
        self.rev += 1;
    }

    /// Replaces the draft (host `set_editor_text`, `$EDITOR`): undoable, pastes cleared, browsing ended.
    pub fn set_text(&mut self, text: &str) {
        self.submitted = None;
        self.last_action = LastAction::None;
        self.history.exit();
        let normalized = buffer::normalize(text);
        if self.buffer.text() != normalized {
            self.push_undo();
        }
        self.pastes.clear();
        self.buffer.set(normalized);
        self.changed();
    }

    /// Restores a persisted draft on fresh startup when the editor is still empty.
    pub fn restore_draft(&mut self, text: &str) -> bool {
        if !self.is_empty() {
            return false;
        }
        let normalized = buffer::normalize(text);
        if normalized.trim().is_empty() {
            return false;
        }
        self.submitted = None;
        self.last_action = LastAction::None;
        self.history.exit();
        self.pastes.clear();
        self.buffer.set(normalized);
        self.changed();
        true
    }

    /// Current draft text with paste markers expanded, suitable for crash-proof persistence.
    pub fn draft_text(&self) -> String {
        self.expanded_text()
    }

    /// Empties the draft (Ctrl+C) and records it in history, so Up restores it with its paste markers. A recalled
    /// prompt is already there: the draft browsing saved is recorded instead, so clearing never loses typed text.
    fn clear_into_history(&mut self) {
        let draft = if self.history.is_browsing() {
            self.history.take_draft()
        } else {
            Some(self.snapshot())
        };
        if let Some(draft) = draft {
            let expanded = draft.pastes.expand(&draft.text).trim().to_string();
            let collapsed = draft.text.trim();
            self.history
                .add_cleared(history_entry(&expanded, collapsed, &draft.pastes));
        }
        self.set_text("");
    }

    /// The text to send: markers expanded, trimmed; recorded in history; the editor is cleared. `None` when there is
    /// nothing to send.
    pub fn take_submission(&mut self) -> Option<String> {
        let expanded = self.pastes.expand(self.buffer.text()).trim().to_string();
        if expanded.is_empty() {
            return None;
        }
        let draft = self.snapshot();
        let collapsed = self.buffer.text().trim().to_string();
        self.history
            .add(history_entry(&expanded, &collapsed, &self.pastes));
        self.submitted = Some(Submitted {
            text: expanded.clone(),
            draft,
            undo: std::mem::take(&mut self.undo),
        });
        self.buffer.take();
        self.pastes.clear();
        self.history.exit();
        self.last_action = LastAction::None;
        self.changed();
        Some(expanded)
    }

    fn insert_at_cursor(&mut self, text: &str) {
        if text.is_empty() {
            return;
        }
        self.push_undo();
        self.last_action = LastAction::None;
        self.history.exit();
        self.buffer.insert_str(text);
        self.changed();
    }

    fn kill(&mut self, prepend: bool, killed: impl FnOnce(&mut TextBuffer) -> String) {
        self.history.exit();
        let before = self.snapshot();
        let text = killed(&mut self.buffer);
        if text.is_empty() {
            return;
        }
        self.undo.record(before);
        self.kill_ring
            .push(&text, prepend, self.last_action == LastAction::Kill);
        self.last_action = LastAction::Kill;
        self.changed();
    }

    fn backspace(&mut self) {
        self.history.exit();
        self.last_action = LastAction::None;
        if self.buffer.cursor() == 0 {
            return;
        }
        self.push_undo();
        match self.buffer.marker_before_cursor() {
            Some((range, id)) => {
                // Deleting a marker removes its paste and renumbers the higher ones.
                self.pastes.remove(id);
                let text = self.buffer.text();
                let before = paste::renumber(&text[..range.start], id);
                let after = paste::renumber(&text[range.end..], id);
                let cursor = before.len();
                let whole = text.len();
                self.buffer
                    .splice(0..whole, &format!("{before}{after}"), cursor);
            }
            None => {
                self.buffer.backspace();
            }
        }
        self.changed();
    }

    fn delete(&mut self) {
        self.history.exit();
        self.last_action = LastAction::None;
        if self.buffer.cursor() >= self.buffer.text().len() {
            return;
        }
        self.push_undo();
        self.buffer.delete();
        self.changed();
    }

    /// Moves the cursor without editing: ends the type/kill run and the sticky history position.
    fn moved(&mut self) {
        self.last_action = LastAction::None;
        self.rev += 1;
    }

    fn yank(&mut self) {
        let Some(text) = self.kill_ring.peek().map(str::to_string) else {
            return;
        };
        self.push_undo();
        self.history.exit();
        self.buffer.insert_str(&text);
        self.last_action = LastAction::Yank;
        self.changed();
    }

    fn yank_pop(&mut self) {
        if self.last_action != LastAction::Yank || self.kill_ring.len() <= 1 {
            return;
        }
        self.push_undo();
        self.history.exit();
        if let Some(yanked) = self.kill_ring.peek().map(str::len) {
            self.buffer.delete_before(yanked);
        }
        self.kill_ring.rotate();
        if let Some(text) = self.kill_ring.peek().map(str::to_string) {
            self.buffer.insert_str(&text);
        }
        self.last_action = LastAction::Yank;
        self.changed();
    }

    fn paste(&mut self, text: &str) {
        self.history.exit();
        self.last_action = LastAction::None;
        self.push_undo();
        let mut cleaned = paste::clean_paste(text);
        if paste::needs_leading_space(&cleaned, self.buffer.char_before()) {
            cleaned.insert(0, ' ');
        }
        match self.pastes.register(&cleaned) {
            Some(marker) => self.buffer.insert_str(&marker),
            None => self.buffer.insert_str(&cleaned),
        }
        self.changed();
    }

    fn undo(&mut self) {
        self.history.exit();
        let current = self.snapshot();
        if let Some(previous) = self.undo.undo(current) {
            self.restore(previous);
        }
        self.last_action = LastAction::None;
        self.changed();
    }

    fn up(&mut self) {
        self.last_action = LastAction::None;
        let width = self.view_width();
        let at_recall = self.history.at_recall(self.buffer.cursor());
        let first = self.buffer.on_first_row(width);
        let single_line = !self.buffer.text().contains('\n') && self.buffer.on_last_row(width);
        let at_line_start = self.buffer.line_and_column().1 == 0;
        if (at_recall && (first || single_line))
            || (first && (self.is_empty() || self.history.is_browsing() || at_line_start))
        {
            self.browse(true);
        } else if first {
            self.buffer.move_home();
        } else {
            self.buffer.move_vertical(-1, width);
        }
        self.rev += 1;
    }

    fn down(&mut self) {
        self.last_action = LastAction::None;
        let width = self.view_width();
        let at_recall = self.history.at_recall(self.buffer.cursor());
        let last = self.buffer.on_last_row(width);
        if at_recall || (self.history.is_browsing() && last) {
            self.browse(false);
        } else if last {
            self.buffer.move_end();
        } else {
            self.buffer.move_vertical(1, width);
        }
        self.rev += 1;
    }

    /// The wrap width vertical moves use; unwrapped before the first draw.
    fn view_width(&self) -> usize {
        if self.layout_width == 0 {
            usize::MAX / 4
        } else {
            self.layout_width
        }
    }

    /// One step through the prompt history (`older`: toward earlier prompts).
    fn browse(&mut self, older: bool) {
        self.last_action = LastAction::None;
        if self.history.entries().is_empty() {
            return;
        }
        if older && !self.history.is_browsing() {
            self.push_undo();
        }
        let current = self.snapshot();
        match self.history.step(older, || current) {
            None => {}
            Some(Shown::Entry(entry)) => {
                self.pastes = PasteStore::from_entries(entry.pastes);
                self.buffer.set_markers(self.pastes.ids());
                self.buffer.set(entry.text);
                self.history.set_recall_cursor(self.buffer.cursor());
            }
            Some(Shown::Draft(draft)) => {
                self.buffer.set_markers(draft.pastes.ids());
                self.restore(draft);
            }
            Some(Shown::Empty) => {
                self.pastes.clear();
                self.buffer.set("");
            }
        }
        self.changed();
    }

    fn prepend(&mut self, text: &str) {
        let text = buffer::normalize(text);
        let draft = self.buffer.text().to_string();
        let join = |draft: &str| {
            [text.as_str(), draft]
                .into_iter()
                .filter(|part| !part.trim().is_empty())
                .collect::<Vec<_>>()
                .join("\n\n")
        };
        // Text that holds a marker the registry would expand joins the draft expanded, without markers.
        let carries_marker = {
            let ids = self.pastes.ids();
            !paste::marker_ranges(&text, &ids).is_empty()
        };
        self.submitted = None;
        self.last_action = LastAction::None;
        self.history.exit();
        let joined = if carries_marker {
            let expanded = self.pastes.expand(&draft);
            self.pastes.clear();
            join(&expanded)
        } else {
            join(&draft)
        };
        if self.buffer.text() != joined {
            self.push_undo();
        }
        self.buffer.set(joined);
        self.changed();
    }

    fn restore_submitted(&mut self, text: &str) {
        let Some(submitted) = self.submitted.take() else {
            self.set_text(text);
            return;
        };
        if submitted.text != text || !self.is_empty() {
            self.set_text(text);
            return;
        }
        self.last_action = LastAction::None;
        self.history.exit();
        self.undo = submitted.undo;
        self.restore(submitted.draft);
        self.changed();
    }
}

/// The history entry of a submitted draft: the collapsed text with its paste text, when that expands back to what
/// was sent (`history.ts:15-36`).
fn history_entry(expanded: &str, collapsed: &str, pastes: &PasteStore) -> HistoryEntry {
    if pastes.is_empty() {
        return HistoryEntry::plain(expanded);
    }
    let mut used = std::collections::BTreeMap::new();
    let mut from = 0;
    while let Some(found) = collapsed[from..].find("[paste #") {
        let start = from + found;
        match paste::parse_marker(&collapsed[start..]) {
            Some((id, len)) => {
                if let Some(text) = pastes.get(id) {
                    used.insert(id, Arc::<str>::from(text));
                }
                from = start + len;
            }
            None => from = start + 1,
        }
    }
    let entry = HistoryEntry {
        text: collapsed.to_string(),
        pastes: used,
    };
    if !entry.pastes.is_empty() && entry.expanded() == expanded {
        entry
    } else {
        HistoryEntry::plain(expanded)
    }
}

/// Applies an `EditorAction`.
pub fn reduce(store: &mut Store, action: EditorAction) -> Vec<Effect> {
    let rows = store.app.rows;
    let editor = &mut store.editor;
    match action {
        EditorAction::Insert(ch) => {
            if ch.is_control() {
                return Vec::new();
            }
            editor.history.exit();
            // A word shares one undo step; each space (and the first character after a pause) starts one.
            if ch.is_whitespace() || editor.last_action != LastAction::TypeWord {
                editor.push_undo();
            }
            editor.last_action = LastAction::TypeWord;
            editor.buffer.insert_char(ch);
            editor.changed();
        }
        EditorAction::InsertStr(text) => editor.insert_at_cursor(&text),
        EditorAction::Paste(text) => editor.paste(&text),
        EditorAction::Newline => {
            editor.history.exit();
            editor.last_action = LastAction::None;
            editor.push_undo();
            editor.buffer.insert_char('\n');
            editor.changed();
        }
        EditorAction::Backspace => editor.backspace(),
        EditorAction::Delete => editor.delete(),
        EditorAction::KillLineBack => editor.kill(true, TextBuffer::kill_to_line_start),
        EditorAction::KillLineForward => editor.kill(false, TextBuffer::kill_to_line_end),
        EditorAction::KillWordBack => editor.kill(true, TextBuffer::kill_word_back),
        EditorAction::KillWordForward => editor.kill(false, TextBuffer::kill_word_forward),
        EditorAction::Yank => editor.yank(),
        EditorAction::YankPop => editor.yank_pop(),
        EditorAction::Undo => editor.undo(),
        EditorAction::Clear => {
            if !editor.is_empty() {
                editor.clear_into_history();
            }
        }
        EditorAction::SetText(text) => editor.set_text(&text),
        EditorAction::ReplaceRange { start, end, text } => {
            editor.push_undo();
            editor.last_action = LastAction::None;
            editor.history.exit();
            editor.buffer.replace_range(start, end, &text);
            editor.changed();
        }
        EditorAction::Viewport { width } => editor.layout_width = usize::from(width),
        EditorAction::Jump { ch, forward } => {
            editor.last_action = LastAction::None;
            editor.buffer.jump_to_char(ch, forward);
            editor.moved();
        }
        EditorAction::SetCursor(offset) => {
            editor.history.exit();
            editor.buffer.move_to(offset);
            editor.moved();
        }
        EditorAction::PrependText(text) => editor.prepend(&text),
        EditorAction::RestoreSubmitted(text) => editor.restore_submitted(&text),
        EditorAction::HistoryPrevious => editor.browse(true),
        EditorAction::HistoryNext => editor.browse(false),
        EditorAction::Up => editor.up(),
        EditorAction::Down => editor.down(),
        EditorAction::PageUp | EditorAction::PageDown => {
            let up = action == EditorAction::PageUp;
            editor.last_action = LastAction::None;
            let width = editor.view_width();
            editor.buffer.move_page(page_rows(rows), up, width);
            editor.moved();
        }
        EditorAction::Left
        | EditorAction::Right
        | EditorAction::WordLeft
        | EditorAction::WordRight
        | EditorAction::Home
        | EditorAction::End => {
            match action {
                EditorAction::Left => editor.buffer.move_left(),
                EditorAction::Right => editor.buffer.move_right(),
                EditorAction::WordLeft => editor.buffer.move_word_left(),
                EditorAction::WordRight => editor.buffer.move_word_right(),
                EditorAction::Home => editor.buffer.move_home(),
                _ => editor.buffer.move_end(),
            }
            editor.moved();
        }
    }
    Vec::new()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn apply(store: &mut Store, actions: impl IntoIterator<Item = EditorAction>) {
        for action in actions {
            reduce(store, action);
        }
    }

    fn type_str(store: &mut Store, text: &str) {
        apply(store, text.chars().map(EditorAction::Insert));
    }

    fn big(lines: usize) -> String {
        (0..lines)
            .map(|n| format!("line {n}"))
            .collect::<Vec<_>>()
            .join("\n")
    }

    #[test]
    fn types_undoes_and_submits() {
        let mut store = Store::new();
        type_str(&mut store, "hi 🦀");
        assert_eq!(store.editor.text(), "hi 🦀");
        apply(&mut store, [EditorAction::Backspace]);
        assert_eq!(store.editor.text(), "hi ");
        apply(&mut store, [EditorAction::Undo]);
        assert_eq!(store.editor.text(), "hi 🦀");
        assert_eq!(store.editor.take_submission().as_deref(), Some("hi 🦀"));
        assert!(store.editor.is_empty());
    }

    #[test]
    fn a_typed_word_is_one_undo_step_and_each_space_its_own() {
        let mut store = Store::new();
        type_str(&mut store, "foo bar");
        // The space snapshots before itself, so " bar" goes together.
        apply(&mut store, [EditorAction::Undo]);
        assert_eq!(store.editor.text(), "foo");
        apply(&mut store, [EditorAction::Undo]);
        assert_eq!(store.editor.text(), "");
        // Moving the cursor ends the run.
        type_str(&mut store, "ab");
        apply(&mut store, [EditorAction::Left, EditorAction::Insert('x')]);
        apply(&mut store, [EditorAction::Undo]);
        assert_eq!(store.editor.text(), "ab");
    }

    #[test]
    fn control_characters_are_dropped() {
        let mut store = Store::new();
        apply(
            &mut store,
            [EditorAction::Insert('\u{7}'), EditorAction::Insert('a')],
        );
        assert_eq!(store.editor.text(), "a");
    }

    #[test]
    fn a_large_paste_submits_in_full_and_deleting_it_renumbers() {
        let mut store = Store::new();
        let first = big(40);
        let second = big(30);
        apply(&mut store, [EditorAction::Paste(first.clone())]);
        assert_eq!(store.editor.text(), "[paste #1 +40 lines]");
        type_str(&mut store, " and ");
        apply(&mut store, [EditorAction::Paste(second.clone())]);
        assert_eq!(
            store.editor.text(),
            "[paste #1 +40 lines] and [paste #2 +30 lines]"
        );
        // Backspace removes the second marker whole.
        apply(&mut store, [EditorAction::Backspace]);
        assert_eq!(store.editor.text(), "[paste #1 +40 lines] and ");
        assert_eq!(store.editor.pastes.ids(), vec![1]);
        apply(&mut store, [EditorAction::Paste(second.clone())]);
        // Delete the first: the second becomes #1.
        apply(&mut store, [EditorAction::Home]);
        apply(&mut store, [EditorAction::Right, EditorAction::Backspace]);
        assert_eq!(store.editor.text(), " and [paste #1 +30 lines]");
        assert_eq!(
            store.editor.take_submission(),
            Some(format!("and {second}"))
        );
    }

    #[test]
    fn undo_restores_a_deleted_paste() {
        let mut store = Store::new();
        let text = big(40);
        apply(
            &mut store,
            [EditorAction::Paste(text.clone()), EditorAction::Backspace],
        );
        assert!(store.editor.is_empty());
        apply(&mut store, [EditorAction::Undo]);
        assert_eq!(store.editor.text(), "[paste #1 +40 lines]");
        assert_eq!(store.editor.take_submission(), Some(text));
    }

    #[test]
    fn paste_cleans_control_characters_and_pads_paths() {
        let mut store = Store::new();
        type_str(&mut store, "see");
        apply(
            &mut store,
            [EditorAction::Paste("/usr/bin\x07\r\nx".to_string())],
        );
        assert_eq!(store.editor.text(), "see /usr/bin\nx");
    }

    #[test]
    fn history_comes_back_with_up_and_restores_the_draft() {
        let mut store = Store::new();
        type_str(&mut store, "first");
        store.editor.take_submission();
        type_str(&mut store, "second");
        store.editor.take_submission();
        type_str(&mut store, "draft");
        // Not at the start of the draft: Up goes to the line start first.
        apply(&mut store, [EditorAction::Up]);
        assert_eq!(store.editor.text(), "draft");
        assert_eq!(store.editor.buffer.cursor(), 0);
        apply(&mut store, [EditorAction::Up]);
        assert_eq!(store.editor.text(), "second");
        apply(&mut store, [EditorAction::Up]);
        assert_eq!(store.editor.text(), "first");
        apply(&mut store, [EditorAction::Down, EditorAction::Down]);
        assert_eq!(store.editor.text(), "draft");
    }

    /// Ctrl+C on a draft clears it into history: Up brings back the exact text, multi-line and paste markers
    /// included. Repeated clears keep one slot, so they never push submitted prompts out.
    #[test]
    fn a_cleared_draft_comes_back_with_up_and_takes_one_slot() {
        let mut store = Store::new();
        for prompt in ["p1", "p2", "p3", "p4"] {
            type_str(&mut store, prompt);
            store.editor.take_submission();
        }
        type_str(&mut store, "line one");
        apply(&mut store, [EditorAction::Paste(format!("\n{}", big(40)))]);
        let cleared = store.editor.text().to_string();
        assert!(cleared.contains("[paste #"), "{cleared}");
        apply(&mut store, [EditorAction::Clear]);
        assert!(store.editor.is_empty());
        apply(&mut store, [EditorAction::Up]);
        assert_eq!(store.editor.text(), cleared);
        // A second draft cleared replaces the first cleared one, not a submitted prompt.
        apply(&mut store, [EditorAction::Clear]);
        type_str(&mut store, "another");
        apply(&mut store, [EditorAction::Clear]);
        let texts: Vec<_> = store
            .editor
            .history
            .entries()
            .iter()
            .map(|entry| entry.text.clone())
            .collect();
        assert_eq!(texts, ["another", "p4", "p3", "p2", "p1"]);
    }

    /// Ctrl+C while an earlier prompt is shown clears it, and the draft that browsing saved goes to history instead of
    /// being lost.
    #[test]
    fn clearing_a_recalled_prompt_keeps_the_saved_draft() {
        let mut store = Store::new();
        type_str(&mut store, "sent");
        store.editor.take_submission();
        type_str(&mut store, "my draft");
        apply(&mut store, [EditorAction::Up, EditorAction::Up]);
        assert_eq!(store.editor.text(), "sent");
        apply(&mut store, [EditorAction::Clear]);
        assert!(store.editor.is_empty());
        apply(&mut store, [EditorAction::Up]);
        assert_eq!(store.editor.text(), "my draft");
        apply(&mut store, [EditorAction::Up]);
        assert_eq!(store.editor.text(), "sent");
    }

    #[test]
    fn up_in_an_empty_editor_browses_and_keeps_markers() {
        let mut store = Store::new();
        let text = big(40);
        apply(&mut store, [EditorAction::Paste(text.clone())]);
        store.editor.take_submission();
        apply(&mut store, [EditorAction::Up]);
        assert_eq!(store.editor.text(), "[paste #1 +40 lines]");
        assert_eq!(store.editor.take_submission(), Some(text));
    }

    #[test]
    fn kills_accumulate_and_yank_pops() {
        let mut store = Store::new();
        type_str(&mut store, "one two three");
        apply(
            &mut store,
            [EditorAction::KillWordBack, EditorAction::KillWordBack],
        );
        assert_eq!(store.editor.text(), "one ");
        apply(&mut store, [EditorAction::Yank]);
        assert_eq!(store.editor.text(), "one two three");
        // A different kill makes a second ring entry; Alt+Y swaps the yanked text for the older one.
        apply(
            &mut store,
            [EditorAction::Home, EditorAction::KillLineForward],
        );
        assert_eq!(store.editor.text(), "");
        apply(&mut store, [EditorAction::Yank]);
        assert_eq!(store.editor.text(), "one two three");
        apply(&mut store, [EditorAction::YankPop]);
        assert_eq!(store.editor.text(), "two three");
        assert_eq!(store.editor.kill_ring.len(), 2);
    }

    #[test]
    fn a_kill_at_a_line_start_takes_the_line_break() {
        let mut store = Store::new();
        type_str(&mut store, "ab");
        apply(&mut store, [EditorAction::Newline]);
        type_str(&mut store, "cd");
        apply(&mut store, [EditorAction::Home, EditorAction::KillLineBack]);
        assert_eq!(store.editor.text(), "abcd");
        assert_eq!(store.editor.kill_ring.peek(), Some("\n"));
    }

    #[test]
    fn detects_shell_modes() {
        let mut store = Store::new();
        apply(&mut store, [EditorAction::SetText("!ls".to_string())]);
        assert_eq!(store.editor.mode(), EditorMode::Shell);
        apply(&mut store, [EditorAction::SetText("  !!ls".to_string())]);
        assert_eq!(store.editor.mode(), EditorMode::ShellNoContext);
        apply(&mut store, [EditorAction::SetText("ls !".to_string())]);
        assert_eq!(store.editor.mode(), EditorMode::Prompt);
    }

    #[test]
    fn vertical_moves_use_the_wrapped_rows() {
        let mut store = Store::new();
        apply(&mut store, [EditorAction::Viewport { width: 4 }]);
        apply(&mut store, [EditorAction::SetText("abcdefgh".to_string())]);
        apply(&mut store, [EditorAction::Left, EditorAction::Left]);
        assert_eq!(store.editor.buffer.cursor(), 6);
        apply(&mut store, [EditorAction::Up]);
        assert_eq!(store.editor.buffer.cursor(), 2);
        // On the first row of a non-empty draft Up goes to the line start, then browses.
        apply(&mut store, [EditorAction::Up]);
        assert_eq!(store.editor.buffer.cursor(), 0);
        apply(&mut store, [EditorAction::Down]);
        assert_eq!(store.editor.buffer.cursor(), 4);
        apply(&mut store, [EditorAction::Down]);
        assert_eq!(store.editor.buffer.cursor(), 8);
    }

    #[test]
    fn a_refused_submit_restores_the_draft_whole() {
        let mut store = Store::new();
        let text = big(40);
        apply(&mut store, [EditorAction::Paste(text.clone())]);
        let sent = store.editor.take_submission().unwrap_or_default();
        assert!(store.editor.is_empty());
        apply(&mut store, [EditorAction::RestoreSubmitted(sent)]);
        assert_eq!(store.editor.text(), "[paste #1 +40 lines]");
        assert_eq!(store.editor.take_submission(), Some(text));
        // Another text is plain.
        apply(
            &mut store,
            [EditorAction::RestoreSubmitted("other".to_string())],
        );
        assert_eq!(store.editor.text(), "other");
    }

    #[test]
    fn prepending_joins_with_a_blank_line() {
        let mut store = Store::new();
        type_str(&mut store, "draft");
        apply(
            &mut store,
            [EditorAction::PrependText("queued".to_string())],
        );
        assert_eq!(store.editor.text(), "queued\n\ndraft");
        apply(&mut store, [EditorAction::SetText(String::new())]);
        apply(&mut store, [EditorAction::PrependText("only".to_string())]);
        assert_eq!(store.editor.text(), "only");
    }

    #[test]
    fn page_keys_move_by_the_row_cap() {
        let mut store = Store::new();
        store.app.rows = 40;
        assert_eq!(page_rows(40), 12);
        assert_eq!(page_rows(10), 5);
        apply(&mut store, [EditorAction::SetText(big(30))]);
        apply(&mut store, [EditorAction::PageUp]);
        assert_eq!(store.editor.buffer.line_and_column().0, 29 - 12);
        apply(&mut store, [EditorAction::PageDown]);
        assert_eq!(store.editor.buffer.line_and_column().0, 29);
    }

    #[test]
    fn jumping_and_clicking_place_the_cursor() {
        let mut store = Store::new();
        apply(&mut store, [EditorAction::SetText("ab\ncde".to_string())]);
        apply(
            &mut store,
            [
                EditorAction::SetCursor(0),
                EditorAction::Jump {
                    ch: 'e',
                    forward: true,
                },
            ],
        );
        assert_eq!(store.editor.buffer.cursor(), 5);
        apply(&mut store, [EditorAction::SetCursor(1)]);
        assert_eq!(store.editor.buffer.cursor(), 1);
    }

    #[test]
    fn expanded_text_is_for_the_external_editor() {
        let mut store = Store::new();
        let text = big(40);
        apply(&mut store, [EditorAction::Paste(text.clone())]);
        assert_eq!(store.editor.expanded_text(), text);
    }
}
