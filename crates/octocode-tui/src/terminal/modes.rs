//! Terminal mode commands: mouse tracking without crossterm's `EnableMouseCapture` (which also sends ?1015), kitty
//! keyboard flags, alternate scroll, autowrap, and the enter and leave sequences as plain strings.
//!
//! Mouse: ?1000 (buttons) + ?1002 (drag) + ?1006 (SGR); ?1003 (any motion) is off
//! at start and turned on only while something reacts to hover, never inside a multiplexer (`caps.any_motion`); a
//! hover switch or a mode re-assertion while a button is down waits for the release (some terminals, xterm.js among
//! them, drop the drag otherwise), and a re-assertion writes only the tracking mode in use. `MouseModes` is that state
//! machine. ?1007 (alternate scroll) is turned on while capture is off so the wheel still scrolls, and
//! turned off at exit only when this client turned it on (a terminal whose default is on keeps it). Every sequence is
//! verified against the vt100 parser in the tests below. Source of truth:
//! `packages/tui/src/tui-alt-screen/{constants,terminal-modes}.ts`.

use std::fmt;

use ratatui::crossterm::Command;
use ratatui::crossterm::cursor;
use ratatui::crossterm::event::{
    DisableBracketedPaste, DisableFocusChange, EnableBracketedPaste, EnableFocusChange,
    KeyboardEnhancementFlags, PopKeyboardEnhancementFlags, PushKeyboardEnhancementFlags,
};
use ratatui::crossterm::terminal::{
    EndSynchronizedUpdate, EnterAlternateScreen, LeaveAlternateScreen,
};

use super::caps::Caps;
use super::osc;

/// Turns mouse reporting on: buttons, drag, SGR encoding, and any motion when `motion`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EnableMouse {
    pub motion: bool,
}

impl Command for EnableMouse {
    fn write_ansi(&self, f: &mut impl fmt::Write) -> fmt::Result {
        f.write_str("\x1b[?1000h\x1b[?1002h")?;
        if self.motion {
            f.write_str("\x1b[?1003h")?;
        }
        f.write_str("\x1b[?1006h")
    }

