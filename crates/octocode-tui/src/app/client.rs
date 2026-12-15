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
            frame_timing: diagnostics::FrameTiming::default(),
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
        drawn.report = draw(self);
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
}
