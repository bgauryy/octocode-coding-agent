//! The event loop: wait for anything (terminal input, host frame, effect result, frame deadline, decoder timeout,
//! signal), drain everything already queued, reduce it all, run the effects, then draw at most once — and only when a
//! frame was requested. No timer runs while idle.
//!
//! `Client` is the loop minus the terminal: the store, the view, the theme and the work of one batch (reduce, input,
//! keypress activity, theme rebuilds, session switches, the held resize) and of one draw (layer deadlines, the draw,
//! image fetches). The loop in `run` owns the terminal guard, the input reader and decoder, the frame scheduler and the
//! effect runner around it; the tests drive the same `Client` with a `TestBackend` and paused time.
//!
//! The loop ends when the client quits, on SIGTERM, SIGHUP or SIGINT, and when the terminal is gone (end of input or
//! a read error, reported once by the reader); from then `terminal::exit` gives the process `exit::GRACE` to restore
//! the terminal and print the exit transcript before it ends it.

// The terminal's appearance: at startup into `hello.terminal`, again on focus-in.
pub mod demo;
pub mod diagnostics;
pub mod effects;
pub mod frame;
pub mod hover;
pub mod inline;
pub mod input;
pub mod ipc;
pub mod timing;

use std::path::PathBuf;
use std::sync::Arc;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use anyhow::Result;
use ratatui::crossterm::event::{Event, KeyEventKind};
use serde_json::Value;
use tokio::sync::mpsc;

use crate::store::{
    Action, Effect, NoticeLevel, Outgoing, OverlayAction, OverlayKind, Store, reduce,
};
use crate::terminal::input::reader::{Reader, ReaderEvent};
use crate::terminal::input::{Input, KeyMode, Reply, Timing};
use crate::terminal::output::Output;
use crate::terminal::probe::{self, TerminalColors};
use crate::terminal::{Keyboard, TerminalGuard, caps::Caps, decor::TerminalDecor, exit};
use crate::theme::{ColorMode, Theme};
use crate::ui::{self, DrawReport, ViewState};

use effects::EffectRunner;
#[cfg(test)]
use frame::FrameRequester;
use input::{Redraw, coalesce, handle_event};

mod client;
mod run;
mod support;
mod tmux_clients;
pub use client::*;
pub use run::*;
pub use support::*;

/// Command-line arguments.
#[derive(Debug, Clone, Default)]
pub struct Args {
    /// The inherited socketpair end that carries the frames (`--ipc-fd 3`, WIRE.md 1); the bridge always passes it.
    pub ipc_fd: Option<String>,
    /// A theme JSON file (used until `host.meta.theme` arrives, and by `--demo`).
    pub theme: Option<PathBuf>,
    /// Run against the scripted demo host.
    pub demo: bool,
    /// Probe the terminal for an image protocol at startup (the host passes it when images are on).
    pub images: bool,
    /// A file that records what the client drops (`--debug-log <path>`); the host passes it when asked to.
    pub debug_log: Option<PathBuf>,
    /// The questions before a session (`--pre-session`): only the host's dialogs, no session chrome.
    pub pre_session: bool,
    /// A theme name read from settings before Node loads (`octocode-dark`, `octocode-light`, etc.).
    pub initial_theme_name: Option<String>,
    /// Initial model label read from settings before Node loads.
    pub initial_model: Option<String>,
    /// Initial thinking level read from settings before Node loads.
    pub initial_thinking: Option<String>,
    /// `--open settings`: the settings list is the whole screen (`octocode configuration`); closing it ends the client.
    pub open_settings: bool,
    /// `--local` with `--open settings`: start the settings list in project scope (`octocode configuration --local`).
    pub settings_local: bool,
    /// The launcher owns a lazy host (`launcher.rs`): draw the first frame in pure Rust before spawning Node.
    #[cfg(unix)]
    pub lazy_host: Option<crate::launcher::LazyHostSpec>,
    /// The launcher started the host (`launcher.rs`): the host's end is the launcher's to report.
    pub owns_host: bool,
    /// Regular mode (`--inline`): the main screen and its scrollback instead of the alternate screen.
    pub inline: bool,
}

impl Args {
    pub fn parse(args: impl IntoIterator<Item = String>) -> Self {
        let mut parsed = Self::default();
        let mut args = args.into_iter();
        while let Some(arg) = args.next() {
            match arg.as_str() {
                "--ipc-fd" => parsed.ipc_fd = Some(args.next().unwrap_or_default()),
                "--theme" => parsed.theme = args.next().map(PathBuf::from),
                "--demo" => parsed.demo = true,
                "--images" => parsed.images = true,
                "--inline" => parsed.inline = true,
                "--pre-session" => parsed.pre_session = true,
                "--open" => parsed.open_settings = args.next().as_deref() == Some("settings"),
                "--local" | "-l" => parsed.settings_local = true,
                "--debug-log" => parsed.debug_log = args.next().map(PathBuf::from),
                _ => {}
            }
        }
        parsed
    }
}

/// Milliseconds since the epoch.
pub fn wall_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |elapsed| elapsed.as_secs_f64() * 1000.0)
}

/// The most rows printed to the main screen at exit (`ALT_SCREEN_EXIT_MAX_LINES`).
pub const EXIT_TRANSCRIPT_MAX_LINES: usize = 4_000;
/// The row that replaces the rows past `EXIT_TRANSCRIPT_MAX_LINES`.
pub const EXIT_TRANSCRIPT_OMITTED: &str = "[... earlier lines omitted ...]";

/// What one batch asks of the loop.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Batch {
    /// Keys, focus and pastes draw at once.
    pub redraw: Redraw,
    /// A resize draws at its new size when its debounce runs out, whatever else draws before.
    pub resize: Option<Duration>,
    /// Pointer input changed something: a frame at the pointer rate.
    pub pointer: bool,
    /// Host frames, effect results or effects: a frame on the streaming cadence.
    pub stream: bool,
    /// Focus came back: the loop re-asserts the terminal modes.
    pub focus_gained: bool,
}

/// What one draw asks of the loop.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct Drawn {
    pub report: DrawReport,
    /// A layer answered itself at its deadline, or a visible image asked for its bytes: draw again soon.
    pub changed: bool,
    /// An overlay that covered a sixel or iTerm2 image closed: clear the terminal once.
    pub repaint: bool,
}

#[cfg(test)]
mod tests;
