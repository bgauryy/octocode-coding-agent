//! Regular mode's draw (`--inline`): the cells that are done go to the terminal's scrollback once, then the live area
//! (the rest of the transcript, the editor, the footer) is drawn below them by `terminal::inline::InlineScreen`. A
//! resize, a theme change or a session switch clears the screen and the scrollback and writes everything again, as
//! regular mode does.

use std::time::Instant;

use ratatui::buffer::Buffer;
use ratatui::layout::{Position, Rect};

use super::{Client, Drawn, InlineReplay};
use crate::terminal::inline::{InlineScreen, Live, encode_rows_diff};
use crate::ui;

/// The inline screen and the size it draws at.
pub struct Inline {
    screen: InlineScreen,
    size: (u16, u16),
    /// Reused draw buffer for the current frame.
    buf: Buffer,
    /// Previous frame's rendered buffer for row-level cell diffing before ANSI encoding.
    prev_buf: Option<Buffer>,
    /// Live rect encoded from `prev_buf`.
    prev_live_area: Rect,
    /// Encoded live area corresponding to `prev_buf` in `prev_live_area` (reused without cloning rows).
    prev_live: Live,
    /// A scrollback commit panicked: commits wait for a resize or a replay instead of failing again on every frame.
    commits_halted: bool,
    /// The live area's encoding panicked: it waits for a resize or a replay instead of failing again on every frame.
    encode_halted: bool,
    /// Rows committed in a frame whose encoding failed: they go out with the next frame that is written.
    held: Vec<String>,
    /// A step to make panic, for the tests of what a panic leaves behind.
    #[cfg(test)]
    fault: Option<&'static str>,
}

impl Inline {
    pub fn new(cols: u16, rows: u16) -> Self {
        let size = (cols.max(1), rows.max(1));
        Self {
            screen: InlineScreen::new(size.1),
            size,
            buf: Buffer::empty(Rect::new(0, 0, size.0, size.1)),
            prev_buf: None,
            prev_live_area: Rect::default(),
            prev_live: Live::default(),
            commits_halted: false,
            encode_halted: false,
            held: Vec::new(),
            #[cfg(test)]
            fault: None,
        }
    }

    /// Whether the tests ask `step` to panic.
    #[cfg(test)]
    fn injected(&self, step: &str) -> bool {
        self.fault == Some(step)
    }

    /// Current drawn width in columns.
    pub fn cols(&self) -> u16 {
        self.size.0
    }

    /// Updates the cached terminal dimensions (e.g. after suspend or `$EDITOR` resume).
    pub fn set_size(&mut self, cols: u16, rows: u16) {
        self.size = (cols.max(1), rows.max(1));
        self.screen.set_height(rows.max(1));
        self.prev_buf = None;
        self.prev_live.rows.clear();
        self.commits_halted = false;
        self.encode_halted = false;
    }