    #[cfg(windows)]
    fn execute_winapi(&self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Turns every mouse mode off.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DisableMouse;

impl Command for DisableMouse {
    fn write_ansi(&self, f: &mut impl fmt::Write) -> fmt::Result {
        f.write_str("\x1b[?1006l\x1b[?1003l\x1b[?1002l\x1b[?1000l")
    }

    #[cfg(windows)]
    fn execute_winapi(&self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Alternate scroll (?1007): with mouse reports off the terminal turns the wheel into Up and Down keys.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AlternateScroll(pub bool);

impl Command for AlternateScroll {
    fn write_ansi(&self, f: &mut impl fmt::Write) -> fmt::Result {
        f.write_str(if self.0 { "\x1b[?1007h" } else { "\x1b[?1007l" })
    }

    #[cfg(windows)]
    fn execute_winapi(&self) -> std::io::Result<()> {
        Ok(())
    }
}

/// Autowrap (?7): off while a frame is drawn (every cell is positioned), on again at exit.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Autowrap(pub bool);

impl Command for Autowrap {
    fn write_ansi(&self, f: &mut impl fmt::Write) -> fmt::Result {
        f.write_str(if self.0 { "\x1b[?7h" } else { "\x1b[?7l" })
    }

    #[cfg(windows)]
    fn execute_winapi(&self) -> std::io::Result<()> {
        Ok(())
    }
}

/// The kitty keyboard flags to push (Node asks for flags 7): disambiguate and alternate keys always; event types
/// (press, repeat, release) only where the terminal reports them reliably.
pub fn keyboard_flags(caps: &Caps) -> KeyboardEnhancementFlags {
    let mut flags = KeyboardEnhancementFlags::DISAMBIGUATE_ESCAPE_CODES
        | KeyboardEnhancementFlags::REPORT_ALTERNATE_KEYS;
    if caps.kitty_event_types {
        flags |= KeyboardEnhancementFlags::REPORT_EVENT_TYPES;
    }
    flags
}

/// A command as the bytes it writes.
pub fn ansi(command: impl Command) -> String {
    let mut out = String::new();
    let _ = command.write_ansi(&mut out);
    out
}

/// Saves the terminal's title on its stack (xterm `CSI 22;0 t`), so exit can give the shell its title back.
pub const PUSH_TITLE: &str = "\x1b[22;0t";
/// Puts the saved title back (`CSI 23;0 t`).
pub const POP_TITLE: &str = "\x1b[23;0t";
/// xterm modifyOtherKeys mode 2: Ctrl, Alt and Shift chords arrive as `CSI 27 ; mod ; key ~` (the keyboard fallback
/// where the kitty protocol is not answered).
pub const MODIFY_OTHER_KEYS_ON: &str = "\x1b[>4;2m";
/// modifyOtherKeys back off.
pub const MODIFY_OTHER_KEYS_OFF: &str = "\x1b[>4;0m";
/// The first bytes of a restore after a crash: a frame cut off mid-write can leave a sequence open. CAN cancels an
/// escape sequence, ST ends a string (title, hyperlink, image upload), then the style is reset, an open hyperlink
/// closed and a synchronized update ended, so the rest of the restore and the shell's prompt reach the screen.
pub const FORCED_EXIT_RESET: &str = "\x18\x1b\\\x1b[0m\x1b]8;;\x1b\\\x1b[?2026l";

/// What `enter_sequence` turns on beyond the screen itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct EnterOptions {
    /// Report the mouse (capture on).
    pub mouse: bool,
    /// Also track bare movement (?1003).
    pub any_motion: bool,
    /// Kitty keyboard flags to push, when the terminal answered the query.
    pub keyboard: Option<KeyboardEnhancementFlags>,
    /// Save the shell's title first.
    pub push_title: bool,
    /// Regular mode: stay on the main screen and leave the mouse to the terminal (no mouse or alternate-scroll mode).
    pub main_screen: bool,
}

/// Everything entering writes, in order: the alternate screen first unless `main_screen`.
pub fn enter_sequence(options: &EnterOptions) -> String {
    let mut out = String::new();
    if options.push_title {
        out.push_str(PUSH_TITLE);
    }
    if !options.main_screen {
        out.push_str(&ansi(EnterAlternateScreen));
    }
    out.push_str(&ansi(EnableBracketedPaste));
    out.push_str(&ansi(EnableFocusChange));
    out.push_str(&ansi(Autowrap(false)));
    if !options.main_screen {
        out.push_str(&mouse_sequence(options.mouse, options.any_motion));
    }
    if let Some(flags) = options.keyboard {
        out.push_str(&ansi(PushKeyboardEnhancementFlags(flags)));
    }
    out
}

/// The mouse modes for capture `capture`: reports on, or reports off and alternate scroll on. Capture on leaves ?1007
/// alone: with reports on the wheel arrives as reports whatever ?1007 says, and the terminal's own default survives.
pub fn mouse_sequence(capture: bool, any_motion: bool) -> String {
    if capture {
        ansi(EnableMouse { motion: any_motion })
    } else {
        format!("{}{}", ansi(DisableMouse), ansi(AlternateScroll(true)))
    }
}

/// What leaving undoes beyond the modes every enter turns on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct LeaveOptions {
    /// Kitty keyboard flags were pushed.
    pub keyboard_pushed: bool,
    /// modifyOtherKeys was turned on.
    pub modify_other_keys: bool,
    /// The shell's title was saved.
    pub title_pushed: bool,
    /// Kitty images may be on screen.
    pub images: bool,
    /// Inside tmux: the image deletion goes through its passthrough.
    pub tmux: bool,
    /// An OSC 9;4 indicator may be showing.
    pub progress: bool,
    /// This client turned alternate scroll on.
    pub alternate_scroll: bool,
    /// Regular mode: the alternate screen was never entered, so it is not left (`?1049l` would restore a saved cursor).
    pub main_screen: bool,
}

/// What leaving writes. Popping kitty flags, turning modifyOtherKeys off, restoring the title, deleting images, clearing progress and turning
/// alternate scroll off are written only when this client did the matching push, draw or write; everything else is
/// idempotent.
pub fn leave_sequence(options: &LeaveOptions) -> String {
    let mut out = String::from(FORCED_EXIT_RESET);
    if options.keyboard_pushed {
        out.push_str(&ansi(PopKeyboardEnhancementFlags));
    }
    if options.modify_other_keys {
        out.push_str(MODIFY_OTHER_KEYS_OFF);
    }
    if options.images {
        if options.tmux {
            out.push_str(&osc::tmux_wrap(osc::KITTY_DELETE_ALL));
        } else {
            out.push_str(osc::KITTY_DELETE_ALL);
        }
    }
    if options.progress {
        out.push_str(&osc::progress(false, options.tmux));
    }
    out.push_str(&ansi(EndSynchronizedUpdate));
    out.push_str(&ansi(DisableMouse));
    if options.alternate_scroll {
        out.push_str(&ansi(AlternateScroll(false)));
    }
    out.push_str(&ansi(DisableFocusChange));
    out.push_str(&ansi(DisableBracketedPaste));
    out.push_str(&ansi(Autowrap(true)));
    if options.title_pushed {
        out.push_str(POP_TITLE);
    }
    if !options.main_screen {
        out.push_str(&ansi(LeaveAlternateScreen));
    }
    out.push_str(&ansi(cursor::Show));
    out
}

/// The mouse modes this client has written, and the hover switch with its deferral.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MouseModes {
    /// The mouse is captured (reports on) rather than left to the terminal.
    capture: bool,
    /// ?1003 may be used at all (no multiplexer, no kill switch).
    motion_allowed: bool,
    /// ?1003 is on now.
    any_motion: bool,
    /// A button is down: a hover switch waits for its release.
    button_down: bool,
    /// The hover state a switch asked for while a button was down.
    deferred: Option<bool>,
    /// A re-assertion asked for while a button was down: the release writes the whole set.
    reassert_deferred: bool,
    /// Regular mode: the terminal owns the mouse; no mouse mode is ever written.
    terminal_owned: bool,
}

impl MouseModes {
    /// Capture on, no hover tracking yet (`AltScreenTerminalModes.start`): an idle pointer sends nothing until
    /// something reacts to hover.
    pub fn new(motion_allowed: bool) -> Self {
        Self {
            capture: true,
            motion_allowed,
            any_motion: false,
            button_down: false,
            deferred: None,
            reassert_deferred: false,
            terminal_owned: false,
        }
    }

