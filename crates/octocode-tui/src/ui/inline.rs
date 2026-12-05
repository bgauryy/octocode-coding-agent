//! Regular mode's split of the transcript: cells that are done are drawn once into rows for the terminal's scrollback
//! (`take_commits`); the rest stay in the live transcript the root draws above the editor (`Transcript` skips the
//! committed cells, and `live_rows` says how many rows they take).
//!
//! Cells are committed in transcript order, up to the first one still changing: a streaming reply, a running tool,
//! anything with animated rows. The banner goes with the first committed cell. A committed cell is never drawn again,
//! as in the Node UI's regular mode: rows in scrollback stay as the terminal holds them, until a replay (a resize, a
//! theme or session change) commits everything again at the new width.

use std::collections::HashSet;
use std::sync::Arc;

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;

use super::cells::{self, CellLayout, StreamCaches, transcript_layout};
use super::component::{Component, Ctx};
use super::{ViewState, banner, transcript};
use crate::protocol::ToolStatus;
use crate::store::{Cell, CellBody, CellId};

/// What regular mode has written to scrollback.
#[derive(Default)]
pub struct InlineView {
    committed: HashSet<CellId>,
    /// The banner is in scrollback.
    banner: bool,
    /// Rows were committed: the next cell leads with the blank row the transcript puts between cells.
    printed: bool,
    /// The last committed cell was a notice: a notice next stacks directly below it.
    last_notice: bool,
    streams: StreamCaches,
}

impl InlineView {
    /// Whether `id` is in scrollback (the live transcript skips it).
    pub fn is_committed(&self, id: &CellId) -> bool {
        self.committed.contains(id)
    }

    /// Whether the banner is in scrollback.
    pub fn banner_committed(&self) -> bool {
        self.banner
    }

    /// Whether a committed row is above the live transcript.
    pub fn printed(&self) -> bool {
        self.printed
    }

    /// Whether `first`, the first cell below the committed rows, leads with a blank row.
    pub fn leads(&self, first: &Cell) -> bool {
        self.printed && !(self.last_notice && cells::is_notice(first))
    }

    /// Forgets what was committed: a replay commits everything again.
    pub fn reset(&mut self) {
        *self = Self::default();
    }
}

/// Whether a cell will not change any more: no streaming reply, no running tool.
fn settled(cell: &Cell) -> bool {
    match &cell.body {
        CellBody::Message(message) => !super::cells::assistant::is_streaming(message),
        CellBody::Tool(tool) => tool.status != ToolStatus::Running,
        CellBody::Activity(_) | CellBody::Error(_) | CellBody::Notice(_) | CellBody::Report(_) => {
            true
        }
    }
}

/// Draws the cells that are done and not yet committed, in order up to the first that is still changing (every
/// remaining cell with `all`, at exit), into rows `width` wide for scrollback, and marks them committed. `None` when
/// there is nothing to commit.
pub fn take_commits(ctx: &Ctx<'_>, view: &mut ViewState, width: u16, all: bool) -> Option<Buffer> {
    let mut inline = view.inline.take()?;
    let rows = commit_rows(ctx, view, &mut inline, width.max(1), all);
    view.inline = Some(inline);
    rows
}

fn commit_rows(
    ctx: &Ctx<'_>,
    view: &mut ViewState,
    inline: &mut InlineView,
    width: u16,
    all: bool,
) -> Option<Buffer> {
    let mut layouts: Vec<Arc<CellLayout>> = Vec::new();
    // Whether each layout leads with a blank row (`cells::gap_after`); the first only after earlier commits.
    let mut leads: Vec<bool> = Vec::new();
    let mut last_notice = inline.last_notice;
    let mut printed = inline.printed;
    for cell in ctx.store.transcript.visible() {
        if inline.committed.contains(&cell.id) {
            continue;
        }
        if !all && !settled(cell) {
            break;
        }
        let layout = transcript_layout(cell, ctx, width, &mut inline.streams);
        if !all && layout.animated.is_some() {
            break;
        }
        inline.committed.insert(cell.id.clone());
        if !layout.lines.is_empty() {
            leads.push(printed && !(last_notice && cells::is_notice(cell)));
            printed = true;
            last_notice = cells::is_notice(cell);
            layouts.push(Arc::new(layout));
        }
    }
    if layouts.is_empty() {
        return None;
    }
    let banner_rows = if inline.banner || banner::Banner::hidden(ctx.store) {
        0
    } else {
        banner::Banner::off_screen(ctx, view);
        banner::Banner.desired_height(ctx, width)
    };
    inline.banner = true;
    let mut height = usize::from(banner_rows);
    // The banner's rows end in their own spacing, as at the top of the fullscreen transcript.
    let mut starts = Vec::with_capacity(layouts.len());
    for (layout, lead) in layouts.iter().zip(&leads) {
        height += usize::from(*lead);
        starts.push(height);
        height += layout.height();
    }
    inline.printed = true;
    inline.last_notice = last_notice;
    let area = Rect::new(0, 0, width, u16::try_from(height).unwrap_or(u16::MAX));
    let mut buf = Buffer::empty(area);
    if banner_rows > 0 {
        banner::Banner::draw(
            ctx,
            Rect {
                height: banner_rows,
                ..area
            },
            0,
            &mut buf,
            view,
        );
    }
    for (layout, start) in layouts.iter().zip(starts) {
        transcript::draw_cell(
            ctx,
            view,
            layout,
            i64::try_from(start).unwrap_or(i64::MAX),
            area,
            &mut buf,
        );
    }
    Some(buf)
}

/// The rows the live transcript takes at `width`: the banner until it is committed, the blank row below committed
/// rows, then the cells not yet committed with one blank row between them.
pub fn live_rows(ctx: &Ctx<'_>, view: &mut ViewState, width: u16) -> u16 {
    let Some(inline) = view.inline.as_ref() else {
        return 0;
    };
    let banner_rows = if inline.banner || banner::Banner::hidden(ctx.store) {
        0
    } else {
        usize::from(banner::Banner.desired_height(ctx, width))
    };
    let live: Vec<&Cell> = ctx
        .store
        .transcript
        .visible()
        .filter(|cell| !inline.is_committed(&cell.id))
        .collect();
    let gaps = cells::gaps(&live);
    let mut rows = 0usize;
    let mut drawn = 0usize;
    for (index, cell) in live.iter().enumerate() {
        let height = view.transcript.cache.height(cell, ctx, width);
        rows += height + usize::from(index + 1 < live.len() && height > 0 && gaps[index]);
        drawn += usize::from(height > 0);
    }
    let lead = usize::from(drawn > 0 && live.first().is_some_and(|first| inline.leads(first)));
    u16::try_from(banner_rows + lead + rows).unwrap_or(u16::MAX)
}