    /// One frame: the bytes to write, and what the draw asks of the loop. `resized` is a resize whose debounce ran
    /// out. With `hide_cursor` the cursor sits at the editor's caret but stays hidden.
    pub fn draw(
        &mut self,
        client: &mut Client,
        resized: Option<(u16, u16)>,
        hide_cursor: bool,
        synchronized: bool,
        now: Instant,
        wall: f64,
    ) -> (Vec<u8>, Drawn) {
        let mut out = Vec::new();
        let replay_kind = std::mem::take(&mut client.inline_replay);
        let old_cols = self.size.0;
        if let Some((cols, rows)) = resized {
            self.size = (cols.max(1), rows.max(1));
        }
        let width_changed = resized.is_some() && self.size.0 != old_cols;
        let mut replay_capped = false;
        if replay_kind != InlineReplay::None || resized.is_some() {
            // A new size or a replay is a change of state: a halted step is tried again.
            self.commits_halted = false;
            self.encode_halted = false;
            self.prev_buf = None;
            self.prev_live.rows.clear();
            let printed = client
                .view
                .inline
                .as_ref()
                .is_some_and(ui::inline::InlineView::printed);
            if printed && (width_changed || replay_kind == InlineReplay::Reset) {
                out.extend(self.screen.replay(self.size.1));
                // Everything is committed again below: rows held back from before would print twice.
                self.held.clear();
                if let Some(inline) = client.view.inline.as_mut() {
                    inline.reset();
                }
                replay_capped = true;
            } else if width_changed {
                // Nothing in scrollback yet: erase all reflowed live rows (accounting for wrapped visual rows
                // when narrowing) while keeping pre-session shell scrollback intact (no `\x1b[3J`).
                out.extend(self.screen.erase_after_width_change(old_cols, self.size.0));
                self.screen.set_height(self.size.1);
            } else {
                // Height-only resize (`old_cols == new_cols`) or theme/color update: redraw live area without `\x1b[3J`.
                out.extend(self.screen.erase());
                self.screen.set_height(self.size.1);
            }
        }
        let (cols, rows) = self.size;
        let max_rows = replay_capped.then_some(ui::inline::MAX_INLINE_REPLAY_ROWS);
        let mut changed = false;
        let inject_commit = cfg_select! { test => self.injected("commit"), _ => false };
        let fresh = contained_step(
            client,
            (cols, rows),
            &mut self.commits_halted,
            &mut changed,
            |client| {
                assert!(!inject_commit, "injected commit fault");
                commit_rows(client, cols, now, wall, false, max_rows)
            },
        )
        .unwrap_or_default();
        let mut commits = std::mem::take(&mut self.held);
        commits.extend(fresh);
        let area = Rect::new(0, 0, cols, rows);
        self.buf.resize(area);
        self.buf.reset();
        let mut drawn = client.render_buffer(area, &mut self.buf, now, wall);
        drawn.changed |= changed;
        let top = drawn.report.top.min(rows);
        let cursor = client
            .view
            .cursor
            .filter(|_| client.store.app.focused)
            .and_then(|cursor| {
                let y = cursor.position.y.checked_sub(top)?;
                Some(Position::new(cursor.position.x, y))
            });
        let live_area = Rect {
            y: top,
            height: rows - top,
            ..area
        };
        let mut halted = self.encode_halted;
        let inject_encode = cfg_select! { test => self.injected("encode"), _ => false };
        let frame = contained_step(
            client,
            (cols, rows),
            &mut halted,
            &mut drawn.changed,
            |_| {
                assert!(!inject_encode, "injected encode fault");
                encode_rows_diff(
                    &self.buf,
                    self.prev_buf.as_ref(),
                    self.prev_live_area,
                    &mut self.prev_live.rows,
                    live_area,
                );
                // Swap current buffer into prev_buf (reusing its allocation on the next frame).
                let next_buf = match self.prev_buf.take() {
                    Some(prev) => prev,
                    None => Buffer::empty(area),
                };
                let rendered = std::mem::replace(&mut self.buf, next_buf);
                self.prev_buf = Some(rendered);
                self.prev_live_area = live_area;
                self.prev_live.cursor = cursor;
                self.screen
                    .frame(&commits, &self.prev_live, hide_cursor, synchronized)
            },
        );
        self.encode_halted = halted;
        if frame.is_none() {
            // The rows of this frame are marked committed but were not written: they go with the next frame.
            self.held = commits;
            // What the live area holds on the terminal is unknown now: the next encoding starts from nothing.
            self.prev_buf = None;
            self.prev_live.rows.clear();
        }
        if let Some(bytes) = frame.flatten() {
            if out.is_empty() {
                return (bytes, drawn);
            }
            out.extend(bytes);
        }
        (out, drawn)
    }

    /// The bytes at exit: every cell not yet in scrollback goes there (a reply cut short included), the live area is
    /// erased, and the cursor is left at the start of the line below the transcript for the shell.
    pub fn finish(&mut self, client: &mut Client, now: Instant, wall: f64) -> Vec<u8> {
        // A panic here must not cost the terminal restore that follows: the rest of the transcript is then not written.
        let inject = cfg_select! { test => self.injected("finish"), _ => false };
        crate::terminal::contain(|| {
            assert!(!inject, "injected finish fault");
            let mut commits = std::mem::take(&mut self.held);
            commits.extend(commit_rows(client, self.size.0, now, wall, true, None));
            self.screen
                .frame(&commits, &Live::default(), true, false)
                .unwrap_or_default()
        })
        .unwrap_or_default()
    }

    /// The bytes that erase the live area before another program takes the terminal; the next frame draws it again.
    pub fn erase(&mut self) -> Vec<u8> {
        self.prev_buf = None;
        self.prev_live.rows.clear();
        self.screen.erase()
    }
}