    /// Regular mode: capture off for good, and nothing to write on enter, re-assertion or a `/mouse` toggle.
    pub fn terminal_owned() -> Self {
        Self {
            capture: false,
            motion_allowed: false,
            terminal_owned: true,
            ..Self::new(false)
        }
    }

    pub fn capture(&self) -> bool {
        self.capture
    }

    /// Whether bare movement is tracked now.
    pub fn hover_tracking(&self) -> bool {
        self.any_motion
    }

    /// The modes as one sequence, for the first write and every re-assertion (focus in, resize, SIGCONT, recovery).
    pub fn sequence(&self) -> String {
        if self.terminal_owned {
            return String::new();
        }
        mouse_sequence(self.capture, self.any_motion)
    }

    /// The mouse part of a re-assertion: nothing while a button is down (the set follows on its release), else the
    /// tracking mode in use and SGR. xterm.js (VS Code's terminal) re-binds its listeners on every tracking-mode write,
    /// and a mode without drag (?1000h, any reset) drops the held press's drag listener until the next press: the rest
    /// of that drag reports nothing. ?1002h or ?1003h alone keeps it, and covers buttons in every terminal, so a
    /// re-assertion racing a press that has not been read yet still keeps the drag.
    pub fn reassert(&mut self) -> String {
        if self.terminal_owned {
            return String::new();
        }
        if self.button_down {
            self.reassert_deferred = true;
            return String::new();
        }
        if !self.capture {
            return self.sequence();
        }
        let tracking = if self.any_motion { "1003" } else { "1002" };
        format!("\x1b[?{tracking}h\x1b[?1006h")
    }

