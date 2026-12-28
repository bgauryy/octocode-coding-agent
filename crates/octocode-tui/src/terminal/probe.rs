//! What the client asks the terminal, and what the answers say: kitty keyboard flags (`CSI ? u`), synchronized output
//! (DECRQM `CSI ? 2026 $ p`), the default colours (OSC 10, OSC 11) and the 16 palette colours (OSC 4), each batch
//! ended by DA1 (`CSI c`), which every terminal answers after the queries sent before it.
//!
//! Sources: `packages/tui/src/terminal/keyboard-protocol.ts` (kitty when it answers the
//! flags query, modifyOtherKeys when DA1 comes first), `terminal/synchronized-output.ts` (2026 counts only when the
//! mode is known: set, reset or permanently set) and `tui/terminal-queries.ts` (OSC 4 palette, a 100 ms timeout, late
//! replies still collected). At startup `ask` reads the answers before the input reader starts; replies that come
//! after its timeout arrive through the decoder as `Input::Reply` and update the same `Answers`, never as keys.

use std::time::Duration;

use ratatui::crossterm::event::Event;

use super::input::{ColorTarget, Reply};
use crate::theme::oklab::Rgb;

/// How long the startup queries wait for DA1 (`TERMINAL_QUERY_TIMEOUT_MS`).
pub const TIMEOUT: Duration = Duration::from_millis(100);
/// The palette colours asked for, and the colours type the store owns.
pub use crate::theme::{PALETTE_SIZE, TerminalColors};

/// Kitty keyboard flags in effect (`CSI ? u`).
const KITTY_QUERY: &str = "\x1b[?u";
/// DECRQM for synchronized output.
const SYNC_QUERY: &str = "\x1b[?2026$p";
/// Kitty graphics 1x1 RGB query (`a=q` neither stores nor draws the pixel).
const KITTY_GRAPHICS_QUERY: &str = "\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\";
/// Cell size in pixels (`CSI 16 t` -> `CSI 6 ; height ; width t`).
const CELL_SIZE_QUERY: &str = "\x1b[16t";
/// Primary device attributes: the sentinel every terminal answers.
const DA1: &str = "\x1b[c";

/// OSC 10, OSC 11 and OSC 4 for every palette colour, then DA1.
pub fn color_query() -> String {
    let mut query = String::from("\x1b]10;?\x07\x1b]11;?\x07");
    for index in 0..PALETTE_SIZE {
        query.push_str(&format!("\x1b]4;{index};?\x07"));
    }
    query.push_str(DA1);
    query
}

/// The startup queries: the kitty flags (when kitty may be used), synchronized output, the colours, then DA1.
#[cfg(test)]
pub fn startup_query(kitty: bool) -> String {
    startup_query_with_images(kitty, false, false)
}

/// The startup queries with optional Kitty graphics and cell-size probes before the colour batch + DA1 sentinel, so
/// image capabilities resolve in the same single bounded round-trip without spawning a separate stdin reader thread.
pub fn startup_query_with_images(kitty: bool, kitty_graphics: bool, cell_size: bool) -> String {
    let mut query = String::new();
    if kitty {
        query.push_str(KITTY_QUERY);
    }
    query.push_str(SYNC_QUERY);
    if kitty_graphics {
        query.push_str(KITTY_GRAPHICS_QUERY);
    }
    if cell_size {
        query.push_str(CELL_SIZE_QUERY);
    }
    query.push_str(&color_query());
    query
}

/// What the terminal answered so far.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Answers {
    /// The kitty flags reply: the terminal speaks the kitty keyboard protocol.
    pub kitty_flags: Option<u16>,
    /// The DECRPM answer for 2026: `Some(true)` when the mode is known.
    pub synchronized_output: Option<bool>,
    /// Kitty graphics query (`Gi=31;OK`) succeeded.
    pub kitty_graphics: bool,
    /// DA1 reported sixel capability (`4`).
    pub sixel: bool,
    /// Cell pixel size `(width, height)` from `CSI 6 ; height ; width t`.
    pub cell_size: Option<(u16, u16)>,
    pub foreground: Option<Rgb>,
    pub background: Option<Rgb>,
    palette: [Option<Rgb>; PALETTE_SIZE],
    /// DA1 arrived: every earlier query has been answered or never will be.
    pub complete: bool,
}

