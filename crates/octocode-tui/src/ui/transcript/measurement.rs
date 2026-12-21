//! Retained height metadata: refine only unknown cells and patch estimates without walking the transcript.

use std::collections::BTreeSet;

use super::*;

pub(super) fn for_frame(
    st: &mut TranscriptState,
    cells: VisibleCells<'_>,
    ctx: &Ctx<'_>,
    width: u16,
    header: i64,
    memo: Option<FrameMemo>,
    content_seq: u64,
) -> Heights {
    if let Some(memo) = memo
        && let Some((seq, changed)) = ctx.store.transcript.content_changes(memo.seq)
    {
        let mut heights = memo.heights;
        for at in cells.changed_positions(changed) {
            let height = st.cache.height(cells.at(at), ctx, width);
            heights.record(at, height);
        }
        debug_assert_eq!(seq, content_seq);
        let session = &ctx.store.session;
        if memo.session_flags != (session.streaming, session.lists_background_work()) {
            // Only tool cells key their layout on these flags; every other height stays as measured.
            for at in (0..cells.order.len())
                .filter(|&at| matches!(cells.at(at).body, crate::store::CellBody::Tool(_)))
            {
                let height = st.cache.height(cells.at(at), ctx, width);
                heights.record(at, height);
            }
        }
        return heights;
    }
    st.rebuilds += 1;
    Heights::new(cells, &st.cache, ctx, width, header)
}

#[derive(Debug)]
pub(super) struct Heights {
    known: Vec<Option<usize>>,
    pub gaps: Vec<bool>,
    pub estimate: Estimate,
    unknown: BTreeSet<usize>,
}

impl Heights {
    pub fn new(
        cells: VisibleCells<'_>,
        cache: &cache::LayoutCache,
        ctx: &Ctx<'_>,
        width: u16,
        header: i64,
    ) -> Self {
        let known: Vec<_> = cells
            .iter()
            .map(|cell| cache.cached_height(cell, ctx, width))
            .collect();
        let (sum, seen) = known
            .iter()
            .flatten()
            .fold((0usize, 0usize), |(sum, seen), height| {
                (sum + height, seen + 1)
            });
        let average = sum.checked_div(seen).map_or(3, |height| height.max(1));
        let gaps = cells::gaps(cells.iter());
        let heights: Vec<_> = cells
            .iter()
            .zip(&known)
            .map(|(cell, height)| {
                height
                    .or_else(|| cache.estimate(&cell.id))
                    .unwrap_or(average)
            })
            .collect();
        let unknown = known
            .iter()
            .enumerate()
            .filter_map(|(i, height)| height.is_none().then_some(i))
            .collect();
        Self {
            known,
            estimate: Estimate::new(&heights, &gaps, usize::try_from(header).unwrap_or(0)),
            gaps,
            unknown,
        }
    }

    pub fn record(&mut self, index: usize, height: usize) {
        self.known[index] = Some(height);
        self.unknown.remove(&index);
        self.estimate.patch(index, height, self.gaps[index]);
    }

    pub fn height(
        &mut self,
        index: usize,
        cells: VisibleCells<'_>,
        cache: &mut cache::LayoutCache,
        ctx: &Ctx<'_>,
        width: u16,
    ) -> (usize, bool) {
        let height = self.known[index].unwrap_or_else(|| {
            let height = cache.height(cells.at(index), ctx, width);
            self.record(index, height);
            height
        });
        (height, self.gaps[index])
    }

    pub fn complete(&self) -> bool {
        self.unknown.is_empty()
    }

    /// The nearest still-unknown cell; ties go toward earlier history. Known cells are never rescanned.
    pub fn next_unknown(&self, top: usize) -> Option<usize> {
        let before = self.unknown.range(..=top).next_back().copied();
        let after = self.unknown.range(top..).next().copied();
        match (before, after) {
            (Some(before), Some(after)) => Some(if top - before <= after - top {
                before
            } else {
                after
            }),
            (before, after) => before.or(after),
        }
    }
}