    /// Captures the mouse or gives it back; the bytes to write, or `None` when nothing changed.
    pub fn set_capture(&mut self, capture: bool) -> Option<String> {
        if self.terminal_owned || capture == self.capture {
            return None;
        }
        self.capture = capture;
        // Hover tracking restarts from off, as at start.
        self.any_motion = false;
        self.deferred = None;
        self.reassert_deferred = false;
        Some(self.sequence())
    }

    /// Tracks bare movement while `needed`. A change writes one mode switch: on adds ?1003, off writes ?1002h alone: the tracking
    /// modes are exclusive, so it replaces ?1003, while a reset (?1003l) would make xterm.js drop the drag listener of a
    /// press the client has not read yet (a pointer leaving a hover target and pressing at once).
    pub fn set_hover(&mut self, needed: bool) -> Option<String> {
        if self.button_down {
            self.deferred = Some(needed);
            return None;
        }
        self.apply_hover(needed)
    }

    fn apply_hover(&mut self, needed: bool) -> Option<String> {
        let next = needed && self.capture && self.motion_allowed;
        if next == self.any_motion {
            return None;
        }
        self.any_motion = next;
        Some(if next {
            "\x1b[?1003h".to_string()
        } else {
            "\x1b[?1002h".to_string()
        })
    }