impl Answers {
    /// Takes one reply; whether it belonged to these queries.
    pub fn take(&mut self, reply: &Reply) -> bool {
        match reply {
            Reply::KittyFlags(flags) => self.kitty_flags = Some(*flags),
            Reply::KittyGraphics => self.kitty_graphics = true,
            Reply::CellSize { width, height } => self.cell_size = Some((*width, *height)),
            Reply::Mode { mode: 2026, state } => {
                self.synchronized_output = Some(matches!(state, 1..=3));
            }
            Reply::Color { target, rgb } => match target {
                ColorTarget::Foreground => self.foreground = rgb.or(self.foreground),
                ColorTarget::Background => self.background = rgb.or(self.background),
                ColorTarget::Palette(index) => {
                    if let Some(slot) = self.palette.get_mut(usize::from(*index)) {
                        *slot = rgb.or(*slot);
                    }
                }
            },
            Reply::DeviceAttributes { sixel } => {
                self.sixel |= *sixel;
                self.complete = true;
            }
            Reply::Mode { .. } | Reply::Other => return false,
        }
        true
    }

    pub fn colors(&self) -> TerminalColors {
        let mut palette = [Rgb(0, 0, 0); PALETTE_SIZE];
        let complete = self
            .palette
            .iter()
            .zip(palette.iter_mut())
            .all(|(reported, slot)| reported.map(|rgb| *slot = rgb).is_some());
        TerminalColors {
            foreground: self.foreground,
            background: self.background,
            palette: complete.then_some(palette),
            scheme: None,
        }
    }
}

