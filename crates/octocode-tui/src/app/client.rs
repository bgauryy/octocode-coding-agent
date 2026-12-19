//! `Client`: the loop minus the terminal.

use super::*;

/// The client without its terminal.
pub struct Client {
    pub store: Store,
    pub view: ViewState,
    /// The resize debounce and the wheel-as-arrows detector.
    pub timing: timing::InputTiming,
    /// Frame draw duration samples and redraw count for `terminal_diagnostics`.
    pub frame_timing: diagnostics::FrameTiming,
    pub theme: Theme,
    /// Effects to run before the loop waits again.
    pub effects: Vec<Effect>,
    /// Raw bytes for the terminal (the kitty image deletion of a session switch).
    pub writes: Vec<String>,
    pub decor: TerminalDecor,
    /// The colour mode detected from the environment, for `--demo` and before `host.meta.terminal.colorMode`.
    pub(super) detected: ColorMode,
    /// `--theme`, for `--demo` and before `host.meta.theme`.
    pub(super) theme_file: Option<Value>,
    /// Built-in theme name from settings (`octocode-light` / `octocode-dark`), before `host.meta.theme`.
    pub initial_theme_name: Option<String>,
    /// The size of the last resize and when its frame is due: until then frames keep the drawn size.
    pending_resize: Option<(u16, u16, Instant)>,
    theme_rev: u64,
    colors_rev: u64,
    session_rev: u64,
    /// Regular mode: the theme or the session changed, so scrollback is written again (`inline::draw`).
    pub inline_replay: bool,
    /// Frames in a row whose draw panicked, and the last such kind (`fault_key`): a frame that fails is skipped, shown as an
    /// error row and noticed once; past `MAX_RENDER_FAULTS` in a row the panic is real (`render_failed`).
    render_faults: u32,
    render_error: Option<String>,
    last_render_fault: Option<String>,
    /// The crash log a contained render panic is written to; unset (nothing is written) until the event loop sets it.
    pub crash_log: Option<std::path::PathBuf>,
}

/// The kind of a render panic: its message with the numbers (indices, sizes, addresses) that change from frame to
/// frame folded away, so one failure is one kind however its message varies.
fn fault_key(message: &str) -> String {
    let mut key = String::with_capacity(message.len());
    let mut in_number = false;
    for ch in message.chars() {
        if ch.is_ascii_hexdigit() && (in_number || ch.is_ascii_digit()) {
            if !in_number {
                key.push('#');
            }
            in_number = true;
        } else if in_number && matches!(ch, 'x' | 'X') {
            // The `x` of `0x..` stays in the number.
        } else {
            in_number = false;
            key.push(ch);
        }
    }
    key
}