    /// Records whether a button is held; a hover change or re-assertion requested meanwhile is applied on release.
    pub fn note_button(&mut self, down: bool) -> Option<String> {
        if down == self.button_down {
            return None;
        }
        self.button_down = down;
        if down {
            return None;
        }
        let switch = self
            .deferred
            .take()
            .and_then(|needed| self.apply_hover(needed));
        if std::mem::take(&mut self.reassert_deferred) {
            // The re-assertion writes only the mode in use; a hover-off switch must still clear ?1003 first.
            let mut bytes = switch.filter(|_| !self.any_motion).unwrap_or_default();
            bytes.push_str(&self.reassert());
            return Some(bytes);
        }
        switch
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn size(value: u16) -> std::num::NonZeroU16 {
        std::num::NonZeroU16::new(value).unwrap_or(std::num::NonZeroU16::MIN)
    }

    fn parser() -> vt100::Parser {
        vt100::Parser::new(size(24), size(80), 0)
    }

    fn all() -> LeaveOptions {
        LeaveOptions {
            keyboard_pushed: true,
            modify_other_keys: true,
            title_pushed: true,
            images: true,
            tmux: false,
            progress: true,
            alternate_scroll: true,
            main_screen: false,
        }
    }

    #[test]
    fn hover_off_survives_a_reassertion_deferred_by_a_press() {
        let mut modes = MouseModes::new(true);
        let mut parser = parser();
        parser.process(modes.sequence().as_bytes());
        parser.process(modes.set_hover(true).unwrap_or_default().as_bytes());
        assert_eq!(
            parser.screen().mouse_protocol_mode(),
            vt100::MouseProtocolMode::AnyMotion
        );
        modes.note_button(true);
        assert_eq!(modes.set_hover(false), None);
        assert_eq!(modes.reassert(), "");
        parser.process(modes.note_button(false).unwrap_or_default().as_bytes());
        assert_eq!(
            parser.screen().mouse_protocol_mode(),
            vt100::MouseProtocolMode::ButtonMotion
        );
    }

    #[test]
    fn mouse_modes_reach_a_vt_parser() {
        let mut parser = parser();
        parser.process(ansi(EnableMouse { motion: true }).as_bytes());
        assert_eq!(
            parser.screen().mouse_protocol_mode(),
            vt100::MouseProtocolMode::AnyMotion
        );
        assert_eq!(
            parser.screen().mouse_protocol_encoding(),
            vt100::MouseProtocolEncoding::Sgr
        );
        parser.process(ansi(DisableMouse).as_bytes());
        assert_eq!(
            parser.screen().mouse_protocol_mode(),
            vt100::MouseProtocolMode::None
        );

        let mut buttons = vt100::Parser::new(size(24), size(80), 0);
        buttons.process(ansi(EnableMouse { motion: false }).as_bytes());
        assert_eq!(
            buttons.screen().mouse_protocol_mode(),
            vt100::MouseProtocolMode::ButtonMotion
        );
        assert!(!ansi(EnableMouse { motion: true }).contains("1015"));
    }

    #[test]
    fn startup_tracks_no_hover_even_where_motion_is_allowed() {
        let modes = MouseModes::new(true);
        assert!(!modes.hover_tracking());
        let mut parser = parser();
        parser.process(modes.sequence().as_bytes());
        assert_eq!(
            parser.screen().mouse_protocol_mode(),
            vt100::MouseProtocolMode::ButtonMotion
        );
        let entered = enter_sequence(&EnterOptions {
            mouse: modes.capture(),
            any_motion: modes.hover_tracking(),
            keyboard: None,
            push_title: false,
            main_screen: false,
        });
        assert!(!entered.contains("1003h"));
    }

    #[test]
    fn hover_switch_keeps_the_drag_modes() {
        let mut modes = MouseModes::new(true);
        let mut parser = parser();
        parser.process(modes.sequence().as_bytes());
        assert_eq!(
            parser.screen().mouse_protocol_mode(),
            vt100::MouseProtocolMode::ButtonMotion
        );
        parser.process(modes.set_hover(true).unwrap_or_default().as_bytes());
        assert_eq!(
            parser.screen().mouse_protocol_mode(),
            vt100::MouseProtocolMode::AnyMotion
        );
        assert_eq!(modes.set_hover(true), None);
        parser.process(modes.set_hover(false).unwrap_or_default().as_bytes());
        assert_eq!(
            parser.screen().mouse_protocol_mode(),
            vt100::MouseProtocolMode::ButtonMotion
        );
        assert_eq!(
            parser.screen().mouse_protocol_encoding(),
            vt100::MouseProtocolEncoding::Sgr
        );
    }

    #[test]
    fn hover_switch_waits_for_the_button_release() {
        let mut modes = MouseModes::new(true);
        assert_eq!(modes.note_button(true), None);
        assert_eq!(modes.set_hover(true), None);
        assert!(!modes.hover_tracking());
        assert_eq!(modes.note_button(false).as_deref(), Some("\x1b[?1003h"));
        assert!(modes.hover_tracking());
        assert_eq!(modes.note_button(false), None);
        // A request withdrawn before the release writes nothing.
        assert_eq!(modes.note_button(true), None);
        assert_eq!(modes.set_hover(false), None);
        assert_eq!(modes.set_hover(true), None);
        assert_eq!(modes.note_button(false), None);
        assert!(modes.hover_tracking());
    }

    /// The mouse protocol modes a sequence sets or resets: any of them mid-press makes xterm.js (VS Code) drop the
    /// press's drag listener, so the rest of the drag reports nothing.
    fn protocol_switches(sequence: &str) -> Vec<&'static str> {
        [
            "\x1b[?1000h",
            "\x1b[?1000l",
            "\x1b[?1002h",
            "\x1b[?1002l",
            "\x1b[?1003h",
            "\x1b[?1003l",
        ]
        .into_iter()
        .filter(|mode| sequence.contains(mode))
        .collect()
    }

