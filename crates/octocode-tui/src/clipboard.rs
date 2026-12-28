//! Clipboard: the OS clipboard through `arboard`, then tmux's paste buffer, then OSC 52 (queued whole on the output
//! queue, so it never splits a frame). Copies run on the `clipboard` thread (`Copier`): a slow clipboard or a stuck
//! `tmux` never stalls the event loop, and that one thread keeps the `arboard` handle that serves X11 and Wayland.
//!
//! Source of truth: `utils/clipboard.ts`. The native clipboard
//! comes first and must report success. Inside tmux, `tmux load-buffer -w -` comes next: tmux keeps the text and sends
//! it to the attached terminal's clipboard itself, whatever `set-clipboard` says. OSC 52 is last, only up to
//! `MAX_OSC52_ENCODED` base64 characters: inside tmux wrapped in its DCS passthrough only when the pane allows it
//! (the host's multiplexer facts), as is otherwise; inside GNU screen in screen's own DCS pieces. Nothing is copied
//! past `NATIVE_CLIPBOARD_BYTES`. Image paste for `asset.upload` is the editor's (`ui/editor.rs`).

mod paste_image;

pub use paste_image::{ImageRead, read as read_image};

use std::time::Duration;

use crate::protocol::{MultiplexerFacts, MultiplexerKind};

/// A copy waiting for the clipboard thread.
struct Job {
    text: String,
    route: Route,
}

/// The clipboard thread's handle: `copy` returns at once, the thread copies in order and reports each result to
/// `done`. Dropping the handle ends the thread after the copy in hand.
pub struct Copier {
    tx: std::sync::mpsc::Sender<Job>,
}

impl Copier {
    /// Starts the thread with `copy` doing each copy.
    pub fn spawn(
        mut copy: impl FnMut(&str, Route) -> Result<(), String> + Send + 'static,
        done: impl Fn(Result<(), String>) + Send + 'static,
    ) -> std::io::Result<Self> {
        let (tx, rx) = std::sync::mpsc::channel::<Job>();
        std::thread::Builder::new()
            .name("clipboard".to_string())
            .spawn(move || {
                while let Ok(job) = rx.recv() {
                    done(copy(&job.text, job.route));
                }
            })?;
        Ok(Self { tx })
    }

    /// Queues `text` for the clipboard; a thread that is gone reports the copy as failed through `Err`.
    pub fn copy(&self, text: String, route: Route) -> Result<(), String> {
        self.tx
            .send(Job { text, route })
            .map_err(|_| "Copy failed: clipboard thread stopped".to_string())
    }
}

/// The longest OSC 52 payload: 100,000 base64 characters, the terminals' common transfer limit.
pub const MAX_OSC52_ENCODED: usize = 100_000;
/// How long `tmux load-buffer` may take.
const TMUX_TIMEOUT: Duration = Duration::from_secs(2);

/// The largest text copied at all.
pub const NATIVE_CLIPBOARD_BYTES: usize = 8 * 1024 * 1024;

thread_local! {
    /// The clipboard handle, kept for the life of the thread. On X11 and Wayland the copied text is served by the
    /// process that copied it, and arboard stops serving it when its last `Clipboard` is dropped: a handle made and
    /// dropped per copy would report success and leave nothing to paste (Node shells out to `xclip`/`wl-copy`, which
    /// keep the selection after they return).
    static CLIPBOARD: std::cell::RefCell<Option<arboard::Clipboard>> = const { std::cell::RefCell::new(None) };
}

/// Copies `text` to the OS clipboard.
pub fn copy_native(text: &str) -> Result<(), String> {
    CLIPBOARD.with(|slot| {
        let mut slot = slot
            .try_borrow_mut()
            .map_err(|_| "clipboard busy".to_string())?;
        if slot.is_none() {
            *slot = Some(arboard::Clipboard::new().map_err(|error| error.to_string())?);
        }
        let Some(clipboard) = slot.as_mut() else {
            return Err("clipboard unavailable".to_string());
        };
        let result = clipboard
            .set_text(text.to_string())
            .map_err(|error| error.to_string());
        if result.is_err() {
            // A handle that failed (display gone, server restarted) is made again on the next copy.
            *slot = None;
        }
        result
    })
}

