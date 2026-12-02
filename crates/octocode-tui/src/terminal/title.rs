//! The terminal tab title. The host builds it (`registerNotify`'s `TitlePainter`: the state words, marks, frames,
//! caps, what the user has seen and the busy-swap coalescing) and sends the text as `ui.request setTitle`; the client
//! only writes it: once per change, cleaned of control characters, and again after the shell had the terminal.
//!
//! The activity light the tab progress follows is `SessionSlice::light` (`store/session.rs`). Source of truth: `octocode/ui/notify.ts`,
//! `packages/tui/src/terminal/title-painter.ts`, `packages/projections/src/activity.ts`.

use super::osc;

/// Writes the host's title.
#[derive(Debug, Clone, Default)]
pub struct TitleWriter {
    /// The host's latest title.
    wanted: Option<String>,
    /// What the terminal shows.
    shown: Option<String>,
}

impl TitleWriter {
    /// The host sent a title.
    pub fn set(&mut self, title: &str) {
        self.wanted = Some(title.to_string());
    }

    /// The OSC 0 bytes to write now: the host's title when the terminal does not show it yet.
    pub fn take_write(&mut self) -> Option<String> {
        let wanted = self.wanted.as_ref()?;
        if self.shown.as_ref() == Some(wanted) {
            return None;
        }
        self.shown = Some(wanted.clone());
        Some(osc::title(wanted))
    }

    /// Forgets what the terminal shows (after suspend or `$EDITOR`): the next write repeats the title.
    pub fn reset(&mut self) {
        self.shown = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_host_title_is_written_once_per_change_and_again_after_a_reset() {
        let mut writer = TitleWriter::default();
        assert_eq!(
            writer.take_write(),
            None,
            "no title until the host sends one"
        );
        writer.set("◈⠋ Running - fix login · repo");
        assert_eq!(
            writer.take_write().as_deref(),
            Some("\x1b]0;◈⠋ Running - fix login · repo\x07")
        );
        writer.set("◈⠋ Running - fix login · repo");
        assert_eq!(
            writer.take_write(),
            None,
            "the same text is not written twice"
        );
        writer.set("bad\x1b]0;evil\x07");
        assert_eq!(
            writer.take_write().as_deref(),
            Some("\x1b]0;bad]0;evil\x07")
        );
        writer.reset();
        assert!(writer.take_write().is_some(), "the shell had the terminal");
    }
}
