//! The kill ring: text removed by Ctrl+W, Ctrl+U, Ctrl+K, Alt+D, yanked back with Ctrl+Y and cycled with Alt+Y.
//!
//! After `packages/tui/src/kill-ring.ts`: 60 entries and 1 MiB of characters, oldest
//! evicted; consecutive kills accumulate into one entry (backward kills prepend, forward kills append); Alt+Y
//! rotates the newest entry to the front.

use std::collections::VecDeque;

/// Most entries kept.
pub const KILL_RING_LIMIT: usize = 60;
/// Most characters kept in total.
pub const KILL_RING_CHARS: usize = 1024 * 1024;

/// Kills, oldest first.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct KillRing {
    entries: VecDeque<String>,
    total_chars: usize,
}

impl KillRing {
    /// Adds `text`. With `accumulate` it joins the newest entry (before it when `prepend`, else after).
    pub fn push(&mut self, text: &str, prepend: bool, accumulate: bool) {
        if text.is_empty() {
            return;
        }
        let added = text.chars().count();
        match self.entries.back_mut() {
            Some(last) if accumulate => {
                if prepend {
                    last.insert_str(0, text);
                } else {
                    last.push_str(text);
                }
            }
            _ => self.entries.push_back(text.to_string()),
        }
        self.total_chars += added;
        while self.entries.len() > KILL_RING_LIMIT
            || (self.entries.len() > 1 && self.total_chars > KILL_RING_CHARS)
        {
            match self.entries.pop_front() {
                Some(evicted) => {
                    self.total_chars = self.total_chars.saturating_sub(evicted.chars().count());
                }
                None => break,
            }
        }
    }

    /// The newest entry.
    pub fn peek(&self) -> Option<&str> {
        self.entries.back().map(String::as_str)
    }

    /// Moves the newest entry to the front (yank-pop cycling).
    pub fn rotate(&mut self) {
        if self.entries.len() > 1
            && let Some(last) = self.entries.pop_back()
        {
            self.entries.push_front(last);
        }
    }

    pub fn len(&self) -> usize {
        self.entries.len()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn accumulates_in_the_kill_direction() {
        let mut ring = KillRing::default();
        ring.push("world", true, false);
        ring.push("hello ", true, true);
        assert_eq!(ring.peek(), Some("hello world"));
        ring.push("!", false, true);
        assert_eq!(ring.peek(), Some("hello world!"));
        ring.push("other", false, false);
        assert_eq!(ring.len(), 2);
        ring.rotate();
        assert_eq!(ring.peek(), Some("hello world!"));
    }

    #[test]
    fn evicts_the_oldest() {
        let mut ring = KillRing::default();
        for n in 0..70 {
            ring.push(&format!("k{n}"), false, false);
        }
        assert_eq!(ring.len(), KILL_RING_LIMIT);
        assert_eq!(ring.peek(), Some("k69"));
        let mut big = KillRing::default();
        big.push(&"a".repeat(KILL_RING_CHARS), false, false);
        big.push("b", false, false);
        assert_eq!(big.len(), 1);
        assert_eq!(big.peek(), Some("b"));
    }
}
