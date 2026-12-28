//! The terminal guard: raw mode, alternate screen, bracketed paste, focus reporting, mouse modes, kitty keyboard flags
//! or xterm modifyOtherKeys; paced, synchronized-update drawing through the output queue; restore on drop, on panic
//! (before the message prints; a panic on any thread then ends the process with code 101) and from the exit backstop. Regular
//! mode (`inline`) stays on the main screen and leaves the mouse to the terminal; its frames are drawn by
//! `inline::InlineScreen`, not by the ratatui terminal here.
//!
//! Terminal I/O is in `input`, `output`, `probe` and `exit`. Behaviour follows
//! `packages/tui/src/terminal.ts` and `tui-alt-screen/terminal-modes.ts`: the startup queries (`probe`) decide the
//! keyboard protocol (kitty flags when the terminal answers the flags query, modifyOtherKeys mode 2 when DA1 comes
//! first; event types only where reliable) and whether frames are wrapped in synchronized-update markers (only when
//! DECRQM says mode 2026 is known); modes are written again after FocusGained, a resize and a resume; bare pointer
//! motion (?1003) is tracked only while the loop asks for it (`app/hover.rs`); the drawn size is held until the resize debounce settles; input
//! is drained for up to 1000 ms at exit (ending after 50 ms of quiet, or at once when the terminal is gone) so late
//! replies never reach the shell. The leave sequence is written once per enter, so a panic restore followed by the
//! guard's drop never leaves the alternate screen twice (a second `?1049l` would move the cursor back over the panic
//! message).

pub mod caps;
pub mod decor;
pub mod encode;
pub mod exit;
pub mod external_editor;
pub mod inline;
pub mod input;
pub mod modes;
pub mod osc;
pub mod output;
pub mod probe;
pub mod suspend;
pub mod title;

use std::io;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use anyhow::Result;
use ratatui::backend::CrosstermBackend;
use ratatui::crossterm::cursor;
use ratatui::crossterm::event::{Event, KeyboardEnhancementFlags, MouseEventKind};
use ratatui::crossterm::queue;
use ratatui::crossterm::terminal::{
    BeginSynchronizedUpdate, Clear, ClearType, EndSynchronizedUpdate, disable_raw_mode,
    enable_raw_mode,
};
use ratatui::layout::{Rect, Size};
use ratatui::{Terminal, TerminalOptions, Viewport};

use caps::Caps;
use modes::{EnterOptions, LeaveOptions, MouseModes};
use output::QueueWriter;

/// Set the encoder once when the terminal starts. Crossterm otherwise reads NO_COLOR
/// independently and drops colours even when Octocode's FORCE_COLOR override won.
pub fn configure_colors() -> crate::theme::ColorMode {
    let mode = crate::theme::ColorMode::detect();
    ratatui::crossterm::style::force_color_output(mode != crate::theme::ColorMode::NoColor);
    mode
}

pub type TuiTerminal = Terminal<CrosstermBackend<QueueWriter>>;

/// How long input is drained at exit (`drainInput(1000)`: late replies must not reach the shell).
const EXIT_DRAIN_MAX: Duration = Duration::from_millis(1000);
/// The drain ends early after this long without input (`drainInput`'s `idleMs`).
const EXIT_DRAIN_QUIET: Duration = Duration::from_millis(50);
/// How long queued output may take to reach the terminal before the restore is written (`drain(1000)`).
const OUTPUT_DRAIN_MAX: Duration = Duration::from_millis(1000);
/// The modes are on and the leave sequence is still owed.
static ENTERED: AtomicBool = AtomicBool::new(false);
/// Whether kitty keyboard flags were pushed (restore pops them).
static KITTY_PUSHED: AtomicBool = AtomicBool::new(false);
/// Whether modifyOtherKeys was turned on (restore turns it off).
static MODIFY_OTHER_KEYS: AtomicBool = AtomicBool::new(false);
/// Whether kitty images may be on screen (restore deletes them).
static KITTY_IMAGES: AtomicBool = AtomicBool::new(false);
/// Whether the shell's title was saved on the terminal's stack (restore gives it back).
static TITLE_PUSHED: AtomicBool = AtomicBool::new(false);
/// Whether an OSC 9;4 indicator may be showing (restore clears it).
static PROGRESS_SHOWN: AtomicBool = AtomicBool::new(false);
/// Whether this client turned alternate scroll (?1007) on (restore turns it off; otherwise it is never touched).
static ALT_SCROLL_SET: AtomicBool = AtomicBool::new(false);
/// A tmux passthrough reaches the terminal: the image deletion at exit goes through it.
static TMUX_PASSTHROUGH: AtomicBool = AtomicBool::new(false);
/// Regular mode: the client stays on the main screen (no alternate screen to enter or leave, no mouse modes).
static MAIN_SCREEN: AtomicBool = AtomicBool::new(false);

/// Marks that kitty images were drawn, so restore deletes them.
pub fn note_kitty_images() {
    KITTY_IMAGES.store(true, Ordering::Relaxed);
}

/// Marks whether the tab progress indicator is showing, so restore clears it.
pub fn note_progress(shown: bool) {
    PROGRESS_SHOWN.store(shown, Ordering::Relaxed);
}

/// Whether the image deletion at exit goes through tmux's passthrough (the host's multiplexer facts).
pub fn note_tmux_passthrough(passthrough: bool) {
    TMUX_PASSTHROUGH.store(passthrough, Ordering::Relaxed);
}

/// The keyboard protocol in use.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum Keyboard {
    /// Legacy bytes (no answer yet, or kitty turned off and no DA1).
    #[default]
    Legacy,
    /// Kitty flags pushed.
    Kitty(KeyboardEnhancementFlags),
    /// xterm modifyOtherKeys mode 2 (`CSI > 4 ; 2 m`).
    ModifyOtherKeys,
}

/// What the startup queries found, for the caller: the answers, the keys typed while they were read, and the decoder
/// that read them, which the input loop goes on with (a reply cut by the timeout is finished there, never typed).
#[derive(Debug, Default)]
pub struct Startup {
    pub answers: probe::Answers,
    pub typed: Vec<Event>,
    pub decoder: input::Decoder,
}

/// RAII guard over the terminal.
pub struct TerminalGuard {
    pub terminal: TuiTerminal,
    pub caps: Caps,
    modes: MouseModes,
    keyboard: Keyboard,
    /// Frames are wrapped in synchronized-update markers (DECRQM said mode 2026 is known).
    synchronized: bool,
    /// The size at the last draw; a change writes the modes again.
    size: Size,
    /// The terminal was handed to another program (`release`) and not yet re-entered.
    released: bool,
    /// A bracketed paste is arriving: re-asserting the modes leaves bracketed paste alone (`BracketedPasteRearm`).
    pub pasting: bool,
    /// Regular mode: frames go through `inline::InlineScreen`, never through `terminal`.
    inline: bool,
    /// A previous frame was dropped or a full repaint was requested: the next accepted frame clears and repaints the
    /// entire virtual buffer inside CSI 2026 without flashing unsynchronized `\x1b[2J`.
    desynced: bool,
    /// The last small frame written and the count of other writes then (`IdleFrames`).
    idle: IdleFrames,
}

