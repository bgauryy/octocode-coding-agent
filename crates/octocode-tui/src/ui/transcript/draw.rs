//! Drawing the transcript: scroll resolution, cell rows and the `Component` impl.

use super::*;

/// Applies the pending scroll requests to the position and returns `(position, bottom position)`.
pub(super) fn resolve_scroll(
    scroll: &mut ScrollState,
    cells: VisibleCells<'_>,
    header: i64,
    viewport: i64,
    fraction_position: Option<Pos>,
    heights: scroll::Heights<'_>,
) -> (Pos, Pos) {
    let count = cells.order.len();
    let bottom = scroll::bottom(count, header, viewport, heights);
    if count == 0 {
        scroll.follow = true;
        scroll.anchor = None;
        scroll.pending = 0;
        scroll.jump = None;
        return (bottom, bottom);
    }
    let was_following = scroll.follow;
    let user_moved_down = scroll.pending > 0
        || matches!(
            scroll.jump,
            Some(Jump::Bottom | Jump::NextPrompt | Jump::Fraction(_))
        );
    let mut pos = match (&scroll.anchor, scroll.follow) {
        (Some(anchor), false) => match find_cell(cells, &anchor.id, anchor.key) {
            Ok(idx) => Pos {
                idx,
                off: anchor.offset,
            },
            Err(near) => Pos {
                idx: near.min(count - 1),
                off: 0,
            },
        },
        _ => bottom,
    };
    match scroll.jump.take() {
        Some(Jump::Top) => pos = scroll::top(header),
        Some(Jump::Bottom) => pos = bottom,
        Some(Jump::Fraction(_)) => {
            if let Some(at) = fraction_position {
                pos = at;
            }
        }
        Some(Jump::Cell { id, row, lead }) => {
            if let Some(idx) = cells.iter().position(|cell| cell.id == id) {
                let at = Pos {
                    idx,
                    off: i64::try_from(row).unwrap_or(0),
                };
                pos = scroll::walk(
                    at,
                    -i64::try_from(lead).unwrap_or(0),
                    count,
                    header,
                    heights,
                );
            }
        }
        Some(Jump::PreviousPrompt) => {
            let before = pos.idx + usize::from(pos.off > 0);
            if let Some(idx) = (0..before.min(count))
                .rev()
                .find(|&idx| is_user(cells.at(idx)))
            {
                pos = Pos { idx, off: 0 };
            }
        }
        Some(Jump::NextPrompt) => {
            if let Some(idx) = ((pos.idx + 1)..count).find(|&idx| is_user(cells.at(idx))) {
                pos = Pos { idx, off: 0 };
            }
        }
        None => {}
    }
    if scroll.pending != 0 {
        pos = scroll::normalize(pos, count, header, heights);
        pos = scroll::walk(pos, scroll.pending, count, header, heights);
        scroll.pending = 0;
    }
    pos = scroll::normalize(pos, count, header, heights);
    if pos >= bottom {
        if was_following || user_moved_down {
            scroll.follow = true;
            scroll.anchor = None;
            return (bottom, bottom);
        }
        // Content shrank above `bottom` while the reader was scrolled up: stay unfollowed and anchor at `bottom`.
        scroll.follow = false;
        scroll.anchor = Some(Anchor {
            id: cells.at(bottom.idx).id.clone(),
            key: cells.at(bottom.idx).key,
            offset: bottom.off,
        });
        return (bottom, bottom);
    }
    scroll.follow = false;
    scroll.anchor = Some(Anchor {
        id: cells.at(pos.idx).id.clone(),
        key: cells.at(pos.idx).key,
        offset: pos.off,
    });
    (pos, bottom)
}

/// The first and last column of non-blank cells in `[x0, x1)` of row `y`: where text ends.
fn text_end(buf: &Buffer, y: u16, x0: u16, x1: u16) -> u16 {
    let mut x = x1;
    while x > x0 {
        if buf
            .cell((x - 1, y))
            .is_some_and(|cell| cell.symbol() != " ")
        {
            return x;
        }
        x -= 1;
    }
    x0
}

/// Blanks `[x0, right)` of row `y` unless the text already there ends at least a cell before `text_col`: a label
/// drawn over text must not leave a cut word beside it (`compositeFlashLines`).
pub(super) fn blank_if_cut(
    buf: &mut Buffer,
    y: u16,
    x0: u16,
    text_col: u16,
    text_width: u16,
    right: u16,
) {
    let covered = text_end(buf, y, x0, text_col.saturating_add(text_width).min(right));
    if covered > text_col.saturating_sub(1) {
        for x in x0..right {
            if let Some(cell) = buf.cell_mut((x, y)) {
                cell.reset();
            }
        }
    }
}

/// Draws one cell whose first row is screen row `y0` (negative when scrolled off).
pub(in crate::ui) fn draw_cell(
    ctx: &Ctx<'_>,
    view: &mut ViewState,
    layout: &Arc<CellLayout>,
    y0: i64,
    body: Rect,
    buf: &mut Buffer,
) {
    draw_cell_inner(ctx, view, layout, y0, body, buf, true);
}

/// Draws one cell for scrollback output without registering throwaway hit-test regions in `view.interact`.
pub(in crate::ui) fn draw_cell_plain(
    ctx: &Ctx<'_>,
    view: &mut ViewState,
    layout: &Arc<CellLayout>,
    y0: i64,
    body: Rect,
    buf: &mut Buffer,
) {
    draw_cell_inner(ctx, view, layout, y0, body, buf, false);
}

