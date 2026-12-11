//! The per-cell layout cache, keyed by `(id, rev, width, layout epoch, expand-all, thinking-hidden)`. An animation tick
//! does not rebuild a layout: the rows that animate are redrawn in place (`cells::repaint`).
//!
//! A cell's height outlives its layout: heights are tiny and stay for every cell the
//! transcript has measured, while the layouts (`Arc<CellLayout>`) are bounded by entry count and bytes and the ones
//! unused longest go first, so a long session costs memory in proportion to what was read recently, not to its
//! length. While a selection drags, layouts are frozen: a cached entry at the same width is reused whatever its
//! revision, so the text under the pointer does not move (codex `selection.rs`).

use std::collections::HashMap;
use std::sync::Arc;

use crate::store::{Cell, CellId};
use crate::ui::cells::{self, CellLayout, RowText, StreamCaches};
use crate::ui::component::Ctx;

/// Most layouts kept.
pub const MAX_ENTRIES: usize = 512;

/// Most bytes of layouts kept (an estimate: text plus a fixed cost per span, line and block).
pub const MAX_BYTES: usize = 8 * 1024 * 1024;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct LayoutKey {
    pub rev: u64,
    pub width: u16,
    pub epoch: u64,
    pub expand_all: bool,
    pub thinking_hidden: bool,
    pub streaming: bool,
}

#[derive(Debug)]
struct Entry {
    key: LayoutKey,
    /// The animation tick the retained layout was drawn at.
    tick: u64,
    height: usize,
    layout: Option<Arc<CellLayout>>,
    text: Option<Arc<RowText>>,
    bytes: usize,
    used: u64,
}

#[derive(Debug, Default)]
pub struct LayoutCache {
    entries: HashMap<CellId, Entry>,
    /// Layouts built since the counter was last reset (tests assert only the changed cell rebuilds).
    pub builds: u64,
    /// Animated rows redrawn in place since the counter was last reset.
    pub repaints: u64,
    frame: u64,
    frozen: bool,
    retained: usize,
    retained_bytes: usize,
    /// The streaming replies' Markdown rows, kept across deltas (one cache per layout cache, no process-wide state).
    streams: StreamCaches,
}

fn estimate_bytes(layout: &CellLayout) -> usize {
    let lines: usize = layout
        .lines
        .iter()
        .map(|line| {
            24 + line
                .spans
                .iter()
                .map(|span| 40 + span.content.len())
                .sum::<usize>()
        })
        .sum();
    lines + layout.blocks.len() * 256 + layout.regions.len() * 96
}

impl LayoutCache {
    /// Starts a frame. `frozen` keeps stale layouts while a selection drags.
    pub fn begin_frame(&mut self, frozen: bool) {
        self.frame += 1;
        self.frozen = frozen;
    }

    fn key_for(cell: &Cell, ctx: &Ctx<'_>, width: u16) -> LayoutKey {
        let transcript = &ctx.store.transcript;
        let streaming = match &cell.body {
            crate::store::CellBody::Tool(tool) => {
                matches!(
                    crate::ui::cells::tool::state(tool),
                    crate::protocol::UiState::Running | crate::protocol::UiState::Waiting
                ) && ctx.store.session.streaming
            }
            _ => false,
        };
        LayoutKey {
            rev: cell.rev,
            width,
            epoch: transcript.layout_epoch,
            expand_all: transcript.expand_all,
            thinking_hidden: transcript.thinking_hidden,
            streaming,
        }
    }

    /// The height of `cell` at `width` when it is known and current (or frozen), without building anything.
    pub fn cached_height(&self, cell: &Cell, ctx: &Ctx<'_>, width: u16) -> Option<usize> {
        let entry = self.entries.get(&cell.id)?;
        let wanted = Self::key_for(cell, ctx, width);
        if entry.key == wanted || (self.frozen && entry.key.width == width) {
            Some(entry.height)
        } else {
            None
        }
    }

    /// The last known height of a cell at any width or revision: an estimate for a cell that must lay out again.
    pub fn estimate(&self, id: &CellId) -> Option<usize> {
        self.entries.get(id).map(|entry| entry.height)
    }

    /// The retained layout of `id`, whatever its revision (selection copy reads the rows it drew).
    pub fn peek_layout(&self, id: &CellId) -> Option<Arc<CellLayout>> {
        self.entries.get(id).and_then(|entry| entry.layout.clone())
    }

