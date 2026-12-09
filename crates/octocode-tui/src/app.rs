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

use crate::store::{Action, Effect, NoticeLevel, Outgoing, Store, reduce};
use crate::terminal::input::reader::{Reader, ReaderEvent};
use crate::terminal::input::{Input, KeyMode, Reply, Timing};
use crate::terminal::output::Output;
use crate::terminal::probe::{self, TerminalColors};
use crate::terminal::{Keyboard, TerminalGuard, caps::Caps, decor::TerminalDecor, exit};
use crate::theme::{ColorMode, Theme};
use crate::ui::{self, DrawReport, ViewState};

use effects::EffectRunner;
use frame::FrameRequester;
use input::{Redraw, coalesce, handle_event};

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

/// A theme file's JSON (`--theme`), read once.
fn read_theme_file(args: &Args) -> Option<Value> {
    let raw = std::fs::read_to_string(args.theme.as_deref()?).ok()?;
    serde_json::from_str::<Value>(raw.trim_start_matches('\u{feff}')).ok()
}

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

/// The client without its terminal.
pub struct Client {
    pub store: Store,
    pub view: ViewState,
    /// The resize debounce and the wheel-as-arrows detector.
    pub timing: timing::InputTiming,
    pub theme: Theme,
    /// Effects to run before the loop waits again.
    pub effects: Vec<Effect>,
    /// Raw bytes for the terminal (the kitty image deletion of a session switch).
    pub writes: Vec<String>,
    pub decor: TerminalDecor,
    /// The colour mode detected from the environment, for `--demo` and before `host.meta.terminal.colorMode`.
    detected: ColorMode,
    /// `--theme`, for `--demo` and before `host.meta.theme`.
    theme_file: Option<Value>,
    /// The size of the last resize and when its frame is due: until then frames keep the drawn size.
    pending_resize: Option<(u16, u16, Instant)>,
    theme_rev: u64,
    colors_rev: u64,
    session_rev: u64,
    /// Regular mode: the theme or the session changed, so scrollback is written again (`inline::draw`).
    pub inline_replay: bool,
}

impl Client {
    pub fn new(store: Store, detected: ColorMode, theme_file: Option<Value>) -> Self {
        let (theme, _) = build_theme(&store, detected, theme_file.as_ref());
        Self {
            theme_rev: store.app.theme_rev,
            colors_rev: store.app.colors_rev,
            session_rev: store.app.session_rev,
            store,
            view: ViewState::new(),
            timing: timing::InputTiming::default(),
            theme,
            effects: Vec::new(),
            writes: Vec::new(),
            decor: TerminalDecor::default(),
            detected,
            theme_file,
            pending_resize: None,
            inline_replay: false,
        }
    }

    /// The terminal answered the colour queries (`Action::TerminalColors`): the store keeps them, the theme follows
    /// and the host hears of a changed appearance. Whether the colours changed.
    pub fn set_terminal_colors(&mut self, colors: TerminalColors) -> bool {
        let moved = colors != self.store.app.terminal_colors;
        self.apply(vec![Action::TerminalColors(colors)]);
        moved
    }

    /// Builds the theme again; with `report`, a host theme that does not load is reported once for this change.
    fn rebuild_theme(&mut self, report: bool) {
        let (theme, failure) = build_theme(&self.store, self.detected, self.theme_file.as_ref());
        let colors = self.store.app.terminal_colors;
        self.theme = if colors.foreground.is_none() && colors.background.is_none() {
            theme
        } else {
            theme.with_terminal_colors(colors.foreground, colors.background)
        };
        if let Some(error) = failure.filter(|_| report) {
            // The host's theme did not load: say so (`Invalid theme "<name>": <error>`) rather than fall back silently.
            self.effects.extend(reduce(
                &mut self.store,
                Action::Notice {
                    level: NoticeLevel::Error,
                    text: error,
                },
            ));
        }
    }

    /// Reduces `actions`, collecting effects, and keeps the layer stack, the theme and the session's images in step.
    pub fn apply(&mut self, actions: Vec<Action>) {
        if actions.is_empty() {
            return;
        }
        // Sending a line goes back to the newest output, wherever the reader had scrolled (the chat always
        // ends at the editor).
        if actions
            .iter()
            .any(|action| matches!(action, Action::Submit(_)))
        {
            self.view.transcript.scroll_to_bottom();
        }
        for action in actions {
            self.effects.extend(reduce(&mut self.store, action));
        }
        self.view.layers.sync(&self.store);
        self.dispatch_requests();
        if self.store.app.theme_rev != self.theme_rev {
            self.theme_rev = self.store.app.theme_rev;
            self.colors_rev = self.store.app.colors_rev;
            self.rebuild_theme(true);
            self.inline_replay = true;
        } else if self.store.app.colors_rev != self.colors_rev {
            self.colors_rev = self.store.app.colors_rev;
            self.rebuild_theme(false);
            self.inline_replay = true;
        }
        if self.store.app.session_rev != self.session_rev {
            self.session_rev = self.store.app.session_rev;
            self.inline_replay = true;
            // Kitty images of the old session stay on screen until deleted.
            if let Some(sequence) = self.view.images.reset(tmux_passthrough(&self.store)) {
                self.writes.push(sequence);
            }
        }
    }

    /// What the view asked for while it synced (the `@` popup's index refresh) goes to the reducer; the store
    /// decides whether it starts anything.
    pub fn dispatch_requests(&mut self) {
        if self.view.popup.take_refresh() {
            self.effects
                .extend(reduce(&mut self.store, Action::RefreshFiles));
        }
    }

    /// One drained batch: host frames and effect results first, then the terminal events in order (coalesced), then
    /// one `keypress-activity` when keys arrived.
    pub fn batch(&mut self, actions: Vec<Action>, events: Vec<Event>, now: Instant) -> Batch {
        self.store.now = now;
        let mut batch = Batch {
            stream: !actions.is_empty(),
            ..Batch::default()
        };
        self.apply(actions);
        let keys = events
            .iter()
            .any(|event| matches!(event, Event::Key(key) if key.kind != KeyEventKind::Release));
        for event in coalesce(events) {
            let pointer = matches!(event, Event::Mouse(_));
            let size = match event {
                Event::Resize(cols, rows) => Some((cols, rows)),
                _ => None,
            };
            let outcome = handle_event(event, &mut self.view, &mut self.timing, &self.store, now);
            batch.focus_gained |= outcome.focus_gained;
            if let (Some((cols, rows)), Redraw::In(delay)) = (size, outcome.redraw) {
                self.pending_resize = Some((cols, rows, now + delay));
                batch.resize = Some(delay);
            } else if pointer && outcome.redraw == Redraw::Now {
                batch.pointer = true;
            } else {
                batch.redraw = batch.redraw.merge(outcome.redraw);
            }
            self.apply(outcome.actions);
        }
        if keys {
            self.apply(vec![Action::KeypressActivity]);
        }
        if !self.effects.is_empty() {
            batch.stream = true;
        }
        batch
    }

    /// The size of a resize whose debounce has run out by `now`, taken: the store learns it and the loop
    /// draws at it from this frame on. A width change drops the transcript selection, which is kept in rows of the
    /// old width.
    pub fn due_resize(&mut self, now: Instant) -> Option<(u16, u16)> {
        let (cols, rows, due) = self.pending_resize?;
        if due > now {
            return None;
        }
        self.pending_resize = None;
        if cols != self.store.app.cols {
            self.view.transcript.selection.clear();
        }
        self.apply(vec![Action::Resize { cols, rows }]);
        Some((cols, rows))
    }

    /// How long until the held resize is due, while one is held.
    pub fn resize_in(&self, now: Instant) -> Option<Duration> {
        self.pending_resize
            .map(|(_, _, due)| due.saturating_duration_since(now))
    }

    /// Asks for the frames a draw at `now` leaves owed: at once when it changed something, else at the next animation
    /// step; and at the held resize's deadline, because the frame requester keeps only its earliest deadline and a
    /// frame drawn inside the debounce would otherwise swallow the one that shows the new size.
    pub fn request_after_draw(&self, frames: &FrameRequester, drawn: &Drawn, now: Instant) {
        if drawn.report.rehovered || drawn.changed {
            frames.schedule_frame();
        } else if let Some(delay) = drawn.report.next_frame_in {
            frames.schedule_frame_in(delay.max(Duration::from_millis(1)));
        }
        if let Some(delay) = self.resize_in(now) {
            frames.schedule_frame_in(delay.max(Duration::from_millis(1)));
        }
    }

    /// One frame: layers whose deadline passed answer themselves first (a confirmation's timeout answers No), then
    /// the draw, then the image bytes visible blocks asked for.
    pub fn render(&mut self, frame: &mut ratatui::Frame<'_>, now: Instant, wall: f64) -> Drawn {
        self.render_with(now, |client| {
            ui::draw(
                frame,
                &client.store,
                &client.theme,
                &mut client.view,
                now,
                wall,
            )
        })
    }