/// Writes `query` to `out` and reads the answers from `input` until DA1 or `timeout`. Keys typed meanwhile are
/// returned in order, with the decoder and whatever it still holds (a reply the timeout cut, a lone Escape): the input
/// loop goes on with it, so nothing typed is lost and no reply tail is typed.
#[cfg(unix)]
pub fn ask(
    out: &mut impl std::io::Write,
    input: std::os::fd::RawFd,
    query: &str,
    timeout: Duration,
) -> (Answers, Vec<Event>, super::input::Decoder) {
    use std::time::Instant;

    use super::input::{Decoder, Input};

    let mut answers = Answers::default();
    let mut typed = Vec::new();
    let mut decoder = Decoder::default();
    if out
        .write_all(query.as_bytes())
        .and_then(|()| out.flush())
        .is_err()
    {
        return (answers, typed, decoder);
    }
    let deadline = Instant::now() + timeout;
    let mut chunk = [0u8; 1024];
    while !answers.complete {
        let left = deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            break;
        }
        let mut poll = libc::pollfd {
            fd: input,
            events: libc::POLLIN,
            revents: 0,
        };
        let wait = i32::try_from(left.as_millis()).unwrap_or(i32::MAX).max(1);
        // SAFETY: one valid pollfd for the duration of the call.
        let ready = unsafe { libc::poll(&mut poll, 1, wait) };
        if ready < 0 {
            continue;
        }
        if ready == 0 {
            break;
        }
        // SAFETY: `chunk` is a valid writable buffer of its length.
        let count = unsafe { libc::read(input, chunk.as_mut_ptr().cast(), chunk.len()) };
        let Ok(count @ 1..) = usize::try_from(count) else {
            break;
        };
        for input in decoder.feed(&chunk[..count], Instant::now()) {
            match input {
                Input::Reply(reply) => {
                    answers.take(&reply);
                }
                Input::Event(event) => typed.push(event),
            }
        }
    }
    (answers, typed, decoder)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn answers_follow_the_replies() {
        let mut answers = Answers::default();
        assert!(answers.take(&Reply::KittyFlags(0)));
        assert!(answers.take(&Reply::Mode {
            mode: 2026,
            state: 2
        }));
        assert!(!answers.take(&Reply::Mode { mode: 1, state: 1 }));
        assert_eq!(answers.kitty_flags, Some(0));
        assert_eq!(answers.synchronized_output, Some(true));
        // 0 (not recognized) and 4 (permanently reset) mean no.
        answers.take(&Reply::Mode {
            mode: 2026,
            state: 0,
        });
        assert_eq!(answers.synchronized_output, Some(false));
        for index in 0..15u8 {
            answers.take(&Reply::Color {
                target: ColorTarget::Palette(index),
                rgb: Some(Rgb(index, 0, 0)),
            });
        }
        assert_eq!(answers.colors().palette, None, "15 of 16 is no palette");
        answers.take(&Reply::Color {
            target: ColorTarget::Palette(15),
            rgb: Some(Rgb(15, 0, 0)),
        });
        let palette = answers.colors().palette;
        assert_eq!(palette.map(|palette| palette[3]), Some(Rgb(3, 0, 0)));
        assert!(!answers.complete);
        answers.take(&Reply::DeviceAttributes { sixel: true });
        assert!(answers.complete);
        assert!(answers.sixel);
    }

    #[test]
    fn image_queries_resolve_in_one_da1_batch() {
        let query = startup_query_with_images(true, true, true);
        assert!(query.contains("\x1b_Gi=31,s=1,v=1,a=q,t=d,f=24;AAAA\x1b\\"));
        assert!(query.contains("\x1b[16t"));
        assert!(query.ends_with("\x1b[c"));

        let mut answers = Answers::default();
        assert!(answers.take(&Reply::KittyGraphics));
        assert!(answers.take(&Reply::CellSize {
            width: 9,
            height: 18
        }));
        assert!(answers.take(&Reply::DeviceAttributes { sixel: false }));
        assert!(answers.kitty_graphics);
        assert_eq!(answers.cell_size, Some((9, 18)));
        assert!(!answers.sixel);
        assert!(answers.complete);
    }

    #[test]
    fn the_queries_end_with_da1() {
        let query = startup_query(true);
        assert!(query.starts_with("\x1b[?u\x1b[?2026$p\x1b]10;?\x07\x1b]11;?\x07\x1b]4;0;?\x07"));
        assert!(query.ends_with("\x1b]4;15;?\x07\x1b[c"));
        assert!(!startup_query(false).contains("\x1b[?u"));
    }

    /// A pipe standing in for the terminal's input: `replies` are already waiting in it.
    #[cfg(unix)]
    fn input_with(replies: &[u8]) -> (std::os::fd::RawFd, std::os::fd::RawFd) {
        let mut fds = [0; 2];
        // SAFETY: `fds` has room for the two descriptors `pipe` writes.
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
        // SAFETY: `replies` is a valid buffer of its length and `fds[1]` is the pipe's open write end.
        let written = unsafe { libc::write(fds[1], replies.as_ptr().cast(), replies.len()) };
        assert_eq!(usize::try_from(written).ok(), Some(replies.len()));
        (fds[0], fds[1])
    }

    #[cfg(unix)]
    fn close(fds: (std::os::fd::RawFd, std::os::fd::RawFd)) {
        // SAFETY: both descriptors were opened by `input_with` and are closed once.
        unsafe {
            libc::close(fds.0);
            libc::close(fds.1);
        }
    }

    #[cfg(unix)]
    #[test]
    fn a_startup_ask_reads_answers_up_to_da1_and_keeps_typed_keys() {
        let fds = input_with(b"\x1b[?0u\x1b[?2026;1$y\x1b]11;rgb:ffff/ffff/ffff\x07a\x1b[?62;22c");
        let mut out = Vec::new();
        let (answers, typed, _) = ask(
            &mut out,
            fds.0,
            &startup_query(true),
            Duration::from_secs(2),
        );
        close(fds);
        assert_eq!(out, startup_query(true).as_bytes());
        assert_eq!(answers.kitty_flags, Some(0));
        assert_eq!(answers.synchronized_output, Some(true));
        assert_eq!(answers.background, Some(Rgb(255, 255, 255)));
        assert!(answers.complete);
        assert_eq!(typed.len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn an_unanswered_ask_ends_at_its_timeout() {
        let fds = input_with(b"");
        let started = std::time::Instant::now();
        let (answers, _, _) = ask(&mut Vec::new(), fds.0, DA1, Duration::from_millis(40));
        close(fds);
        assert!(!answers.complete);
        assert!(started.elapsed() < Duration::from_secs(2));
    }

    /// A slow link cuts the replies at the timeout: the input loop goes on with the ask's decoder, so the reply's tail
    /// is finished as a reply instead of being typed (its BEL would be Ctrl+G, the external editor).
    #[cfg(unix)]
    #[test]
    fn a_reply_cut_by_the_timeout_is_finished_by_the_decoder_that_goes_on() {
        use crate::terminal::input::Input;
        let fds = input_with(b"\x1b]11;rgb:ffff/ff");
        let (answers, typed, mut decoder) =
            ask(&mut Vec::new(), fds.0, DA1, Duration::from_millis(40));
        close(fds);
        assert!(!answers.complete);
        assert!(typed.is_empty());
        let rest = decoder.feed(b"ff/ffff\x07a", std::time::Instant::now());
        assert_eq!(
            rest,
            vec![
                Input::Reply(Reply::Color {
                    target: ColorTarget::Background,
                    rgb: Some(Rgb(255, 255, 255)),
                }),
                Input::Event(Event::Key(ratatui::crossterm::event::KeyEvent::new(
                    ratatui::crossterm::event::KeyCode::Char('a'),
                    ratatui::crossterm::event::KeyModifiers::NONE,
                ))),
            ]
        );
    }
}