/// Frames no larger than this may be an unchanged screen: an empty cell diff plus the cursor and style resets.
const IDLE_FRAME_MAX: usize = 256;

/// Drops a frame that would write exactly what the last one wrote with nothing written in between: its cell diff is
/// empty and its cursor did not move, change visibility or shape, so the terminal already shows it. Two frames with a
/// non-empty diff cannot match, since a diff only holds cells that differ from the frame before.
#[derive(Debug, Default)]
struct IdleFrames {
    last: Option<(Vec<u8>, usize)>,
}

impl IdleFrames {
    /// Whether `bytes` repeat the last frame with no other bytes written since (`essential_writes`).
    fn repeats(&self, bytes: &[u8], essential_writes: usize) -> bool {
        self.last
            .as_ref()
            .is_some_and(|(last, writes)| last == bytes && *writes == essential_writes)
    }

    /// Notes the frame just queued: a small one that reached the queue may repeat.
    fn wrote(&mut self, bytes: Option<Vec<u8>>, written: bool, essential_writes: usize) {
        self.last = bytes
            .filter(|_| written)
            .map(|bytes| (bytes, essential_writes));
    }
}

/// The size to use (`columns`/`rows`): each measured dimension when positive, else `COLUMNS` or `LINES` when a
/// positive number, else 80 or 24.
pub fn resolve_size(
    measured: Option<(u16, u16)>,
    env: impl Fn(&str) -> Option<String>,
) -> (u16, u16) {
    let read = |name: &str| {
        env(name)
            .and_then(|value| value.trim().parse::<u16>().ok())
            .filter(|value| *value > 0)
    };
    let (width, height) = measured.unwrap_or((0, 0));
    let columns = if width > 0 {
        width
    } else {
        read("COLUMNS").unwrap_or(80)
    };
    let rows = if height > 0 {
        height
    } else {
        read("LINES").unwrap_or(24)
    };
    (columns, rows)
}

/// The terminal's size now (or the environment's, else 80x24).
pub fn measure() -> (u16, u16) {
    resolve_size(ratatui::crossterm::terminal::size().ok(), |name| {
        std::env::var(name).ok()
    })
}

/// The bytes that turn `keyboard` on.
fn keyboard_sequence(keyboard: Keyboard) -> String {
    match keyboard {
        Keyboard::Legacy => String::new(),
        Keyboard::Kitty(flags) => modes::ansi(
            ratatui::crossterm::event::PushKeyboardEnhancementFlags(flags),
        ),
        Keyboard::ModifyOtherKeys => modes::MODIFY_OTHER_KEYS_ON.to_string(),
    }
}

/// Records what turning `keyboard` on must undo.
fn note_keyboard(keyboard: Keyboard) {
    match keyboard {
        Keyboard::Legacy => {}
        Keyboard::Kitty(_) => KITTY_PUSHED.store(true, Ordering::Relaxed),
        Keyboard::ModifyOtherKeys => MODIFY_OTHER_KEYS.store(true, Ordering::Relaxed),
    }
}

/// Writes the mode sequence for entering and records what must be undone.
fn enter_modes(modes: &MouseModes, keyboard: Keyboard) -> io::Result<()> {
    let flags = match keyboard {
        Keyboard::Kitty(flags) => Some(flags),
        Keyboard::Legacy | Keyboard::ModifyOtherKeys => None,
    };
    let mut sequence = modes::enter_sequence(&EnterOptions {
        mouse: modes.capture(),
        any_motion: modes.hover_tracking(),
        keyboard: flags,
        push_title: true,
        main_screen: MAIN_SCREEN.load(Ordering::Relaxed),
    });
    if keyboard == Keyboard::ModifyOtherKeys {
        sequence.push_str(modes::MODIFY_OTHER_KEYS_ON);
    }
    // Recorded before the write: a write that fails half way is still undone.
    ENTERED.store(true, Ordering::Relaxed);
    TITLE_PUSHED.store(true, Ordering::Relaxed);
    note_keyboard(keyboard);
    if !modes.capture() && !MAIN_SCREEN.load(Ordering::Relaxed) {
        ALT_SCROLL_SET.store(true, Ordering::Relaxed);
    }
    output::write_essential(sequence.as_bytes())
}

/// Every leave sequence, taking back what was pushed, once per enter; `None` when nothing is owed. Raw mode stays on
/// (see `restore_terminal`).
fn leave_sequence() -> Option<String> {
    if !ENTERED.swap(false, Ordering::Relaxed) {
        return None;
    }
    Some(modes::leave_sequence(&LeaveOptions {
        keyboard_pushed: KITTY_PUSHED.swap(false, Ordering::Relaxed),
        modify_other_keys: MODIFY_OTHER_KEYS.swap(false, Ordering::Relaxed),
        title_pushed: TITLE_PUSHED.swap(false, Ordering::Relaxed),
        images: KITTY_IMAGES.swap(false, Ordering::Relaxed),
        tmux: TMUX_PASSTHROUGH.load(Ordering::Relaxed),
        progress: PROGRESS_SHOWN.swap(false, Ordering::Relaxed),
        alternate_scroll: ALT_SCROLL_SET.swap(false, Ordering::Relaxed),
        main_screen: MAIN_SCREEN.load(Ordering::Relaxed),
    }))
}

/// Writes the leave sequence after everything already queued (waiting up to `OUTPUT_DRAIN_MAX` for it); whether it
/// was owed.
fn leave_modes() -> bool {
    let Some(sequence) = leave_sequence() else {
        return false;
    };
    let _ = output::write_essential(sequence.as_bytes());
    if let Some(queue) = output::queue() {
        queue.drain(OUTPUT_DRAIN_MAX);
    }
    true
}

/// Writes raw bytes (modes, OSC sequences) to the terminal, in order with the frames.
pub fn write_raw(bytes: &str) -> Result<()> {
    output::write_essential(bytes.as_bytes())?;
    Ok(())
}

/// Writes the tab title and progress sequences `TerminalDecor::update` built: each is the latest of its kind, so a
/// terminal that stopped reading holds one title and one progress state, not every change since.
pub fn write_status(bytes: &str) -> Result<()> {
    let mut rest = bytes;
    while !rest.is_empty() {
        let (sequence, tail, decor) = if rest.starts_with("\x1bPtmux;\x1b\x1b]9;4;") {
            let end = rest.find("\x07\x1b\\").map_or(rest.len(), |at| at + 3);
            let (sequence, tail) = rest.split_at(end);
            (sequence, tail, output::Decor::Progress)
        } else {
            let end = rest.find('\x07').map_or(rest.len(), |at| at + 1).max(1);
            let (sequence, tail) = rest.split_at(end);
            let decor = if sequence.starts_with("\x1b]9;4;") {
                output::Decor::Progress
            } else if sequence.starts_with("\x1b]0;") {
                output::Decor::Title
            } else {
                return write_raw(rest);
            };
            (sequence, tail, decor)
        };
        output::write_decoration(decor, sequence.as_bytes())?;
        rest = tail;
    }
    Ok(())
}

