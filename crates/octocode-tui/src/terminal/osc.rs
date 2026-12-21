//! OSC sequences: terminal title, OSC 9;4 progress, the check of the host's notification escapes, kitty image
//! deletion and tmux passthrough wrapping. (Hyperlinks are not here: OSC 8 is written per cell during render, see
//! `ui/rich/link.rs`; nothing is written after the draw. Untrusted text is cleaned by `text::sanitize`.)
//!
//! OSC 9;4 busy progress with its 1 s keepalive (the caller gates
//! it on `showTerminalProgress`). Desktop notifications are the host's (`registerNotify` picks the escape, the focus
//! and away rules, the debounce and the tmux passthrough): the client checks the `notify` frame's sequence
//! (`is_notification`) and writes it unchanged. The title text is the host's too (`ui.request setTitle`), written by
//! `terminal/title.rs`. Source of truth: `octocode/ui/notify.ts`, `tui/src/terminal/progress.ts`,
//! `packages/common/src/sanitize.ts`.

use std::time::{Duration, Instant};

pub use crate::text::escape::{KITTY_DELETE_ALL, tmux_wrap};

/// How often a showing progress indicator is written again (`TERMINAL_PROGRESS_KEEPALIVE_MS`).
pub const PROGRESS_KEEPALIVE: Duration = Duration::from_secs(1);

/// OSC 0: window and tab title; control characters (BEL, ESC, C1) would end the sequence early, so they are dropped.
pub fn title(text: &str) -> String {
    let clean: String = text.chars().filter(|ch| !ch.is_control()).collect();
    format!("\x1b]0;{clean}\x07")
}

/// How OSC 9;4 progress reaches the terminal.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum ProgressRoute {
    /// Direct to the terminal (not inside tmux).
    #[default]
    Direct,
    /// Inside tmux with `allow-passthrough` enabled: wrap in DCS passthrough.
    TmuxPassthrough,
    /// Inside tmux with `allow-passthrough` off: suppress (tmux drops bare OSC 9;4).
    Suppressed,
}

/// OSC 9;4: the indeterminate tab progress (`busy`), or its removal, wrapped for tmux passthrough when enabled.
pub fn progress(busy: bool, tmux_passthrough: bool) -> String {
    let raw = if busy {
        "\x1b]9;4;3\x07"
    } else {
        "\x1b]9;4;0\x07"
    };
    if tmux_passthrough {
        tmux_wrap(raw)
    } else {
        raw.to_string()
    }
}

/// The OSC 9;4 indeterminate indicator: written when it turns on, again every second while it shows (terminals drop
/// it otherwise), and cleared when it turns off. The caller passes `active` only when `showTerminalProgress` is on.
#[derive(Debug, Clone, Default)]
pub struct ProgressIndicator {
    shown: bool,
    tmux_passthrough: bool,
    last_write: Option<Instant>,
}

impl ProgressIndicator {
    /// The bytes to write now for the wanted state, if any (direct to the terminal).
    #[cfg(test)]
    pub fn update(&mut self, active: bool, now: Instant) -> Option<String> {
        self.update_routed(active, ProgressRoute::Direct, now)
    }

    /// The bytes to write now for the wanted state and tmux route, if any.
    pub fn update_routed(
        &mut self,
        active: bool,
        route: ProgressRoute,
        now: Instant,
    ) -> Option<String> {
        if route == ProgressRoute::Suppressed {
            self.shown = false;
            self.tmux_passthrough = false;
            self.last_write = None;
            return None;
        }
        let passthrough = route == ProgressRoute::TmuxPassthrough;
        if active {
            let due = self
                .last_write
                .is_none_or(|last| now.saturating_duration_since(last) >= PROGRESS_KEEPALIVE);
            if self.shown && self.tmux_passthrough == passthrough && !due {
                return None;
            }
            self.shown = true;
            self.tmux_passthrough = passthrough;
            self.last_write = Some(now);
            return Some(progress(true, passthrough));
        }
        if !self.shown {
            return None;
        }
        let was_passthrough = self.tmux_passthrough;
        self.shown = false;
        self.tmux_passthrough = false;
        self.last_write = None;
        Some(progress(false, was_passthrough))
    }

    /// Whether an indicator is on screen (exit must clear it).
    pub fn is_shown(&self) -> bool {
        self.shown
    }

    /// When the next keepalive is due; `None` while off (an idle screen requests no frame).
    pub fn next_in(&self, now: Instant) -> Option<Duration> {
        if !self.shown {
            return None;
        }
        let last = self.last_write?;
        Some(PROGRESS_KEEPALIVE.saturating_sub(now.saturating_duration_since(last)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn strips_control_characters_from_titles() {
        assert_eq!(title("a\x1b]evil\x07b"), "\x1b]0;a]evilb\x07");
        assert_eq!(
            tmux_wrap("\x1b_Ga=d\x1b\\"),
            "\x1bPtmux;\x1b\x1b_Ga=d\x1b\x1b\\\x1b\\"
        );
    }

    #[test]
    fn progress_keeps_alive_each_second_and_clears_once() {
        let start = Instant::now();
        let mut indicator = ProgressIndicator::default();
        assert_eq!(indicator.update(false, start), None);
        assert_eq!(
            indicator.update(true, start).as_deref(),
            Some("\x1b]9;4;3\x07")
        );
        assert_eq!(
            indicator.update(true, start + Duration::from_millis(400)),
            None
        );
        assert_eq!(
            indicator.next_in(start + Duration::from_millis(400)),
            Some(Duration::from_millis(600))
        );
        assert!(
            indicator
                .update(true, start + Duration::from_secs(1))
                .is_some()
        );
        assert_eq!(
            indicator
                .update(false, start + Duration::from_millis(1500))
                .as_deref(),
            Some("\x1b]9;4;0\x07")
        );
        assert_eq!(
            indicator.update(false, start + Duration::from_secs(3)),
            None
        );
        assert_eq!(indicator.next_in(start), None);
        assert!(!indicator.is_shown());
    }

    #[test]
    fn progress_wraps_for_tmux_passthrough_and_suppresses_when_disabled() {
        let start = Instant::now();
        let mut indicator = ProgressIndicator::default();
        assert_eq!(
            indicator.update_routed(true, ProgressRoute::Suppressed, start),
            None
        );
        assert!(!indicator.is_shown());
        assert_eq!(
            indicator
                .update_routed(true, ProgressRoute::TmuxPassthrough, start)
                .as_deref(),
            Some("\x1bPtmux;\x1b\x1b]9;4;3\x07\x1b\\")
        );
        assert!(indicator.is_shown());
        assert_eq!(
            indicator
                .update_routed(
                    false,
                    ProgressRoute::TmuxPassthrough,
                    start + Duration::from_millis(200)
                )
                .as_deref(),
            Some("\x1bPtmux;\x1b\x1b]9;4;0\x07\x1b\\")
        );
        assert!(!indicator.is_shown());
    }
}
