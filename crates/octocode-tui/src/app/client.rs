//! `Client`: the loop minus the terminal.

use super::*;

/// What kind of inline redraw/replay is owed on the next draw.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub enum InlineReplay {
    #[default]
    None,
    /// Theme or terminal color update: redraw the live area without emitting `\x1b[3J`.
    Redraw,
    /// Session switch: clear scrollback with `\x1b[3J` (when rows were printed) and replay from scratch.
    Reset,
}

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
    expand_all: bool,
    thinking_hidden: bool,
    /// Regular mode: whether the theme/colors or session changed (`inline::draw`).
    pub inline_replay: InlineReplay,
    /// Last successful `DrawReport::top` preserved across caught render panics so `--inline` does not expand to row 0.
    last_top: u16,
    /// Frames in a row whose draw panicked, and the last such kind (`fault_key`): a frame that fails is skipped, shown as an
    /// error row and noticed once; past `MAX_RENDER_FAULTS` in a row the client switches to a minimal fallback frame until
    /// store or viewport state changes, keeping the session alive.
    render_faults: u32,
    render_error: Option<String>,
    last_render_fault: Option<String>,
    fallback_mode: Option<FallbackMode>,
    /// The crash log a contained render panic is written to; unset (nothing is written) until the event loop sets it.
    pub crash_log: Option<std::path::PathBuf>,
}

/// Minimal fallback rendering state entered after `MAX_RENDER_FAULTS` consecutive draw panics.
#[derive(Debug, Clone, PartialEq, Eq)]
struct FallbackMode {
    reason: String,
    state_key: RenderStateKey,
}

/// Fingerprint of store and viewport state used to decide when to exit fallback mode and retry normal drawing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct RenderStateKey {
    area: (u16, u16),
    cells: usize,
    last_cell_rev: u64,
    scroll_pending: i64,
    scroll_follow: bool,
    scroll_has_jump: bool,
    session_rev: u64,
    theme_rev: u64,
    editor_rev: u64,
    streaming: bool,
    phase: u8,
}