/// Writes an OSC 52 copy; a newer copy replaces one the terminal has not read yet.
pub fn write_clipboard(bytes: &str) -> Result<()> {
    output::write_decoration(output::Decor::Clipboard, bytes.as_bytes())?;
    Ok(())
}

/// Leaves every mode this client turned on. Safe to call twice; also what the panic hook and `release` run.
pub fn restore_terminal() {
    leave_modes();
    let _ = disable_raw_mode();
}

/// The exit backstop's restore: the leave sequence straight to the descriptor, past a queue that may be stuck.
pub fn restore_terminal_direct() {
    if let Some(sequence) = leave_sequence() {
        #[cfg(unix)]
        {
            let mut rest = sequence.as_bytes();
            while !rest.is_empty() {
                // SAFETY: `rest` is valid for reads of its length for the duration of the call.
                let written = unsafe { libc::write(1, rest.as_ptr().cast(), rest.len()) };
                match usize::try_from(written) {
                    Ok(count @ 1..) => rest = &rest[count..],
                    _ => break,
                }
            }
        }
        #[cfg(not(unix))]
        {
            use std::io::Write as _;
            let _ = io::stdout().write_all(sequence.as_bytes());
        }
    }
    let _ = disable_raw_mode();
}

/// Reads and drops whatever the terminal still sends (replies to the queries, a late paste end, key releases) for up
/// to `EXIT_DRAIN_MAX`, ending early once input has been quiet, and at once when the terminal is gone. Raw mode is
/// still on and the input reader has stopped.
fn drain_input() {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        let fd = io::stdin().as_raw_fd();
        if !input::reader::is_terminal(fd) {
            return;
        }
        let deadline = Instant::now() + EXIT_DRAIN_MAX;
        let mut chunk = [0u8; 1024];
        while Instant::now() < deadline {
            let mut poll = libc::pollfd {
                fd,
                events: libc::POLLIN,
                revents: 0,
            };
            let quiet = i32::try_from(EXIT_DRAIN_QUIET.as_millis()).unwrap_or(50);
            // SAFETY: one valid pollfd for the duration of the call.
            if unsafe { libc::poll(&mut poll, 1, quiet) } <= 0 {
                break;
            }
            // SAFETY: `chunk` is a valid writable buffer of its length.
            let count = unsafe { libc::read(fd, chunk.as_mut_ptr().cast(), chunk.len()) };
            // End of input or an error: the terminal is gone, nothing more will come.
            if count <= 0 {
                break;
            }
        }
    }
}

/// The exit code of a panic, as the Rust runtime gives a panicking main thread.
const PANIC_EXIT_CODE: i32 = 101;

/// Threads whose panics their own code catches and reports (the thumbnail workers of `ui/rich/image.rs`): the UI goes
/// on, so the hook neither restores the terminal nor ends the process for them.
pub const CONTAINED_PANIC_THREADS: &[&str] = &["octocode-image"];

/// What the panic hook does for a panicking thread.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum PanicExit {
    /// The thread catches its own panics: nothing to do.
    Contained,
    /// The event loop's thread: the panic unwinds through `main`, which exits; the process gets `grace` to do so.
    Unwinding { grace: Duration },
    /// Any other thread (a tokio task, the input reader, the output queue, the file index): the loop would go on
    /// drawing on a restored terminal or wait for ever, so the process ends at once.
    Now,
}

thread_local! {
    /// Set while `contain` runs on this thread: the hook leaves such a panic to its catcher.
    static CONTAINING: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
    /// Where the contained panic happened, for the catcher's message (the payload has no location).
    static CONTAINED_AT: std::cell::RefCell<Option<String>> = const { std::cell::RefCell::new(None) };
}

/// Runs `work`; a panic inside it is caught and returned as its message and location, with the terminal left as it is
/// and the process going on. For one bounded unit of work whose failure the caller shows and survives (a frame): the
/// caller's state may be half changed, so it must bound how often it goes on (`Client::render_failed`).
pub fn contain<R>(work: impl FnOnce() -> R) -> Result<R, String> {
    let outer = CONTAINING.with(|flag| flag.replace(true));
    let caught = std::panic::catch_unwind(std::panic::AssertUnwindSafe(work));
    CONTAINING.with(|flag| flag.set(outer));
    caught.map_err(|payload| {
        let message = payload
            .downcast_ref::<&str>()
            .map(|text| (*text).to_string())
            .or_else(|| payload.downcast_ref::<String>().cloned())
            .unwrap_or_else(|| "a panic with no message".to_string());
        match CONTAINED_AT.with(|at| at.borrow_mut().take()) {
            Some(location) => format!("{message} ({location})"),
            None => message,
        }
    })
}

fn panic_exit(thread_name: Option<&str>, on_loop_thread: bool) -> PanicExit {
    if thread_name.is_some_and(|name| CONTAINED_PANIC_THREADS.contains(&name)) {
        PanicExit::Contained
    } else if on_loop_thread {
        PanicExit::Unwinding { grace: exit::GRACE }
    } else {
        PanicExit::Now
    }
}

/// Restores the terminal before a panic's message prints, then ends the process with code 101 through the exit
/// backstop, whichever thread panicked. Installed from the event loop's thread.
fn install_panic_hook() {
    let loop_thread = std::thread::current().id();
    let previous = std::panic::take_hook();
    std::panic::set_hook(Box::new(move |info| {
        if CONTAINING.with(std::cell::Cell::get) {
            let at = info
                .location()
                .map(|l| format!("{}:{}", l.file(), l.line()));
            CONTAINED_AT.with(|slot| *slot.borrow_mut() = at);
            return;
        }
        let thread = std::thread::current();
        let grace = match panic_exit(thread.name(), thread.id() == loop_thread) {
            PanicExit::Contained => return,
            PanicExit::Unwinding { grace } => grace,
            PanicExit::Now => Duration::ZERO,
        };
        restore_terminal();
        previous(info);
        exit::begin(PANIC_EXIT_CODE, grace);
    }));
}

/// A fixed-viewport terminal at `size`: the drawn size changes only through `TerminalGuard::resize`.
fn new_terminal(size: (u16, u16)) -> io::Result<TuiTerminal> {
    Terminal::with_options(
        CrosstermBackend::new(QueueWriter::default()),
        TerminalOptions {
            viewport: Viewport::Fixed(Rect::new(0, 0, size.0, size.1)),
        },
    )
}