/// One step after the render, contained like the render itself: a panic is noticed and logged as a contained render panic
/// (`Client::pipeline_failed`), the step is `halted` until the screen's state changes, and the session goes on. `None` when
/// the step is halted or just failed; `changed` is set when the failure added a notice to draw.
fn contained_step<R>(
    client: &mut Client,
    area: (u16, u16),
    halted: &mut bool,
    changed: &mut bool,
    work: impl FnOnce(&mut Client) -> R,
) -> Option<R> {
    if *halted {
        return None;
    }
    match crate::terminal::contain(|| work(client)) {
        Ok(done) => Some(done),
        Err(message) => {
            *halted = true;
            *changed |= client.pipeline_failed(message, area);
            None
        }
    }
}

/// The rows of the cells that are done and not yet in scrollback (all of them with `all`), encoded; marks them written.
fn commit_rows(
    client: &mut Client,
    width: u16,
    now: Instant,
    wall: f64,
    all: bool,
    max_rows: Option<usize>,
) -> Vec<String> {
    let ctx = ui::Ctx::new(&client.store, &client.theme, now, wall);
    ui::inline::take_commits(&ctx, &mut client.view, width, all, max_rows)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::{Action, NoticeLevel, Store};
    use crate::terminal::probe::TerminalColors;
    use crate::theme::ColorMode;

    fn inline_client() -> (Client, Inline) {
        let mut store = Store::new();
        store.session.meta.settings.interaction.scrollbar = "always".to_string();
        let mut client = Client::new(store, ColorMode::default(), None);
        client.view.inline = Some(ui::inline::InlineView::default());
        let inline = Inline::new(80, 24);
        (client, inline)
    }

    #[test]
    fn a_panicking_step_is_noticed_once_halted_and_leaves_the_session_alive() {
        let (mut client, _inline) = inline_client();
        let cells = client.store.transcript.cells().len();
        let (mut halted, mut changed) = (false, false);
        let mut calls = 0u32;
        for _ in 0..40 {
            let done = contained_step(&mut client, (80, 24), &mut halted, &mut changed, |_| {
                calls += 1;
                panic!("commit failed");
            });
            assert!(done.is_none());
        }
        assert_eq!(calls, 1, "a halted step is not tried again on every frame");
        assert!(changed, "the notice is a change to draw");
        assert_eq!(client.store.transcript.cells().len(), cells + 1);
        assert!(client.view.inline.is_some());
    }

    #[test]
    fn a_step_that_works_returns_its_result() {
        let (mut client, _inline) = inline_client();
        let (mut halted, mut changed) = (false, false);
        let done = contained_step(&mut client, (80, 24), &mut halted, &mut changed, |_| 7);
        assert_eq!(done, Some(7));
        assert!(!halted && !changed);
    }

    #[test]
    fn a_panic_in_finish_returns_so_the_terminal_is_restored() {
        let (mut client, mut inline) = inline_client();
        client.store.notice(NoticeLevel::Info, "kept");
        inline.fault = Some("finish");
        let bytes = inline.finish(&mut client, Instant::now(), 0.0);
        assert!(
            bytes.is_empty(),
            "the exit goes on with no bytes, not a panic"
        );
        inline.fault = None;
        let bytes = inline.finish(&mut client, Instant::now(), 0.0);
        assert!(String::from_utf8_lossy(&bytes).contains("kept"));
    }

    #[test]
    fn a_panic_while_encoding_keeps_the_session_and_loses_no_committed_row() {
        let (mut client, mut inline) = inline_client();
        let now = Instant::now();
        client.store.notice(NoticeLevel::Info, "committed line 1");
        inline.fault = Some("encode");
        let cells = client.store.transcript.cells().len();
        let (bytes, drawn) = inline.draw(&mut client, None, true, true, now, 0.0);
        assert!(!String::from_utf8_lossy(&bytes).contains("committed line 1"));
        assert!(drawn.changed, "the contained panic is a notice to draw");
        assert_eq!(client.store.transcript.cells().len(), cells + 1);
        assert!(client.view.inline.is_some());
        // Halted: further frames do not run the failing step again (no second notice).
        for step in 1..5 {
            let _ = inline.draw(&mut client, None, true, true, now, f64::from(step));
        }
        assert_eq!(client.store.transcript.cells().len(), cells + 1);
        // A resize clears the halt; the row marked committed in the failed frame is written then.
        inline.fault = None;
        let (bytes, _) = inline.draw(&mut client, Some((80, 30)), true, true, now, 9.0);
        let text = String::from_utf8_lossy(&bytes);
        assert_eq!(text.matches("committed line 1").count(), 1, "{text:?}");
    }

    #[test]
    fn a_panic_while_committing_keeps_the_session_and_the_live_frame() {
        let (mut client, mut inline) = inline_client();
        let now = Instant::now();
        client.store.notice(NoticeLevel::Info, "line");
        inline.fault = Some("commit");
        let (bytes, drawn) = inline.draw(&mut client, None, true, true, now, 0.0);
        assert!(!bytes.is_empty(), "the live area is still drawn");
        assert!(drawn.changed);
        assert!(client.view.inline.is_some());
    }

    #[test]
    fn v2_height_resize_and_theme_update_emit_zero_clear_scrollback() {
        let (mut client, mut inline) = inline_client();
        let now = Instant::now();
        client.store.notice(NoticeLevel::Info, "committed line 1");
        let _ = inline.draw(&mut client, None, true, true, now, 0.0);
        assert!(
            client.view.inline.as_ref().unwrap().printed(),
            "settled notice should be committed"
        );

        // Height-only resize (80x24 -> 80x36): zero `\x1b[3J`.
        let (bytes, _) = inline.draw(&mut client, Some((80, 36)), true, true, now, 1.0);
        let text = String::from_utf8_lossy(&bytes);
        assert!(
            !text.contains("\x1b[3J"),
            "height-only resize must not emit \\x1b[3J"
        );

        // Terminal color reply (InlineReplay::Redraw): zero `\x1b[3J`.
        client.set_terminal_colors(TerminalColors {
            foreground: Some(crate::theme::oklab::Rgb(220, 220, 220)),
            background: Some(crate::theme::oklab::Rgb(20, 20, 20)),
            ..TerminalColors::default()
        });
        assert_eq!(client.inline_replay, InlineReplay::Redraw);
        let (bytes, _) = inline.draw(&mut client, None, true, true, now, 2.0);
        let text = String::from_utf8_lossy(&bytes);
        assert!(
            !text.contains("\x1b[3J"),
            "theme/color update must not emit \\x1b[3J"
        );

        // Width-changing resize (80x36 -> 60x36): emits `\x1b[3J` to rewrap scrollback cleanly.
        let (bytes, _) = inline.draw(&mut client, Some((60, 36)), true, true, now, 3.0);
        let text = String::from_utf8_lossy(&bytes);
        assert!(
            text.contains("\x1b[3J"),
            "width-changing replay with printed rows must emit \\x1b[3J"
        );
    }

    #[test]
    fn v2_inline_commit_hits_layout_cache_with_zero_width_rebuilds() {
        let (mut client, _inline) = inline_client();
        let now = Instant::now();
        client.store.notice(
            NoticeLevel::Info,
            "cell rendered live first at full width 80",
        );
        // Render live at (80, 24) with scrollbar = "always": inline mode must reserve 0 scrollbar cols,
        // so LayoutCache builds at width 80.
        let area = Rect::new(0, 0, 80, 24);
        let mut buf = Buffer::empty(area);
        let _ = client.render_buffer(area, &mut buf, now, 0.0);
        let builds_before = client.view.transcript.cache.builds;
        assert!(builds_before > 0, "live render must populate LayoutCache");
        // Now commit all cells at width 80: must hit warm LayoutCache with 0 width-change rebuilds.
        let committed = commit_rows(&mut client, 80, now, 1.0, true, None);
        assert!(!committed.is_empty());
        assert_eq!(
            client.view.transcript.cache.builds, builds_before,
            "inline commit must incur 0 width-change LayoutCache rebuilds"
        );
    }

    #[test]
    fn v2_replay_caps_committed_rows_at_max_inline_replay_rows() {
        let (mut client, _inline) = inline_client();
        let now = Instant::now();
        for i in 0..3_000 {
            client
                .store
                .notice(NoticeLevel::Info, format!("notice line {i}"));
        }
        // Each notice is 1 row + 0 gap (adjacent notices stack) -> let's add enough rows > 5,000.
        for i in 3_000..6_000 {
            client
                .store
                .notice(NoticeLevel::Info, format!("notice line {i}"));
        }
        let rows = commit_rows(
            &mut client,
            80,
            now,
            0.0,
            false,
            Some(ui::inline::MAX_INLINE_REPLAY_ROWS),
        );
        assert_eq!(rows.len(), ui::inline::MAX_INLINE_REPLAY_ROWS);
        assert!(
            rows.last().unwrap().contains("notice line 5999"),
            "capped replay must keep the tail rows"
        );
        let _ = Action::Quit;
    }
}