    /// One frame into `buf` (regular mode's live area), with the same deadlines and image fetches as `render`.
    pub fn render_buffer(
        &mut self,
        area: ratatui::layout::Rect,
        buf: &mut ratatui::buffer::Buffer,
        now: Instant,
        wall: f64,
    ) -> Drawn {
        self.render_with(now, |client| {
            ui::render_root(
                &client.store,
                &client.theme,
                &mut client.view,
                area,
                buf,
                now,
                wall,
            )
        })
    }

    fn render_with(&mut self, now: Instant, draw: impl FnOnce(&mut Self) -> DrawReport) -> Drawn {
        self.store.now = now;
        let mut drawn = Drawn::default();
        let ticked = self.view.layers.tick(now, &self.store);
        if !ticked.is_empty() {
            drawn.changed = true;
            self.apply(ticked);
        }
        drawn.report = draw(self);
        self.dispatch_requests();
        let wanted: Vec<Action> = self
            .view
            .images
            .take_wanted()
            .into_iter()
            .map(|asset_id| Action::Send(Outgoing::AssetRead { asset_id }))
            .collect();
        if !wanted.is_empty() {
            drawn.changed = true;
            self.apply(wanted);
        }
        drawn.repaint = self.view.images.take_repaint();
        drawn
    }
}

/// Regular mode: erases the live area before another program takes the terminal (the next frame draws it again).
fn erase_inline(inline: Option<&mut inline::Inline>) {
    if let Some(inline) = inline {
        let _ = crate::terminal::output::write_essential(&inline.erase());
    }
}

/// Whether bytes for the outer terminal go through tmux's passthrough: the host's multiplexer facts say tmux allows
/// it.
fn tmux_passthrough(store: &Store) -> bool {
    let terminal = &store.session.meta.terminal;
    matches!(
        crate::clipboard::route(terminal.multiplexer_facts.as_ref()),
        crate::clipboard::Route::Tmux { passthrough: true }
    )
}

/// The colour mode the host resolved (`host.meta.terminal.colorMode`), else the one detected here.
fn color_mode(store: &Store, detected: ColorMode) -> ColorMode {
    store
        .session
        .meta
        .terminal
        .color_mode
        .as_deref()
        .and_then(ColorMode::from_host)
        .unwrap_or(detected)
}

/// The host's theme (`host.meta.theme.colors`), else `--theme`, else the embedded `octocode-dark`; with the text of a
/// host theme that did not load.
fn build_theme(
    store: &Store,
    detected: ColorMode,
    theme_file: Option<&Value>,
) -> (Theme, Option<String>) {
    let mode = color_mode(store, detected);
    let mut failure = None;
    let host = store.session.meta.theme.as_ref().and_then(|host| {
        Theme::from_host(host, mode)
            .map_err(|error| failure = Some(format!("Invalid theme \"{}\": {error}", host.name)))
            .ok()
    });
    let theme = host
        .or_else(|| theme_file.and_then(|value| Theme::from_json(value, mode).ok()))
        .unwrap_or_else(|| Theme::octocode_dark(mode));
    (theme, failure)
}

/// The transcript as plain rows at `width`, for the main screen after exit (`fullscreenExitOutput: transcript`): the
/// last `EXIT_TRANSCRIPT_MAX_LINES` rows, after `EXIT_TRANSCRIPT_OMITTED` when there were more.
pub fn exit_transcript(store: &Store, theme: &Theme, width: u16) -> String {
    let ctx = ui::Ctx::new(store, theme, store.now, wall_ms());
    let mut rows: Vec<String> = Vec::new();
    let mut streams = ui::cells::StreamCaches::default();
    let mut previous: Option<&crate::store::Cell> = None;
    for cell in store.transcript.visible() {
        let layout = ui::cells::transcript_layout(cell, &ctx, width.max(1), &mut streams);
        if layout.lines.is_empty() {
            continue;
        }
        // The row between cells, as the transcript draws it.
        if previous.is_some_and(|prev| ui::cells::gap_after(prev, cell)) {
            rows.push(String::new());
        }
        previous = Some(cell);
        rows.extend(
            ui::cells::text_rows(&layout)
                .text
                .into_iter()
                .map(|row| row.trim_end().to_string()),
        );
    }
    let mut out = String::new();
    if rows.len() > EXIT_TRANSCRIPT_MAX_LINES {
        out.push_str(EXIT_TRANSCRIPT_OMITTED);
        out.push('\n');
    }
    for row in &rows[rows.len().saturating_sub(EXIT_TRANSCRIPT_MAX_LINES)..] {
        out.push_str(row);
        out.push('\n');
    }
    out
}

/// The decoder's timeouts from the host's settings.
fn timing(store: &Store) -> Timing {
    let interaction = &store.session.meta.settings.interaction;
    Timing {
        escape: Duration::from_millis(interaction.esc_timeout_ms),
        paste: Duration::from_millis(interaction.paste_timeout_ms.max(1)),
    }
}

/// How ambiguous legacy bytes read with `keyboard` on.
fn key_mode(keyboard: Keyboard) -> KeyMode {
    KeyMode {
        kitty: matches!(keyboard, Keyboard::Kitty(_)),
        windows_terminal: std::env::var_os("WT_SESSION").is_some()
            && ["SSH_CONNECTION", "SSH_CLIENT", "SSH_TTY"]
                .iter()
                .all(|name| std::env::var_os(name).is_none()),
    }
}

/// The terminal's answers after startup: late replies to the startup queries, and the colour query asked again on
/// focus-in, which ends at its DA1 or after `probe::TIMEOUT`.
struct Answers {
    answers: probe::Answers,
    colors_until: Option<Instant>,
}

impl Answers {
    /// Takes one reply; the colours when this ended a colour query.
    fn take(&mut self, reply: &Reply, now: Instant) -> Option<TerminalColors> {
        self.answers.take(reply);
        if *reply == Reply::DeviceAttributes {
            self.colors_until = None;
            return Some(self.answers.colors());
        }
        self.expire(now)
    }

    /// The colours when the colour query ran out of time.
    fn expire(&mut self, now: Instant) -> Option<TerminalColors> {
        let until = self.colors_until?;
        (until <= now).then(|| {
            self.colors_until = None;
            self.answers.colors()
        })
    }

    /// Asks the colours again (focus-in); the query to write.
    fn ask_colors(&mut self, now: Instant) -> String {
        self.answers.complete = false;
        self.colors_until = Some(now + probe::TIMEOUT);
        probe::color_query()
    }
}

/// Turns the debug log on when the host named a file; a file that cannot be opened is one notice, and the log stays off.
fn open_debug_log(store: &mut Store, path: Option<&std::path::Path>) {
    let Some(path) = path else { return };
    match crate::debug_log::DebugLog::open(path) {
        Ok(log) => store.debug = log,
        Err(error) => store.notice(
            NoticeLevel::Warning,
            format!("Debug log {} not opened: {error}", path.display()),
        ),
    }
}

/// Bounded capacity for incoming host/effect actions; applies OS-socket backpressure to a runaway host.
pub const ACTION_CAPACITY: usize = 4096;
/// Bounded capacity for terminal input chunks; applies PTY backpressure without OOM.
pub const INPUT_CAPACITY: usize = 1024;

/// Queues `action` on `tx` without ever blocking the UI loop thread; if `tx` is full, applies it directly.
fn enqueue_or_apply(tx: &mpsc::Sender<Action>, client: &mut Client, action: Action) {
    if let Err(mpsc::error::TrySendError::Full(action)) = tx.try_send(action) {
        client.apply(vec![action]);
    }
}