impl TerminalGuard {
    /// Enters raw mode, asks the startup queries, then enters the alternate screen (unless `inline`, regular mode)
    /// and every input mode. On failure the terminal is restored before the error returns.
    pub fn enter(caps: Caps, mouse: bool, inline: bool, images: bool) -> Result<(Self, Startup)> {
        install_panic_hook();
        MAIN_SCREEN.store(inline, Ordering::Relaxed);
        enable_raw_mode()?;
        Self::enter_raw(caps, mouse, inline, images).inspect_err(|_| restore_terminal())
    }

    fn enter_raw(caps: Caps, mouse: bool, inline: bool, images: bool) -> Result<(Self, Startup)> {
        let startup = ask_startup(&caps, images && !inline && !caps.multiplexer);
        let keyboard = negotiated(&caps, &startup.answers);
        let mut modes = if inline {
            MouseModes::terminal_owned()
        } else {
            MouseModes::new(caps.any_motion)
        };
        if !mouse {
            modes.set_capture(false);
        }
        TMUX_PASSTHROUGH.store(false, Ordering::Relaxed);
        enter_modes(&modes, keyboard)?;
        let terminal = new_terminal(measure())?;
        let mut guard = Self {
            terminal,
            caps,
            modes,
            keyboard,
            synchronized: startup.answers.synchronized_output == Some(true),
            size: Size::default(),
            released: false,
            pasting: false,
            inline,
            desynced: false,
            idle: IdleFrames::default(),
        };
        guard.size = guard.frame_size();
        Ok((guard, startup))
    }

    /// The keyboard protocol in use.
    pub fn keyboard(&self) -> Keyboard {
        self.keyboard
    }

    /// A late answer to the startup queries: a kitty flags reply turns the kitty protocol on (and modifyOtherKeys
    /// off); DA1 with no kitty answer turns modifyOtherKeys on; a DECRPM for 2026 decides synchronized output. Returns
    /// whether the keyboard protocol changed.
    pub fn late_answers(&mut self, answers: &probe::Answers) -> bool {
        if let Some(synchronized) = answers.synchronized_output {
            self.synchronized = synchronized;
        }
        let next = match (self.keyboard, negotiated(&self.caps, answers)) {
            (Keyboard::Kitty(_), _) | (_, Keyboard::Legacy) => return false,
            (current, next) if current == next => return false,
            (_, next) => next,
        };
        let mut sequence = String::new();
        if self.keyboard == Keyboard::ModifyOtherKeys {
            sequence.push_str(modes::MODIFY_OTHER_KEYS_OFF);
            MODIFY_OTHER_KEYS.store(false, Ordering::Relaxed);
        }
        sequence.push_str(&keyboard_sequence(next));
        note_keyboard(next);
        self.keyboard = next;
        let _ = write_raw(&sequence);
        true
    }

    /// The size frames are drawn at (no terminal query).
    fn frame_size(&mut self) -> Size {
        let area = self.terminal.get_frame().area();
        Size::new(area.width, area.height)
    }

    /// The size frames are drawn at.
    pub fn drawn_size(&mut self) -> Size {
        self.frame_size()
    }

    /// Draws at `cols` x `rows` from the next frame on (the resize debounce settled); the whole screen repaints
    /// inside CSI 2026 on the next draw without flashing an unsynchronized `\x1b[2J`.
    pub fn resize(&mut self, cols: u16, rows: u16) -> Result<()> {
        if Size::new(cols, rows) != self.frame_size() {
            self.terminal.backend_mut().writer_mut().frame = true;
            let result = self.terminal.resize(Rect::new(0, 0, cols, rows));
            let _ = self.terminal.backend_mut().writer_mut().take_frame();
            result?;
            self.desynced = true;
        }
        Ok(())
    }

    /// Marks the screen as needing a full synchronized clear + repaint on the next accepted frame.
    pub fn mark_desynced(&mut self) {
        self.desynced = true;
    }

    /// Whether the next accepted frame will clear and repaint the full buffer inside CSI 2026.
    #[cfg(test)]
    pub fn is_desynced(&self) -> bool {
        self.desynced
    }

    /// Turns mouse capture on or off (off gives the terminal's native selection back and the wheel to alternate
    /// scroll).
    pub fn set_mouse_capture(&mut self, enabled: bool) -> Result<()> {
        if let Some(sequence) = self.modes.set_capture(enabled) {
            if !enabled {
                ALT_SCROLL_SET.store(true, Ordering::Relaxed);
            }
            write_raw(&sequence)?;
        }
        Ok(())
    }

    /// Tracks bare pointer movement (?1003) while something reacts to hover (`app::hover::hover_wanted`); a switch while a
    /// button is down waits for the release.
    pub fn set_hover_tracking(&mut self, needed: bool) -> Result<()> {
        if let Some(sequence) = self.modes.set_hover(needed) {
            write_raw(&sequence)?;
        }
        Ok(())
    }

    /// Records whether a mouse button is held.
    pub fn note_mouse_button(&mut self, down: bool) -> Result<()> {
        if let Some(sequence) = self.modes.note_button(down) {
            write_raw(&sequence)?;
        }
        Ok(())
    }

    /// Follows the mouse buttons in a batch of terminal events (a press defers a hover switch to its release).
    pub fn note_events(&mut self, events: &[Event]) -> Result<()> {
        for event in events {
            if let Event::Mouse(mouse) = event {
                match mouse.kind {
                    MouseEventKind::Down(_) | MouseEventKind::Drag(_) => {
                        self.note_mouse_button(true)?;
                    }
                    // Bare motion means the release never arrived.
                    MouseEventKind::Up(_) | MouseEventKind::Moved => {
                        self.note_mouse_button(false)?;
                    }
                    _ => {}
                }
            } else if matches!(event, Event::FocusLost) {
                // Focus loss ends every gesture (`app::input::release_pointer`).
                self.note_mouse_button(false)?;
            }
        }
        Ok(())
    }

    /// The bytes `reassert_modes` writes.
    fn reassert_sequence(&mut self) -> String {
        // tmux can drop bracketed paste across a detach: arm it again there, but not in the middle of a paste.
        let paste = if self.caps.tmux && !self.pasting {
            modes::ansi(ratatui::crossterm::event::EnableBracketedPaste)
        } else {
            String::new()
        };
        // Re-assert keyboard mode idempotently (never push onto the kitty stack again; `CSI = flags;1 u` sets the
        // current stack entry in place, and `MODIFY_OTHER_KEYS_ON` is idempotent).
        let keyboard = match self.keyboard {
            Keyboard::Kitty(flags) => format!("\x1b[={};1u", flags.bits()),
            Keyboard::ModifyOtherKeys => modes::MODIFY_OTHER_KEYS_ON.to_string(),
            Keyboard::Legacy => String::new(),
        };
        format!(
            "{paste}{keyboard}{}{}{}",
            modes::ansi(ratatui::crossterm::event::EnableFocusChange),
            modes::ansi(modes::Autowrap(false)),
            self.modes.reassert()
        )
    }

