//! The terminal's decoration: the tab title the host sent and the OSC 9;4 progress indicator, each written only when
//! it changes.
//!
//! The event loop passes the host's `setTitle` text to `set_title`, calls `update` after each batch with whether
//! progress should show (`SessionSlice::terminal_progress`) and writes the returned bytes; `next_in` is the delay until the next progress keepalive (`None`
//! while idle, so an idle screen requests no frame). Progress shows exactly while the session's light is `working` (a
//! dialog turns it off), and only with `showTerminalProgress` (off by default).

use std::path::Path;
use std::time::{Duration, Instant};

use crate::protocol::{LightTone, Phase};
use crate::store::Store;
use crate::theme::glyphs;

use super::osc::{ProgressIndicator, ProgressRoute};
use super::title::TitleWriter;

/// Busy tab title animation cadence (matches legacy `TITLE_FRAME_MS = 1000`).
const TITLE_FRAME_MS: Duration = Duration::from_secs(1);
const DESCRIPTION_MAX: usize = 40;
const BRAILLE_FRAMES: [&str; 10] = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const ASCII_FRAMES: [&str; 4] = ["|", "/", "-", "\\"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum TitleState {
    Idle,
    Thinking,
    Running,
    Background,
    Waiting,
    Done,
    Failed,
}

impl TitleState {
    fn is_busy(self) -> bool {
        matches!(self, Self::Thinking | Self::Running)
    }

    fn is_finished(self) -> bool {
        matches!(self, Self::Done | Self::Failed)
    }
}

fn clean_segment(raw: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for ch in raw.chars() {
        if ch == '\n' || ch == '\r' {
            break;
        }
        if ch.is_control() {
            continue;
        }
        out.push(ch);
        if out.chars().count() >= max_chars {
            break;
        }
    }
    out.trim().to_string()
}

fn base_subject(session_name: Option<&str>, cwd: &str) -> String {
    let desc = session_name
        .map(|s| clean_segment(s, DESCRIPTION_MAX))
        .filter(|s| !s.is_empty());
    let dir = Path::new(cwd)
        .file_name()
        .and_then(|n| n.to_str())
        .map(|s| clean_segment(s, DESCRIPTION_MAX))
        .filter(|s| !s.is_empty());
    let sep = glyphs::set().sep;
    match (desc, dir) {
        (Some(d), Some(c)) => format!("{d}{sep}{c}"),
        (Some(d), None) => d,
        (None, Some(c)) => c,
        (None, None) => String::new(),
    }
}

fn derive_raw_state(store: &Store) -> TitleState {
    let light = store.session.light();
    match light.tone {
        LightTone::Waiting => TitleState::Waiting,
        LightTone::Working => {
            if store.session.streaming || matches!(store.session.phase, Some(Phase::Working(_))) {
                let running_tool = matches!(
                    &store.session.phase,
                    Some(Phase::Working(w)) if w.activity.as_deref().is_some_and(|a| a.starts_with("Running"))
                );
                if running_tool {
                    TitleState::Running
                } else {
                    TitleState::Thinking
                }
            } else {
                TitleState::Background
            }
        }
        LightTone::Error => TitleState::Failed,
        LightTone::Idle | LightTone::Other(_) => {
            if light.label == "done" {
                TitleState::Done
            } else {
                TitleState::Idle
            }
        }
    }
}

/// Title and progress state.
#[derive(Debug, Default)]
pub struct TerminalDecor {
    title: TitleWriter,
    progress: ProgressIndicator,
    /// Explicit static title override from host `ui.request setTitle`.
    explicit_title: Option<String>,
    /// Start instant of the current animated busy state (`None` when idle, reduced-motion, or overridden).
    busy_since: Option<Instant>,
    /// Finished state already seen while focused, so it settles back to `Idle`.
    seen_finished: Option<TitleState>,
}

impl TerminalDecor {
    /// Explicit static title (`ui.request setTitle`); empty clears the override and resumes native titles.
    pub fn set_title(&mut self, title: &str) {
        if title.trim().is_empty() {
            self.explicit_title = None;
        } else {
            self.explicit_title = Some(title.to_string());
            self.busy_since = None;
            self.title.set(title);
        }
    }

    /// Computes the native tab title from `store.session` (unless overridden by `set_title`), updates the
    /// OSC 9;4 progress indicator, and returns the terminal bytes to write when anything changed.
    pub fn update_for_store(&mut self, store: &Store, now: Instant) -> Option<String> {
        if let Some(explicit) = self.explicit_title.as_deref() {
            self.busy_since = None;
            self.title.set(explicit);
        } else if !store.session.meta.cwd.is_empty() || store.session.meta.session_name.is_some() {
            let raw = derive_raw_state(store);
            if !raw.is_finished() {
                self.seen_finished = None;
            } else if store.app.focused {
                self.seen_finished = Some(raw);
            }
            let effective = if raw.is_finished() && self.seen_finished == Some(raw) {
                TitleState::Idle
            } else {
                raw
            };
            // Reduced motion and an unfocused terminal hold the busy mark still: no title write each second.
            let still = store.session.meta.settings.reduced_motion || !store.app.focused;
            let frame_idx = if effective.is_busy() && !still {
                let since = *self.busy_since.get_or_insert(now);
                let elapsed_ms = now.saturating_duration_since(since).as_millis();
                let step_ms = TITLE_FRAME_MS.as_millis().max(1);
                (elapsed_ms / step_ms) as usize
            } else {
                self.busy_since = None;
                0
            };
            let formatted = format_native_title(store, effective, frame_idx, still);
            self.title.set(&formatted);
        } else {
            self.busy_since = None;
        }
        let route =
            match crate::clipboard::route(store.session.meta.terminal.multiplexer_facts.as_ref()) {
                crate::clipboard::Route::Tmux { passthrough: true } => {
                    ProgressRoute::TmuxPassthrough
                }
                crate::clipboard::Route::Tmux { passthrough: false } => ProgressRoute::Suppressed,
                crate::clipboard::Route::Direct | crate::clipboard::Route::Screen => {
                    ProgressRoute::Direct
                }
            };
        self.update_routed(store.session.terminal_progress(), route, now)
    }

    /// The bytes to write now (title and progress), or `None` when nothing changed. `progress_active` is whether the
    /// tab progress should show (`SessionSlice::terminal_progress`).
    #[cfg(test)]
    pub fn update(&mut self, progress_active: bool, now: Instant) -> Option<String> {
        self.update_routed(progress_active, ProgressRoute::Direct, now)
    }

    /// The bytes to write now (title and progress) for the given tmux route, or `None` when nothing changed.
    pub fn update_routed(
        &mut self,
        progress_active: bool,
        route: ProgressRoute,
        now: Instant,
    ) -> Option<String> {
        let title = self.title.take_write();
        let progress = self.progress.update_routed(progress_active, route, now);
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

    /// The delay until the next title animation frame or progress keepalive (`None` when idle).
    pub fn next_in(&self, now: Instant) -> Option<Duration> {
        let title_due = self.busy_since.map(|since| {
            let elapsed = now.saturating_duration_since(since);
            let step_ms = TITLE_FRAME_MS.as_millis().max(1);
            let rem_ms = step_ms - (elapsed.as_millis() % step_ms);
            Duration::from_millis(rem_ms as u64)
        });
        match (self.progress.next_in(now), title_due) {
            (Some(a), Some(b)) => Some(a.min(b)),
            (Some(a), None) => Some(a),
            (None, Some(b)) => Some(b),
            (None, None) => None,
        }
    }
}

/// The native tab title. `still` holds a busy state on the static working mark instead of a spinner frame; without
/// `emojiMarks` the state marks are plain Unicode.
fn format_native_title(store: &Store, state: TitleState, frame_idx: usize, still: bool) -> String {
    let ascii = glyphs::set().sep.is_ascii();
    let emoji = store.session.meta.settings.emoji_marks;
    let brand = if ascii {
        "*"
    } else if emoji {
        "🦑"
    } else {
        "◈"
    };
    let busy_mark = if still {
        if ascii { "*" } else { "◐" }
    } else if ascii {
        ASCII_FRAMES[frame_idx % ASCII_FRAMES.len()]
    } else {
        BRAILLE_FRAMES[frame_idx % BRAILLE_FRAMES.len()]
    };
    // (ASCII, plain Unicode, emoji) marks of each settled state.
    let mark = |marks: [&'static str; 3]| {
        if ascii {
            marks[0]
        } else if emoji {
            marks[2]
        } else {
            marks[1]
        }
    };
    let (state_mark, label) = match state {
        TitleState::Idle => ("", "Idle"),
        TitleState::Thinking => (busy_mark, "Thinking"),
        TitleState::Running => (busy_mark, "Running"),
        TitleState::Background => (mark(["~", "◷", "⏳"]), "Waiting"),
        TitleState::Waiting => (mark(["!", "!", "⚠️"]), "Needs you"),
        TitleState::Done => (mark(["+", "✓", "🟢"]), "Done"),
        TitleState::Failed => (mark(["x", "✗", "🔴"]), "Error"),
    };
    let subject = base_subject(
        store.session.meta.session_name.as_deref(),
        &store.session.meta.cwd,
    );
    let live_agents = if state == TitleState::Idle {
        0
    } else {
        store
            .session
            .footer
            .state
            .agents
            .as_ref()
            .map_or(0, |a| a.live)
    };
    let sep = if ascii { " - " } else { " · " };
    let agents_suffix = if live_agents > 0 {
        format!(
            "{sep}{live_agents} agent{}",
            if live_agents == 1 { "" } else { "s" }
        )
    } else {
        String::new()
    };
    let subject_suffix = if subject.is_empty() {
        String::new()
    } else {
        format!(" - {subject}")
    };
    format!("{brand}{state_mark} {label}{subject_suffix}{agents_suffix}")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::protocol::{Phase, PhaseBlocked, PhaseWaiting};
    use crate::store::Store;

    fn working_store() -> Store {
        let mut store = Store::default();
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
        store.session.phase = Some(Phase::Blocked(PhaseBlocked {
            title: "question".to_string(),
            words: None,
        }));
        let waiting = decor
            .update(
                store.session.terminal_progress(),
                start + Duration::from_millis(5),
            )
            .unwrap_or_default();
        assert!(waiting.ends_with("\x1b]9;4;0\x07"));
        store.session.streaming = false;
        store.session.phase = Some(Phase::Waiting(PhaseWaiting::default()));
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

    #[test]
    fn native_title_animates_from_session_light_and_stops_when_idle_or_overridden() {
        let start = Instant::now();
        let mut decor = TerminalDecor::default();
        let mut store = working_store();
        store.session.meta.cwd = "/tmp/my-repo".to_string();
        store.session.meta.session_name = Some("fix login".to_string());

        let first = decor
            .update_for_store(&store, start)
            .expect("first native title");
        assert!(first.contains("Thinking - fix login"));
        assert!(first.contains("my-repo"));
        assert!(decor.next_in(start).is_some());

        // Advancing 1s steps the braille frame natively without any host setTitle IPC.
        let second = decor
            .update_for_store(&store, start + Duration::from_secs(1))
            .expect("second frame");
        assert_ne!(first, second);
        assert!(second.contains("Thinking - fix login"));

        // Explicit static title overrides native animation and requests no timer.
        decor.set_title("Custom Tab");
        let custom = decor
            .update_for_store(&store, start + Duration::from_secs(2))
            .expect("custom title");
        assert_eq!(custom, "\x1b]0;Custom Tab\x07");
        assert_eq!(decor.next_in(start + Duration::from_secs(2)), None);

        // Clearing explicit title resumes native title; idle asks for no wake-up.
        decor.set_title("");
        store.session.streaming = false;
        let idle = decor
            .update_for_store(&store, start + Duration::from_secs(3))
            .expect("idle native title");
        assert!(idle.contains("Idle - fix login"));
        assert_eq!(decor.next_in(start + Duration::from_secs(3)), None);
    }

    #[test]
    fn an_unfocused_busy_title_holds_a_still_mark_and_asks_for_no_frame() {
        let start = Instant::now();
        let mut decor = TerminalDecor::default();
        let mut store = working_store();
        store.session.meta.cwd = "/tmp/my-repo".to_string();
        store.session.meta.session_name = Some("fix login".to_string());
        store.app.focused = false;
        let first = decor
            .update_for_store(&store, start)
            .expect("first native title");
        assert!(first.contains("◐ Thinking - fix login"), "{first:?}");
        assert_eq!(decor.next_in(start), None);
        // Nothing to write a second later: the title holds still.
        assert_eq!(
            decor.update_for_store(&store, start + Duration::from_secs(1)),
            None
        );
    }

    #[test]
    fn the_title_separates_name_and_folder_once_and_gates_emoji_marks() {
        assert_eq!(
            base_subject(Some("fix login"), "/tmp/repo"),
            "fix login · repo"
        );
        let mut store = Store::default();
        store.session.meta.settings.emoji_marks = false;
        assert!(format_native_title(&store, TitleState::Done, 0, false).starts_with("◈✓ Done"));
        assert!(format_native_title(&store, TitleState::Failed, 0, false).starts_with("◈✗ Error"));
        assert!(
            format_native_title(&store, TitleState::Background, 0, false).starts_with("◈◷ Waiting")
        );
        store.session.meta.settings.emoji_marks = true;
        assert!(format_native_title(&store, TitleState::Done, 0, false).contains("🟢 Done"));
    }
}