    #[test]
    fn reassertion_waits_for_the_button_release() {
        let mut modes = MouseModes::new(true);
        // No button: at once, without passing through a mode that has no drag.
        let mut parser = parser();
        parser.process(modes.reassert().as_bytes());
        assert_eq!(
            parser.screen().mouse_protocol_mode(),
            vt100::MouseProtocolMode::ButtonMotion
        );
        assert_eq!(
            parser.screen().mouse_protocol_encoding(),
            vt100::MouseProtocolEncoding::Sgr
        );
        assert_eq!(protocol_switches(&modes.reassert()), ["\x1b[?1002h"]);
        assert_eq!(modes.note_button(true), None);
        assert!(protocol_switches(&modes.reassert()).is_empty());
        assert_eq!(modes.set_hover(true), None);
        assert!(protocol_switches(&modes.reassert()).is_empty());
        // The release writes the whole set once, with the hover state asked for meanwhile.
        let released = modes.note_button(false).unwrap_or_default();
        assert_eq!(protocol_switches(&released), ["\x1b[?1003h"]);
        assert_eq!(modes.note_button(false), None);
        parser.process(released.as_bytes());
        assert_eq!(
            parser.screen().mouse_protocol_mode(),
            vt100::MouseProtocolMode::AnyMotion
        );
    }

    #[test]
    fn leaving_hover_tracking_resets_no_mode_so_a_press_in_flight_keeps_its_drag() {
        let mut modes = MouseModes::new(true);
        let mut parser = parser();
        parser.process(modes.sequence().as_bytes());
        let on = modes.set_hover(true).unwrap_or_default();
        parser.process(on.as_bytes());
        assert_eq!(
            parser.screen().mouse_protocol_mode(),
            vt100::MouseProtocolMode::AnyMotion
        );
        let off = modes.set_hover(false).unwrap_or_default();
        assert_eq!(protocol_switches(&off), ["\x1b[?1002h"]);
        parser.process(off.as_bytes());
        assert_eq!(
            parser.screen().mouse_protocol_mode(),
            vt100::MouseProtocolMode::ButtonMotion
        );
    }

    #[test]
    fn multiplexers_never_get_any_motion() {
        let mut modes = MouseModes::new(false);
        assert!(!modes.hover_tracking());
        assert_eq!(modes.set_hover(true), None);
        assert!(!modes.sequence().contains("1003h"));
    }

    #[test]
    fn capture_off_hands_the_wheel_to_alternate_scroll() {
        let mut modes = MouseModes::new(true);
        assert!(modes.set_hover(true).is_some());
        let off = modes.set_capture(false).unwrap_or_default();
        assert!(off.contains("\x1b[?1006l") && off.ends_with("\x1b[?1007h"));
        assert_eq!(modes.set_capture(false), None);
        assert_eq!(modes.set_hover(true), None);
        let mut parser = parser();
        parser.process(ansi(EnableMouse { motion: true }).as_bytes());
        parser.process(off.as_bytes());
        assert_eq!(
            parser.screen().mouse_protocol_mode(),
            vt100::MouseProtocolMode::None
        );
        let on = modes.set_capture(true).unwrap_or_default();
        assert!(!on.contains("1007"), "capture on leaves ?1007 alone");
        assert!(!on.contains("1003h"), "hover restarts from off");
        parser.process(on.as_bytes());
        assert_eq!(
            parser.screen().mouse_protocol_mode(),
            vt100::MouseProtocolMode::ButtonMotion
        );
    }

    #[test]
    fn flags_follow_reliability() {
        let reliable = Caps {
            kitty_event_types: true,
            ..Caps::default()
        };
        assert_eq!(
            keyboard_flags(&reliable).bits(),
            0b111,
            "Node pushes flags 7"
        );
        assert_eq!(keyboard_flags(&Caps::default()).bits(), 0b101);
    }