    /// The height of `cell` at `width`, laying it out when unknown.
    pub fn height(&mut self, cell: &Cell, ctx: &Ctx<'_>, width: u16) -> usize {
        if let Some(height) = self.cached_height(cell, ctx, width) {
            if let Some(entry) = self.entries.get_mut(&cell.id) {
                entry.used = self.frame;
            }
            return height;
        }
        self.get(cell, ctx, width).height()
    }

    /// The layout of `cell` at `width`, built when its key changed (or its layout was evicted).
    pub fn get(&mut self, cell: &Cell, ctx: &Ctx<'_>, width: u16) -> Arc<CellLayout> {
        let tick = cells::animation(cell, ctx).map_or(0, |(tick, _)| tick);
        let key = Self::key_for(cell, ctx, width);
        if let Some(entry) = self.entries.get_mut(&cell.id) {
            let current = entry.key == key || (self.frozen && entry.key.width == width);
            if current && let Some(layout) = entry.layout.as_mut() {
                entry.used = self.frame;
                if entry.tick == tick || self.frozen {
                    return layout.clone();
                }
                if cells::repaint(cell, ctx, width, Arc::make_mut(layout)) {
                    entry.tick = tick;
                    entry.text = None;
                    self.repaints += 1;
                    return layout.clone();
                }
            }
        }
        self.builds += 1;
        let layout = Arc::new(cells::transcript_layout(
            cell,
            ctx,
            width,
            &mut self.streams,
        ));
        let bytes = estimate_bytes(&layout);
        if let Some(old) = self.entries.get(&cell.id)
            && old.layout.is_some()
        {
            self.retained -= 1;
            self.retained_bytes = self.retained_bytes.saturating_sub(old.bytes);
        }
        self.retained += 1;
        self.retained_bytes += bytes;
        self.entries.insert(
            cell.id.clone(),
            Entry {
                key,
                tick,
                height: layout.height(),
                layout: Some(layout.clone()),
                text: None,
                bytes,
                used: self.frame,
            },
        );
        layout
    }

    /// The plain rows of `id`'s retained layout (built once per layout).
    pub fn text_rows(&mut self, id: &CellId) -> Option<Arc<RowText>> {
        let entry = self.entries.get_mut(id)?;
        let layout = entry.layout.as_ref()?;
        let text = entry
            .text
            .get_or_insert_with(|| Arc::new(cells::text_rows(layout)));
        Some(text.clone())
    }

    /// Drops layouts past the bounds, least recently used first, never one used this frame or one `keep` names;
    /// then forgets cells the transcript no longer holds once they outnumber it.
    pub fn trim(
        &mut self,
        live_cells: usize,
        keep: impl Fn(&CellId) -> bool,
        alive: impl Fn(&CellId) -> bool,
    ) {
        if self.retained > MAX_ENTRIES || self.retained_bytes > MAX_BYTES {
            let mut order: Vec<(u64, CellId)> = self
                .entries
                .iter()
                .filter(|(id, entry)| {
                    entry.layout.is_some() && entry.used != self.frame && !keep(id)
                })
                .map(|(id, entry)| (entry.used, id.clone()))
                .collect();
            order.sort_by_key(|(used, _)| *used);
            for (_, id) in order {
                if self.retained <= MAX_ENTRIES && self.retained_bytes <= MAX_BYTES {
                    break;
                }
                if let Some(entry) = self.entries.get_mut(&id)
                    && entry.layout.take().is_some()
                {
                    entry.text = None;
                    self.retained -= 1;
                    self.retained_bytes = self.retained_bytes.saturating_sub(entry.bytes);
                    entry.bytes = 0;
                }
            }
        }
        if self.entries.len() > live_cells + 256 {
            self.entries.retain(|id, _| alive(id));
            self.retained = self
                .entries
                .values()
                .filter(|entry| entry.layout.is_some())
                .count();
            self.retained_bytes = self.entries.values().map(|entry| entry.bytes).sum();
        }
    }

    /// Cells with a known height.
    #[cfg(test)]
    pub fn len(&self) -> usize {
        self.entries.len()
    }

