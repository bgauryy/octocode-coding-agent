//! Regular mode's split of the transcript: cells that are done are drawn once into rows for the terminal's scrollback
//! (`take_commits`); the rest stay in the live transcript the root draws above the editor (`Transcript` skips the
//! committed cells, and `live_rows` says how many rows they take).
//!
//! Cells are committed in transcript order, up to the first one still changing: a streaming reply, a running tool,
//! anything with animated rows. The banner goes with the first committed cell. A committed cell is never drawn again,
//! as in regular mode: rows in scrollback stay as the terminal holds them, until a replay (a resize, a
//! theme or session change) commits everything again at the new width.

use std::collections::HashSet;
use std::sync::Arc;

use ratatui::buffer::Buffer;
use ratatui::layout::Rect;

use super::cells::{self, CellLayout};
use super::component::{Component, Ctx};
use super::{ViewState, banner, transcript};
use crate::protocol::ToolStatus;
use crate::store::{Cell, CellBody, CellId};
use crate::terminal::inline::encode_rows;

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
    /// Cached indices into `store.transcript.cells()` of visible cells not yet committed.
    live_indices: Vec<usize>,
    /// `store.transcript.structure()` when `live_indices` was last built (`None` when invalid).
    live_structure: Option<(u64, usize)>,
}

impl InlineView {
    /// Whether `id` is in scrollback (the live transcript skips it).
    pub fn is_committed(&self, id: &CellId) -> bool {
        self.committed.contains(id)
    }

