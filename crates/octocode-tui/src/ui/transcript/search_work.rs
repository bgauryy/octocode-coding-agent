use super::*;

pub(super) fn refresh(
    st: &mut TranscriptState,
    cells: VisibleCells<'_>,
    ctx: &Ctx<'_>,
    width: u16,
    body: Rect,
    viewport: i64,
    wakes: &mut Vec<Duration>,
) {
    let store = ctx.store;
    let count = cells.order.len();
    if st.search.open && st.search.anchor_pending {
        st.search.anchor = Some(st.last_top);
        st.search.anchor_pending = false;
    }
    let settled = search::Settled {
        generation: st.search.generation(),
        stamp: store.transcript.stamp(),
        structure: store.transcript.structure(),
        content_seq: store.transcript.content_seq(),
        visible: count,
        layout: (
            width,
            store.transcript.layout_epoch,
            store.transcript.expand_all,
            store.transcript.thinking_hidden,
        ),
    };
    // The selection cache can intentionally return text from an older revision during a drag.
    // Never publish that text under the new revision's fingerprint.
    if st.selection.dragging || !st.search.is_searching() || st.search.is_settled(&settled) {
        return;
    }
    if st.search.navigate_ready(&settled) {
        if st.search.selected.is_some() {
            st.reveal_search(body, viewport);
        }
        return;
    }
    let mut next = 0;
    // Changing the query, cell order or layout invalidates the cursor. A streaming tail outside
    // the scanned prefix does not. Revisit earlier edits if they arrived between two frames.
    let partial = st.search.partial.take();
    if let Some((previous, index)) = partial.or_else(|| st.search.settled.map(|s| (s, count)))
        && previous.generation == settled.generation
        && previous.layout == settled.layout
        && previous.structure == settled.structure
        && previous.visible == count
        && let Some((_, changed)) = store.transcript.content_changes(previous.content_seq)
    {
        next = index;
        for at in cells.changed_positions(changed) {
            next = next.min(at);
        }
    }
    // A partial pass has yet to publish its matches. Only a finished pass owns a reusable prefix.
    let prefix = if partial.is_none() { next } else { 0 };
    let query = search::normalize_query(&st.search.query);
    let mut cell_budget = search::CELLS_PER_FRAME;
    let mut byte_budget = search::BYTES_PER_FRAME;
    while next < count && cell_budget > 0 && byte_budget > 0 {
        let cell = cells.at(next);
        next += 1;
        st.search.walked += 1;
        let (width, epoch, expanded, hidden) = settled.layout;
        let fingerprint = (cell.rev, width, epoch, expanded, hidden);
        if st.search.is_fresh(&cell.id, fingerprint) {
            continue;
        }
        let used = st.search.process_with(&cell.id, fingerprint, &query, || {
            st.cache.get(cell, ctx, width);
            st.cache
                .text_rows(&cell.id)
                .expect("the layout was just cached")
        });
        cell_budget -= 1;
        byte_budget = byte_budget.saturating_sub(used.max(1));
    }
    if next == count {
        let ids = (prefix..count).map(|index| &cells.at(index).id);
        if st.search.finalize_from(prefix, ids) {
            st.reveal_search(body, viewport);
        }
        st.search.settled = Some(settled);
    } else {
        st.search.partial = Some((settled, next));
        st.search.set_progress(next, count);
        wakes.push(Duration::ZERO);
    }
}
