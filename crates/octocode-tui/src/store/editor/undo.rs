//! Undo and redo for the editor.
//!
//! At most 200 steps (`packages/tui/src/undo-stack.ts:7`). Coalescing (a typed word is one
//! step, each space its own) is decided by the caller through `EditorSlice::last_action`; this stack stores what it
//! is given. A snapshot is the text, the cursor and the paste registry, so undoing a paste restores its markers.
//! Snapshots share paste text (`Arc<str>`), so a step costs the draft's length, not the pastes'.

use super::paste::PasteStore;

/// Most undo steps.
pub const UNDO_LIMIT: usize = 200;

/// A saved editor state.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Snapshot {
    pub text: String,
    pub cursor: usize,
    pub pastes: PasteStore,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct UndoStack {
    undo: Vec<Snapshot>,
    redo: Vec<Snapshot>,
}

impl UndoStack {
    /// Records the state before an edit; a state equal to the newest step is not recorded twice.
    pub fn record(&mut self, before: Snapshot) {
        if self.undo.last() == Some(&before) {
            return;
        }
        self.undo.push(before);
        if self.undo.len() > UNDO_LIMIT {
            self.undo.remove(0);
        }
        self.redo.clear();
    }

    /// The state to restore; `current` goes onto the redo stack.
    pub fn undo(&mut self, current: Snapshot) -> Option<Snapshot> {
        let previous = self.undo.pop()?;
        self.redo.push(current);
        Some(previous)
    }

    /// The state to restore after an undo; `current` goes back onto the undo stack.
    #[cfg(test)]
    pub fn redo(&mut self, current: Snapshot) -> Option<Snapshot> {
        let next = self.redo.pop()?;
        self.undo.push(current);
        Some(next)
    }

    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.undo.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn snap(text: &str, cursor: usize) -> Snapshot {
        Snapshot {
            text: text.to_string(),
            cursor,
            pastes: PasteStore::default(),
        }
    }

    #[test]
    fn undoes_and_redoes() {
        let mut stack = UndoStack::default();
        stack.record(snap("a", 1));
        assert_eq!(stack.undo(snap("ab", 2)), Some(snap("a", 1)));
        assert_eq!(stack.redo(snap("a", 1)), Some(snap("ab", 2)));
        assert_eq!(stack.redo(snap("ab", 2)), None);
    }

    #[test]
    fn keeps_at_most_200_steps() {
        let mut stack = UndoStack::default();
        for n in 0..250 {
            stack.record(snap(&n.to_string(), 0));
        }
        assert_eq!(stack.len(), UNDO_LIMIT);
        assert_eq!(stack.undo(snap("x", 0)), Some(snap("249", 0)));
    }
}