/// The OS clipboard by every means the machine has: `arboard`, then platform helpers (`pbcopy` on macOS,
/// `wl-copy`/`xclip`/`xsel` on Linux) which keep working where the pasteboard handle cannot be made. A copy only
/// counts as native when one of them took it: OSC 52 alone cannot tell, and VS Code's terminal drops it unless enabled.
fn copy_os(text: &str) -> Result<(), String> {
    native_then(text, copy_native, os_clipboard_helper)
}

/// `native`, then `helper` when it failed; the first error is the one reported when both fail.
fn native_then(
    text: &str,
    native: impl FnOnce(&str) -> Result<(), String>,
    helper: impl FnOnce(&str) -> bool,
) -> Result<(), String> {
    native(text).or_else(|error| if helper(text) { Ok(()) } else { Err(error) })
}

/// Platform native CLI clipboard fallback (`pbcopy` on macOS; `wl-copy`, `xclip`, `xsel` on Linux).
fn os_clipboard_helper(text: &str) -> bool {
    if cfg!(target_os = "macos") {
        return run_with_input(std::process::Command::new("pbcopy"), text, TMUX_TIMEOUT);
    }
    if cfg!(target_os = "linux") {
        if std::env::var_os("WAYLAND_DISPLAY").is_some()
            && run_with_input(std::process::Command::new("wl-copy"), text, TMUX_TIMEOUT)
        {
            return true;
        }
        let mut xclip = std::process::Command::new("xclip");
        xclip.args(["-selection", "clipboard"]);
        if run_with_input(xclip, text, TMUX_TIMEOUT) {
            return true;
        }
        let mut xsel = std::process::Command::new("xsel");
        xsel.args(["--clipboard", "--input"]);
        return run_with_input(xsel, text, TMUX_TIMEOUT);
    }
    false
}

/// The OSC 52 sequence that copies `text`.
pub fn osc52(text: &str) -> String {
    format!("\x1b]52;c;{}\x07", base64_encode(text.as_bytes()))
}

/// The OSC 52 sequence for tmux's DCS passthrough, with every ESC inside it doubled.
pub fn osc52_passthrough(text: &str) -> String {
    format!(
        "\x1bPtmux;{}\x1b\\",
        osc52(text).replace('\x1b', "\x1b\x1b")
    )
}

/// The OSC 52 sequence for GNU screen: screen passes a DCS string through in pieces it can hold, so the base64 is cut
/// every 76 characters (`screenOsc52`).
pub fn osc52_screen(text: &str) -> String {
    let encoded = base64_encode(text.as_bytes());
    let pieces: Vec<&str> = encoded
        .as_bytes()
        .chunks(76)
        .filter_map(|piece| std::str::from_utf8(piece).ok())
        .collect();
    format!("\x1bP\x1b]52;c;{}\x07\x1b\\", pieces.join("\x1b\\\x1bP"))
}

/// How OSC 52 reaches the terminal.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Route {
    /// No multiplexer.
    Direct,
    /// Inside tmux; `passthrough` when the pane lets DCS passthrough through (`allow-passthrough`).
    Tmux { passthrough: bool },
    /// Inside GNU screen.
    Screen,
}

/// The route the host's multiplexer facts call for; no facts mean no multiplexer.
pub fn route(facts: Option<&MultiplexerFacts>) -> Route {
    match facts {
        Some(facts) => match facts.kind {
            MultiplexerKind::Tmux => Route::Tmux {
                passthrough: facts.passthrough,
            },
            MultiplexerKind::Screen if facts.passthrough => Route::Screen,
            MultiplexerKind::Screen | MultiplexerKind::Zellij | MultiplexerKind::Other(_) => {
                Route::Direct
            }
        },
        None => Route::Direct,
    }
}

