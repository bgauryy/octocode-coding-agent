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
fn extracted_text_is_charged_once_and_released_on_replacement() {
    let store = Store::new();
    let theme = Theme::default();
    let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
    let mut cache = LayoutCache::default();
    let cell = notice_cell(1, "cached text", 1);
    cache.get(&cell, &ctx, 40);
    let initial = cache.retained_bytes;
    cache.text_rows(&cell.id).unwrap();
    let charged = cache.retained_bytes;
    assert!(charged > initial);
    cache.text_rows(&cell.id).unwrap();
    assert_eq!(cache.retained_bytes, charged);
    cache.get(&notice_cell(1, "cached text", 2), &ctx, 40);
    assert_eq!(cache.retained_bytes, initial);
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
    assert_eq!(cache.entry_count(), all.len());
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

#[test]
fn dead_cells_release_their_layouts_on_the_next_trim() {
    let store = Store::new();
    let theme = Theme::default();
    let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
    let mut cache = LayoutCache::default();
    assert_eq!(cache.entry_count(), 0);
    let cells: Vec<Cell> = (0..5)
        .map(|i| notice_cell(i, "dead layout release test", i + 1))
        .collect();
    cache.begin_frame(false);
    for cell in &cells {
        cache.get(cell, &ctx, 40);
        cache.text_rows(&cell.id);
    }
    assert_eq!(cache.retained(), 5);
    let before_bytes = cache.retained_bytes();
    assert!(before_bytes > 0);

    // 3 of the 5 cells leave the transcript (e.g. folded into a batch): next trim drops their layouts immediately.
    cache.begin_frame(false);
    cache.trim(2, |_| false, |id| matches!(id, CellId::Local(n) if *n < 2));
    assert_eq!(cache.retained(), 2);
    assert!(cache.retained_bytes() < before_bytes);
    assert!(cache.peek_layout(&cells[0].id).is_some());
    assert!(cache.peek_layout(&cells[1].id).is_some());
    assert!(cache.peek_layout(&cells[2].id).is_none());
    assert!(cache.peek_layout(&cells[3].id).is_none());
    assert!(cache.peek_layout(&cells[4].id).is_none());

    // Clearing the transcript (live_cells == 0) drops every entry and byte at once.
    cache.trim(0, |_| false, |_| false);
    assert_eq!(cache.entry_count(), 0);
    assert_eq!(cache.retained(), 0);
    assert_eq!(cache.retained_bytes(), 0);
}