    /// Re-asserts the modes (after FocusGained, a resize or a resume: some terminals drop them). The mouse modes wait
    /// for a held button's release (`MouseModes::reassert`): the click that focuses VS Code's terminal reports its
    /// press before the focus-in that triggers this.
    pub fn reassert_modes(&mut self) -> Result<()> {
        let sequence = self.reassert_sequence();
        write_raw(&sequence)
    }

    /// Hands the terminal back (suspend, `$EDITOR`); `resume` re-enters.
    pub fn release(&mut self) {
        restore_terminal();
        self.released = true;
    }

    /// Whether frames are wrapped in synchronized-update markers.
    pub fn synchronized(&self) -> bool {
        self.synchronized
    }

    /// Re-enters after `release` and forces a full repaint at the terminal's size now (a resize while stopped was
    /// never reported). Inline, the caller repaints its live rows from the cursor instead.
    pub fn resume(&mut self) -> Result<()> {
        self.released = false;
        enable_raw_mode()?;
        enter_modes(&self.modes, self.keyboard)?;
        if self.inline {
            return Ok(());
        }
        let (cols, rows) = measure();
        self.terminal.backend_mut().writer_mut().frame = true;
        let result = self.terminal.resize(Rect::new(0, 0, cols, rows));
        let _ = self.terminal.backend_mut().writer_mut().take_frame();
        result?;
        self.desynced = true;
        self.size = self.frame_size();
        Ok(())
    }