/// The OSC 52 bytes for `route`.
pub fn osc52_for(text: &str, route: Route) -> String {
    match route {
        Route::Tmux { passthrough: true } => osc52_passthrough(text),
        Route::Tmux { passthrough: false } | Route::Direct => osc52(text),
        Route::Screen => osc52_screen(text),
    }
}

/// The size check every copy goes through; the error is the text shown to the user.
pub fn check_size(text: &str) -> Result<(), String> {
    if text.len() > NATIVE_CLIPBOARD_BYTES {
        return Err("Copy failed: selection too large to copy".to_string());
    }
    Ok(())
}

/// Copies `text`: the native clipboard first; inside tmux, `tmux_load` (tmux's paste buffer); else OSC 52 through
/// `write_raw`, only when its base64 fits `MAX_OSC52_ENCODED` (its success is only "written", so a failing native
/// clipboard is reported when OSC 52 cannot carry it).
pub fn copy(
    text: &str,
    route: Route,
    write_raw: impl FnOnce(&str) -> Result<(), String>,
    tmux_load: impl FnOnce(&str) -> bool,
) -> Result<(), String> {
    copy_with(text, route, copy_os, write_raw, tmux_load)
}

/// `copy` with the native clipboard injected.
fn copy_with(
    text: &str,
    route: Route,
    native: impl FnOnce(&str) -> Result<(), String>,
    write_raw: impl FnOnce(&str) -> Result<(), String>,
    tmux_load: impl FnOnce(&str) -> bool,
) -> Result<(), String> {
    check_size(text)?;
    let Err(native_error) = native(text) else {
        return Ok(());
    };
    if matches!(route, Route::Tmux { .. }) && tmux_load(text) {
        return Ok(());
    }
    if text.len().div_ceil(3) * 4 > MAX_OSC52_ENCODED {
        return Err(format!(
            "Copy failed: selection exceeds terminal clipboard limit ({native_error})"
        ));
    }
    write_raw(&osc52_for(text, route))
}

/// `tmux load-buffer -w -` with `text` on its stdin (`copyViaTmux`): true when tmux took it within `TMUX_TIMEOUT`.
pub fn tmux_load_buffer(text: &str) -> bool {
    let mut command = std::process::Command::new("tmux");
    command.args(["load-buffer", "-w", "-"]);
    run_with_input(command, text, TMUX_TIMEOUT)
}

/// Runs `command` with `text` on its stdin: true when it read the text and succeeded within `timeout`; otherwise it
/// is killed. The text is written from a thread of its own, so a program that stops reading cannot block the caller
/// past the deadline (killing it ends the write).
fn run_with_input(mut command: std::process::Command, text: &str, timeout: Duration) -> bool {
    use std::io::Write as _;
    use std::process::Stdio;
    let Ok(mut child) = command
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return false;
    };
    let writer = child.stdin.take().and_then(|mut stdin| {
        let bytes = text.as_bytes().to_vec();
        std::thread::Builder::new()
            .name("clipboard-input".to_string())
            .spawn(move || stdin.write_all(&bytes).is_ok())
            .ok()
    });
    let deadline = std::time::Instant::now() + timeout;
    let succeeded = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status.success(),
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(5));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                break false;
            }
        }
    };
    // The child has ended, so the write has finished or failed: joining cannot block.
    let written = writer.is_some_and(|writer| writer.join().unwrap_or(false));
    succeeded && written
}