/// Runs the client until it quits; the process's exit code (0, 129 when the terminal went away, 128 plus the signal).
pub async fn run(args: Args) -> Result<i32> {
    // SIGTERM, SIGHUP and SIGINT end the process within `exit::GRACE` even if this loop is stuck.
    exit::install()?;
    // The host's fd first: it is checked and marked close-on-exec before anything can spawn a child (WIRE.md 1).
    let (action_tx, mut action_rx) = mpsc::channel::<Action>(ACTION_CAPACITY);
    let inherited = match args.ipc_fd.as_deref() {
        Some(fd) => Some(ipc::connect_fd(ipc::parse_fd(fd)?, action_tx.clone())?),
        None => None,
    };
    let mut store = Store::new();
    store.app.demo = args.demo;
    store.app.pre_session = args.pre_session;
    open_debug_log(&mut store, args.debug_log.as_deref());
    let host = match (inherited, args.demo) {
        (Some(host), _) => Some(host),
        (None, true) => Some(demo::spawn(action_tx.clone())),
        (None, false) => None,
    };
    let listing_tx = action_tx.clone();
    // A directory read that finished late re-ranks the popup: any action runs the loop, `RefreshFiles` changes nothing.
    crate::files::slow::set_waker(move || {
        let _ = listing_tx.try_send(Action::RefreshFiles);
    });
    let mut runner = EffectRunner::new(host, action_tx.clone());
    let copied_tx = action_tx.clone();
    let copier = crate::clipboard::Copier::spawn(
        |text, route| {
            crate::clipboard::copy(
                text,
                route,
                |sequence| {
                    crate::terminal::write_clipboard(sequence).map_err(|error| error.to_string())
                },
                crate::clipboard::tmux_load_buffer,
            )
        },
        move |result| {
            let _ = copied_tx.try_send(Action::Copied(result));
        },
    )?;

    // Every byte for the terminal goes through the output queue, so a terminal that stops reading never blocks this
    // loop; it asks for a full repaint when it drained after dropping frames.
    let (recover_tx, mut recover_rx) = mpsc::channel::<()>(1);
    let output = Output::install(recover_tx)?;
    let caps = Caps::detect();
    // Regular mode leaves the mouse to the terminal.
    let mouse = store.app.mouse_capture && !args.inline;
    let (mut guard, startup) = TerminalGuard::enter(caps, mouse, args.inline)?;
    let mut client = Client::new(store, ColorMode::detect(), read_theme_file(&args));
    let mut inline = args.inline.then(|| {
        client.view.inline = Some(ui::inline::InlineView::default());
        let size = guard.drawn_size();
        inline::Inline::new(size.width, size.height)
    });
    // The image probe reads the terminal's replies: after the alt screen, before the input reader starts. Regular mode
    // draws images as text.
    client.view.images.picker =
        ui::rich::image::probe(args.images && !args.inline, caps.multiplexer);
    let colors = startup.answers.colors();
    client.set_terminal_colors(colors);
    let mut answers = Answers {
        answers: startup.answers,
        colors_until: None,
    };
    // The first code block must not pay for loading the grammars.
    ui::markdown::highlight::warm();
    let (input_tx, mut input_rx) = mpsc::channel::<ReaderEvent>(INPUT_CAPACITY);
    let reader = Reader::spawn(input_tx)?;
    // The startup ask's decoder goes on: a reply its timeout cut is finished here as a reply, never typed.
    let mut decoder = startup.decoder;
    decoder.set_timing(timing(&client.store));
    decoder.set_mode(key_mode(guard.keyboard()));
    let gate_output = output.clone();
    let (frames, mut draw_rx) =
        FrameRequester::start_gated(Arc::new(move || (gate_output.pending(), gate_output.cap())));

    let size = guard.drawn_size();
    client.store.now = Instant::now();
    let mut startup_actions = vec![Action::Resize {
        cols: size.width,
        rows: size.height,
    }];
    if runner.host.is_some() {
        startup_actions.push(Action::Connected);
    } else {
        startup_actions.push(Action::Notice {
            level: NoticeLevel::Warning,
            text: "No host: start through Octocode or pass --demo".to_string(),
        });
    }
    client.apply(startup_actions);
    frames.schedule_frame();
    // Keys typed while the startup queries were read.
    let mut typed = startup.typed;

    #[cfg(unix)]
    let mut sigterm = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())?;
    #[cfg(unix)]
    let mut sighup = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::hangup())?;
    // An external `kill -INT` (an IDE stop button) shuts down and restores the terminal; in raw mode Ctrl+C is a key.
    // While another program owns the terminal `terminal::suspend::SigintHold` swaps this handler out.
    #[cfg(unix)]
    let mut sigint = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
    #[cfg(unix)]
    let mut sigwinch =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::window_change())?;
    // A continue after a stop from outside (`kill -STOP`, a debugger): the shell may have reset the line discipline
    // and drawn on the screen meanwhile.
    #[cfg(unix)]
    let mut sigcont =
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::from_raw(libc::SIGCONT))?;
    // Ctrl+Z re-entered by itself: the continue that ended it needs nothing more.
    let mut resumed_from_suspend = false;

    loop {
        // Run effects; terminal effects here. Effect results come back as actions.
        for effect in std::mem::take(&mut client.effects) {
            let Some(effect) = runner.run(effect) else {
                continue;
            };
            match effect {
                Effect::CopyToClipboard(text) => {
                    // Native clipboard first, then tmux's paste buffer, then OSC 52 by the multiplexer's route, on
                    // the clipboard thread: its result comes back as `Copied`.
                    let terminal = &client.store.session.meta.terminal;
                    let route = crate::clipboard::route(terminal.multiplexer_facts.as_ref());
                    if let Err(error) = copier.copy(text, route) {
                        enqueue_or_apply(&action_tx, &mut client, Action::Copied(Err(error)));
                    }
                }
                Effect::SetTitle(title) => client.decor.set_title(&title),
                Effect::Notify(sequence) => {
                    let _ = crate::terminal::write_raw(&sequence);
                }
                Effect::SetMouseCapture(on) => {
                    let _ = guard.set_mouse_capture(on);
                }
                Effect::OpenExternalEditor { text, command } => {
                    // Another program owns the terminal: the reader stops reading until it is back.
                    reader.pause();
                    decoder.clear();
                    erase_inline(inline.as_mut());
                    guard.release();
                    let result = crate::terminal::external_editor::edit(&text, &command);
                    guard.resume()?;
                    reader.resume();
                    client.decor.invalidate();
                    enqueue_or_apply(&action_tx, &mut client, Action::ExternalEditorDone(result));
                    frames.schedule_frame();
                }
                Effect::RunForeground { command, args } => {
                    reader.pause();
                    decoder.clear();
                    erase_inline(inline.as_mut());
                    guard.release();
                    let result = crate::terminal::external_editor::run_foreground(&command, &args);
                    guard.resume()?;
                    reader.resume();
                    client.decor.invalidate();
                    if let Err(error) = result {
                        enqueue_or_apply(
                            &action_tx,
                            &mut client,
                            Action::Notice {
                                level: NoticeLevel::Error,
                                text: format!("Could not open: {error}"),
                            },
                        );
                    }
                    frames.schedule_frame();
                }
                Effect::Suspend => {
                    reader.pause();
                    decoder.clear();
                    erase_inline(inline.as_mut());
                    guard.release();
                    let _ = crate::terminal::suspend::stop_self();
                    guard.resume()?;
                    resumed_from_suspend = true;
                    reader.resume();
                    client.decor.invalidate();
                    frames.schedule_frame();
                }
                Effect::Send(_) | Effect::IndexFiles { .. } | Effect::PasteClipboard(_) => {}
            }
        }
        for bytes in std::mem::take(&mut client.writes) {
            let _ = crate::terminal::write_raw(&bytes);
        }
        // Tab title and OSC 9;4 progress: written only when they change; a progress keepalive asks for its own
        // wake-up, and an idle screen asks for none.
        let now = Instant::now();
        if let Some(bytes) = client
            .decor
            .update(client.store.session.terminal_progress(), now)
        {
            let _ = crate::terminal::write_status(&bytes);
        }
        crate::terminal::note_progress(client.decor.progress_shown());
        crate::terminal::note_tmux_passthrough(tmux_passthrough(&client.store));
        output.set_cap(client.store.session.meta.settings.frame_queue_limit_bytes);
        decoder.set_timing(timing(&client.store));
        if let Some(delay) = client.decor.next_in(now) {
            frames.schedule_frame_in(delay.max(Duration::from_millis(1)));
        }
        if client.store.app.quit {
            break;
        }

        let mut inputs: Vec<Input> = typed.drain(..).map(Input::Event).collect();
        let mut actions: Vec<Action> = Vec::new();
        let mut draw_due = false;
        let mut terminal_gone = false;
        // The decoder's next timeout (a lone ESC, a cut sequence, a stalled paste) and the colour query's.
        let wake = [decoder.deadline(), answers.colors_until]
            .into_iter()
            .flatten()
            .min()
            .map(tokio::time::Instant::from_std);
        tokio::select! {
            input = input_rx.recv() => match input {
                Some(ReaderEvent::Bytes(bytes)) => inputs.extend(decoder.feed(&bytes, Instant::now())),
                // The terminal is gone: never read it again; restore what can be restored and quit.
                Some(ReaderEvent::Closed(_)) | None => terminal_gone = true,
            },
            () = async {
                match wake {
                    Some(at) => tokio::time::sleep_until(at).await,
                    None => std::future::pending().await,
                }
            } => {}
            Some(action) = action_rx.recv() => actions.push(action),
            Some(()) = draw_rx.recv() => draw_due = true,
            Some(()) = recover_rx.recv() => {
                // Frames were dropped while the terminal did not read: repaint the whole screen. Regular mode's
                // writes are never dropped.
                if inline.is_none() {
                    let _ = guard.terminal.clear();
                    frames.schedule_frame();
                }
            }
            _ = async {
                #[cfg(unix)]
                sigwinch.recv().await;
                #[cfg(not(unix))]
                std::future::pending::<()>().await;
            } => {
                let (cols, rows) = crate::terminal::measure();
                inputs.push(Input::Event(Event::Resize(cols, rows)));
            }
            _ = async {
                #[cfg(unix)]
                sigcont.recv().await;
                #[cfg(not(unix))]
                std::future::pending::<()>().await;
            } => {
                if !std::mem::take(&mut resumed_from_suspend) {
                    // Leave and re-enter as Ctrl+Z does: every mode once more, and a full repaint.
                    reader.pause();
                    decoder.clear();
                    erase_inline(inline.as_mut());
                    guard.release();
                    guard.resume()?;
                    reader.resume();
                    client.decor.invalidate();
                    frames.schedule_frame();
                }
            }
            signal = async {
                #[cfg(unix)]
                {
                    tokio::select! {
                        _ = sigterm.recv() => 143,
                        _ = sighup.recv() => 129,
                        _ = sigint.recv() => 130,
                    }
                }
                #[cfg(not(unix))]
                std::future::pending::<i32>().await
            } => {
                client.apply(vec![Action::Signal(signal)]);
            }
        }
        // Drain everything already queued, then handle it as one batch.
        while let Ok(action) = action_rx.try_recv() {
            actions.push(action);
        }
        while let Ok(input) = input_rx.try_recv() {
            match input {
                ReaderEvent::Bytes(bytes) => inputs.extend(decoder.feed(&bytes, Instant::now())),
                ReaderEvent::Closed(_) => terminal_gone = true,
            }
        }
        while draw_rx.try_recv().is_ok() {
            draw_due = true;
        }
        let now = Instant::now();
        inputs.extend(decoder.expire(now));
        if terminal_gone {
            client.apply(vec![Action::TerminalGone]);
        }

        // Replies are protocol, never keys: late answers to the startup queries and the colour query.
        let mut terminal_events: Vec<Event> = Vec::new();
        for input in inputs {
            match input {
                Input::Event(event) => terminal_events.push(event),
                Input::Reply(reply) => {
                    if let Some(colors) = answers.take(&reply, now) {
                        client.set_terminal_colors(colors);
                    }
                    if guard.late_answers(&answers.answers) {
                        decoder.set_mode(key_mode(guard.keyboard()));
                    }
                }
            }
        }
        if let Some(colors) = answers.expire(now) {
            client.set_terminal_colors(colors);
        }

        // Input marks a held button; a hover-mode switch waits for its release.
        let _ = guard.note_events(&terminal_events);
        guard.pasting = decoder.pasting();
        let batch = client.batch(actions, terminal_events, now);
        if batch.focus_gained {
            let _ = guard.reassert_modes();
            // The terminal may have switched light and dark while away: ask its colours again; the answer comes
            // back through the decoder, and the host hears only a changed appearance.
            let query = answers.ask_colors(now);
            let _ = crate::terminal::write_raw(&query);
        }
        if batch.stream {
            frames.schedule_stream();
        }
        if batch.pointer {
            frames.schedule_pointer();
        }
        if let Some(delay) = batch.resize {
            frames.schedule_frame_in(delay);
        }
        match batch.redraw {
            Redraw::Now => frames.schedule_frame(),
            Redraw::In(delay) => frames.schedule_frame_in(delay),
            Redraw::None => {}
        }

        if draw_due && !client.store.app.quit {
            let now = Instant::now();
            let wall = wall_ms();
            // With `showHardwareCursor` off the terminal cursor stays at the editor's caret (for an IME) but hidden.
            let hide_cursor = !client.store.session.meta.settings.show_hardware_cursor;
            // A resize whose debounce ran out draws at its size from this frame; earlier frames keep the old one.
            let resized = client.due_resize(now);
            let drawn = if let Some(inline) = inline.as_mut() {
                if resized.is_some() {
                    let _ = guard.reassert_modes();
                }
                let synchronized = guard.synchronized();
                let (bytes, drawn) =
                    inline.draw(&mut client, resized, hide_cursor, synchronized, now, wall);
                if !bytes.is_empty() {
                    let _ = crate::terminal::output::write_essential(&bytes);
                }
                drawn
            } else {
                if let Some((cols, rows)) = resized {
                    guard.resize(cols, rows)?;
                }
                guard
                    .draw_synced(hide_cursor, |frame| client.render(frame, now, wall))?
                    .0
            };
            frames.drawn();
            client.request_after_draw(&frames, &drawn, now);
            if client.view.images.uses_kitty() {
                crate::terminal::note_kitty_images();
            }
            if drawn.repaint && inline.is_none() {
                let _ = guard.terminal.clear();
                frames.schedule_frame();
            }
        }
        // Bare pointer motion (?1003) only while something reacts to hover.
        let _ = guard.set_hover_tracking(hover::hover_wanted(
            &client.view,
            client.store.session.meta.settings.screen_reader,
        ));
    }
    // From here the process has `exit::GRACE` to end, however the restore and the exit transcript fare.
    client.store.debug.flush();
    let exit_code = client.store.app.exit_code;
    exit::begin(exit_code, exit::GRACE);
    reader.pause();
    let width = guard.drawn_size().width;
    // Regular mode: the rest of the transcript goes to scrollback, and the live area is erased before the restore.
    if let Some(inline) = inline.as_mut() {
        let bytes = inline.finish(&mut client, Instant::now(), wall_ms());
        let _ = crate::terminal::output::write_essential(&bytes);
    }
    drop(guard);
    if let Some(message) = &client.store.app.exit_message {
        eprintln!("octocode: {message}");
    }
    // WIRE.md 3.9: the transcript goes to the main screen after the alternate screen is left; regular mode already
    // wrote it there.
    if inline.is_none()
        && !client.store.app.pre_session
        && client.store.session.meta.settings.fullscreen_exit_output == "transcript"
    {
        use std::io::Write as _;
        let text = exit_transcript(&client.store, &client.theme, width);
        let mut stdout = std::io::stdout();
        let _ = stdout.write_all(text.as_bytes());
        let _ = stdout.flush();
    }
    Ok(exit_code)
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use ratatui::Terminal;
    use ratatui::backend::TestBackend;
    use ratatui::crossterm::event::{KeyCode, KeyEvent, KeyModifiers};
    use serde_json::json;

    use super::*;
    use crate::protocol::{ClientFrame, decode_host_line};

    fn host(value: serde_json::Value) -> Action {
        match decode_host_line(&value.to_string()) {
            Ok(frame) => Action::Host(frame),
            Err(error) => panic!("frame did not decode: {error}"),
        }
    }

    fn demo_client() -> Client {
        let mut store = Store::new();
        store.app.demo = true;
        let mut client = Client::new(store, ColorMode::TrueColor, None);
        client.apply(demo::initial_actions());
        // The startup effects (the file index of the demo's folder) are not under test.
        client.effects.clear();
        client
    }

    /// The draw clocks under paused tokio time: the monotonic instant and the wall clock move with `advance`, as the
    /// loop's `Instant::now()` and `wall_ms()` move in real time.
    struct Clock {
        start: Instant,
        paused: tokio::time::Instant,
        wall: f64,
    }

    impl Clock {
        fn new() -> Self {
            Self {
                start: Instant::now(),
                paused: tokio::time::Instant::now(),
                // A whole second, so the shared decoration grid starts on a step.
                wall: 1_700_000_000_000.0,
            }
        }

        fn now(&self) -> (Instant, f64) {
            let elapsed = tokio::time::Instant::now() - self.paused;
            (
                self.start + elapsed,
                self.wall + elapsed.as_secs_f64() * 1000.0,
            )
        }
    }

    /// Mirrors the loop's scheduling over `span` of paused time: every draw notification draws the whole UI on a
    /// `TestBackend` and asks for the next frame as `run` does. Returns how many draws happened and the effects the
    /// draws produced.
    async fn pump(
        client: &mut Client,
        clock: &Clock,
        terminal: &mut Terminal<TestBackend>,
        frames: &FrameRequester,
        draws: &mut mpsc::Receiver<()>,
        span: Duration,
    ) -> (usize, Vec<Effect>) {
        let deadline = tokio::time::Instant::now() + span;
        let mut count = 0;
        let mut effects = Vec::new();
        loop {
            let wait = tokio::time::timeout_at(deadline, draws.recv()).await;
            let Ok(Some(())) = wait else {
                return (count, effects);
            };
            count += 1;
            let (now, wall) = clock.now();
            client.due_resize(now);
            let mut drawn = Drawn::default();
            let _ = terminal.draw(|frame| drawn = client.render(frame, now, wall));
            effects.append(&mut client.effects);
            client.request_after_draw(frames, &drawn, now);
            if let Some(delay) = client.decor.next_in(now) {
                frames.schedule_frame_in(delay.max(Duration::from_millis(1)));
            }
        }
    }

    fn event(sequence: u64, event: serde_json::Value) -> Action {
        host(json!({ "type": "event", "protocolVersion": 1,
            "cursor": { "sessionId": "demo-session", "epoch": "demo", "sequence": sequence }, "at": 0,
            "event": event }))
    }

    #[tokio::test(start_paused = true)]
    async fn the_assembled_ui_sleeps_when_idle_and_wakes_only_while_something_moves() {
        let clock = Clock::new();
        let mut client = demo_client();
        let mut terminal = Terminal::new(TestBackend::new(100, 32)).unwrap();
        let (frames, mut draws) = FrameRequester::start();
        let span = |seconds| Duration::from_secs(seconds);
        frames.schedule_frame();
        // Idle: the first frame, then nothing for a minute.
        let (idle, _) = pump(
            &mut client,
            &clock,
            &mut terminal,
            &frames,
            &mut draws,
            span(60),
        )
        .await;
        assert_eq!(idle, 1, "an idle screen draws once and sleeps");

        // A run animates the working row: frames keep coming, but no faster than the spinner's 200 ms step.
        let (now, _) = clock.now();
        let batch = client.batch(
            vec![event(1, json!({ "type": "run.started", "runId": "r" }))],
            Vec::new(),
            now,
        );
        assert!(batch.stream, "host frames draw on the streaming cadence");
        frames.schedule_frame();
        let (running, _) = pump(
            &mut client,
            &clock,
            &mut terminal,
            &frames,
            &mut draws,
            span(4),
        )
        .await;
        assert!(
            (18..=26).contains(&running),
            "the working row steps every 200 ms: {running} draws in 4 s"
        );

        // Unfocused, decoration slows to the 500 ms grid; the run clock still ticks.
        let (now, _) = clock.now();
        client.batch(Vec::new(), vec![Event::FocusLost], now);
        frames.schedule_frame();
        let (unfocused, _) = pump(
            &mut client,
            &clock,
            &mut terminal,
            &frames,
            &mut draws,
            span(4),
        )
        .await;
        assert!(
            (7..=13).contains(&unfocused),
            "unfocused decoration steps every 500 ms: {unfocused} draws in 4 s"
        );

        // Reduced motion: decoration holds still; only the clocks tick, about once a second.
        let (now, _) = clock.now();
        client.batch(Vec::new(), vec![Event::FocusGained], now);
        client.store.session.meta.settings.reduced_motion = true;
        frames.schedule_frame();
        let (reduced, _) = pump(
            &mut client,
            &clock,
            &mut terminal,
            &frames,
            &mut draws,
            span(4),
        )
        .await;
        assert!(
            (3..=7).contains(&reduced),
            "with reduced motion only the clock ticks: {reduced} draws in 4 s"
        );

        // The run settles: idle again, nothing more for a minute.
        let (now, _) = clock.now();
        client.batch(
            vec![event(
                2,
                json!({ "type": "run.settled", "runId": "r", "aborted": false }),
            )],
            Vec::new(),
            now,
        );
        frames.schedule_frame();
        let (after, _) = pump(
            &mut client,
            &clock,
            &mut terminal,
            &frames,
            &mut draws,
            span(60),
        )
        .await;
        assert_eq!(after, 1, "a settled run leaves an idle screen");
    }

    #[tokio::test(start_paused = true)]
    async fn a_dialog_deadline_answers_from_the_draw_without_input() {
        let clock = Clock::new();
        let mut client = demo_client();
        client.apply(vec![host(json!({ "type": "ui.request", "request": {
            "type": "extension_ui_request", "id": "c1", "method": "confirm",
            "title": "Continue?", "message": "m", "timeout": 1000 } }))]);
        let mut terminal = Terminal::new(TestBackend::new(90, 30)).unwrap();
        let (frames, mut draws) = FrameRequester::start();
        frames.schedule_frame();
        let (_, early) = pump(
            &mut client,
            &clock,
            &mut terminal,
            &frames,
            &mut draws,
            Duration::from_millis(200),
        )
        .await;
        assert!(early.is_empty());
        assert!(client.store.overlay.ui_request("c1").is_some());
        // The layer asks for the wake-up at its deadline; the draw then ticks it and it answers No, unprompted.
        let (_, effects) = pump(
            &mut client,
            &clock,
            &mut terminal,
            &frames,
            &mut draws,
            Duration::from_secs(3),
        )
        .await;
        let answers: Vec<_> = effects
            .into_iter()
            .filter_map(|effect| match effect {
                Effect::Send(ClientFrame::UiResponse { response }) => Some(response),
                _ => None,
            })
            .collect();
        assert_eq!(answers.len(), 1, "one answer at the deadline");
        assert_eq!(answers[0].id, "c1");
        assert_eq!(
            answers[0].answer,
            crate::protocol::UiAnswer::Confirmed(false),
            "a timeout answers No"
        );
        assert!(client.store.overlay.ui_request("c1").is_none());
    }

    #[test]
    fn keys_send_keypress_activity_at_most_once_a_second() {
        let mut client = demo_client();
        client.store.session.link = crate::store::Link::Connected;
        let key = || Event::Key(KeyEvent::new(KeyCode::Char('a'), KeyModifiers::NONE));
        let t0 = Instant::now();
        let count = |client: &mut Client| {
            client
                .effects
                .drain(..)
                .filter(|effect| matches!(effect, Effect::Send(ClientFrame::KeypressActivity)))
                .count()
        };
        client.batch(Vec::new(), vec![key(), key()], t0);
        assert_eq!(count(&mut client), 1);
        client.batch(Vec::new(), vec![key()], t0 + Duration::from_millis(400));
        assert_eq!(count(&mut client), 0);
        client.batch(Vec::new(), vec![key()], t0 + Duration::from_millis(1100));
        assert_eq!(count(&mut client), 1);
    }

    #[test]
    fn the_host_theme_and_colour_mode_rebuild_the_theme() {
        let mut client = demo_client();
        let before = client.theme.fg(crate::theme::Token::Accent);
        let mut meta = json!({ "type": "host.meta", "protocol": 2, "version": "1", "cwd": "/w",
            "theme": { "name": "custom", "appearance": "dark", "colors": {} },
            "terminal": { "colorMode": "256color" } });
        let mut colors = serde_json::Map::new();
        for token in crate::theme::Token::ALL {
            colors.insert(token.name().to_string(), json!("#102030"));
        }
        meta["theme"]["colors"] = serde_json::Value::Object(colors);
        client.apply(vec![host(meta)]);
        assert_eq!(client.theme.name, "custom");
        assert_ne!(client.theme.fg(crate::theme::Token::Accent), before);
        assert_eq!(client.theme.mode, ColorMode::Ansi256);
    }

    /// The e2e run submitted a prompt while scrolled up and the reply streamed out of view (`↓ New output · 38 rows
    /// below`): sending a line goes back to the newest output.
    #[test]
    fn sending_a_line_jumps_back_to_the_newest_output() {
        let mut client = demo_client();
        let mut terminal = Terminal::new(TestBackend::new(80, 14)).unwrap();
        let t0 = Instant::now();
        let at = |seconds: u64| t0 + Duration::from_secs(seconds);
        let key = |code: KeyCode| Event::Key(KeyEvent::new(code, KeyModifiers::NONE));
        let mut draw = |client: &mut Client, now: Instant| {
            let _ = terminal.draw(|frame| {
                client.render(frame, now, 0.0);
            });
        };
        draw(&mut client, at(0));
        client.batch(Vec::new(), vec![key(KeyCode::PageUp)], at(1));
        draw(&mut client, at(1));
        assert!(
            !client.view.transcript.scroll.follow,
            "PageUp leaves the bottom"
        );
        // Keys a second apart: not a paste burst, so Enter sends.
        client.batch(Vec::new(), vec![key(KeyCode::Char('h'))], at(2));
        client.batch(Vec::new(), vec![key(KeyCode::Char('i'))], at(3));
        client.batch(Vec::new(), vec![key(KeyCode::Enter)], at(4));
        assert!(client.store.editor.is_empty(), "the line was sent");
        // Scroll requests apply at the next draw.
        draw(&mut client, at(4));
        assert!(client.view.transcript.scroll.follow);
    }

    /// Regular mode on a 20-row, 60-column terminal with a scrollback: the demo transcript, drawn through `inline::Inline`.
    fn inline_demo() -> (Client, inline::Inline, vt100::Parser) {
        let mut client = demo_client();
        client.view.inline = Some(ui::inline::InlineView::default());
        client.apply(vec![Action::Resize { cols: 60, rows: 20 }]);
        let size =
            |value: u16| std::num::NonZeroU16::new(value).unwrap_or(std::num::NonZeroU16::MIN);
        let mut parser = vt100::Parser::new(size(20), size(60), 10_000);
        parser.process(b"$ octocode --tui-mode regular\r\n");
        (client, inline::Inline::new(60, 20), parser)
    }

    fn inline_frame(
        client: &mut Client,
        inline: &mut inline::Inline,
        parser: &mut vt100::Parser,
        resized: Option<(u16, u16)>,
    ) {
        let (bytes, _) = inline.draw(client, resized, true, true, Instant::now(), wall_ms());
        parser.process(&bytes);
    }

    #[test]
    fn regular_mode_writes_finished_cells_to_scrollback_once_below_the_shell_line() {
        let (mut client, mut inline, mut parser) = inline_demo();
        inline_frame(&mut client, &mut inline, &mut parser, None);
        inline_frame(&mut client, &mut inline, &mut parser, None);
        let lines = crate::terminal::inline::tests::all_lines(&mut parser);
        let text = lines.join("\n");
        assert!(!parser.screen().alternate_screen());
        assert_eq!(
            lines.first().map(String::as_str),
            Some("$ octocode --tui-mode regular")
        );
        assert_eq!(text.matches("Show me a tool card").count(), 1, "{text}");
        assert!(parser.screen().scrollback() == 0);
        assert!(
            lines.len() > 20,
            "finished cells scrolled into scrollback: {text}"
        );
    }

    /// A reply streamed word by word with no newline (so no line is ever complete) shows each word in regular mode as
    /// soon as the next frame draws, and none of it is committed to scrollback while it streams.
    #[test]
    fn regular_mode_shows_a_streaming_partial_line_live() {
        let (mut client, mut inline, mut parser) = inline_demo();
        inline_frame(&mut client, &mut inline, &mut parser, None);
        client.apply(vec![event(
            1,
            json!({ "type": "message.started", "message": {
                "id": "live", "role": "assistant", "text": "", "complete": false, "order": 900,
                "status": "streaming", "content": [{ "id": "c", "type": "text", "text": "" }] } }),
        )]);
        let mut sent = String::new();
        for index in 0..8 {
            let word = format!("zq{index} ");
            client.apply(vec![event(
                2 + index,
                json!({ "type": "message.delta", "messageId": "live", "delta": word,
                    "block": { "index": 0, "length": sent.len() } }),
            )]);
            sent.push_str(&word);
            inline_frame(&mut client, &mut inline, &mut parser, None);
            let text = crate::terminal::inline::tests::all_lines(&mut parser).join("\n");
            assert!(
                text.contains(&format!("zq{index}")),
                "word {index} is on screen after its frame:\n{text}"
            );
        }
        let text = crate::terminal::inline::tests::all_lines(&mut parser).join("\n");
        assert_eq!(text.matches("zq0 ").count(), 1, "drawn once: {text}");
    }

    #[test]
    fn regular_mode_replays_at_the_new_width_after_a_resize() {
        let (mut client, mut inline, mut parser) = inline_demo();
        inline_frame(&mut client, &mut inline, &mut parser, None);
        let size =
            |value: u16| std::num::NonZeroU16::new(value).unwrap_or(std::num::NonZeroU16::MIN);
        parser.screen_mut().set_size(size(20), size(40));
        client.apply(vec![Action::Resize { cols: 40, rows: 20 }]);
        inline_frame(&mut client, &mut inline, &mut parser, Some((40, 20)));
        let lines = crate::terminal::inline::tests::all_lines(&mut parser);
        let text = lines.join("\n");
        assert_eq!(text.matches("Show me a tool card").count(), 1, "{text}");
        assert!(
            lines.iter().all(|line| crate::text::str_width(line) <= 40),
            "{text}"
        );
    }

    #[test]
    fn regular_mode_exit_keeps_the_transcript_and_erases_the_editor() {
        let (mut client, mut inline, mut parser) = inline_demo();
        inline_frame(&mut client, &mut inline, &mut parser, None);
        let before = crate::terminal::inline::tests::all_lines(&mut parser);
        let bytes = inline.finish(&mut client, Instant::now(), wall_ms());
        parser.process(&bytes);
        let after = crate::terminal::inline::tests::all_lines(&mut parser);
        assert!(after.len() < before.len(), "the live area is gone");
        let text = after.join("\n");
        assert_eq!(text.matches("Show me a tool card").count(), 1, "{text}");
        // The shell's prompt goes on the line after the transcript.
        let (row, col) = parser.screen().cursor_position();
        assert_eq!(col, 0);
        let below = parser
            .screen()
            .rows(0, 60)
            .skip(usize::from(row))
            .collect::<Vec<_>>();
        assert!(below.iter().all(|line| line.trim().is_empty()), "{below:?}");
    }

    #[test]
    fn a_notice_draws_exactly_one_mark_through_the_regular_mode_path() {
        use crate::store::transcript::NoticeLevel;
        const MARKS: [char; 3] = ['⚠', '✗', '✓'];
        let (mut client, mut inline, mut parser) = inline_demo();
        for (level, mark, text) in [
            (NoticeLevel::Warning, '⚠', "disk is nearly full"),
            (NoticeLevel::Error, '✗', "server demo failed"),
            (NoticeLevel::Success, '✓', "reloaded 3 skills"),
        ] {
            client.store.transcript.push_notice(level, text);
            inline_frame(&mut client, &mut inline, &mut parser, None);
            let bytes = inline.finish(&mut client, Instant::now(), wall_ms());
            parser.process(&bytes);
            let lines = crate::terminal::inline::tests::all_lines(&mut parser);
            let drawn: Vec<&String> = lines.iter().filter(|line| line.contains(text)).collect();
            assert_eq!(drawn.len(), 1, "{text} drawn once: {lines:?}");
            let row = drawn[0].trim_start();
            assert_eq!(row, format!("{mark} {text}"), "one mark, then the text");
            assert_eq!(
                row.chars().filter(|ch| MARKS.contains(ch)).count(),
                1,
                "{row}"
            );
            // A fresh screen per level keeps the next assertion about its own row.
            let (next, next_inline, next_parser) = inline_demo();
            (client, inline, parser) = (next, next_inline, next_parser);
        }
    }

    #[test]
    fn the_exit_transcript_stacks_notices_without_blank_rows() {
        let mut client = demo_client();
        client
            .store
            .transcript
            .push_notice(crate::store::transcript::NoticeLevel::Info, "first notice");
        client
            .store
            .transcript
            .push_notice(crate::store::transcript::NoticeLevel::Info, "second notice");
        let text = exit_transcript(&client.store, &client.theme, 80);
        let rows: Vec<&str> = text.lines().collect();
        let Some(first) = rows.iter().position(|row| row.contains("first notice")) else {
            panic!("{text}");
        };
        assert!(rows[first + 1].contains("second notice"), "{text}");
        assert!(rows[first - 1].trim().is_empty(), "blank row above: {text}");
    }

    #[test]
    fn the_exit_transcript_prints_the_visible_rows() {
        let client = demo_client();
        let text = exit_transcript(&client.store, &client.theme, 80);
        assert!(text.contains("Show me a tool card"), "{text}");
        assert!(text.contains("Demo transcript"), "{text}");
        assert!(!text.contains('\u{1b}'), "plain rows");
        assert!(!text.contains(EXIT_TRANSCRIPT_OMITTED));
    }

    #[test]
    fn a_long_exit_transcript_keeps_its_last_4000_rows_after_a_marker() {
        let mut client = demo_client();
        let long = (0..5000)
            .map(|line| format!("line {line}"))
            .collect::<Vec<_>>()
            .join("\n");
        client.apply(vec![event(
            1,
            json!({ "type": "message.started", "message": { "id": "long", "role": "user", "text": long,
                "complete": true, "order": 50, "content": [{ "id": "c", "type": "text", "text": long }] } }),
        )]);
        let text = exit_transcript(&client.store, &client.theme, 80);
        let rows: Vec<&str> = text.lines().collect();
        assert_eq!(rows.len(), EXIT_TRANSCRIPT_MAX_LINES + 1);
        assert_eq!(rows[0], EXIT_TRANSCRIPT_OMITTED);
        assert!(rows.iter().any(|row| row.contains("line 4999")));
        assert!(
            !rows.iter().any(|row| row.contains("Show me a tool card")),
            "the oldest rows are cut"
        );
    }

    #[test]
    fn a_resize_applies_its_size_only_when_its_debounce_ran_out() {
        let mut client = demo_client();
        client.apply(vec![Action::Resize { cols: 80, rows: 24 }]);
        client
            .view
            .transcript
            .selection
            .start(crate::ui::transcript::selection::Point {
                cell: crate::store::CellId::Message("m1".to_string()),
                row: 0,
                col: 2,
            });
        let t0 = Instant::now();
        let at = |ms: u64| t0 + Duration::from_millis(ms);
        // A key in the same batch draws at once; the resize keeps its own deadline.
        let key = Event::Key(KeyEvent::new(KeyCode::Char('a'), KeyModifiers::NONE));
        let batch = client.batch(Vec::new(), vec![Event::Resize(100, 30), key], t0);
        assert_eq!(batch.redraw, Redraw::Now);
        assert_eq!(batch.resize, Some(timing::RESIZE_LONE));
        // Frames inside the burst keep the drawn size.
        assert_eq!(client.due_resize(at(5)), None);
        assert_eq!((client.store.app.cols, client.store.app.rows), (80, 24));
        assert!(client.view.transcript.selection.anchor.is_some());
        client.batch(Vec::new(), vec![Event::Resize(110, 31)], at(8));
        assert_eq!(client.due_resize(at(11)), None);
        // The burst's frame draws at the latest size; the selection, kept in rows of the old width, is dropped.
        assert_eq!(client.due_resize(at(12)), Some((110, 31)));
        assert_eq!((client.store.app.cols, client.store.app.rows), (110, 31));
        assert!(client.view.transcript.selection.anchor.is_none());
        assert_eq!(client.due_resize(at(500)), None, "taken once");
    }

    /// The frame requester keeps only its earliest deadline: a key's frame drawn inside the resize debounce must not
    /// swallow the later frame that shows the new size.
    /// The text on the test terminal's screen.
    fn screen_text(terminal: &Terminal<TestBackend>) -> String {
        let buffer = terminal.backend().buffer();
        buffer
            .content()
            .chunks(usize::from(buffer.area.width))
            .map(|row| {
                row.iter()
                    .map(ratatui::buffer::Cell::symbol)
                    .collect::<String>()
            })
            .collect::<Vec<_>>()
            .join("\n")
    }

    /// A reply streamed word by word, 20 ms apart, as the host sends it (`message.delta` with a `block`): each word
    /// is on the screen within a few frames' time of arriving, and the screen redraws at a bounded rate.
    #[tokio::test(start_paused = true)]
    async fn streamed_words_reach_the_screen_as_they_arrive() {
        let clock = Clock::new();
        let mut client = demo_client();
        let mut terminal = Terminal::new(TestBackend::new(100, 30)).unwrap();
        let (frames, mut draws) = FrameRequester::start();
        let sequence = client
            .store
            .session
            .cursor
            .as_ref()
            .map_or(0, |cursor| cursor.sequence);
        let (now, _) = clock.now();
        let started = event(
            sequence + 1,
            json!({ "type": "message.started", "message": {
                "id": "live", "role": "assistant", "text": "", "complete": false, "order": 900,
                "status": "streaming", "content": [{ "id": "c", "type": "text", "text": "" }] } }),
        );
        let batch = client.batch(vec![started], Vec::new(), now);
        assert!(batch.stream, "a host frame asks for a streamed frame");
        frames.schedule_stream();
        let mut sent = String::new();
        let mut arrived: Vec<(String, Duration)> = Vec::new();
        let mut shown: Vec<Option<Duration>> = vec![None; 50];
        let mut draw_count = 0;
        let begin = tokio::time::Instant::now();
        for index in 0..50 {
            let word = format!("w{index:02} ");
            let (now, _) = clock.now();
            let at = tokio::time::Instant::now() - begin;
            let action = event(
                sequence + 2 + index as u64,
                json!({ "type": "message.delta", "messageId": "live", "delta": word,
                    "block": { "index": 0, "length": sent.len() } }),
            );
            sent.push_str(&word);
            arrived.push((word.clone(), at));
            let batch = client.batch(vec![action], Vec::new(), now);
            if batch.stream {
                frames.schedule_stream();
            }
            let deadline = tokio::time::Instant::now() + Duration::from_millis(20);
            while let Ok(Some(())) = tokio::time::timeout_at(deadline, draws.recv()).await {
                draw_count += 1;
                let (now, wall) = clock.now();
                let mut drawn = Drawn::default();
                let _ = terminal.draw(|frame| drawn = client.render(frame, now, wall));
                frames.drawn();
                client.request_after_draw(&frames, &drawn, now);
                let text = screen_text(&terminal);
                let when = tokio::time::Instant::now() - begin;
                for (seen, (word, _)) in arrived.iter().enumerate() {
                    if shown[seen].is_none() && text.contains(word.trim()) {
                        shown[seen] = Some(when);
                    }
                }
            }
        }
        // Let the last frame draw.
        let _ = tokio::time::timeout(Duration::from_millis(200), draws.recv()).await;
        let (now, wall) = clock.now();
        let _ = terminal.draw(|frame| {
            client.render(frame, now, wall);
        });
        let text = screen_text(&terminal);
        assert!(text.contains("w49"), "the last word is on screen:\n{text}");
        let when = tokio::time::Instant::now() - begin;
        for (seen, (word, _)) in arrived.iter().enumerate() {
            if shown[seen].is_none() && text.contains(word.trim()) {
                shown[seen] = Some(when);
            }
        }
        let lags: Vec<Duration> = arrived
            .iter()
            .zip(&shown)
            .map(|((_, at), shown)| shown.map_or(Duration::MAX, |shown| shown.saturating_sub(*at)))
            .collect();
        let worst = lags.iter().max().copied().unwrap();
        assert!(
            worst <= Duration::from_millis(100),
            "a word reaches the screen within 100 ms of arriving: worst {worst:?} over {draw_count} draws"
        );
        assert!(
            draw_count <= 45,
            "redraws stay bounded: {draw_count} draws in 1 s"
        );
    }

    #[tokio::test(start_paused = true)]
    async fn a_frame_drawn_inside_the_resize_debounce_still_leaves_the_resize_its_frame() {
        let clock = Clock::new();
        let mut client = demo_client();
        client.apply(vec![Action::Resize { cols: 80, rows: 24 }]);
        let mut terminal = Terminal::new(TestBackend::new(80, 24)).unwrap();
        let (frames, mut draws) = FrameRequester::start();
        let (now, _) = clock.now();
        let key = Event::Key(KeyEvent::new(KeyCode::Char('a'), KeyModifiers::NONE));
        let batch = client.batch(Vec::new(), vec![Event::Resize(100, 30), key], now);
        if let Some(delay) = batch.resize {
            frames.schedule_frame_in(delay);
        }
        frames.schedule_frame();
        let (drawn, _) = pump(
            &mut client,
            &clock,
            &mut terminal,
            &frames,
            &mut draws,
            Duration::from_secs(1),
        )
        .await;
        assert_eq!(
            (client.store.app.cols, client.store.app.rows),
            (100, 30),
            "the resize drew at its deadline ({drawn} draws)"
        );
        assert_eq!(
            drawn, 2,
            "the key's frame at the old size, then the resize's"
        );
    }

    #[test]
    fn a_host_theme_that_does_not_load_says_so() {
        let mut client = demo_client();
        let before = client.theme.name.clone();
        client.apply(vec![host(json!({ "type": "host.meta", "protocol": 2, "version": "1", "cwd": "/w",
            "theme": { "name": "bad/name", "appearance": "dark", "colors": { "accent": "#102030" } } }))]);
        assert_eq!(
            client.theme.name, before,
            "the built-in theme (no `--theme` here) draws instead"
        );
        // New terminal colours rebuild the theme without saying it again.
        client.set_terminal_colors(TerminalColors {
            background: Some(crate::theme::oklab::Rgb(1, 2, 3)),
            ..TerminalColors::default()
        });
        let notices: Vec<String> = client
            .store
            .transcript
            .cells()
            .iter()
            .filter_map(|cell| match &cell.body {
                crate::store::transcript::CellBody::Notice(notice) => Some(notice.text.clone()),
                _ => None,
            })
            .collect();
        let invalid = notices
            .iter()
            .filter(|text| text.starts_with("Invalid theme \"bad/name\":"))
            .count();
        assert_eq!(invalid, 1, "said once: {notices:?}");
    }

    /// The host builds the system theme from the terminal's colours: they go in `hello`, and in `terminal.appearance`
    /// also when only they changed (a re-probe on focus-in), never when nothing moved.
    #[test]
    fn the_terminal_colours_go_to_the_host_in_hello_and_when_only_they_change() {
        use crate::protocol::{Appearance, TerminalColorsWire};
        use crate::theme::oklab::Rgb;
        let sent = |client: &mut Client| -> Vec<ClientFrame> {
            client
                .effects
                .drain(..)
                .filter_map(|effect| match effect {
                    Effect::Send(frame) => Some(frame),
                    _ => None,
                })
                .collect()
        };
        let mut client = Client::new(Store::new(), ColorMode::TrueColor, None);
        let mut palette = [Rgb(0, 0, 0); probe::PALETTE_SIZE];
        palette[1] = Rgb(0xcd, 0, 0);
        let dark = TerminalColors {
            foreground: Some(Rgb(0xdd, 0xdd, 0xdd)),
            background: Some(Rgb(0x14, 0x14, 0x14)),
            palette: Some(palette),
            scheme: None,
        };
        assert!(client.set_terminal_colors(dark));
        client.apply(vec![Action::Connected]);
        let hello = sent(&mut client).into_iter().find_map(|frame| match frame {
            ClientFrame::Hello { terminal, .. } => terminal,
            _ => None,
        });
        let colors = hello
            .and_then(|terminal| terminal.colors)
            .unwrap_or_default();
        assert_eq!(colors.foreground.as_deref(), Some("#dddddd"));
        assert_eq!(colors.background.as_deref(), Some("#141414"));
        let palette = colors.palette.unwrap_or_default();
        assert_eq!((palette.len(), palette[1].as_str()), (16, "#cd0000"));

        let darker = TerminalColors {
            background: Some(Rgb(0, 0, 0)),
            ..dark
        };
        client.set_terminal_colors(darker);
        let frames = sent(&mut client);
        assert!(
            frames.iter().any(|frame| matches!(frame,
                ClientFrame::TerminalAppearance { appearance: Appearance::Dark, colors: Some(TerminalColorsWire { background: Some(background), .. }) }
                    if background == "#000000")),
            "the same appearance with its new colours: {frames:?}"
        );
        client.set_terminal_colors(darker);
        assert!(sent(&mut client).is_empty(), "nothing moved, nothing sent");
    }

    /// `terminal.appearance` says `dark` or `light` only: a terminal whose background stays unknown sends no frame,
    /// whatever else it reports, and `unknown` is not a value the frame can carry.
    #[test]
    fn an_unknown_appearance_sends_no_terminal_appearance_frame() {
        use crate::protocol::ProbedAppearance;
        use crate::theme::oklab::Rgb;
        let mut client = Client::new(Store::new(), ColorMode::TrueColor, None);
        let silent = TerminalColors {
            foreground: None,
            background: None,
            palette: None,
            scheme: None,
        };
        client.set_terminal_colors(silent);
        client.apply(vec![Action::Connected]);
        let hello = client.effects.drain(..).find_map(|effect| match effect {
            Effect::Send(ClientFrame::Hello { terminal, .. }) => terminal,
            _ => None,
        });
        assert_eq!(
            hello.map(|terminal| terminal.appearance),
            Some(ProbedAppearance::Unknown),
            "hello says the probe timed out"
        );

        // A re-probe answers the foreground only: the colours moved, the background is still unknown.
        let foreground_only = TerminalColors {
            foreground: Some(Rgb(0xdd, 0xdd, 0xdd)),
            ..silent
        };
        client.set_terminal_colors(foreground_only);
        assert!(
            !client.effects.iter().any(|effect| matches!(
                effect,
                Effect::Send(ClientFrame::TerminalAppearance { .. })
            )),
            "{:?}",
            client.effects
        );
        let unknown = serde_json::json!({ "type": "terminal.appearance", "appearance": "unknown" });
        assert!(serde_json::from_value::<ClientFrame>(unknown).is_err());
    }

    /// A client holding a 5,000-cell session (the demo transcript of Markdown, code, diffs and tool cards, repeated),
    /// its newest reply `giant_lines` lines of Markdown longer, drawn at 120x40 until every height is known.
    fn long_session_client(terminal: &mut Terminal<TestBackend>, giant_lines: usize) -> Client {
        let mut store = Store::new();
        store.app.demo = true;
        let mut client = Client::new(store, ColorMode::TrueColor, None);
        client.apply(vec![Action::Connected]);
        let mut frames = demo::long_session_frames(1_000);
        if giant_lines > 0
            && let Some(snapshot) = frames.last_mut()
            && let Some(reply) = snapshot["snapshot"]["messages"]
                .as_array_mut()
                .and_then(|messages| messages.last_mut())
        {
            let text: String = (0..giant_lines)
                .map(|line| {
                    format!("- line {line} of a long reply with `code` and **bold** words\n")
                })
                .collect();
            reply["content"][1]["text"] = json!(text);
        }
        client.apply(
            frames
                .into_iter()
                .map(|frame| {
                    let line = frame.to_string();
                    match decode_host_line(&line) {
                        Ok(frame) => Action::Host(frame),
                        Err(error) => panic!("frame did not decode: {error}"),
                    }
                })
                .collect(),
        );
        assert!(
            client.store.transcript.cells().len() >= 5_000,
            "a 5,000-cell session"
        );
        client.effects.clear();
        let now = Instant::now();
        for _ in 0..400 {
            let _ = terminal.draw(|frame| {
                client.render(frame, now, 0.0);
            });
        }
        client
    }

    /// Mouse selection on a long session through the loop's real path (input batch, pointer router, whole-UI draw):
    /// `cargo test --release -p octocode-tui selection_drag_frame_cost -- --ignored --nocapture`.
    #[test]
    #[ignore = "measurement, run explicitly"]
    fn selection_drag_frame_cost_on_a_5000_cell_session() {
        measure_drag("5000 cells", 0);
        measure_drag("5000 cells + a 20,000-line reply", 20_000);
    }

    fn measure_drag(label: &str, giant_lines: usize) {
        use ratatui::crossterm::event::{MouseButton, MouseEvent, MouseEventKind};
        let mouse = |kind: MouseEventKind, column: u16, row: u16| {
            Event::Mouse(MouseEvent {
                kind,
                column,
                row,
                modifiers: KeyModifiers::NONE,
            })
        };
        let mut terminal = Terminal::new(TestBackend::new(120, 40)).unwrap();
        let mut client = long_session_client(&mut terminal, giant_lines);
        let draw = |client: &mut Client, terminal: &mut Terminal<TestBackend>, now: Instant| {
            let start = Instant::now();
            let _ = terminal.draw(|frame| {
                client.render(frame, now, 0.0);
            });
            start.elapsed()
        };
        let t0 = Instant::now();
        let mut still = Duration::ZERO;
        for index in 0..200 {
            still += draw(
                &mut client,
                &mut terminal,
                t0 + Duration::from_millis(index),
            );
        }
        // Press, then drag back and forth over the rows in view; one motion event per frame (the coalesced case).
        let now = t0 + Duration::from_secs(1);
        client.batch(
            Vec::new(),
            vec![mouse(MouseEventKind::Down(MouseButton::Left), 5, 5)],
            now,
        );
        draw(&mut client, &mut terminal, now);
        let mut handle = Duration::ZERO;
        let mut drag = Duration::ZERO;
        let frames = 200u32;
        let mut changed = 0usize;
        for index in 0..frames {
            let now = now + Duration::from_millis(u64::from(index) * 16 + 16);
            let row = 6 + u16::try_from(index % 25).unwrap();
            let start = Instant::now();
            client.batch(
                Vec::new(),
                vec![mouse(MouseEventKind::Drag(MouseButton::Left), 40, row)],
                now,
            );
            handle += start.elapsed();
            let before = terminal.backend().buffer().clone();
            drag += draw(&mut client, &mut terminal, now);
            changed += before.diff(terminal.backend().buffer()).len();
        }
        // Held above the top edge: the view auto-scrolls up through the history and the selection grows with it.
        let held = now + Duration::from_secs(5);
        client.batch(
            Vec::new(),
            vec![mouse(MouseEventKind::Drag(MouseButton::Left), 40, 0)],
            held,
        );
        let mut scroll = Duration::ZERO;
        let mut slowest = Duration::ZERO;
        let ticks = 300u32;
        for index in 0..ticks {
            let elapsed = draw(
                &mut client,
                &mut terminal,
                held + Duration::from_millis(u64::from(index) * 40),
            );
            slowest = slowest.max(elapsed);
            scroll += elapsed;
        }
        let end = held + Duration::from_secs(60);
        let start = Instant::now();
        client.batch(
            Vec::new(),
            vec![mouse(MouseEventKind::Up(MouseButton::Left), 40, 0)],
            end,
        );
        let release = start.elapsed();
        let copied = client.effects.iter().find_map(|effect| match effect {
            Effect::CopyToClipboard(text) => Some(text.len()),
            _ => None,
        });
        assert!(
            client.view.transcript.selection.anchor.is_some(),
            "the drag selected"
        );
        let after = draw(&mut client, &mut terminal, end);
        eprintln!(
            "{label} 120x40: still frame {:?}; drag: handle {:?}/event, draw {:?}/frame, {} cells changed/frame; \
             auto-scroll drag: draw {:?}/frame, slowest {slowest:?}; release {release:?} (copied {copied:?} bytes); \
             first frame after release {after:?}",
            still / 200,
            handle / frames,
            drag / frames,
            changed / frames as usize,
            scroll / ticks,
        );
    }
}
