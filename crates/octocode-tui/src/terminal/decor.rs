//! The terminal's decoration: the tab title the host sent and the OSC 9;4 progress indicator, each written only when
//! it changes.
//!
//! The event loop passes the host's `setTitle` text to `set_title`, calls `update` after each batch with whether
//! progress should show (`SessionSlice::terminal_progress`) and writes the returned bytes; `next_in` is the delay until the next progress keepalive (`None`
//! while idle, so an idle screen requests no frame). Progress shows exactly while the session's light is `working` (a
//! dialog turns it off), and only with `showTerminalProgress` (off by default). Source of truth:
//! `modes/interactive/program-status-reporter.ts` (`report`), `octocode/ui/notify.ts`.

use std::time::{Duration, Instant};

use super::osc::ProgressIndicator;
use super::title::TitleWriter;

/// Title and progress state.
#[derive(Debug, Default)]
pub struct TerminalDecor {
    title: TitleWriter,
    progress: ProgressIndicator,
}

impl TerminalDecor {
    /// The host's title (`ui.request setTitle`); written by the next `update`.
    pub fn set_title(&mut self, title: &str) {
        self.title.set(title);
    }

    /// The bytes to write now (title and progress), or `None` when nothing changed. `progress_active` is whether the
    /// tab progress should show (`SessionSlice::terminal_progress`).
    pub fn update(&mut self, progress_active: bool, now: Instant) -> Option<String> {
        let title = self.title.take_write();
        let progress = self.progress.update(progress_active, now);
        match (title, progress) {
            (None, None) => None,
            (title, progress) => Some(format!(
                "{}{}",
                title.unwrap_or_default(),
                progress.unwrap_or_default()
            )),
        }
    }

    /// Forgets what was written, after the shell had the terminal (suspend, `$EDITOR`): the next update rewrites the
    /// title and the progress indicator.
    pub fn invalidate(&mut self) {
        self.title.reset();
        self.progress = ProgressIndicator::default();
    }

    /// Whether an OSC 9;4 indicator is on screen (exit clears it).
    pub fn progress_shown(&self) -> bool {
        self.progress.is_shown()
    }

    /// The delay until the next progress keepalive.
    pub fn next_in(&self, now: Instant) -> Option<Duration> {
        self.progress.next_in(now)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::ActivityLight;
    use crate::store::Store;

    fn light(tone: &str, label: &str) -> ActivityLight {
        ActivityLight {
            tone: tone.to_string(),
            state: tone.to_string(),
            label: label.to_string(),
        }
    }

    fn working_store() -> Store {
        let mut store = Store::default();
        store.session.footer.state.activity = Some(light("working", "working"));
        store.session.streaming = true;
        store
    }

    #[test]
    fn the_host_title_and_progress_are_written_once_and_progress_is_opt_in() {
        let start = Instant::now();
        let mut decor = TerminalDecor::default();
        let mut store = working_store();
        assert_eq!(
            decor.update(store.session.terminal_progress(), start),
            None,
            "no title of its own"
        );
        decor.set_title("◈⠋ Thinking - fix login · repo");
        assert_eq!(
            decor
                .update(store.session.terminal_progress(), start)
                .as_deref(),
            Some("\x1b]0;◈⠋ Thinking - fix login · repo\x07")
        );
        assert_eq!(
            decor.update(
                store.session.terminal_progress(),
                start + Duration::from_millis(10)
            ),
            None
        );

        store.session.meta.settings.show_terminal_progress = true;
        let with_progress = decor.update(
            store.session.terminal_progress(),
            start + Duration::from_millis(20),
        );
        assert_eq!(with_progress.as_deref(), Some("\x1b]9;4;3\x07"));
        assert!(decor.progress_shown());
        assert!(decor.next_in(start + Duration::from_millis(20)).is_some());

        store.session.streaming = false;
        store.session.footer.state.activity = None;
        let ended = decor
            .update(
                store.session.terminal_progress(),
                start + Duration::from_millis(900),
            )
            .unwrap_or_default();
        assert!(ended.contains("9;4;0"));
        assert!(!decor.progress_shown());
        assert_eq!(decor.next_in(start + Duration::from_secs(1)), None);
    }

    #[test]
    fn a_dialog_turns_progress_off_and_background_work_keeps_it() {
        let start = Instant::now();
        let mut decor = TerminalDecor::default();
        let mut store = working_store();
        store.session.meta.settings.show_terminal_progress = true;
        assert!(
            decor
                .update(store.session.terminal_progress(), start)
                .is_some_and(|bytes| bytes.contains("9;4;3"))
        );
        store.session.footer.state.activity = Some(light("waiting", "needs you"));
        let waiting = decor
            .update(
                store.session.terminal_progress(),
                start + Duration::from_millis(5),
            )
            .unwrap_or_default();
        assert!(waiting.ends_with("\x1b]9;4;0\x07"));
        store.session.streaming = false;
        store.session.footer.state.activity = Some(light("working", "background"));
        let background = decor
            .update(
                store.session.terminal_progress(),
                start + Duration::from_millis(10),
            )
            .unwrap_or_default();
        assert!(background.ends_with("\x1b]9;4;3\x07"));
    }

    #[test]
    fn an_idle_screen_asks_for_no_wake_up_and_invalidate_rewrites_the_title() {
        let start = Instant::now();
        let mut decor = TerminalDecor::default();
        let store = Store::default();
        decor.set_title("◈ Idle - repo");
        assert!(
            decor
                .update(store.session.terminal_progress(), start)
                .is_some()
        );
        assert_eq!(decor.next_in(start), None);
        assert_eq!(
            decor.update(
                store.session.terminal_progress(),
                start + Duration::from_secs(5)
            ),
            None
        );
        decor.invalidate();
        assert!(
            decor
                .update(
                    store.session.terminal_progress(),
                    start + Duration::from_secs(6)
                )
                .is_some_and(|bytes| bytes.contains("◈ Idle - repo"))
        );
    }
}