fn short_reason(message: &str) -> String {
    let first = message.lines().next().unwrap_or(message).trim();
    const MAX_CHARS: usize = 80;
    if first.chars().count() <= MAX_CHARS {
        first.to_owned()
    } else {
        let mut out: String = first.chars().take(MAX_CHARS - 1).collect();
        out.push('…');
        out
    }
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

/// Consecutive failed frames before switching into minimal fallback frame mode.
const MAX_RENDER_FAULTS: u32 = 30;

impl Client {
    pub fn new(store: Store, detected: ColorMode, theme_file: Option<Value>) -> Self {
        let (theme, _) = build_theme(&store, detected, theme_file.as_ref());
        Self {
            theme_rev: store.app.theme_rev,
            colors_rev: store.app.colors_rev,
            session_rev: store.app.session_rev,
            expand_all: store.transcript.expand_all,
            thinking_hidden: store.transcript.thinking_hidden,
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
            inline_replay: InlineReplay::None,
            last_top: 0,
            render_faults: 0,
            render_error: None,
            last_render_fault: None,
            fallback_mode: None,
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
        let (mut theme, failure) =
            build_theme(&self.store, self.detected, self.theme_file.as_ref());
        if self.store.session.meta.theme.is_none()
            && self.theme_file.is_none()
            && let Some(initial) =
                read_initial_theme(self.initial_theme_name.as_deref(), self.detected)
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
        if self.view.inline.is_some() {
            self.store.app.inline = true;
        }
        let inline = self.store.app.inline;
        for action in actions {
            let produced = reduce(&mut self.store, action);
            if inline
                && produced
                    .iter()
                    .any(|effect| matches!(effect, Effect::SetMouseCapture(true)))
            {
                self.store.app.mouse_capture = false;
                self.effects.extend(
                    produced
                        .into_iter()
                        .filter(|effect| !matches!(effect, Effect::SetMouseCapture(true))),
                );
            } else {
                self.effects.extend(produced);
            }
        }
        self.view.layers.sync(&self.store);
        self.dispatch_requests();
        if self.store.transcript.expand_all != self.expand_all
            || self.store.transcript.thinking_hidden != self.thinking_hidden
        {
            self.expand_all = self.store.transcript.expand_all;
            self.thinking_hidden = self.store.transcript.thinking_hidden;
            if inline {
                self.inline_replay = InlineReplay::Reset;
            }
        }
        if self.store.app.theme_rev != self.theme_rev {
            self.theme_rev = self.store.app.theme_rev;
            self.colors_rev = self.store.app.colors_rev;
            self.rebuild_theme(true);
            if self.inline_replay == InlineReplay::None {
                self.inline_replay = InlineReplay::Redraw;
            }
        } else if self.store.app.colors_rev != self.colors_rev {
            self.colors_rev = self.store.app.colors_rev;
            self.rebuild_theme(false);
            if self.inline_replay == InlineReplay::None {
                self.inline_replay = InlineReplay::Redraw;
            }
        }
        if self.store.app.session_rev != self.session_rev {
            self.session_rev = self.store.app.session_rev;
            self.inline_replay = InlineReplay::Reset;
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

    /// Runs `LayerStack::tick` when a functional layer deadline (e.g. a dialog timeout) expires, independent of
    /// focus or visual animation ticks. Returns `true` if any layer emitted actions.
    pub fn tick_layers(&mut self, now: Instant) -> bool {
        self.store.now = now;
        let ticked = self.view.layers.tick(now, &self.store);
        if ticked.is_empty() {
            return false;
        }
        self.apply(ticked);
        true
    }

    /// One drained batch: host frames and effect results first, then the terminal events in order (coalesced), then
    /// one `keypress-activity` when keys arrived. Only actions that bump `store.visual_rev` (or update an open popup's
    /// file index) ask for a stream frame: `HostTick`, `SetTitle`, `KeypressActivity`, and closed-popup
    /// `RefreshFiles`/`FilesProgress` schedule `0` frames.
    pub fn batch(&mut self, actions: Vec<Action>, events: Vec<Event>, now: Instant) -> Batch {
        self.store.now = now;
        let prev_visual_rev = self.store.visual_rev;
        let popup_files_changed = self.view.popup.is_open()
            && actions.iter().any(|action| {
                matches!(
                    action,
                    Action::RefreshFiles
                        | Action::FilesProgress { .. }
                        | Action::FilesIndexed { .. }
                )
            });
        self.apply(actions);
        let mut batch = Batch {
            stream: self.store.visual_rev != prev_visual_rev || popup_files_changed,
            ..Batch::default()
        };
        let keys = events
            .iter()
            .any(|event| matches!(event, Event::Key(key) if key.kind != KeyEventKind::Release));
        for event in coalesce(events) {
            let pointer = matches!(event, Event::Mouse(_));
            let size = match event {
                Event::Resize(cols, rows) => Some((cols, rows)),
                _ => None,
            };
            self.timing.resize.set_held(self.pending_resize.is_some());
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
        self.timing.resize.note_drawn(now);
        if cols != self.store.app.cols {
            self.view.transcript.selection.clear();
        }
        self.apply(vec![Action::Resize { cols, rows }]);
        Some((cols, rows))
    }

    /// Clears any held resize and resets resize debounce timing (across `$EDITOR`, foreground commands, suspend, `SIGCONT`).
    pub fn clear_pending_resize(&mut self) {
        self.pending_resize = None;
        self.timing.resize.reset();
    }

    /// Whether a debounced resize is pending that narrows the terminal below `drawn_cols` (used to suppress
    /// wide-on-narrow stale PTY writes until the resize settles).
    pub fn is_narrowing_pending(&self, drawn_cols: u16) -> bool {
        self.pending_resize
            .is_some_and(|(cols, _, _)| cols < drawn_cols)
    }

    /// How long until the held resize is due, while one is held.
    pub fn resize_in(&self, now: Instant) -> Option<Duration> {
        self.pending_resize
            .map(|(_, _, due)| due.saturating_duration_since(now))
    }

    /// Asks for the frames a draw at `now` leaves owed: at once when it changed something, else at the next animation
    /// step; and at the held resize's deadline, because the frame requester keeps only its earliest deadline and a
    /// frame drawn inside the debounce would otherwise swallow the one that shows the new size.
    pub fn request_after_draw(
        &self,
        mut frames: impl frame::FrameSchedule,
        drawn: &Drawn,
        now: Instant,
    ) {
        if drawn.report.rehovered || drawn.changed {
            frames.schedule_frame();
        } else if let Some(delay) = drawn.report.next_frame_in {
            frames.schedule_frame_in(delay.max(Duration::from_millis(1)));
        }
        if let Some(delay) = self.resize_in(now) {
            frames.schedule_resize_in(delay.max(Duration::from_millis(1)));
        }
    }

    /// One frame: layers whose deadline passed answer themselves first (a confirmation's timeout answers No), then
    /// the draw, then the image bytes visible blocks asked for.
    pub fn render(&mut self, frame: &mut ratatui::Frame<'_>, now: Instant, wall: f64) -> Drawn {
        let area = frame.area();
        let drawn = self.render_with_area(now, (area.width, area.height), |client| {
            ui::draw(
                frame,
                &client.store,
                &client.theme,
                &mut client.view,
                now,
                wall,
            )
        });
        if self.fallback_mode.is_some() {
            self.paint_fallback_frame(frame.buffer_mut(), area);
        } else {
            self.paint_render_error(frame.buffer_mut(), area);
        }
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
        let drawn = self.render_with_area(now, (area.width, area.height), |client| {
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
        if self.fallback_mode.is_some() {
            self.paint_fallback_frame(buf, area);
        } else {
            self.paint_render_error(buf, area);
        }
        drawn
    }

    #[cfg(test)]
    pub(super) fn in_fallback_mode(&self) -> bool {
        self.fallback_mode.is_some()
    }

    fn render_state_key(&self, area: (u16, u16)) -> RenderStateKey {
        use crate::protocol::Phase;
        let phase = match &self.store.session.phase {
            None => 0,
            Some(Phase::Idle(_)) => 1,
            Some(Phase::Working(_)) => 2,
            Some(Phase::Waiting(_)) => 3,
            Some(Phase::Resuming(_)) => 4,
            Some(Phase::Blocked(_)) => 5,
            Some(Phase::Done(_)) => 6,
            Some(Phase::Stopped(_)) => 7,
            Some(Phase::Failed(_)) => 8,
            Some(Phase::Scheduled(_)) => 9,
            Some(Phase::Unknown { .. }) => 10,
        };
        RenderStateKey {
            area,
            cells: self.store.transcript.cells().len(),
            last_cell_rev: self
                .store
                .transcript
                .cells()
                .last()
                .map_or(0, |cell| cell.rev),
            scroll_pending: self.view.transcript.scroll.pending,
            scroll_follow: self.view.transcript.scroll.follow,
            scroll_has_jump: self.view.transcript.scroll.jump.is_some(),
            session_rev: self.store.app.session_rev,
            theme_rev: self.store.app.theme_rev,
            editor_rev: self.store.editor.rev,
            streaming: self.store.session.streaming,
            phase,
        }
    }

    /// Minimal recovery frame painted instead of normal UI while in fallback mode so the session stays alive.
    pub(super) fn paint_fallback_frame(
        &self,
        buf: &mut ratatui::buffer::Buffer,
        area: ratatui::layout::Rect,
    ) {
        let Some(fallback) = &self.fallback_mode else {
            return;
        };
        if area.width == 0 || area.height == 0 {
            return;
        }
        let base = self.theme.style(crate::theme::Token::Text);
        buf.set_style(area, base);
        for y in area.y..area.bottom() {
            for x in area.x..area.right() {
                buf[(x, y)].set_symbol(" ");
            }
        }
        let banner = format!("render error: {} — details in crash log", fallback.reason);
        let err_style = self.theme.bold(crate::theme::Token::Error);
        buf.set_stringn(area.x, area.y, banner, usize::from(area.width), err_style);
        if area.height >= 2 {
            let hint =
                "session still active — scroll, resize, or send a message to retry; Ctrl+C to exit";
            let muted = self.theme.style(crate::theme::Token::Muted);
            buf.set_stringn(area.x, area.y + 1, hint, usize::from(area.width), muted);
        }
        if area.height >= 3 {
            let row = area.bottom() - 1;
            let light = self.store.session.light();
            let status = if light.label.is_empty() {
                format!(" {} ", self.store.session.cwd())
            } else {
                format!(" {} · {} ", light.label, self.store.session.cwd())
            };
            let footer_style = self.theme.style(crate::theme::Token::Dim);
            buf.set_stringn(area.x, row, status, usize::from(area.width), footer_style);
        }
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
    /// first failure of a kind is also noticed in the transcript and written to the crash log. After `MAX_RENDER_FAULTS`
    /// consecutive panics, the client enters minimal fallback frame mode instead of aborting the process, and retries
    /// normal drawing as soon as store or viewport state changes.
    fn render_failed(&mut self, message: String, drawn: &mut Drawn, area: (u16, u16)) {
        self.render_faults += 1;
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
        if self.render_faults >= MAX_RENDER_FAULTS {
            self.fallback_mode = Some(FallbackMode {
                reason: short_reason(&message),
                state_key: self.render_state_key(area),
            });
            self.render_error = None;
            return;
        }
        self.render_error = Some(message);
    }

    /// A panic after the render (regular mode's scrollback commit or encoding): noticed and logged like a contained render
    /// panic. Whether the notice is a change to draw.
    pub(super) fn pipeline_failed(&mut self, message: String, area: (u16, u16)) -> bool {
        let mut drawn = Drawn::default();
        self.render_failed(message, &mut drawn, area);
        drawn.changed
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

    #[cfg(test)]
    pub(super) fn render_with(
        &mut self,
        now: Instant,
        draw: impl FnOnce(&mut Self) -> DrawReport,
    ) -> Drawn {
        self.render_with_area(now, (0, 0), draw)
    }

    pub(super) fn render_with_area(
        &mut self,
        now: Instant,
        area: (u16, u16),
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
        if let Some(fallback) = &self.fallback_mode {
            if self.render_state_key(area) == fallback.state_key {
                return drawn;
            }
            // Store or viewport state changed: exit fallback mode and retry normal drawing.
            self.fallback_mode = None;
            self.render_faults = 0;
        }
        let frame_started = Instant::now();
        match crate::terminal::contain(|| draw(self)) {
            Ok(report) => {
                self.last_top = report.top;
                drawn.report = report;
                self.render_faults = 0;
                self.last_render_fault = None;
                self.fallback_mode = None;
            }
            Err(message) => {
                // Preserve the previous `top` bound so `--inline` does not expand to row 0 on a caught panic.
                drawn.report.top = self.last_top.min(area.1.saturating_sub(1));
                self.render_failed(message, &mut drawn, area);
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
        // A layer learns its size by drawing (`panel.size`): without this an idle client would tell the host only at the
        // next unrelated frame.
        let measured = self.view.layers.tick(now, &self.store);
        if !measured.is_empty() {
            drawn.changed = true;
            self.apply(measured);
        }
        self.dispatch_requests();
        if let Some(dismiss) = self.view.take_retired_next_steps() {
            self.apply(vec![dismiss]);
        }
        let transcript_pending = self.view.transcript.take_pending_actions();
        if !transcript_pending.is_empty() {
            drawn.changed = true;
            self.apply(transcript_pending);
        }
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
        let tmux = tmux_passthrough(&self.store);
        self.writes.extend(self.view.images.take_deletes(tmux));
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

    #[test]
    fn v2_caught_render_panic_preserves_draw_report_top() {
        let mut client = Client::new(Store::new(), ColorMode::default(), None);
        let now = Instant::now();
        let ok = client.render_with_area(now, (80, 24), |_| DrawReport {
            top: 14,
            ..DrawReport::default()
        });
        assert_eq!(ok.report.top, 14);
        let panicked = client.render_with_area(now, (80, 24), |_| panic!("boom"));
        assert_eq!(
            panicked.report.top, 14,
            "caught render panic must preserve previous DrawReport::top"
        );
    }

    #[test]
    fn v3_non_visual_actions_schedule_zero_frames() {
        use crate::protocol::{HostFrame, HostTick, SetTitleRequest, UiRequest, UiRequestFrame};
        let mut client = Client::new(Store::new(), ColorMode::default(), None);
        let mut driver = frame::InlineFrameDriver::new(Arc::new(|| (0, None)));
        let t0 = Instant::now();
        let rev0 = client.store.visual_rev;

        for step in 0..20 {
            let now = t0 + Duration::from_millis(step * 500);
            let actions = vec![
                Action::Host(HostFrame::HostTick(HostTick {})),
                Action::Host(HostFrame::UiRequest(Box::new(UiRequestFrame {
                    request: UiRequest::SetTitle(SetTitleRequest {
                        id: format!("t-{step}"),
                        title: format!("title {step}"),
                    }),
                }))),
                Action::KeypressActivity,
                Action::RefreshFiles,
                Action::FilesProgress {
                    root: std::path::PathBuf::from(client.store.session.cwd()),
                    count: step as usize,
                },
            ];
            let batch = client.batch(actions, Vec::new(), now);
            assert!(
                !batch.stream,
                "non-visual batch must not request stream frame"
            );
            assert_eq!(batch.redraw, Redraw::None);
            assert!(!batch.pointer);
            assert!(batch.resize.is_none());
            if batch.stream {
                driver.schedule_stream();
            }
            assert!(!driver.take_due(now));
        }
        assert_eq!(
            client.store.visual_rev, rev0,
            "non-visual actions must not bump Store.visual_rev"
        );
        assert_eq!(driver.next_deadline(), None);

        // Visual action (Notice) DOES bump visual_rev and requests a stream frame.
        let batch = client.batch(
            vec![Action::Notice {
                level: NoticeLevel::Info,
                text: "hello".into(),
            }],
            Vec::new(),
            t0 + Duration::from_secs(11),
        );
        assert_ne!(client.store.visual_rev, rev0);
        assert!(batch.stream);
    }

    #[test]
    fn v4_inline_mode_rejects_mouse_capture_enablement() {
        let mut client = Client::new(Store::new(), ColorMode::default(), None);
        client.view.inline = Some(crate::ui::inline::InlineView::default());
        client.store.app.mouse_capture = false;
        client.apply(vec![Action::SetMouseCapture(true)]);
        assert!(!client.store.app.mouse_capture);
        let has_notice = client.store.transcript.cells().iter().any(|cell| {
            matches!(
                &cell.body,
                crate::store::CellBody::Notice(notice)
                    if notice.text.contains("Mouse capture requires fullscreen mode")
            )
        });
        assert!(has_notice, "expected fullscreen mode notice in transcript");
        let sent_enable = client
            .effects
            .iter()
            .any(|e| matches!(e, Effect::SetMouseCapture(true)));
        assert!(
            !sent_enable,
            "must not emit Effect::SetMouseCapture(true) in inline mode"
        );
    }

    #[test]
    fn v10_unfocused_stream_cadence_is_at_most_4_5_fps_and_phase_light_steps_sequentially() {
        use crate::protocol::UiState;
        use crate::theme::{effects, glyphs};

        assert_eq!(frame::UNFOCUSED_STREAM_INTERVAL, Duration::from_millis(250));
        // Over 3,100 ms at 250 ms unfocused cadence: at most floor(3100/250) + 1 = 13 frames (<= 4.5 FPS).
        let max_frames =
            3_100u64 / u64::try_from(frame::UNFOCUSED_STREAM_INTERVAL.as_millis()).unwrap() + 1;
        assert!(max_frames <= 13);

        let every = glyphs::decor_every(false, glyphs::PHASE_FRAME);
        assert_eq!(every, Duration::from_millis(500));
        let seq: Vec<&str> = [0.0, 500.0, 1000.0, 1500.0]
            .into_iter()
            .map(|now_ms| {
                effects::light_glyph_at(
                    &UiState::Running,
                    effects::LightOptions {
                        now_ms,
                        since_ms: None,
                        reduced_motion: false,
                    },
                    every,
                )
            })
            .collect();
        assert_eq!(seq, ["◐", "◓", "◑", "◒"]);
        assert_eq!(glyphs::GLOW_FRAME, glyphs::MOTION_STEP * 2);
        assert_eq!(
            glyphs::snap_to_grid(100.0, Duration::from_millis(400), glyphs::MOTION_STEP),
            Duration::from_millis(500)
        );
    }
}