/// Consecutive failed frames the client survives before treating the panic as fatal.
const MAX_RENDER_FAULTS: u32 = 30;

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
            frame_timing: diagnostics::FrameTiming::default(),
            theme,
            effects: Vec::new(),
            writes: Vec::new(),
            decor: TerminalDecor::default(),
            detected,
            theme_file,
            initial_theme_name: None,
            pending_resize: None,
            inline_replay: false,
            render_faults: 0,
            render_error: None,
            last_render_fault: None,
            crash_log: None,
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
    pub(super) fn rebuild_theme(&mut self, report: bool) {
        let (mut theme, failure) = build_theme(&self.store, self.detected, self.theme_file.as_ref());
        if self.store.session.meta.theme.is_none()
            && self.theme_file.is_none()
            && let Some(initial) = read_initial_theme(self.initial_theme_name.as_deref(), self.detected)
        {
            theme = initial;
        }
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
        let area = frame.area();
        let drawn = self.render_with(now, |client| {
            ui::draw(
                frame,
                &client.store,
                &client.theme,
                &mut client.view,
                now,
                wall,
            )
        });
        self.paint_render_error(frame.buffer_mut(), area);
        drawn
    }

    /// One frame into `buf` (regular mode's live area), with the same deadlines and image fetches as `render`.
    pub fn render_buffer(
        &mut self,
        area: ratatui::layout::Rect,
        buf: &mut ratatui::buffer::Buffer,
        now: Instant,
        wall: f64,
    ) -> Drawn {
        let drawn = self.render_with(now, |client| {
            ui::render_root(
                &client.store,
                &client.theme,
                &mut client.view,
                area,
                buf,
                now,
                wall,
            )
        });
        self.paint_render_error(buf, area);
        drawn
    }

    /// The failed frame's message on the last row of `area`, over whatever part of the frame was drawn.
    pub(super) fn paint_render_error(
        &mut self,
        buf: &mut ratatui::buffer::Buffer,
        area: ratatui::layout::Rect,
    ) {
        let Some(message) = self.render_error.take() else {
            return;
        };
        if area.width == 0 || area.height == 0 {
            return;
        }
        let text = format!(
            " Octocode hit an internal drawing error and skipped this frame: {message} — resize terminal or press Ctrl+C"
        );
        let style = self.theme.bold(crate::theme::Token::Error);
        let row = area.y + area.height - 1;
        buf.set_style(
            ratatui::layout::Rect::new(area.x, row, area.width, 1),
            style,
        );
        buf.set_stringn(area.x, row, text, usize::from(area.width), style);
    }

    /// A frame's draw panicked (`terminal::contain`): the frame is skipped, its message is shown on the last row, and the
    /// first failure of a kind is also noticed in the transcript and written to stderr (which the launcher prints after
    /// the terminal is restored). The view may be half updated, so a panic that repeats `MAX_RENDER_FAULTS` frames in a
    /// row is not survived: it is raised again for the panic hook, which restores the terminal and ends the process.
    // The repeated panic is deliberate: the panic hook restores the terminal and ends the process.
    #[allow(clippy::panic)]
    fn render_failed(&mut self, message: String, drawn: &mut Drawn) {
        self.render_faults += 1;
        if self.render_faults >= MAX_RENDER_FAULTS {
            panic!("the frame failed {MAX_RENDER_FAULTS} times in a row: {message}");
        }
        // The alternate screen is up, so nothing is printed here: the notice, the row and the crash log say it.
        let key = fault_key(&message);
        if self.last_render_fault.as_deref() != Some(key.as_str()) {
            self.store.notice(
                NoticeLevel::Error,
                format!("A frame failed to draw and was skipped: {message}. Logged to fix later."),
            );
            self.record_render_panic(&message);
            self.last_render_fault = Some(key);
            // The notice is a change to show.
            drawn.changed = true;
        }
        self.render_error = Some(message);
    }

    /// The first panic of a kind goes to the crash log (`recovered`, boundary `tui-render`); a failure to write it is said.
    fn record_render_panic(&self, message: &str) {
        let Some(path) = &self.crash_log else {
            return;
        };
        let record = crate::crash_log::recovered_record(
            "tui-render",
            message,
            self.store.session_id(),
            &std::env::current_dir()
                .map(|dir| dir.display().to_string())
                .unwrap_or_default(),
            std::time::SystemTime::now(),
        );
        if let Err(error) = crate::crash_log::append(path, record) {
            eprintln!("octocode-tui: the crash log could not be written: {error}");
        }
    }

    pub(super) fn render_with(
        &mut self,
        now: Instant,
        draw: impl FnOnce(&mut Self) -> DrawReport,
    ) -> Drawn {
        let metrics = self.store.debug.enabled().then(|| {
            (
                Instant::now(),
                self.view.transcript.cache.builds,
                self.view.transcript.cache.repaints,
                self.view.transcript.rebuilds,
            )
        });
        self.store.now = now;
        let mut drawn = Drawn::default();
        let ticked = self.view.layers.tick(now, &self.store);
        if !ticked.is_empty() {
            drawn.changed = true;
            self.apply(ticked);
        }
        let frame_started = Instant::now();
        match crate::terminal::contain(|| draw(self)) {
            Ok(report) => {
                drawn.report = report;
                self.render_faults = 0;
                self.last_render_fault = None;
            }
            Err(message) => {
                self.render_failed(message, &mut drawn);
                return drawn;
            }
        }
        self.frame_timing.record(frame_started.elapsed());
        if let Some((started, builds, repaints, rebuilds)) = metrics {
            self.store.debug.record("render.frame", || {
                vec![
                    ("renderUs", started.elapsed().as_micros().to_string()),
                    ("cells", self.store.transcript.cells().len().to_string()),
                    (
                        "visibleCells",
                        self.view.transcript.visible_ids.len().to_string(),
                    ),
                    (
                        "layoutBuilds",
                        (self.view.transcript.cache.builds - builds).to_string(),
                    ),
                    (
                        "layoutRepaints",
                        (self.view.transcript.cache.repaints - repaints).to_string(),
                    ),
                    (
                        "indexRebuilds",
                        (self.view.transcript.rebuilds - rebuilds).to_string(),
                    ),
                ]
            });
        }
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

#[cfg(test)]
mod render_diagnostics_tests {
    use super::*;

    #[test]
    fn frame_diagnostics_report_cost_and_counts_without_conversation_text() {
        let mut store = Store::new();
        store.transcript.push_notice(
            crate::store::NoticeLevel::Info,
            "private conversation fixture",
        );
        let (debug, lines) = crate::debug_log::testing::capture();
        store.debug = debug;
        let mut client = Client::new(store, ColorMode::default(), None);
        let area = ratatui::layout::Rect::new(0, 0, 100, 30);
        let mut buf = ratatui::buffer::Buffer::empty(area);
        client.render_buffer(area, &mut buf, Instant::now(), 0.0);
        client.store.debug.flush();
        let entries = lines();
        let frame = entries
            .iter()
            .find(|line| line.contains(" render.frame "))
            .expect("frame diagnostics");
        assert!(frame.contains("cells=1"), "{frame}");
        assert!(frame.contains("layoutBuilds="), "{frame}");
        assert!(frame.contains("indexRebuilds="), "{frame}");
        assert!(frame.contains("renderUs="), "{frame}");
        assert!(
            !entries
                .iter()
                .any(|line| line.contains("private conversation fixture"))
        );
    }

    fn client_logging_to(path: &std::path::Path) -> Client {
        let mut client = Client::new(Store::new(), ColorMode::default(), None);
        client.crash_log = Some(path.to_path_buf());
        client
    }

    #[test]
    fn a_panic_whose_message_varies_per_frame_is_noticed_and_logged_once() {
        let dir = std::env::temp_dir().join(format!("octocode-fault-key-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let path = dir.join("crashes.json");
        let mut client = client_logging_to(&path);
        let notices = |client: &Client| client.store.transcript.cells().len();
        let before = notices(&client);
        let now = Instant::now();
        for n in 0..10 {
            client.render_with(now, |_| panic!("cell {n} overflowed at 0x{n:x}"));
        }
        assert_eq!(notices(&client), before + 1, "one notice for one kind");
        let records: Vec<serde_json::Value> =
            serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
        assert_eq!(records.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_fault_key_ignores_digits_and_addresses() {
        assert_eq!(fault_key("row 12 of 40"), fault_key("row 7 of 3"));
        assert_ne!(fault_key("row 12 of 40"), fault_key("column 12 of 40"));
    }
}
