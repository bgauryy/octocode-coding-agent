//! Drawing the transcript: scroll resolution, cell rows and the `Component` impl.

use super::*;

/// Applies the pending scroll requests to the position and returns `(position, bottom position)`.
fn resolve_scroll(
    scroll: &mut ScrollState,
    cells: &[&Cell],
    header: i64,
    viewport: i64,
    estimate: Option<&Estimate>,
    heights: scroll::Heights<'_>,
) -> (Pos, Pos) {
    let count = cells.len();
    let bottom = scroll::bottom(count, header, viewport, heights);
    if count == 0 {
        scroll.follow = true;
        scroll.anchor = None;
        scroll.pending = 0;
        scroll.jump = None;
        return (bottom, bottom);
    }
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
        Some(Jump::Fraction(fraction)) => {
            if let Some(estimate) = estimate {
                let range = estimate
                    .total()
                    .saturating_sub(usize::try_from(viewport).unwrap_or(0));
                let row = (fraction.clamp(0.0, 1.0) * range as f64).round() as usize;
                pos = estimate.pos_of(row);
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
                .find(|&idx| is_user(cells[idx]))
            {
                pos = Pos { idx, off: 0 };
            }
        }
        Some(Jump::NextPrompt) => {
            if let Some(idx) = ((pos.idx + 1)..count).find(|&idx| is_user(cells[idx])) {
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
        scroll.follow = true;
        scroll.anchor = None;
        return (bottom, bottom);
    }
    scroll.follow = false;
    scroll.anchor = Some(Anchor {
        id: cells[pos.idx].id.clone(),
        key: cells[pos.idx].key,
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
    for (row, line) in layout.lines.iter().enumerate() {
        if let Some(y) = screen(row) {
            buf.set_line(body.x, y, line, width);
        }
    }
    for placed in &layout.blocks {
        let start = y0 + i64::try_from(placed.row).unwrap_or(0);
        let end = start + i64::from(placed.height);
        let visible_start = start.max(top);
        let visible_end = end.min(bottom);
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
    for region in &layout.regions {
        let Some(y) = screen(region.row) else {
            continue;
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
        if area.height == 0 || area.width == 0 {
            return;
        }
        let frame_start = Instant::now();
        let store = ctx.store;
        // An `always` scrollbar keeps its column: the cells lay out one column narrower (`ScrollView.getContentWidth`),
        // so it never covers text. `auto` draws over the last column while it shows.
        let always = store.session.meta.settings.interaction.scrollbar == "always";
        let body = if always && area.width > 1 {
            Rect {
                width: area.width - 1,
                ..area
            }
        } else {
            area
        };
        let width = body.width;
        // Regular mode: committed cells are in the terminal's scrollback, not here.
        let inline = view.inline.as_ref();
        let all = store.transcript.cells();
        let layout_key = LayoutKey {
            structure: store.transcript.structure(),
            committed: inline.map(super::super::inline::InlineView::committed_len),
            width,
            epoch: store.transcript.layout_epoch,
            expand_all: store.transcript.expand_all,
            thinking_hidden: store.transcript.thinking_hidden,
        };
        // A drag freezes the layout cache (its heights are read at any revision): nothing is kept across it.
        let memo =
            view.transcript.memo.take().filter(|memo| {
                memo.key.layout == layout_key && !view.transcript.selection.dragging
            });
        // The visible list is rebuilt only when the transcript's shape changed; a streamed delta reuses it.
        let (memo, order) = match memo {
            Some(mut memo) => {
                let order = std::mem::take(&mut memo.order);
                (Some(memo), order)
            }
            None => (
                None,
                if let Some(cached) = inline.and_then(|inline| inline.cached_live_indices(store)) {
                    cached.to_vec()
                } else {
                    store
                        .transcript
                        .visible_indices()
                        .filter(|&index| {
                            inline.is_none_or(|inline| !inline.is_committed(&all[index].id))
                        })
                        .collect()
                },
            ),
        };
        let cells: Vec<&Cell> = order.iter().map(|&index| &all[index]).collect();
        let count = cells.len();
        let viewport = i64::from(body.height);
        // The banner is the first rows of the scroll content, above the history row and the first cell.
        let banner_rows = if super::super::banner::Banner::hidden(store)
            || inline.is_some_and(super::super::inline::InlineView::banner_committed)
        {
            0
        } else {
            i64::from(super::super::banner::Banner.desired_height(ctx, width))
        };
        // Regular mode: no history row; one blank row below the committed rows, as between cells.
        let earlier_row = if inline.is_some() {
            i64::from(
                inline.is_some_and(|inline| cells.first().is_some_and(|first| inline.leads(first))),
            )
        } else {
            i64::from(store.transcript.has_more_before)
        };
        let history_row = inline.is_none() && earlier_row == 1;
        let header = banner_rows + earlier_row;
        let now = ctx.now;
        let key = MemoKey {
            layout: layout_key,
            header,
        };
        let memo = memo.filter(|memo| memo.key == key);
        let content_seq = store.transcript.content_seq();

        // Text rows take clicks too: a click clears the selection, a double click selects a word, a triple click the
        // row, and a shift-click extends (cell regions drawn later sit on top of it).
        view.interact.add(
            Region::scrollable(area, Target::Transcript)
                .accepts(Accepts::SCROLL | Accepts::DRAG | Accepts::CLICK | Accepts::DOUBLE),
        );
        if !ctx.focused && view.transcript.focused_last {
            focus_lost(view);
        }
        view.transcript.focused_last = ctx.focused;

        // ---- Phase A: requests, search, scroll resolution -------------------------------------------------
        let mut wakes: Vec<Duration> = Vec::new();
        let (pos, known, gaps, kept) = {
            let st = &mut view.transcript;
            let layout_sig = (
                width,
                store.transcript.layout_epoch,
                store.transcript.expand_all,
                store.transcript.thinking_hidden,
            );
            if st.selection.anchor.is_some() {
                if let Some(prev) = st.selection_layout
                    && prev != layout_sig
                {
                    st.selection.clear();
                    st.selection_layout = None;
                } else if st.selection_layout.is_none() {
                    st.selection_layout = Some(layout_sig);
                }
            } else {
                st.selection_layout = None;
            }
            st.viewport = body;
            if store.transcript.search_seq != st.search.seen_seq {
                st.search.seen_seq = store.transcript.search_seq;
                st.search.open();
            }
            st.cache.begin_frame(st.selection.dragging);

            // Held-back wheel lines and drag auto-scroll move the view a frame at a time.
            if st.wheel.has_pending() {
                let ms = st.millis(now);
                let (direction, lines) = st.wheel.take_pending(ms);
                st.scroll.scroll(i64::from(direction) * lines);
                if st.wheel.has_pending() {
                    wakes.push(scroll::WHEEL_FRAME);
                }
            }
            if st.selection.dragging && st.auto_scroll.is_active() {
                let lines = st.auto_scroll.tick(now);
                st.scroll.scroll(lines);
                wakes.push(scroll::AUTO_SCROLL_INTERVAL);
            }

            let patched = memo.and_then(|memo| {
                let (seq, changed) = store.transcript.content_changes(memo.seq)?;
                let FrameMemo {
                    mut known,
                    gaps,
                    mut estimate,
                    ..
                } = memo;
                // Only the cells a delta touched measure again; the prefix sums move after them.
                for &index in changed {
                    let Ok(at) = order.binary_search(&index) else {
                        continue;
                    };
                    let height = st.cache.height(cells[at], ctx, width);
                    known[at] = Some(height);
                    estimate.patch(at, height, gaps[at]);
                }
                debug_assert_eq!(seq, content_seq);
                Some((known, gaps, Some(estimate)))
            });
            let (mut known, gaps, kept) = match patched {
                Some(patched) => patched,
                None => {
                    st.rebuilds += 1;
                    let known = cells
                        .iter()
                        .map(|cell| st.cache.cached_height(cell, ctx, width))
                        .collect();
                    (known, super::super::cells::gaps(&cells), None)
                }
            };

            if st.search.open && st.search.anchor_pending {
                st.search.anchor = Some(st.last_top);
                st.search.anchor_pending = false;
            }
            let settled = search::Settled {
                generation: st.search.generation(),
                stamp: store.transcript.stamp(),
                layout: (
                    width,
                    store.transcript.layout_epoch,
                    store.transcript.expand_all,
                    store.transcript.thinking_hidden,
                ),
            };
            if st.search.is_searching() && !st.search.is_settled(&settled) {
                let ids: Vec<&CellId> = cells.iter().map(|cell| &cell.id).collect();
                let mut fresh = 0usize;
                let mut cell_budget = search::CELLS_PER_FRAME;
                let mut byte_budget = i64::try_from(search::BYTES_PER_FRAME).unwrap_or(i64::MAX);
                for cell in &cells {
                    st.search.walked += 1;
                    let fingerprint = (
                        cell.rev,
                        width,
                        store.transcript.layout_epoch,
                        store.transcript.expand_all,
                        store.transcript.thinking_hidden,
                    );
                    if st.search.is_fresh(&cell.id, fingerprint) {
                        fresh += 1;
                        continue;
                    }
                    if cell_budget == 0 || byte_budget <= 0 {
                        continue;
                    }
                    st.cache.get(cell, ctx, width);
                    let Some(rows) = st.cache.text_rows(&cell.id) else {
                        continue;
                    };
                    let used = st.search.process(&cell.id, fingerprint, &rows);
                    cell_budget -= 1;
                    byte_budget -= i64::try_from(used.max(1)).unwrap_or(1);
                    fresh += 1;
                }
                if fresh >= count {
                    if st.search.finalize(&ids) {
                        st.reveal_search(body, viewport);
                    }
                    st.search.settled = Some(settled);
                } else {
                    st.search.set_progress(fresh, count);
                    wakes.push(Duration::ZERO);
                }
            }

            let estimate = matches!(st.scroll.jump, Some(Jump::Fraction(_))).then(|| {
                let average = average_height(&known);
                let heights: Vec<usize> = cells
                    .iter()
                    .zip(&known)
                    .map(|(cell, known)| {
                        known
                            .or_else(|| st.cache.estimate(&cell.id))
                            .unwrap_or(average)
                    })
                    .collect();
                Estimate::new(&heights, &gaps, usize::try_from(header).unwrap_or(0))
            });

            let cache = &mut st.cache;
            let mut measure = |idx: usize| -> (usize, bool) {
                let height = match known[idx] {
                    Some(height) => height,
                    None => {
                        let height = cache.height(cells[idx], ctx, width);
                        known[idx] = Some(height);
                        height
                    }
                };
                (height, gaps[idx])
            };
            let (pos, _bottom) = resolve_scroll(
                &mut st.scroll,
                &cells,
                header,
                viewport,
                estimate.as_ref(),
                &mut measure,
            );
            (pos, known, gaps, kept)
        };
        for wake in wakes {
            view.request_frame_in(wake);
        }
        let mut known = known;
        // With no cells nothing scrolls: the header (the banner) shows whole from the top.
        let pos = if count == 0 { scroll::top(header) } else { pos };

        // ---- Phase B: draw the cells in view --------------------------------------------------------------
        view.transcript.window.clear();
        view.transcript.visible_ids.clear();
        let body_top = i64::from(body.y);
        let body_bottom = i64::from(body.bottom());
        let mut screen_y = body_top;
        let mut banner_drawn = false;
        if pos.off < 0 {
            let rows = -pos.off;
            // The header's last `rows` rows show: the banner's tail, then the history row.
            let skipped = header - rows;
            if banner_rows > skipped {
                let skip = u16::try_from(skipped.max(0)).unwrap_or(0);
                let shown = u16::try_from(banner_rows - i64::from(skip)).unwrap_or(0);
                let banner_area = Rect {
                    height: shown.min(body.height),
                    ..body
                };
                super::super::banner::Banner::draw(ctx, banner_area, skip, buf, view);
                banner_drawn = true;
            }
            if history_row {
                let key = store.keymap.shortcut_text(cmd::LOAD_EARLIER);
                let key = if key == "unbound" {
                    String::new()
                } else {
                    format!(" or {key}")
                };
                let text = truncate(
                    &format!(" ↑ Earlier entries not shown · scroll up{key} to load earlier"),
                    usize::from(width),
                )
                .into_owned();
                let row = body_top + (header - 1 - skipped);
                if row < body_bottom {
                    buf.set_line(
                        body.x,
                        u16::try_from(row).unwrap_or(body.y),
                        &Line::from(Span::styled(text, ctx.theme.style(Token::Dim))),
                        width,
                    );
                }
            }
            screen_y += rows;
        }
        if banner_rows > 0 && !banner_drawn {
            super::super::banner::Banner::off_screen(ctx, view);
        }
        let mut changed = false;
        let mut idx = pos.idx;
        let mut row_off = pos.off.max(0);
        while idx < count && screen_y < body_bottom {
            let cell = cells[idx];
            let layout = view.transcript.cache.get(cell, ctx, width);
            let height = layout.height();
            let y0 = screen_y - row_off;
            view.transcript.window.push(WindowCell {
                id: cell.id.clone(),
                idx,
                y0,
                height,
            });
            view.transcript.visible_ids.push(cell.id.clone());
            if known[idx] != Some(height) {
                known[idx] = Some(height);
                changed = true;
            }
            draw_cell(ctx, view, &layout, y0, body, buf);
            screen_y = y0
                + i64::try_from(height).unwrap_or(0)
                + i64::from(idx + 1 < count && height > 0 && gaps[idx]);
            idx += 1;
            row_off = 0;
        }

        // ---- Metrics, background measuring ----------------------------------------------------------------
        // A frame that kept every height and measured nothing new has nothing to rebuild.
        let kept = kept.filter(|_| !changed);
        let unknown: Vec<usize> = if kept.is_some() {
            Vec::new()
        } else {
            known
                .iter()
                .enumerate()
                .filter(|(_, height)| height.is_none())
                .map(|(idx, _)| idx)
                .collect()
        };
        if !unknown.is_empty() {
            let mut order = unknown;
            order.sort_by_key(|index| index.abs_diff(pos.idx));
            let budget = view.transcript.measure_budget;
            let deadline = (frame_start + budget.frame).max(Instant::now() + budget.floor);
            for (done, index) in order.iter().enumerate() {
                if done > 0 && Instant::now() >= deadline {
                    break;
                }
                let height = view.transcript.cache.height(cells[*index], ctx, width);
                known[*index] = Some(height);
            }
            if known.iter().any(Option::is_none) {
                view.request_frame_in(Duration::ZERO);
            }
        }
        // Rows counted against estimates are not new output when the estimates get measured.
        let all_known = kept.is_some() || known.iter().all(Option::is_some);
        let basis = all_known.then_some((
            width,
            store.transcript.layout_epoch,
            store.transcript.expand_all,
            store.transcript.thinking_hidden,
        ));
        let estimate = match kept {
            Some(estimate) => estimate,
            None => {
                view.transcript.rebuilds += 1;
                let average = average_height(&known);
                let heights: Vec<usize> = cells
                    .iter()
                    .zip(&known)
                    .map(|(cell, known)| {
                        known
                            .or_else(|| view.transcript.cache.estimate(&cell.id))
                            .unwrap_or(average)
                    })
                    .collect();
                Estimate::new(&heights, &gaps, usize::try_from(header).unwrap_or(0))
            }
        };
        let total = estimate.total();
        let top_row = estimate
            .row_of(pos)
            .min(total.saturating_sub(usize::from(body.height)));
        let following = view.transcript.scroll.follow;
        // Estimates are worth keeping only when every height is measured (an estimate gets refined next frame).
        view.transcript.memo = all_known.then_some(FrameMemo {
            key,
            order,
            seq: content_seq,
            known,
            gaps,
            estimate,
        });
        {
            let st = &mut view.transcript;
            st.top_row = top_row;
            st.total_rows = total;
            st.max_scroll = total.saturating_sub(usize::from(body.height));
            st.at_top = pos == scroll::top(header);
            st.last_top = (pos.idx, usize::try_from(pos.off.max(0)).unwrap_or(0));
            st.arrivals
                .track(following, top_row, total, usize::from(body.height), basis);
            // A drag held past an end that cannot move further stops ticking until the pointer moves again.
            let direction = st.auto_scroll.direction();
            if (direction < 0 && st.at_top) || (direction > 0 && following) {
                st.auto_scroll.stop();
            }
        }
        if view.transcript.selection.dragging {
            follow_drag(view);
        }

        // ---- Phase C: overlays ----------------------------------------------------------------------------
        paint_selection(ctx, body, buf, view);
        paint_search_matches(ctx, body, buf, view);
        let scrollbar_column = paint_scrollbar(ctx, area, buf, view, total, top_row);
        paint_pill(
            ctx,
            body,
            buf,
            view,
            total,
            top_row,
            following,
            scrollbar_column,
        );
        paint_flashes(ctx, area, buf, view);
        paint_search_box(ctx, area, buf, view);

        // Cache bounds: layouts of cells far from the view go first; a selection's cells stay.
        let range = view
            .transcript
            .selection
            .range(|id| store.transcript.index_of(id));
        view.transcript.cache.trim(
            count,
            |id| {
                range.is_some_and(|range| {
                    store
                        .transcript
                        .index_of(id)
                        .is_some_and(|index| index >= range.start.0 && index <= range.end.0)
                })
            },
            |id| store.transcript.index_of(id).is_some(),
        );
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

fn average_height(known: &[Option<usize>]) -> usize {
    let (sum, seen) = known
        .iter()
        .flatten()
        .fold((0usize, 0usize), |(sum, seen), height| {
            (sum + height, seen + 1)
        });
    sum.checked_div(seen).map_or(3, |average| average.max(1))
}

impl TranscriptState {
    /// Scrolls so the selected match is in view, clear of the box, when it is not already.
    fn reveal_search(&mut self, body: Rect, viewport: i64) {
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