    /// Layouts currently retained.
    #[cfg(test)]
    pub fn retained(&self) -> usize {
        self.retained
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::transcript::{Notice, SortKey};
    use crate::store::{CellBody, NoticeLevel, Store};
    use crate::theme::Theme;
    use std::time::Instant;

    fn notice_cell(index: u64, text: &str, rev: u64) -> Cell {
        Cell {
            id: CellId::Local(index),
            key: SortKey {
                order: index,
                sub: 0,
            },
            rev,
            toggled: false,
            body: CellBody::Notice(Notice {
                level: NoticeLevel::Info,
                text: text.to_string(),
                status: false,
            }),
        }
    }

    #[test]
    fn rebuilds_only_the_cell_whose_revision_changed() {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut cache = LayoutCache::default();
        let a = notice_cell(1, "alpha", 1);
        let b = notice_cell(2, "beta", 2);
        cache.begin_frame(false);
        cache.get(&a, &ctx, 40);
        cache.get(&b, &ctx, 40);
        assert_eq!(cache.builds, 2);
        cache.begin_frame(false);
        cache.get(&a, &ctx, 40);
        cache.get(&b, &ctx, 40);
        assert_eq!(cache.builds, 2, "unchanged cells are reused");
        let changed = notice_cell(2, "beta changed", 3);
        cache.get(&changed, &ctx, 40);
        assert_eq!(cache.builds, 3);
        cache.get(&a, &ctx, 20);
        assert_eq!(cache.builds, 4, "a new width lays out again");
    }

    fn running_tool_cell(rev: u64) -> Cell {
        let tool: crate::protocol::Tool = serde_json::from_value(serde_json::json!({
            "toolCallId": "run1", "toolName": "bash", "status": "running", "text": "", "startedAt": 1000.0,
            "display": { "title": "Bash", "summary": "cargo test", "blocks": [] }
        }))
        .unwrap_or_else(|error| panic!("tool: {error}"));
        Cell {
            id: CellId::Tool("run1".to_string()),
            key: SortKey::default(),
            rev,
            toggled: false,
            body: CellBody::Tool(Box::new(tool)),
        }
    }

    fn row_text(layout: &CellLayout, row: usize) -> String {
        layout.lines[row]
            .spans
            .iter()
            .map(|span| span.content.as_ref())
            .collect()
    }

    /// Builds per 200 ms of wall time for one running tool cell: 25 ticks (5 s) at 1 s into the call.
    fn builds_over_ticks(cell: &Cell, width: u16) -> (u64, String, String) {
        let store = Store::new();
        let theme = Theme::default();
        let mut cache = LayoutCache::default();
        let mut first = String::new();
        let mut last = String::new();
        for tick in 0..25u64 {
            let ctx = Ctx::new(&store, &theme, Instant::now(), 1000.0 + 200.0 * tick as f64);
            cache.begin_frame(false);
            let layout = cache.get(cell, &ctx, width);
            let fresh = cells::transcript_layout(cell, &ctx, width, &mut StreamCaches::default());
            assert_eq!(
                *layout, fresh,
                "tick {tick}: a patched layout is the layout a rebuild draws"
            );
            if tick == 0 {
                first = row_text(&layout, 0);
            }
            last = row_text(&layout, 0);
        }
        (cache.builds, first, last)
    }

    #[test]
    fn an_animation_tick_patches_the_header_and_builds_nothing() {
        let cell = running_tool_cell(1);
        let (builds, first, last) = builds_over_ticks(&cell, 60);
        eprintln!("running tool, 25 ticks of 200 ms: {builds} layout builds");
        assert_eq!(builds, 1, "only the first frame lays the cell out");
        assert_ne!(
            first, last,
            "the clock still counts: {first:?} then {last:?}"
        );
        assert!(last.contains("4.8s"), "{last:?}");
    }

    #[test]
    fn a_tick_that_moves_the_summary_lays_the_cell_out_again() {
        // At 18 columns the summary is cut to what the clock leaves, so the clock's width decides the row.
        let cell = running_tool_cell(1);
        for width in [18, 22, 30] {
            let (builds, _, _) = builds_over_ticks(&cell, width);
            assert!(builds >= 1, "width {width}: {builds}");
        }
    }

    #[test]
    fn a_running_bang_card_patches_its_spinner_and_clock() {
        let message: crate::protocol::Message = serde_json::from_value(serde_json::json!({
            "id": "b1", "role": "bashExecution", "text": "", "complete": false, "status": "streaming",
            "content": [
                { "id": "c0", "type": "text", "text": "$ sleep 9" },
                { "id": "c1", "type": "text", "text": "line" },
            ],
            "timestamp": 1000.0
        }))
        .unwrap_or_else(|error| panic!("message: {error}"));
        let cell = Cell {
            id: CellId::Message("b1".to_string()),
            key: SortKey::default(),
            rev: 1,
            toggled: false,
            body: CellBody::Message(Box::new(message)),
        };
        let store = Store::new();
        let theme = Theme::default();
        let mut cache = LayoutCache::default();
        let mut shown = std::collections::BTreeSet::new();
        for tick in 0..25u64 {
            let ctx = Ctx::new(&store, &theme, Instant::now(), 1000.0 + 200.0 * tick as f64);
            cache.begin_frame(false);
            let layout = cache.get(&cell, &ctx, 60);
            let fresh = cells::transcript_layout(&cell, &ctx, 60, &mut StreamCaches::default());
            assert_eq!(*layout, fresh, "tick {tick}");
            shown.insert(row_text(&layout, layout.lines.len() - 1));
        }
        eprintln!(
            "running ! card, 25 ticks: {} builds, {} repaints",
            cache.builds, cache.repaints
        );
        assert!(shown.len() > 5, "the spinner and clock move: {shown:?}");
        assert!(cache.builds <= 3, "builds: {}", cache.builds);
    }

    #[test]
    fn a_known_height_is_returned_without_building() {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut cache = LayoutCache::default();
        let a = notice_cell(1, "alpha", 1);
        cache.begin_frame(false);
        assert_eq!(cache.cached_height(&a, &ctx, 40), None);
        let height = cache.height(&a, &ctx, 40);
        assert_eq!(cache.cached_height(&a, &ctx, 40), Some(height));
        assert_eq!(cache.builds, 1);
        cache.height(&a, &ctx, 40);
        assert_eq!(cache.builds, 1);
    }

    #[test]
    fn a_frozen_cache_keeps_the_text_under_a_drag() {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut cache = LayoutCache::default();
        let before = notice_cell(1, "alpha", 1);
        cache.begin_frame(false);
        cache.get(&before, &ctx, 40);
        let after = notice_cell(1, "alpha beta gamma", 2);
        cache.begin_frame(true);
        cache.get(&after, &ctx, 40);
        assert_eq!(cache.builds, 1, "the stale layout is shown while selecting");
        cache.begin_frame(false);
        cache.get(&after, &ctx, 40);
        assert_eq!(cache.builds, 2);
    }

    #[test]
    fn trims_to_the_bound_but_keeps_this_frames_layouts_and_every_height() {
        let store = Store::new();
        let theme = Theme::default();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
        let mut cache = LayoutCache::default();
        let total = MAX_ENTRIES as u64 + 40;
        let all: Vec<Cell> = (0..total).map(|i| notice_cell(i, "row", i + 1)).collect();
        cache.begin_frame(false);
        for cell in &all {
            cache.get(cell, &ctx, 40);
        }
        cache.begin_frame(false);
        let recent = &all[all.len() - 1];
        cache.get(recent, &ctx, 40);
        cache.trim(all.len(), |_| false, |_| true);
        assert!(cache.retained() <= MAX_ENTRIES);
        assert!(cache.peek_layout(&recent.id).is_some());
        assert!(
            cache.estimate(&all[0].id).is_some(),
            "heights outlive layouts"
        );
        assert_eq!(cache.len(), all.len());
        let builds = cache.builds;
        cache.begin_frame(false);
        assert!(cache.cached_height(&all[0], &ctx, 40).is_some());
        assert_eq!(
            cache.builds, builds,
            "an evicted cell's height needs no build"
        );
    }

    #[test]
    fn settled_cells_do_not_rebuild_when_session_streaming_flips() {
        let mut store = Store::new();
        store.session.streaming = true;
        let theme = Theme::default();
        let mut cache = LayoutCache::default();
        let cell = notice_cell(1, "settled notice", 1);

        {
            let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
            cache.begin_frame(false);
            cache.get(&cell, &ctx, 40);
        }
        assert_eq!(cache.builds, 1);

        store.session.streaming = false;
        {
            let ctx = Ctx::new(&store, &theme, Instant::now(), 10.0);
            cache.begin_frame(false);
            cache.get(&cell, &ctx, 40);
        }
        assert_eq!(
            cache.builds, 1,
            "turning off streaming must not invalidate settled cells"
        );
    }
}