    /// Draws a frame (`frame_bytes`) and queues it as one write. The returned flag is false when the queue dropped the
    /// frame at its cap (which marks `desynced = true` so the next accepted frame clears and repaints inside `?2026`).
    pub fn draw_synced<F, R>(&mut self, hide_cursor: bool, render: F) -> Result<(R, bool)>
    where
        F: FnOnce(&mut ratatui::Frame<'_>) -> R,
    {
        self.draw_synced_with(hide_cursor, render, output::write_frame)
    }

    fn draw_synced_with<F, W, R>(
        &mut self,
        hide_cursor: bool,
        render: F,
        write: W,
    ) -> Result<(R, bool)>
    where
        F: FnOnce(&mut ratatui::Frame<'_>) -> R,
        W: FnOnce(Vec<u8>) -> bool,
    {
        let resync = self.desynced;
        let (output, bytes) = frame_bytes(
            &mut self.terminal,
            self.synchronized,
            self.caps.tmux,
            resync,
            hide_cursor,
            render,
        )?;
        let written = if !resync && self.idle.repeats(&bytes, output::essential_writes()) {
            self.terminal.backend_mut().writer_mut().recycle(bytes);
            true
        } else {
            let small = (bytes.len() <= IDLE_FRAME_MAX).then(|| bytes.clone());
            let written = write(bytes);
            self.idle.wrote(small, written, output::essential_writes());
            written
        };
        self.desynced = !written;
        // A resize may follow a terminal reset: write the modes again.
        let size = self.frame_size();
        if size != self.size {
            self.size = size;
            let _ = self.reassert_modes();
        }
        Ok((output, written))
    }
}

/// Byte interval between `\x1b[?2026h` renewals inside a single synchronized frame on `tmux`.
const TMUX_SYNC_RENEW_BYTES: usize = 16 * 1024;
const BEGIN_SYNC_BYTES: &[u8] = b"\x1b[?2026h";
const END_SYNC_BYTES: &[u8] = b"\x1b[?2026l";

/// Inserts `\x1b[?2026h` renewals every `TMUX_SYNC_RENEW_BYTES` at safe ANSI/UTF-8 boundaries inside a
/// synchronized frame so `tmux` does not expire synchronized update mode mid-frame.
fn renew_tmux_sync(bytes: Vec<u8>) -> Vec<u8> {
    if bytes.len() <= TMUX_SYNC_RENEW_BYTES + BEGIN_SYNC_BYTES.len() + END_SYNC_BYTES.len()
        || !bytes.starts_with(BEGIN_SYNC_BYTES)
        || !bytes.ends_with(END_SYNC_BYTES)
    {
        return bytes;
    }
    #[derive(Clone, Copy, PartialEq, Eq)]
    enum State {
        Normal,
        Esc,
        Csi,
        Osc,
        OscEsc,
        Str,
        StrEsc,
    }
    let body = &bytes[BEGIN_SYNC_BYTES.len()..bytes.len() - END_SYNC_BYTES.len()];
    let extra = (body.len() / TMUX_SYNC_RENEW_BYTES) * BEGIN_SYNC_BYTES.len();
    let mut out = Vec::with_capacity(bytes.len() + extra);
    out.extend_from_slice(BEGIN_SYNC_BYTES);
    let mut state = State::Normal;
    let mut since_renew = 0usize;
    for &b in body {
        if state == State::Normal && (b & 0xC0) != 0x80 && since_renew >= TMUX_SYNC_RENEW_BYTES {
            out.extend_from_slice(BEGIN_SYNC_BYTES);
            since_renew = 0;
        }
        out.push(b);
        since_renew += 1;
        state = match state {
            State::Normal => {
                if b == 0x1b {
                    State::Esc
                } else {
                    State::Normal
                }
            }
            State::Esc => match b {
                b'[' => State::Csi,
                b']' => State::Osc,
                b'P' | b'_' | b'^' | b'X' => State::Str,
                0x20..=0x2f => State::Esc,
                _ => State::Normal,
            },
            State::Csi => {
                if (0x40..=0x7e).contains(&b) {
                    State::Normal
                } else {
                    State::Csi
                }
            }
            State::Osc => match b {
                0x07 => State::Normal,
                0x1b => State::OscEsc,
                _ => State::Osc,
            },
            State::OscEsc => {
                if b == b'\\' {
                    State::Normal
                } else {
                    State::Osc
                }
            }
            State::Str => {
                if b == 0x1b {
                    State::StrEsc
                } else {
                    State::Str
                }
            }
            State::StrEsc => {
                if b == b'\\' {
                    State::Normal
                } else {
                    State::Str
                }
            }
        };
    }
    out.extend_from_slice(END_SYNC_BYTES);
    out
}

/// Draws one frame and returns its bytes: inside CSI 2026 synchronized-update markers when `synchronized`, with
/// optional `\x1b[2J` + full `previous_buffer` reset when `resync`, and with `hide_cursor` the terminal cursor left
/// at the frame's cursor position (where an IME composes) but hidden.
fn frame_bytes<F, R>(
    terminal: &mut TuiTerminal,
    synchronized: bool,
    tmux: bool,
    resync: bool,
    hide_cursor: bool,
    render: F,
) -> Result<(R, Vec<u8>)>
where
    F: FnOnce(&mut ratatui::Frame<'_>) -> R,
{
    terminal.backend_mut().writer_mut().frame = true;
    if synchronized {
        queue!(terminal.backend_mut(), BeginSynchronizedUpdate)?;
    }
    if resync {
        // Queue `\x1b[2J` + home directly into the in-memory frame buffer (inside `?2026h..l`) and swap
        // `previous_buffer` to empty without calling `CrosstermBackend::clear()` (which queries real TTY size via ioctl).
        queue!(
            terminal.backend_mut(),
            Clear(ClearType::All),
            cursor::MoveTo(0, 0)
        )?;
        terminal.swap_buffers();
    }
    let mut output = None;
    let result = terminal
        .draw(|frame| output = Some(render(frame)))
        .map(|_| ());
    if hide_cursor {
        let _ = queue!(terminal.backend_mut(), cursor::Hide);
    }
    if synchronized {
        let _ = queue!(terminal.backend_mut(), EndSynchronizedUpdate);
    }
    let bytes = terminal.backend_mut().writer_mut().take_frame();
    result?;
    let bytes = if synchronized && tmux {
        renew_tmux_sync(bytes)
    } else {
        bytes
    };
    output
        .map(|output| (output, bytes))
        .ok_or_else(|| anyhow::anyhow!("draw produced no frame"))
}

/// Asks the startup queries on stdin and stdout; nothing when stdin is not a terminal.
fn ask_startup(caps: &Caps, probe_images: bool) -> Startup {
    #[cfg(unix)]
    {
        use std::os::fd::AsRawFd;
        let fd = io::stdin().as_raw_fd();
        if !input::reader::is_terminal(fd) {
            return Startup::default();
        }
        let skip_kitty_graphics = std::env::var_os("WEZTERM_EXECUTABLE")
            .is_some_and(|value| !value.is_empty())
            || std::env::var_os("KONSOLE_VERSION").is_some_and(|value| !value.is_empty());
        let query = probe::startup_query_with_images(
            caps.kitty_keyboard,
            probe_images && !skip_kitty_graphics,
            probe_images,
        );
        let mut out = io::stdout();
        let (answers, typed, decoder) = probe::ask(&mut out, fd, &query, probe::TIMEOUT);
        Startup {
            answers,
            typed,
            decoder,
        }
    }
    #[cfg(not(unix))]
    {
        let _ = (caps, probe_images);
        Startup::default()
    }
}

/// The keyboard protocol the answers call for: kitty flags when the terminal answered the flags query, modifyOtherKeys
/// when DA1 arrived without that answer, else legacy until a late answer decides.
fn negotiated(caps: &Caps, answers: &probe::Answers) -> Keyboard {
    if caps.kitty_keyboard && answers.kitty_flags.is_some() {
        Keyboard::Kitty(modes::keyboard_flags(caps))
    } else if answers.complete {
        Keyboard::ModifyOtherKeys
    } else {
        Keyboard::Legacy
    }
}

impl Drop for TerminalGuard {
    fn drop(&mut self) {
        if self.released {
            return;
        }
        // Nothing to drain when the panic hook already restored the terminal.
        if leave_modes() {
            drain_input();
        }
        let _ = disable_raw_mode();
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ratatui::layout::Position;

    #[test]
    fn a_panic_off_the_loop_thread_ends_the_process_at_once() {
        assert_eq!(
            panic_exit(Some("tokio-runtime-worker"), false),
            PanicExit::Now
        );
        assert_eq!(panic_exit(Some("file-index"), false), PanicExit::Now);
        assert_eq!(panic_exit(None, false), PanicExit::Now);
        // The loop's own thread unwinds through `main`; the backstop only bounds how long that may take.
        assert_eq!(
            panic_exit(Some("main"), true),
            PanicExit::Unwinding { grace: exit::GRACE }
        );
        // A thumbnail worker catches its panic and reports a failed build: the UI goes on.
        let worker = crate::ui::rich::image::WORKER_THREAD;
        assert_eq!(panic_exit(Some(worker), false), PanicExit::Contained);
        assert_eq!(CONTAINED_PANIC_THREADS, [worker]);
    }

    #[test]
    fn a_contained_panic_returns_its_message_and_leaves_the_caller_running() {
        assert_eq!(contain(|| 7), Ok(7));
        let failed = contain(|| -> u8 { panic!("frame failed") }).expect_err("a panic");
        assert!(failed.starts_with("frame failed"), "{failed}");
        // A contained panic inside another contained one reports to the inner catcher and the outer goes on.
        let outer = contain(|| contain(|| -> u8 { panic!("inner") }).is_err());
        assert_eq!(outer, Ok(true));
        // Once out, a panic is no longer contained: the flag is back off.
        assert!(!CONTAINING.with(std::cell::Cell::get));
    }

    #[test]
    fn a_frame_repeating_the_last_with_nothing_written_between_is_idle() {
        let mut idle = IdleFrames::default();
        let frame = b"\x1b[?2026h\x1b[0m\x1b[?25l\x1b[?2026l".to_vec();
        assert!(!idle.repeats(&frame, 3), "nothing written yet");
        idle.wrote(Some(frame.clone()), true, 3);
        assert!(idle.repeats(&frame, 3));
        assert!(
            !idle.repeats(&frame, 4),
            "bytes written in between may have moved the cursor"
        );
        assert!(!idle.repeats(b"\x1b[?2026h\x1b[?25h\x1b[?2026l", 3));
        // A frame the queue dropped never reached the terminal: the next one is written.
        idle.wrote(Some(frame.clone()), false, 3);
        assert!(!idle.repeats(&frame, 3));
        // A large frame is not kept.
        idle.wrote(None, true, 3);
        assert!(!idle.repeats(&frame, 3));
    }

    const PANIC_CHILD: &str = "OCTOCODE_TUI_TEST_PANIC_CHILD";

    /// The child of the test below: a thread other than the one that installed the hook panics while this one waits,
    /// as the event loop would. Does nothing unless that test started it.
    #[test]
    #[ignore = "run by a_panicking_thread_ends_the_process_with_code_101"]
    fn panic_child() {
        if std::env::var_os(PANIC_CHILD).is_none() {
            return;
        }
        install_panic_hook();
        let _ = std::thread::Builder::new()
            .name("reader".to_string())
            .spawn(|| panic!("reader thread failed"));
        std::thread::sleep(Duration::from_secs(30));
        std::process::exit(0);
    }

    #[cfg(unix)]
    #[test]
    fn a_panicking_thread_ends_the_process_with_code_101() {
        use std::process::{Command, Stdio};
        let started = Instant::now();
        let mut child = Command::new(std::env::current_exe().expect("test binary"))
            .args([
                "--exact",
                "terminal::tests::panic_child",
                "--ignored",
                "--nocapture",
                "--test-threads=1",
            ])
            .env(PANIC_CHILD, "1")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::piped())
            .spawn()
            .expect("spawn the test binary");
        let deadline = started + Duration::from_secs(20);
        let status = loop {
            match child.try_wait().expect("wait") {
                Some(status) => break status,
                None if Instant::now() >= deadline => {
                    let _ = child.kill();
                    let _ = child.wait();
                    panic!("the process outlived a panicking thread");
                }
                None => std::thread::sleep(Duration::from_millis(20)),
            }
        };
        let mut message = String::new();
        if let Some(mut stderr) = child.stderr.take() {
            let _ = io::Read::read_to_string(&mut stderr, &mut message);
        }
        assert_eq!(status.code(), Some(PANIC_EXIT_CODE), "{message}");
        assert!(message.contains("reader thread failed"), "{message}");
    }

    fn env(pairs: &'static [(&'static str, &'static str)]) -> impl Fn(&str) -> Option<String> {
        move |name: &str| {
            pairs
                .iter()
                .find(|(key, _)| *key == name)
                .map(|(_, value)| (*value).to_string())
        }
    }

    #[test]
    fn size_falls_back_per_dimension_to_the_environment_then_80x24() {
        assert_eq!(
            resolve_size(None, env(&[("COLUMNS", "132"), ("LINES", "50")])),
            (132, 50)
        );
        // `columns || COLUMNS || 80` and `rows || LINES || 24`, each on its own.
        assert_eq!(resolve_size(None, env(&[("COLUMNS", "132")])), (132, 24));
        assert_eq!(resolve_size(None, env(&[("LINES", " 40 ")])), (80, 40));
        assert_eq!(
            resolve_size(None, env(&[("COLUMNS", "0"), ("LINES", "x")])),
            (80, 24)
        );
        assert_eq!(resolve_size(None, env(&[])), (80, 24));
        // A measured dimension wins; a zero one falls back.
        assert_eq!(
            resolve_size(Some((100, 0)), env(&[("COLUMNS", "132"), ("LINES", "50")])),
            (100, 50)
        );
        assert_eq!(resolve_size(Some((0, 30)), env(&[])), (80, 30));
    }

    #[test]
    fn statics_record_what_restore_must_undo() {
        note_kitty_images();
        note_progress(true);
        assert!(KITTY_IMAGES.load(Ordering::Relaxed));
        assert!(PROGRESS_SHOWN.load(Ordering::Relaxed));
        note_progress(false);
        assert!(!PROGRESS_SHOWN.load(Ordering::Relaxed));
        KITTY_IMAGES.store(false, Ordering::Relaxed);
        // Nothing was entered: restore writes nothing and reports so (the panic-then-drop path).
        assert!(!leave_modes());
    }

    fn parse(bytes: &[u8]) -> vt100::Parser {
        let mut parser = vt100::Parser::new(
            std::num::NonZeroU16::new(5).unwrap_or(std::num::NonZeroU16::MIN),
            std::num::NonZeroU16::new(20).unwrap_or(std::num::NonZeroU16::MIN),
            0,
        );
        parser.process(bytes);
        parser
    }

    #[test]
    fn without_the_hardware_cursor_the_cursor_sits_at_the_caret_hidden() {
        let mut terminal = new_terminal((20, 5)).unwrap_or_else(|error| panic!("{error}"));
        let caret = |frame: &mut ratatui::Frame<'_>| frame.set_cursor_position(Position::new(7, 3));
        let (_, hidden) = frame_bytes(&mut terminal, false, false, false, true, caret)
            .unwrap_or_else(|error| panic!("{error}"));
        let screen = parse(&hidden);
        assert!(screen.screen().hide_cursor(), "hidden");
        assert_eq!(
            screen.screen().cursor_position(),
            (3, 7),
            "but placed for an IME"
        );
        let (_, shown) = frame_bytes(&mut terminal, false, false, false, false, caret)
            .unwrap_or_else(|error| panic!("{error}"));
        let screen = parse(&shown);
        assert!(!screen.screen().hide_cursor());
        assert_eq!(screen.screen().cursor_position(), (3, 7));
    }

    #[test]
    fn synchronized_update_markers_only_where_the_terminal_knows_them() {
        let mut terminal = new_terminal((20, 5)).unwrap_or_else(|error| panic!("{error}"));
        let (_, plain) = frame_bytes(&mut terminal, false, false, false, true, |_| {})
            .unwrap_or_else(|error| panic!("{error}"));
        assert!(!String::from_utf8_lossy(&plain).contains("2026"));
        let (_, synced) = frame_bytes(&mut terminal, true, false, false, true, |_| {})
            .unwrap_or_else(|error| panic!("{error}"));
        let synced = String::from_utf8_lossy(&synced);
        assert!(synced.starts_with("\x1b[?2026h") && synced.ends_with("\x1b[?2026l"));
    }

    #[test]
    fn the_drawn_size_holds_until_a_resize_settles() {
        let mut terminal = new_terminal((30, 6)).unwrap_or_else(|error| panic!("{error}"));
        let area = |terminal: &mut TuiTerminal| {
            let (area, _) = frame_bytes(terminal, false, false, false, true, |frame| frame.area())
                .unwrap_or_else(|error| panic!("{error}"));
            area
        };
        // Whatever the real terminal measures now, frames keep the fixed size.
        assert_eq!(area(&mut terminal), Rect::new(0, 0, 30, 6));
        assert_eq!(area(&mut terminal), Rect::new(0, 0, 30, 6));
        // The resize's clear is kept in the writer, not written to the test's terminal.
        terminal.backend_mut().writer_mut().frame = true;
        assert!(terminal.resize(Rect::new(0, 0, 50, 10)).is_ok());
        terminal.backend_mut().writer_mut().take_frame();
        assert_eq!(area(&mut terminal), Rect::new(0, 0, 50, 10));
    }

    #[test]
    fn the_answers_pick_kitty_then_modify_other_keys_then_legacy() {
        let caps = Caps::default();
        let mut answers = probe::Answers::default();
        assert_eq!(
            negotiated(&caps, &answers),
            Keyboard::Legacy,
            "no answer yet"
        );
        answers.take(&input::Reply::DeviceAttributes { sixel: false });
        assert_eq!(
            negotiated(&caps, &answers),
            Keyboard::ModifyOtherKeys,
            "DA1 first"
        );
        answers.take(&input::Reply::KittyFlags(0));
        assert_eq!(
            negotiated(&caps, &answers),
            Keyboard::Kitty(modes::keyboard_flags(&caps))
        );
        let off = Caps {
            kitty_keyboard: false,
            ..Caps::default()
        };
        assert_eq!(negotiated(&off, &answers), Keyboard::ModifyOtherKeys);
    }

    fn test_guard(size: (u16, u16), synchronized: bool, tmux: bool) -> TerminalGuard {
        let terminal = new_terminal(size).unwrap();
        let caps = Caps {
            tmux,
            ..Caps::default()
        };
        TerminalGuard {
            terminal,
            caps,
            modes: MouseModes::new(false),
            keyboard: Keyboard::Legacy,
            synchronized,
            size: Size::new(size.0, size.1),
            released: true,
            pasting: false,
            inline: false,
            desynced: false,
            idle: IdleFrames::default(),
        }
    }

    #[test]
    fn v1_dropped_frame_resyncs_inside_csi_2026_while_pending_nonzero() {
        use ratatui::widgets::Paragraph;
        use std::sync::{Arc, Mutex};

        let mut guard = test_guard((20, 5), true, false);
        let mut vt = vt100::Parser::new(
            std::num::NonZeroU16::new(5).unwrap(),
            std::num::NonZeroU16::new(20).unwrap(),
            0,
        );

        // Frame 1: accepted and parsed into vt100.
        let mut sent = Vec::new();
        let (_, written) = guard
            .draw_synced_with(
                true,
                |frame| {
                    frame.render_widget(
                        Paragraph::new("row0-aaa\nrow1-bbb\nrow2-ccc"),
                        frame.area(),
                    );
                },
                |bytes| {
                    sent.extend_from_slice(&bytes);
                    true
                },
            )
            .unwrap();
        assert!(written);
        assert!(!guard.is_desynced());
        vt.process(&sent);

        // Simulate Output holding 200 KiB pending with cap = 262_144: Frame 2 (dropped) sets desynced = true.
        let (recover_tx, _recover_rx) = tokio::sync::mpsc::channel(1);
        #[derive(Clone, Default)]
        struct Stalled(Arc<Mutex<(bool, Vec<u8>)>>);
        impl io::Write for Stalled {
            fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
                while !self.0.lock().unwrap().0 {
                    std::thread::sleep(Duration::from_millis(1));
                }
                self.0.lock().unwrap().1.extend_from_slice(buf);
                Ok(buf.len())
            }
            fn flush(&mut self) -> io::Result<()> {
                Ok(())
            }
        }
        let sink = Stalled::default();
        let out = output::Output::start(sink.clone(), recover_tx).unwrap();
        out.set_cap(Some(262_144));
        // 200 KiB pending while stalled.
        assert!(out.write(vec![b' '; 200 * 1024], output::Kind::Frame));
        let (_, written2) = guard
            .draw_synced_with(
                true,
                |frame| {
                    frame.render_widget(
                        Paragraph::new("DROPPED-FRAME-LINE-0\nDROPPED-LINE-1"),
                        frame.area(),
                    );
                },
                |bytes| {
                    // Simulate a 120 KiB frame exceeding the 262_144 cap with 200 KiB pending.
                    let mut padded = bytes;
                    padded.resize(120 * 1024, b' ');
                    out.write(padded, output::Kind::Frame)
                },
            )
            .unwrap();
        assert!(!written2, "frame past cap must be dropped");
        assert!(
            guard.is_desynced(),
            "dropped frame must set desynced = true"
        );

        // Now simulate pending draining only to 80 KiB (!= 0) on a fresh Output with cap = 262_144.
        let (recover_tx2, _recover_rx2) = tokio::sync::mpsc::channel(1);
        let sink2 = Stalled::default();
        let out2 = output::Output::start(sink2.clone(), recover_tx2).unwrap();
        out2.set_cap(Some(262_144));
        assert!(out2.write(vec![b' '; 80 * 1024], output::Kind::Frame));
        assert_eq!(out2.pending(), 80 * 1024);

        let mut resync_bytes = Vec::new();
        let (_, written3) = guard
            .draw_synced_with(
                true,
                |frame| {
                    // Tiny delta relative to dropped frame 2, but vastly different from frame 1 on terminal.
                    frame.render_widget(
                        Paragraph::new("DROPPED-FRAME-LINE-0\nDELTA-LINE-1"),
                        frame.area(),
                    );
                },
                |bytes| {
                    resync_bytes = bytes.clone();
                    out2.write(bytes, output::Kind::Frame)
                },
            )
            .unwrap();
        assert!(
            written3,
            "resync frame fits under cap while pending = 80 KiB != 0"
        );
        assert!(!guard.is_desynced());

        let text = String::from_utf8_lossy(&resync_bytes);
        assert!(text.starts_with("\x1b[?2026h"), "must open CSI 2026");
        assert!(text.ends_with("\x1b[?2026l"), "must close CSI 2026");
        let clear_pos = text.find("\x1b[2J").expect("resync must emit \\x1b[2J");
        let sync_open = text.find("\x1b[?2026h").unwrap();
        let sync_close = text.rfind("\x1b[?2026l").unwrap();
        assert!(
            clear_pos > sync_open && clear_pos < sync_close,
            "\\x1b[2J must be strictly inside CSI 2026"
        );

        vt.process(&resync_bytes);
        let screen = vt.screen().contents();
        assert!(screen.contains("DROPPED-FRAME-LINE-0"), "{screen:?}");
        assert!(screen.contains("DELTA-LINE-1"), "{screen:?}");
        assert!(
            !screen.contains("row0-aaa"),
            "stale frame 1 cells must be cleared: {screen:?}"
        );

        sink.0.lock().unwrap().0 = true;
        sink2.0.lock().unwrap().0 = true;
        assert!(out.drain(Duration::from_secs(5)));
        assert!(out2.drain(Duration::from_secs(5)));
    }

    #[test]
    fn tmux_sync_renews_2026h_every_16kib_without_splitting_escapes() {
        let mut raw = Vec::new();
        raw.extend_from_slice(BEGIN_SYNC_BYTES);
        for _ in 0..400 {
            // Mix ANSI SGR + multi-byte UTF-8 box drawing characters (~100 bytes per iteration = ~40 KiB).
            raw.extend_from_slice(
                "\x1b[38;5;141m╭──────────────╮\x1b[0m│hello world│╰──────────────╯".as_bytes(),
            );
        }
        raw.extend_from_slice(END_SYNC_BYTES);
        let renewed = renew_tmux_sync(raw);
        let text = std::str::from_utf8(&renewed).expect("renewed bytes must remain valid UTF-8");
        assert!(text.starts_with("\x1b[?2026h"));
        assert!(text.ends_with("\x1b[?2026l"));
        let opens = text.matches("\x1b[?2026h").count();
        assert!(
            opens >= 3,
            "expected >= 3 ?2026h markers across ~40 KiB, got {opens}"
        );
        assert_eq!(text.matches("\x1b[?2026l").count(), 1);
    }

    #[test]
    fn resize_never_flashes_unsynchronized_clear() {
        let mut guard = test_guard((20, 5), true, false);
        guard.resize(30, 8).unwrap();
        assert!(
            guard.is_desynced(),
            "resize should defer clear to synchronized frame"
        );
        let mut captured = Vec::new();
        let (_, written) = guard
            .draw_synced_with(
                true,
                |_| {},
                |bytes| {
                    captured = bytes;
                    true
                },
            )
            .unwrap();
        assert!(written);
        assert!(!guard.is_desynced());
        let text = String::from_utf8_lossy(&captured);
        assert!(text.starts_with("\x1b[?2026h") && text.ends_with("\x1b[?2026l"));
        assert!(text.contains("\x1b[2J"));
    }
}
