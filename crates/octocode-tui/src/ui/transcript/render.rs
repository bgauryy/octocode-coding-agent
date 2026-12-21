use super::*;

pub(super) fn render_transcript(ctx: &Ctx<'_>, area: Rect, buf: &mut Buffer, view: &mut ViewState) {
    if area.height == 0 || area.width == 0 {
        return;
    }
    let frame_start = Instant::now();
    let store = ctx.store;
    // An `always` scrollbar keeps its column: the cells lay out one column narrower (`ScrollView.getContentWidth`),
    // so it never covers text. `auto` draws over the last column while it shows.
    let always =
        view.inline.is_none() && store.session.meta.settings.interaction.scrollbar == "always";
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
    // LayoutCache::begin_frame(dragging) already freezes visible layouts in O(1) without rebuilding Heights.
    let memo = view
        .transcript
        .memo
        .take()
        .filter(|memo| memo.key.layout == layout_key);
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
    let cells = VisibleCells { all, order: &order };
    let count = cells.order.len();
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
            inline
                .is_some_and(|inline| cells.iter().next().is_some_and(|first| inline.leads(first))),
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
    let (pos, mut heights) = {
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
        let old_width = st.viewport.width;
        if old_width > 0
            && old_width != width
            && !st.scroll.follow
            && let Some(anchor) = &mut st.scroll.anchor
            && anchor.offset > 0
        {
            anchor.offset =
                ((anchor.offset as f64) * f64::from(old_width) / f64::from(width)).round() as i64;
        }
        st.viewport = body;
        if st
            .last_theme
            .as_ref()
            .is_none_or(|(rev, _)| *rev != store.app.theme_rev)
        {
            st.last_theme = Some((store.app.theme_rev, ctx.theme.clone()));
        }
        st.last_screen_reader = ctx.screen_reader;
        if store.transcript.search_seq != st.search.seen_seq {
            st.search.seen_seq = store.transcript.search_seq;
            st.search.open();
        }
        st.cache.begin_frame(st.selection.dragging);

        // Held-back wheel lines and drag auto-scroll move the view a frame at a time.
        if st.wheel.has_pending() {
            let ms = st.millis(now);
            let (direction, lines) = st.wheel.take_pending(ms);
            let actions = st.scroll_request(i64::from(direction) * lines, store);
            st.pending_actions.extend(actions);
            if st.wheel.has_pending() {
                wakes.push(scroll::WHEEL_FRAME);
            }
        }
        if st.selection.dragging && st.auto_scroll.is_active() {
            let lines = st.auto_scroll.tick(now);
            st.scroll.scroll(lines);
            wakes.push(scroll::AUTO_SCROLL_INTERVAL);
        }

        // Keep an anchored streaming cell unfolded across `MessageCompleted`, and compensate `Anchor.offset` when
        // `clip_markdown_budget` advances `coarse_start` on the anchored cell.
        if !st.scroll.follow
            && let Some(anchor) = &mut st.scroll.anchor
            && let Ok(anchor_idx) = find_cell(cells, &anchor.id, anchor.key)
        {
            let cell = cells.at(anchor_idx);
            let is_streaming_cell = cell.message().is_some_and(|m| {
                m.role == "assistant"
                    && cells::assistant::is_streaming(m)
                    && store.transcript.segment_view(&cell.id).map_or_else(
                        || crate::store::segments::head_len(m).is_none(),
                        |v| v.is_last,
                    )
            });
            if is_streaming_cell {
                st.reading_stream_cell =
                    Some((cell.id.clone(), cell.toggled, store.transcript.expand_all));
            } else if let Some((ref kept_id, prev_toggled, prev_expand_all)) =
                st.reading_stream_cell
                && (kept_id != &cell.id
                    || prev_toggled != cell.toggled
                    || prev_expand_all != store.transcript.expand_all)
            {
                st.reading_stream_cell = None;
            }
            st.cache
                .set_keep_unfolded(st.reading_stream_cell.as_ref().map(|(id, _, _)| id.clone()));
            let layout = st.cache.get(cell, ctx, width);
            let cur_clipped = layout.clipped_head_lines;
            if let Some((ref prev_id, prev_clipped)) = st.anchor_clipped_head
                && prev_id == &anchor.id
                && cur_clipped > prev_clipped
            {
                let delta = if prev_clipped == 0 {
                    cur_clipped.saturating_sub(1)
                } else {
                    cur_clipped - prev_clipped
                };
                anchor.offset = (anchor.offset - i64::try_from(delta).unwrap_or(0)).max(0);
            }
            st.anchor_clipped_head = Some((anchor.id.clone(), cur_clipped));
        } else {
            st.reading_stream_cell = None;
            st.anchor_clipped_head = None;
            st.cache.set_keep_unfolded(None);
        }

        let mut heights = measurement::for_frame(st, cells, ctx, width, header, memo, content_seq);

        super::search_work::refresh(st, cells, ctx, width, body, viewport, &mut wakes);

        let fraction_position = match st.scroll.jump {
            Some(Jump::Fraction(fraction)) => {
                let range = heights
                    .estimate
                    .total()
                    .saturating_sub(usize::try_from(viewport).unwrap_or(0));
                Some(
                    heights
                        .estimate
                        .pos_of((fraction.clamp(0.0, 1.0) * range as f64).round() as usize),
                )
            }
            _ => None,
        };
        let cache = &mut st.cache;
        let mut measure = |idx: usize| heights.height(idx, cells, cache, ctx, width);
        let (pos, _bottom) = resolve_scroll(
            &mut st.scroll,
            cells,
            header,
            viewport,
            fraction_position,
            &mut measure,
        );
        // If `resolve_scroll` just disengaged `follow` onto a streaming assistant cell on this frame, record it now
        // so `MessageCompleted` before the next frame still keeps it unfolded.
        if !st.scroll.follow
            && st.reading_stream_cell.is_none()
            && let Some(anchor) = &st.scroll.anchor
            && let Ok(anchor_idx) = find_cell(cells, &anchor.id, anchor.key)
        {
            let cell = cells.at(anchor_idx);
            let is_streaming_cell = cell.message().is_some_and(|m| {
                m.role == "assistant"
                    && cells::assistant::is_streaming(m)
                    && store.transcript.segment_view(&cell.id).map_or_else(
                        || crate::store::segments::head_len(m).is_none(),
                        |v| v.is_last,
                    )
            });
            if is_streaming_cell {
                st.reading_stream_cell =
                    Some((cell.id.clone(), cell.toggled, store.transcript.expand_all));
                st.cache.set_keep_unfolded(Some(cell.id.clone()));
            }
        }
        (pos, heights)
    };
    for wake in wakes {
        view.request_frame_in(wake);
    }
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
            draw_history_row(ctx, body, body_top + (header - 1 - skipped), buf);
        }
        screen_y += rows;
    }
    if banner_rows > 0 && !banner_drawn {
        super::super::banner::Banner::off_screen(ctx, view);
    }
    let mut idx = pos.idx;
    let mut row_off = pos.off.max(0);
    while idx < count && screen_y < body_bottom {
        let cell = cells.at(idx);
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
        heights.record(idx, height);
        draw_cell(ctx, view, &layout, y0, body, buf);
        fade_in(ctx, view, &cell.id, y0, height, body, buf);
        screen_y = y0
            + i64::try_from(height).unwrap_or(0)
            + i64::from(idx + 1 < count && height > 0 && heights.gaps[idx]);
        idx += 1;
        row_off = 0;
    }

    // ---- Metrics, background measuring ----------------------------------------------------------------
    let budget = view.transcript.measure_budget;
    let deadline = (frame_start + budget.frame).max(Instant::now() + budget.floor);
    let mut measured = false;
    while let Some(index) = heights.next_unknown(pos.idx) {
        if measured && Instant::now() >= deadline {
            view.request_frame_in(Duration::ZERO);
            break;
        }
        let height = view.transcript.cache.height(cells.at(index), ctx, width);
        heights.record(index, height);
        measured = true;
    }
    let all_known = heights.complete();
    let basis = all_known.then_some((
        width,
        store.transcript.layout_epoch,
        store.transcript.expand_all,
        store.transcript.thinking_hidden,
    ));
    let estimate = &heights.estimate;
    let total = estimate.total();
    let top_row = estimate
        .row_of(pos)
        .min(total.saturating_sub(usize::from(body.height)));
    let following = view.transcript.scroll.follow;
    let tail_rev = count
        .checked_sub(1)
        .map(|last| (cells.at(last).id.clone(), cells.at(last).rev));
    // Partial measurements and the unknown-cell index survive the next scroll or streamed update.
    view.transcript.memo = Some(FrameMemo {
        key,
        order,
        seq: content_seq,
        heights,
        session_flags: (
            store.session.streaming,
            store.session.lists_background_work(),
        ),
    });
    {
        let st = &mut view.transcript;
        st.top_row = top_row;
        st.total_rows = total;
        st.max_scroll = total.saturating_sub(usize::from(body.height));
        st.at_top = pos == scroll::top(header);
        st.last_top = (pos.idx, usize::try_from(pos.off.max(0)).unwrap_or(0));
        let rows_below = total.saturating_sub(top_row + usize::from(body.height));
        st.arrivals
            .track(following, top_row, total, usize::from(body.height), basis);
        st.arrivals
            .track_cells(following, count, tail_rev, rows_below, all_known);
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
    if store.transcript.cells().len() > crate::store::transcript::MAX_LIVE_CELLS
        && view.transcript.scroll.follow
        && view.transcript.selection.is_empty()
        && !view.transcript.search.open
    {
        view.transcript
            .pending_actions
            .push(Action::Transcript(TranscriptAction::PruneLiveWindow));
    }
    trim_caches(ctx, view);
}