/// Standard base64 (also used for `asset.upload`).
pub fn base64_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = u32::from(chunk.get(1).copied().unwrap_or(0));
        let b2 = u32::from(chunk.get(2).copied().unwrap_or(0));
        let triple = (b0 << 16) | (b1 << 8) | b2;
        out.push(char::from(TABLE[((triple >> 18) & 0x3F) as usize]));
        out.push(char::from(TABLE[((triple >> 12) & 0x3F) as usize]));
        out.push(if chunk.len() > 1 {
            char::from(TABLE[((triple >> 6) & 0x3F) as usize])
        } else {
            '='
        });
        out.push(if chunk.len() > 2 {
            char::from(TABLE[(triple & 0x3F) as usize])
        } else {
            '='
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_slow_copy_runs_off_the_caller_and_reports_in_order() {
        let (tx, rx) = std::sync::mpsc::channel();
        let copier = Copier::spawn(
            |text, route| {
                // A clipboard as slow as a stuck `tmux load-buffer` near its timeout.
                std::thread::sleep(Duration::from_millis(300));
                if route == Route::Screen {
                    Err(format!("no {text}"))
                } else {
                    Ok(())
                }
            },
            move |result| {
                let _ = tx.send(result);
            },
        )
        .unwrap_or_else(|error| panic!("{error}"));
        let started = std::time::Instant::now();
        assert!(copier.copy("one".to_string(), Route::Direct).is_ok());
        assert!(copier.copy("two".to_string(), Route::Screen).is_ok());
        assert!(
            started.elapsed() < Duration::from_millis(100),
            "queuing copies does not wait for the clipboard: {:?}",
            started.elapsed()
        );
        let wait = Duration::from_secs(5);
        assert_eq!(rx.recv_timeout(wait), Ok(Ok(())));
        assert_eq!(rx.recv_timeout(wait), Ok(Err("no two".to_string())));
    }

    #[test]
    fn a_failed_pasteboard_handle_falls_back_to_the_system_helper_before_osc52() {
        let failed = |_: &str| Err("no pasteboard".to_string());
        assert_eq!(native_then("x", failed, |_| true), Ok(()));
        assert_eq!(
            native_then("x", failed, |_| false),
            Err("no pasteboard".to_string())
        );
        // The helper is not asked when the native clipboard took the text.
        assert_eq!(
            native_then("x", |_| Ok(()), |_| panic!("helper asked")),
            Ok(())
        );
    }

    #[test]
    fn a_copy_nothing_can_carry_reports_its_failure() {
        let big = "x".repeat(MAX_OSC52_ENCODED);
        let result = copy_with(
            &big,
            Route::Direct,
            |_| Err("no pasteboard".to_string()),
            |_| Ok(()),
            |_| false,
        );
        assert!(
            matches!(&result, Err(error) if error.starts_with("Copy failed") && error.contains("no pasteboard")),
            "{result:?}"
        );
    }

    #[test]
    fn encodes_base64_for_osc52() {
        assert_eq!(base64_encode(b"hello"), "aGVsbG8=");
        assert_eq!(base64_encode(b"ok"), "b2s=");
        assert_eq!(base64_encode(b"abc"), "YWJj");
        assert_eq!(osc52("ok"), "\x1b]52;c;b2s=\x07");
    }

    #[test]
    fn wraps_osc52_for_a_multiplexer() {
        assert_eq!(
            osc52_passthrough("ok"),
            "\x1bPtmux;\x1b\x1b]52;c;b2s=\x07\x1b\\"
        );
    }

    fn facts(kind: MultiplexerKind, passthrough: bool) -> MultiplexerFacts {
        MultiplexerFacts {
            kind,
            passthrough,
            client_term: None,
        }
    }

    #[test]
    fn osc52_is_wrapped_only_where_the_multiplexer_passes_it_through() {
        let tmux_open = route(Some(&facts(MultiplexerKind::Tmux, true)));
        let tmux_closed = route(Some(&facts(MultiplexerKind::Tmux, false)));
        assert_eq!(osc52_for("ok", tmux_open), osc52_passthrough("ok"));
        // tmux without passthrough gets the plain sequence (tmux's `set-clipboard on` takes it).
        assert_eq!(osc52_for("ok", tmux_closed), osc52("ok"));
        assert_eq!(
            route(Some(&facts(MultiplexerKind::Zellij, false))),
            Route::Direct
        );
        assert_eq!(route(None), Route::Direct);
        // GNU screen: its own DCS, base64 cut every 76 characters.
        let screen = route(Some(&facts(MultiplexerKind::Screen, true)));
        assert_eq!(osc52_for("ok", screen), "\x1bP\x1b]52;c;b2s=\x07\x1b\\");
        let long = "y".repeat(60);
        let encoded = base64_encode(long.as_bytes());
        assert_eq!(
            osc52_screen(&long),
            format!(
                "\x1bP\x1b]52;c;{}\x1b\\\x1bP{}\x07\x1b\\",
                &encoded[..76],
                &encoded[76..]
            )
        );
    }

    #[test]
    fn inside_tmux_the_paste_buffer_comes_before_osc52() {
        let no_display = |_: &str| Err("no display".to_string());
        let mut written = None;
        let result = copy_with(
            "text",
            Route::Tmux { passthrough: true },
            no_display,
            |sequence| {
                written = Some(sequence.to_string());
                Ok(())
            },
            |_| true,
        );
        assert!(result.is_ok());
        assert_eq!(written, None, "tmux took it");
        // tmux refused: OSC 52 through the passthrough.
        let mut written = None;
        let result = copy_with(
            "ok",
            Route::Tmux { passthrough: true },
            no_display,
            |sequence| {
                written = Some(sequence.to_string());
                Ok(())
            },
            |_| false,
        );
        assert!(result.is_ok());
        assert_eq!(written, Some(osc52_passthrough("ok")));
        // Outside tmux the paste buffer is never tried.
        let mut tried = false;
        let _ = copy_with(
            "ok",
            Route::Direct,
            no_display,
            |_| Ok(()),
            |_| {
                tried = true;
                true
            },
        );
        assert!(!tried);
        // Past the OSC 52 limit the native error is reported.
        let big = "z".repeat(75_001);
        let refused = copy_with(&big, Route::Direct, no_display, |_| Ok(()), |_| false);
        assert!(refused.is_err_and(|message| message.contains("no display")));
    }

    /// tmux's paste buffer gets the text through a pipe: a program that stops reading it is given up at the deadline
    /// instead of blocking the event loop on the write.
    #[cfg(unix)]
    #[test]
    fn a_paste_buffer_command_that_stops_reading_is_given_up_at_its_deadline() {
        use std::process::Command;
        let text = "x".repeat(1 << 20);
        let started = std::time::Instant::now();
        let mut stuck = Command::new("sleep");
        stuck.arg("5");
        assert!(!run_with_input(stuck, &text, Duration::from_millis(200)));
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "gave up after {:?}",
            started.elapsed()
        );
        let mut reads = Command::new("sh");
        reads.args(["-c", "cat >/dev/null"]);
        assert!(run_with_input(reads, &text, Duration::from_secs(10)));
        let mut fails = Command::new("sh");
        fails.args(["-c", "cat >/dev/null; exit 1"]);
        assert!(!run_with_input(fails, "ok", Duration::from_secs(10)));
    }

    #[test]
    fn the_osc52_limit_counts_the_encoded_length() {
        // 75,000 bytes encode to exactly 100,000 characters; one more byte does not fit.
        assert_eq!(75_000usize.div_ceil(3) * 4, MAX_OSC52_ENCODED);
        assert!(75_001usize.div_ceil(3) * 4 > MAX_OSC52_ENCODED);
    }

    #[test]
    fn refuses_text_past_the_clipboard_cap() {
        assert!(check_size("small").is_ok());
        let huge = "x".repeat(NATIVE_CLIPBOARD_BYTES + 1);
        assert_eq!(
            check_size(&huge),
            Err("Copy failed: selection too large to copy".to_string())
        );
        assert!(copy(&huge, Route::Direct, |_| Ok(()), |_| false).is_err());
    }
}
