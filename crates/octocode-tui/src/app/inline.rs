//! Regular mode's draw (`--inline`): the cells that are done go to the terminal's scrollback once, then the live area
//! (the rest of the transcript, the editor, the footer) is drawn below them by `terminal::inline::InlineScreen`. A
//! resize, a theme change or a session switch clears the screen and the scrollback and writes everything again, as
//! regular mode does.

use std::time::Instant;

use ratatui::buffer::Buffer;
use ratatui::layout::{Position, Rect};

use super::{Client, Drawn};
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
    /// Whether the most recent `draw` emitted commits or a replay (must never be dropped by the output cap).
    last_essential: bool,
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
            last_essential: true,
        }
    }

    /// Updates the cached terminal dimensions (e.g. after suspend or `$EDITOR` resume).
    pub fn set_size(&mut self, cols: u16, rows: u16) {
        self.size = (cols.max(1), rows.max(1));
        self.screen.set_height(rows.max(1));
        self.prev_buf = None;
        self.prev_live.rows.clear();
    }

    /// Whether the last `draw` carried scrollback commits or a clear/replay (essential vs droppable live frame).
    pub fn last_frame_essential(&self) -> bool {
        self.last_essential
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
        let replay = std::mem::take(&mut client.inline_replay) || resized.is_some();
        if let Some((cols, rows)) = resized {
            self.size = (cols.max(1), rows.max(1));
        }
        if replay {
            self.prev_buf = None;
            self.prev_live.rows.clear();
            let printed = client
                .view
                .inline
                .as_ref()
                .is_some_and(ui::inline::InlineView::printed);
            if printed {
                out.extend(self.screen.replay(self.size.1));
                if let Some(inline) = client.view.inline.as_mut() {
                    inline.reset();
                }
            } else {
                // Nothing in scrollback yet: the shell's rows above stay; only the live area is drawn again.
                out.extend(self.screen.erase());
                self.screen.set_height(self.size.1);
            }
        }
        let (cols, rows) = self.size;
        let commits = commit_rows(client, cols, now, wall, false);
        self.last_essential = replay || !commits.is_empty();
        let area = Rect::new(0, 0, cols, rows);
        self.buf.resize(area);
        self.buf.reset();
        let drawn = client.render_buffer(area, &mut self.buf, now, wall);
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
        let encoded_rows = encode_rows_diff(
            &self.buf,
            self.prev_buf.as_ref(),
            self.prev_live_area,
            &self.prev_live.rows,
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
        self.prev_live = Live {
            rows: encoded_rows,
            cursor,
        };
        if let Some(bytes) = self
            .screen
            .frame(&commits, &self.prev_live, hide_cursor, synchronized)
        {
            out.extend(bytes);
        }
        (out, drawn)
    }

    /// The bytes at exit: every cell not yet in scrollback goes there (a reply cut short included), the live area is
    /// erased, and the cursor is left at the start of the line below the transcript for the shell.
    pub fn finish(&mut self, client: &mut Client, now: Instant, wall: f64) -> Vec<u8> {
        let commits = commit_rows(client, self.size.0, now, wall, true);
        self.screen
            .frame(&commits, &Live::default(), true, false)
            .unwrap_or_default()
    }

    /// The bytes that erase the live area before another program takes the terminal; the next frame draws it again.
    pub fn erase(&mut self) -> Vec<u8> {
        self.prev_buf = None;
        self.prev_live.rows.clear();
        self.screen.erase()
    }
}

/// The rows of the cells that are done and not yet in scrollback (all of them with `all`), encoded; marks them written.
fn commit_rows(client: &mut Client, width: u16, now: Instant, wall: f64, all: bool) -> Vec<String> {
    let ctx = ui::Ctx::new(&client.store, &client.theme, now, wall);
    ui::inline::take_commits(&ctx, &mut client.view, width, all)
}
