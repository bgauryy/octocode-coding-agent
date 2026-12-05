//! Regular mode's draw (`--inline`): the cells that are done go to the terminal's scrollback once, then the live area
//! (the rest of the transcript, the editor, the footer) is drawn below them by `terminal::inline::InlineScreen`. A
//! resize, a theme change or a session switch clears the screen and the scrollback and writes everything again, as the
//! Node UI's regular mode does.

use std::time::Instant;

use ratatui::buffer::Buffer;
use ratatui::layout::{Position, Rect};

use super::{Client, Drawn};
use crate::terminal::inline::{InlineScreen, Live, encode_rows};
use crate::ui;

/// The inline screen and the size it draws at.
pub struct Inline {
    screen: InlineScreen,
    size: (u16, u16),
}

impl Inline {
    pub fn new(cols: u16, rows: u16) -> Self {
        Self {
            screen: InlineScreen::new(rows),
            size: (cols.max(1), rows.max(1)),
        }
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
        let area = Rect::new(0, 0, cols, rows);
        let mut buf = Buffer::empty(area);
        let drawn = client.render_buffer(area, &mut buf, now, wall);
        let top = drawn.report.top.min(rows);
        let cursor = client
            .view
            .cursor
            .filter(|_| client.store.app.focused)
            .and_then(|cursor| {
                let y = cursor.position.y.checked_sub(top)?;
                Some(Position::new(cursor.position.x, y))
            });
        let live = Live {
            rows: encode_rows(
                &buf,
                Rect {
                    y: top,
                    height: rows - top,
                    ..area
                },
            ),
            cursor,
        };
        if let Some(bytes) = self
            .screen
            .frame(&commits, &live, hide_cursor, synchronized)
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
        self.screen.erase()
    }
}

/// The rows of the cells that are done and not yet in scrollback (all of them with `all`), encoded; marks them written.
fn commit_rows(client: &mut Client, width: u16, now: Instant, wall: f64, all: bool) -> Vec<String> {
    let ctx = ui::Ctx::new(&client.store, &client.theme, now, wall);
    ui::inline::take_commits(&ctx, &mut client.view, width, all)
        .map(|buf| encode_rows(&buf, buf.area))
        .unwrap_or_default()
}