/// The `↑ Earlier entries not shown` row at screen row `row`, when it falls inside `body`.
fn draw_history_row(ctx: &Ctx<'_>, body: Rect, row: i64, buf: &mut Buffer) {
    if row >= i64::from(body.bottom()) {
        return;
    }
    let key = ctx.store.keymap.shortcut_text(cmd::LOAD_EARLIER);
    let key = if key == "unbound" {
        String::new()
    } else {
        format!(" or {key}")
    };
    let set = crate::theme::glyphs::set();
    let text = truncate(
        &format!(
            " {} Earlier entries not shown{}scroll up{key} to load earlier",
            set.arrow_up, set.sep
        ),
        usize::from(body.width),
    )
    .into_owned();
    buf.set_line(
        body.x,
        u16::try_from(row).unwrap_or(body.y),
        &Line::from(Span::styled(text, ctx.theme.style(Token::Dim))),
        body.width,
    );
}

/// Cache bounds: layouts of cells far from the view go first; a selection's cells stay.
fn trim_caches(ctx: &Ctx<'_>, view: &mut ViewState) {
    let store = ctx.store;
    let all = store.transcript.cells();
    let range = view
        .transcript
        .selection
        .range(|id| store.transcript.index_of(id));
    // Committed inline cells are still alive. Comparing to only the live rows
    // would scan the entire cache every frame after 256 scrollback cells.
    view.transcript
        .search
        .trim(all.len(), |id| store.transcript.index_of(id).is_some());
    view.transcript.cache.trim(
        all.len(),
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

/// The fade-in of a cell added live: dim for the first half of `FADE_IN`, then full strength. It paints over the rows
/// already drawn (the cached layout is untouched), is skipped under reduced motion and screen readers, and asks for the
/// frames that end it, so a settled screen asks for none.
fn fade_in(
    ctx: &Ctx<'_>,
    view: &mut ViewState,
    id: &CellId,
    y0: i64,
    height: usize,
    body: Rect,
    buf: &mut Buffer,
) {
    use crate::store::transcript::FADE_IN;
    let Some(born) = ctx.store.transcript.born(id) else {
        return;
    };
    if !crate::ui::accessibility::motion_allowed(ctx) {
        return;
    }
    let age = ctx.now.saturating_duration_since(born);
    let half = FADE_IN / 2;
    if age >= FADE_IN {
        return;
    }
    if age < half {
        let top = y0.max(i64::from(body.y));
        let bottom = (y0 + i64::try_from(height).unwrap_or(0)).min(i64::from(body.bottom()));
        if bottom > top {
            crate::ui::design::dim_area(
                buf,
                Rect {
                    y: u16::try_from(top).unwrap_or(0),
                    height: u16::try_from(bottom - top).unwrap_or(0),
                    ..body
                },
            );
        }
        view.request_frame_in(half - age);
    } else {
        view.request_frame_in(FADE_IN - age);
    }
}