    /// How many cells are in scrollback.
    pub fn committed_len(&self) -> usize {
        self.committed.len()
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

    /// Cached live visible indices when synchronized with `store.transcript.structure()`.
    pub fn cached_live_indices(&self, store: &crate::store::Store) -> Option<&[usize]> {
        (self.live_structure == Some(store.transcript.structure()))
            .then_some(self.live_indices.as_slice())
    }

    /// Refreshes `live_indices` only when the transcript's structural revision changed.
    fn sync_live_indices(&mut self, store: &crate::store::Store) {
        let structure = store.transcript.structure();
        if self.live_structure == Some(structure) {
            return;
        }
        let all = store.transcript.cells();
        self.live_indices.clear();
        self.live_indices.extend(
            store
                .transcript
                .visible_indices()
                .filter(|&index| !self.committed.contains(&all[index].id)),
        );
        self.live_structure = Some(structure);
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

/// Maximum number of scrollback rows emitted during an inline replay (`commit_rows` tail cap).
pub const MAX_INLINE_REPLAY_ROWS: usize = 5_000;

/// Scrollbar width reserved in inline mode (0 so live cells and scrollback commits both lay out at full `cols`).
pub const INLINE_SCROLLBAR_COLS: u16 = 0;

/// Effective transcript content width: in inline mode always full `area_width` (`INLINE_SCROLLBAR_COLS == 0`),
/// otherwise reserves 1 column when `scrollbar_always` and `area_width > 1`.
pub fn content_width(area_width: u16, scrollbar_always: bool, inline: bool) -> u16 {
    if inline {
        area_width.saturating_sub(INLINE_SCROLLBAR_COLS)
    } else if scrollbar_always && area_width > 1 {
        area_width - 1
    } else {
        area_width
    }
}

/// Encodes the cells that are done and not yet committed, in order up to the first that is still changing (every
/// remaining cell with `all`, at exit), into rows `width` wide for scrollback, optionally capped to the tail
/// `max_rows` (used for inline replays), and marks them committed. Empty when there is nothing to commit.
pub fn take_commits(
    ctx: &Ctx<'_>,
    view: &mut ViewState,
    width: u16,
    all: bool,
    max_rows: Option<usize>,
) -> Vec<String> {
    with_inline(view, |view, inline| {
        commit_rows(ctx, view, inline, width.max(1), all, max_rows)
    })
    .unwrap_or_default()
}

/// Runs `work` with the inline state taken out of `view`, and puts it back even when `work` panics (the panic goes on):
/// a contained panic must not leave regular mode switched off.
fn with_inline<R>(
    view: &mut ViewState,
    work: impl FnOnce(&mut ViewState, &mut InlineView) -> R,
) -> Option<R> {
    let mut inline = view.inline.take()?;
    let done = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| work(view, &mut inline)));
    view.inline = Some(inline);
    match done {
        Ok(result) => Some(result),
        Err(payload) => std::panic::resume_unwind(payload),
    }
}

fn commit_rows(
    ctx: &Ctx<'_>,
    view: &mut ViewState,
    inline: &mut InlineView,
    width: u16,
    all: bool,
    max_rows: Option<usize>,
) -> Vec<String> {
    inline.sync_live_indices(ctx.store);
    let all_cells = ctx.store.transcript.cells();
    let mut layouts: Vec<(Arc<CellLayout>, bool)> = Vec::new();
    let mut last_notice = inline.last_notice;
    let mut printed = inline.printed;
    let mut consumed = 0usize;
    for &index in &inline.live_indices {
        let cell = &all_cells[index];
        if !all && !settled(cell) {
            break;
        }
        // A run of read-only calls is one row anchored at its first call: it waits while a call runs or a later call
        // of the streaming reply could still join it.
        if !all
            && ctx
                .store
                .transcript
                .tool_batch_open(&cell.id, ctx.store.session.streaming)
        {
            break;
        }
        let layout = view.transcript.cache.get(cell, ctx, width);
        if !all && layout.animated.is_some() {
            break;
        }
        inline.committed.insert(cell.id.clone());
        consumed += 1;
        if !layout.lines.is_empty() {
            let lead = printed && !(last_notice && cells::is_notice(cell));
            printed = true;
            last_notice = cells::is_notice(cell);
            layouts.push((layout, lead));
        }
    }
    if consumed > 0 {
        inline.live_indices.drain(..consumed);
    }
    if layouts.is_empty() {
        return Vec::new();
    }
    let banner_rows = if inline.banner || banner::Banner::hidden(ctx.store) {
        0
    } else {
        banner::Banner::off_screen(ctx, view);
        banner::Banner.desired_height(ctx, width)
    };
    inline.banner = true;
    inline.printed = true;
    inline.last_notice = last_notice;

    let total_rows = usize::from(banner_rows)
        + layouts
            .iter()
            .map(|(layout, lead)| layout.height() + usize::from(*lead))
            .sum::<usize>();
    let mut skip = max_rows.map_or(0, |cap| total_rows.saturating_sub(cap));
    let mut encoded = Vec::with_capacity(total_rows.saturating_sub(skip));
    let mut scratch = Buffer::empty(Rect::new(0, 0, width, 1));
    // Render banner and each committed cell into a per-item reused buffer so huge replays never allocate one
    // monolithic multi-MB buffer or truncate past `u16::MAX` rows. When `max_rows` caps a replay, skip rows above
    // the tail window without rendering them.
    if banner_rows > 0 {
        let b_rows = usize::from(banner_rows);
        if skip >= b_rows {
            skip -= b_rows;
        } else {
            let area = Rect::new(0, 0, width, banner_rows);
            scratch.resize(area);
            scratch.reset();
            banner::Banner::draw(ctx, area, 0, &mut scratch, view);
            encoded.extend(encode_rows(&scratch, area).into_iter().skip(skip));
            skip = 0;
        }
    }
    for (layout, lead) in &layouts {
        if *lead {
            if skip > 0 {
                skip -= 1;
            } else {
                encoded.push(String::new());
            }
        }
        let cell_height = layout.height();
        if skip >= cell_height {
            skip -= cell_height;
            continue;
        }
        let mut offset = skip;
        skip = 0;
        while offset < cell_height {
            let chunk = (cell_height - offset).min(usize::from(u16::MAX));
            let area = Rect::new(0, 0, width, u16::try_from(chunk).unwrap_or(u16::MAX));
            scratch.resize(area);
            scratch.reset();
            transcript::draw_cell_plain(
                ctx,
                view,
                layout,
                -i64::try_from(offset).unwrap_or(i64::MAX),
                area,
                &mut scratch,
            );
            encoded.extend(encode_rows(&scratch, area));
            offset += chunk;
        }
    }
    encoded
}

/// The rows the live transcript takes at `width`: the banner until it is committed, the blank row below committed
/// rows, then the cells not yet committed with one blank row between them.
pub fn live_rows(ctx: &Ctx<'_>, view: &mut ViewState, width: u16) -> u16 {
    with_inline(view, |view, inline| {
        inline.sync_live_indices(ctx.store);
        let banner_rows = if inline.banner || banner::Banner::hidden(ctx.store) {
            0
        } else {
            usize::from(banner::Banner.desired_height(ctx, width))
        };
        let all_cells = ctx.store.transcript.cells();
        let mut live = inline
            .live_indices
            .iter()
            .map(|&index| &all_cells[index])
            .peekable();
        let lead = live.peek().is_some_and(|first| inline.leads(first));
        let mut rows = 0usize;
        while let Some(cell) = live.next() {
            let height = view.transcript.cache.height(cell, ctx, width);
            rows += height
                + usize::from(
                    height > 0 && live.peek().is_some_and(|next| cells::gap_after(cell, next)),
                );
        }
        let lead = usize::from(rows > 0 && lead);
        u16::try_from(banner_rows + lead + rows).unwrap_or(u16::MAX)
    })
    .unwrap_or(0)
}

#[cfg(test)]
mod with_inline_tests {
    use super::*;

    #[test]
    fn a_panic_in_the_inline_work_leaves_regular_mode_on() {
        let mut view = ViewState::new();
        view.inline = Some(InlineView::default());
        let caught = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            with_inline(&mut view, |_, _| panic!("layout failed"))
        }));
        assert!(
            caught.is_err(),
            "the panic goes on to the caller's containment"
        );
        assert!(view.inline.is_some(), "regular mode stays on");
        assert_eq!(with_inline(&mut view, |_, _| 3), Some(3));
    }
}