    #[test]
    fn regular_mode_stays_on_the_main_screen_and_leaves_the_cursor_where_it_was() {
        let mut parser = parser();
        parser.process(b"$ octocode\r\n");
        let modes = MouseModes::terminal_owned();
        assert_eq!(modes.sequence(), "");
        let entered = enter_sequence(&EnterOptions {
            mouse: modes.capture(),
            any_motion: modes.hover_tracking(),
            keyboard: None,
            push_title: true,
            main_screen: true,
        });
        parser.process(entered.as_bytes());
        assert!(!parser.screen().alternate_screen());
        assert_eq!(
            parser.screen().mouse_protocol_mode(),
            vt100::MouseProtocolMode::None
        );
        parser.process(b"transcript\r\n");
        let left = leave_sequence(&LeaveOptions {
            title_pushed: true,
            main_screen: true,
            ..LeaveOptions::default()
        });
        assert!(!left.contains("1049"), "no alternate screen to leave");
        parser.process(left.as_bytes());
        assert_eq!(parser.screen().cursor_position(), (2, 0));
        assert!(
            parser
                .screen()
                .contents()
                .starts_with("$ octocode\ntranscript")
        );
        let mut modes = MouseModes::terminal_owned();
        assert_eq!(modes.set_capture(true), None, "/mouse writes nothing");
        assert_eq!(modes.set_hover(true), None);
    }

    #[test]
    fn enter_then_leave_restores_the_parser_state() {
        let options = EnterOptions {
            mouse: true,
            any_motion: true,
            keyboard: Some(keyboard_flags(&Caps::default())),
            push_title: true,
            main_screen: false,
        };
        let mut parser = parser();
        parser.process(b"shell prompt");
        parser.process(enter_sequence(&options).as_bytes());
        assert!(parser.screen().alternate_screen());
        assert!(parser.screen().bracketed_paste());
        assert_eq!(
            parser.screen().mouse_protocol_mode(),
            vt100::MouseProtocolMode::AnyMotion
        );
        parser.process(b"\x1b[?25l");
        assert!(parser.screen().hide_cursor());
        // A frame cut off inside a title string, then the restore (the panic hook path).
        parser.process(b"\x1b]0;half a ti");
        parser.process(leave_sequence(&all()).as_bytes());
        let screen = parser.screen();
        assert!(!screen.alternate_screen());
        assert!(!screen.bracketed_paste());
        assert!(!screen.hide_cursor());
        assert_eq!(screen.mouse_protocol_mode(), vt100::MouseProtocolMode::None);
        assert!(screen.contents().starts_with("shell prompt"));
        assert!(!screen.contents().contains("half a ti"));
        // The shell's prompt continues where it was.
        assert_eq!(screen.cursor_position(), (0, 12));
    }

    #[test]
    fn leave_pops_only_what_was_pushed() {
        let plain = leave_sequence(&LeaveOptions::default());
        assert!(!plain.contains("\x1b[<1u") && !plain.contains("23;0t"));
        assert!(!plain.contains("Ga=d") && !plain.contains("9;4"));
        assert!(!plain.contains("1007"), "a terminal's own ?1007 survives");
        assert!(!plain.contains(MODIFY_OTHER_KEYS_OFF));
        let all = leave_sequence(&all());
        assert!(all.contains("\x1b[<1u"));
        assert!(all.contains(MODIFY_OTHER_KEYS_OFF));
        assert!(all.contains(POP_TITLE));
        assert!(all.contains("\x1b_Ga=d,d=A\x1b\\"));
        assert!(all.contains("\x1b]9;4;0\x07"));
        assert!(all.contains("\x1b[?1007l"));
        let tmux = leave_sequence(&LeaveOptions {
            images: true,
            progress: true,
            tmux: true,
            ..LeaveOptions::default()
        });
        assert!(tmux.contains("\x1bPtmux;\x1b\x1b_Ga=d,d=A\x1b\x1b\\\x1b\\"));
        assert!(tmux.contains("\x1bPtmux;\x1b\x1b]9;4;0\x07\x1b\\"));
    }
}