fn draw_cell_inner(
    ctx: &Ctx<'_>,
    view: &mut ViewState,
    layout: &Arc<CellLayout>,
    y0: i64,
    body: Rect,
    buf: &mut Buffer,
    register_interact: bool,
) {
    let top = i64::from(body.y);
    let bottom = i64::from(body.bottom());
    let width = body.width;
    let osc8 = ctx.store.session.meta.terminal.hyperlinks;
    let screen = |row: usize| -> Option<u16> {
        let y = y0 + i64::try_from(row).ok()?;
        (y >= top && y < bottom).then(|| u16::try_from(y).unwrap_or(0))
    };
    let first = usize::try_from(top.saturating_sub(y0)).unwrap_or(0);
    let end = usize::try_from(bottom.saturating_sub(y0)).unwrap_or(0);
    for (row, line) in layout.lines.iter().enumerate().take(end).skip(first) {
        if let Some(y) = screen(row) {
            buf.set_line(body.x, y, line, width);
        }
    }
    let block_start = layout
        .blocks
        .partition_point(|placed| placed.row.saturating_add(usize::from(placed.height)) <= first);
    for placed in &layout.blocks[block_start..] {
        if placed.row >= end {
            break;
        }
        let start = y0 + i64::try_from(placed.row).unwrap_or(0);
        let end_y = start + i64::from(placed.height);
        let visible_start = start.max(top);
        let visible_end = end_y.min(bottom);
        if visible_start >= visible_end {
            continue;
        }
        let col = placed.col.min(width);
        let block_width = width.saturating_sub(col);
        if block_width == 0 {
            continue;
        }
        let rect = Rect {
            x: body.x.saturating_add(col),
            y: u16::try_from(visible_start).unwrap_or(0),
            width: block_width,
            height: u16::try_from(visible_end - visible_start).unwrap_or(0),
        };
        let first_row = u16::try_from(visible_start - start).unwrap_or(0);
        // A screen reader reads the block's text projection.
        crate::ui::accessibility::render_rich_rows(ctx, &placed.block, rect, first_row, buf, view);
    }
    let mut register_region = |region: &crate::ui::cells::CellRegion| {
        let Some(y) = screen(region.row) else {
            return;
        };
        let x = body.x + region.col.min(width);
        let region_width = if region.width == 0 {
            width.saturating_sub(region.col)
        } else {
            region.width
        };
        let rect = Rect {
            x,
            y,
            width: region_width.min(body.right().saturating_sub(x)),
            height: 1,
        };
        if let Target::Link { url } = &region.target
            && osc8
        {
            link::set_link_span(buf, rect, url);
        }
        if register_interact {
            let mut entry = Region::new(rect, region.target.clone()).hover(region.hover);
            entry.tooltip.clone_from(&region.tooltip);
            view.interact.add(entry);
        }
    };
    if let Some(split) = layout.regions_sorted_len {
        let sorted = &layout.regions[..split];
        let reg_start = sorted.partition_point(|region| region.row < first);
        let reg_end = sorted.partition_point(|region| region.row < end);
        for region in &sorted[reg_start..reg_end] {
            register_region(region);
        }
        if first == 0 && end > 0 {
            for region in &layout.regions[split..] {
                register_region(region);
            }
        }
    } else {
        for region in &layout.regions {
            register_region(region);
        }
    }
}

/// Whether screen row `y` shows a row of an image block (the pill and flashes leave those rows alone).
pub(super) fn is_image_row(state: &TranscriptState, y: u16) -> bool {
    let y = i64::from(y);
    state.window.iter().any(|window| {
        let height = i64::try_from(window.height).unwrap_or(0);
        if y < window.y0 || y >= window.y0 + height {
            return false;
        }
        let row = usize::try_from(y - window.y0).unwrap_or(0);
        state.cache.peek_layout(&window.id).is_some_and(|layout| {
            layout.blocks.iter().any(|placed| {
                matches!(*placed.block, RichBlock::Image(_))
                    && row >= placed.row
                    && row < placed.row + usize::from(placed.height)
            })
        })
    })
}

impl Component for Transcript {
    fn desired_height(&self, _ctx: &Ctx<'_>, _width: u16) -> u16 {
        u16::MAX
    }

    fn render(&self, ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
        super::render::render_transcript(ctx, area, buf, view);
    }

    fn next_frame_in(&self, ctx: &Ctx<'_>, view: &ViewState) -> Option<Duration> {
        view.transcript
            .visible_ids
            .iter()
            .filter_map(|id| ctx.store.transcript.get(id))
            .filter_map(|cell| cells::animation(cell, ctx).map(|(_, next)| next))
            .min()
    }
}

impl TranscriptState {
    /// Scrolls so the selected match is in view, clear of the box, when it is not already.
    pub(super) fn reveal_search(&mut self, body: Rect, viewport: i64) {
        let Some((found, matched)) = self.search.selected_match() else {
            return;
        };
        let (Some(first), Some(last)) = (matched.segs.first(), matched.segs.last()) else {
            return;
        };
        let covered_end = i64::from(search::box_rect(body).bottom() - body.y);
        let top = i64::from(body.y);
        let bottom = i64::from(body.bottom());
        let mut visible = false;
        if let Some(window) = self.window.iter().find(|window| window.id == found.id) {
            let first_y = window.y0 + i64::try_from(first.row).unwrap_or(0);
            let last_y = window.y0 + i64::try_from(last.row).unwrap_or(0);
            visible = first_y >= top + covered_end && last_y < bottom;
        }
        if !visible {
            let lead = (viewport / 3).max(covered_end);
            self.scroll.jump_to(Jump::Cell {
                id: found.id.clone(),
                row: first.row,
                lead: usize::try_from(lead).unwrap_or(0),
            });
        }
    }
}
