//! Prompt history: Up/Down through earlier submissions with the in-progress draft restored.
//!
//! After `packages/tui/src/components/editor/history.ts`: five entries, newest first, a
//! duplicate of the head is not added, entries keep their paste markers and the paste text behind them, and Down
//! past the newest entry brings the draft back. The cursor of the last recall is remembered: while it has not moved,
//! Up and Down keep browsing.

use std::collections::BTreeMap;
use std::sync::Arc;

use super::paste::PasteStore;
use super::undo::Snapshot;

/// Most entries kept in session prompt recall history.
pub const HISTORY_LIMIT: usize = 100;

/// A submitted prompt: its text (markers collapsed) and the paste text behind each marker.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct HistoryEntry {
    pub text: String,
    pub pastes: BTreeMap<usize, Arc<str>>,
}

impl HistoryEntry {
    pub fn plain(text: impl Into<String>) -> Self {
        Self {
            text: text.into(),
            pastes: BTreeMap::new(),
        }
    }

    /// The text as it was sent: markers expanded, trimmed.
    pub fn expanded(&self) -> String {
        if self.pastes.is_empty() {
            return self.text.clone();
        }
        PasteStore::from_entries(self.pastes.clone())
            .expand(&self.text)
            .trim()
            .to_string()
    }
}

/// What a history step shows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Shown {
    /// An earlier prompt (cursor at its end).
    Entry(HistoryEntry),
    /// Back to the draft being typed.
    Draft(Snapshot),
    /// Back past the newest entry with no draft saved: an empty prompt.
    Empty,
}

#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct History {
    /// Newest first.
    entries: Vec<HistoryEntry>,
    /// The entry on screen; `None` when editing the draft.
    index: Option<usize>,
    draft: Option<Snapshot>,
    /// Where the cursor sat right after the last recall.
    recall_cursor: Option<usize>,
    /// The newest entry is a cleared draft (`add_cleared`), not a submission.
    cleared_head: bool,
}

impl History {
    /// Records a submission; a duplicate of the newest entry is skipped.
    pub fn add(&mut self, entry: HistoryEntry) {
        if entry.text.trim().is_empty() {
            return;
        }
        if self
            .entries
            .first()
            .is_some_and(|head| head.expanded() == entry.expanded())
        {
            return;
        }
        self.entries.insert(0, entry);
        self.entries.truncate(HISTORY_LIMIT);
        self.cleared_head = false;
    }

    /// Records a draft Ctrl+C cleared, so Up brings it back. Cleared drafts share one slot: a newer one replaces the
    /// last cleared draft while no submission came after it, so clearing never pushes submitted prompts out.
    pub fn add_cleared(&mut self, entry: HistoryEntry) {
        if entry.text.trim().is_empty() {
            return;
        }
        if self.cleared_head && !self.entries.is_empty() {
            self.entries.remove(0);
        }
        // The newest prompt again: it is already there, and stays a submission.
        let repeated = self
            .entries
            .first()
            .is_some_and(|head| head.expanded() == entry.expanded());
        self.add(entry);
        self.cleared_head = !repeated;
    }

    /// The draft browsing saved (the text typed before the first Up), taken; `None` when not browsing.
    pub fn take_draft(&mut self) -> Option<Snapshot> {
        self.draft.take()
    }

    /// Whether an earlier prompt is on screen.
    pub fn is_browsing(&self) -> bool {
        self.index.is_some()
    }

    /// Leaves browsing without restoring anything (an edit happened).
    pub fn exit(&mut self) {
        self.index = None;
        self.draft = None;
        self.recall_cursor = None;
    }

    /// Whether the cursor still sits where the last recall put it.
    pub fn at_recall(&self, cursor: usize) -> bool {
        self.index.is_some() && self.recall_cursor == Some(cursor)
    }

    /// Remembers where a recall put the cursor.
    pub fn set_recall_cursor(&mut self, cursor: usize) {
        self.recall_cursor = Some(cursor);
    }

    /// One step: `older` goes back in time. `current` builds the draft when browsing starts.
    pub fn step(&mut self, older: bool, current: impl FnOnce() -> Snapshot) -> Option<Shown> {
        if self.entries.is_empty() {
            return None;
        }
        let next = match (self.index, older) {
            (None, true) => Some(0),
            (None, false) => return None,
            (Some(index), true) => {
                if index + 1 >= self.entries.len() {
                    return None;
                }
                Some(index + 1)
            }
            (Some(0), false) => None,
            (Some(index), false) => Some(index - 1),
        };
        if self.index.is_none() {
            self.draft = Some(current());
        }
        self.index = next;
        match next {
            None => {
                self.recall_cursor = None;
                Some(match self.draft.take() {
                    Some(draft) => Shown::Draft(draft),
                    None => Shown::Empty,
                })
            }
            Some(index) => self.entries.get(index).cloned().map(Shown::Entry),
        }
    }

    pub fn entries(&self) -> &[HistoryEntry] {
        &self.entries
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn draft(text: &str) -> Snapshot {
        Snapshot {
            text: text.to_string(),
            cursor: text.len(),
            pastes: PasteStore::default(),
        }
    }

    #[test]
    fn browses_and_restores_the_draft() {
        let mut history = History::default();
        history.add(HistoryEntry::plain("first"));
        history.add(HistoryEntry::plain("second"));
        history.add(HistoryEntry::plain("second"));
        assert_eq!(history.entries().len(), 2);
        assert_eq!(
            history.step(true, || draft("typed")),
            Some(Shown::Entry(HistoryEntry::plain("second")))
        );
        assert_eq!(
            history.step(true, || draft("ignored")),
            Some(Shown::Entry(HistoryEntry::plain("first")))
        );
        assert_eq!(history.step(true, || draft("ignored")), None);
        assert_eq!(
            history.step(false, || draft("ignored")),
            Some(Shown::Entry(HistoryEntry::plain("second")))
        );
        assert_eq!(
            history.step(false, || draft("ignored")),
            Some(Shown::Draft(draft("typed")))
        );
        assert!(!history.is_browsing());
        assert_eq!(history.step(false, || draft("x")), None);
    }

    #[test]
    fn keeps_up_to_history_limit_entries() {
        let mut history = History::default();
        for n in 0..(HISTORY_LIMIT + 5) {
            history.add(HistoryEntry::plain(format!("p{n}")));
        }
        assert_eq!(history.entries().len(), HISTORY_LIMIT);
        assert_eq!(history.entries()[0].text, format!("p{}", HISTORY_LIMIT + 4));
    }

    #[test]
    fn recall_cursor_tracks_the_cursor() {
        let mut history = History::default();
        history.add(HistoryEntry::plain("one"));
        history.step(true, || draft(""));
        history.set_recall_cursor(3);
        assert!(history.at_recall(3));
        assert!(!history.at_recall(1));
    }
}
