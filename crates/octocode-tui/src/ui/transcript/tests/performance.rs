use super::*;

#[test]
fn partial_measurement_does_not_rebuild_the_transcript_index_on_each_scroll() {
    let mut rig = Rig::new(20_000);
    rig.view.transcript.measure_budget = MeasureBudget {
        frame: Duration::ZERO,
        floor: Duration::ZERO,
    };
    rig.draw(100, 30);
    let rebuilds = rig.view.transcript.rebuilds;
    let built = rig.view.transcript.cache.builds;
    for _ in 0..5 {
        rig.view.transcript.scroll_lines(-1, &rig.store);
        rig.draw(100, 30);
    }
    assert!(
        rig.view.transcript.cache.builds > built,
        "background refinement continues"
    );
    assert_eq!(
        rig.view.transcript.rebuilds, rebuilds,
        "partial height estimates must survive scrolling instead of rescanning every cell"
    );
}

#[test]
fn toggling_streaming_does_not_rebuild_the_transcript_index() {
    let mut rig = Rig::new(200);
    rig.store.session.streaming = true;
    for _ in 0..50 {
        rig.draw(100, 30);
    }
    let rebuilds = rig.view.transcript.rebuilds;
    rig.store.session.streaming = false;
    rig.draw(100, 30);
    rig.store.session.streaming = true;
    rig.draw(100, 30);
    assert_eq!(
        rig.view.transcript.rebuilds, rebuilds,
        "a streaming flip re-measures tool cells, not the whole index"
    );
}

#[test]
#[ignore = "manual release-mode scroll benchmark; no network or user state"]
fn large_session_scroll_cost() {
    for count in [1_000, 10_000, 50_000] {
        let mut rig = Rig::new(count);
        rig.view.transcript.measure_budget = MeasureBudget {
            frame: Duration::ZERO,
            floor: Duration::ZERO,
        };
        let cold = Instant::now();
        rig.draw(100, 30);
        let cold_us = cold.elapsed().as_micros();
        let mut times = Vec::new();
        let rebuilds = rig.view.transcript.rebuilds;
        let builds = rig.view.transcript.cache.builds;
        for _ in 0..60 {
            rig.view.transcript.scroll_lines(-1, &rig.store);
            let start = Instant::now();
            rig.draw(100, 30);
            times.push(start.elapsed().as_micros());
        }
        times.sort_unstable();
        println!(
            "{}",
            serde_json::json!({
                "cells": count, "coldUs": cold_us, "p50Us": times[30], "p95Us": times[57],
                "maxUs": times[59], "indexRebuilds": rig.view.transcript.rebuilds - rebuilds,
                "layoutBuilds": rig.view.transcript.cache.builds - builds,
            })
        );
    }
}

#[test]
fn partial_refinement_preserves_the_readers_cell_anchor() {
    let mut rig = Rig::new(2_000);
    rig.view.transcript.measure_budget = MeasureBudget {
        frame: Duration::ZERO,
        floor: Duration::ZERO,
    };
    rig.draw(100, 30);
    rig.view.transcript.scroll_lines(-40, &rig.store);
    let before = rig.rows(100, 30);
    let anchor = rig.view.transcript.scroll.anchor.clone();
    for _ in 0..8 {
        rig.draw(100, 30);
    }
    let after = rig.rows(100, 30);
    assert_eq!(rig.view.transcript.scroll.anchor, anchor);
    assert_eq!(
        &before[..28],
        &after[..28],
        "background estimates do not move the text being read"
    );
}

#[test]
fn selection_and_resize_invalidate_metadata_once_per_transition() {
    let mut rig = Rig::new(2_000);
    rig.view.transcript.measure_budget = MeasureBudget {
        frame: Duration::ZERO,
        floor: Duration::ZERO,
    };
    rig.draw(100, 30);
    rig.view.transcript.selection.dragging = true;
    rig.draw(100, 30);
    let dragging = rig.view.transcript.rebuilds;
    rig.draw(100, 30);
    assert_eq!(rig.view.transcript.rebuilds, dragging);
    rig.view.transcript.selection.dragging = false;
    rig.draw(100, 30);
    assert_eq!(
        rig.view.transcript.rebuilds, dragging,
        "dragging does not rebuild Heights (LayoutCache::begin_frame freezes layouts in O(1))"
    );
    rig.draw(80, 30);
    let resized = rig.view.transcript.rebuilds;
    rig.draw(80, 30);
    assert_eq!(rig.view.transcript.rebuilds, resized);
}

#[test]
fn partial_search_resumes_instead_of_rescanning_every_frame() {
    let mut rig = Rig::new(2_000);
    rig.view.transcript.search.open();
    type_text(&mut rig, "note 1999");
    rig.draw(80, 24);
    assert!(rig.view.transcript.search.walked <= search::CELLS_PER_FRAME as u64);
    for _ in 0..60 {
        rig.draw(80, 24);
        if rig.view.transcript.search.progress == Some(search::Progress::Done) {
            break;
        }
    }
    assert_eq!(
        rig.view.transcript.search.progress,
        Some(search::Progress::Done)
    );
    assert_eq!(rig.view.transcript.search.walked, 2_000);
    assert_eq!(rig.view.transcript.search.matches.len(), 1);
    let builds = rig.view.transcript.cache.builds;
    rig.key(KeyCode::Backspace, KeyModifiers::NONE);
    rig.draw(80, 24);
    assert_eq!(
        rig.view.transcript.cache.builds, builds,
        "a second query reuses searchable text after row layouts are evicted"
    );
}

#[test]
#[ignore = "manual search over a large transcript"]
fn large_session_search_cost() {
    let mut rig = Rig::new(5_000);
    rig.view.transcript.search.open();
    type_text(&mut rig, "note 4999");
    let mut frames = 0;
    let start = Instant::now();
    while rig.view.transcript.search.progress != Some(search::Progress::Done) {
        rig.draw(80, 24);
        frames += 1;
        assert!(frames < 200);
    }
    println!(
        "search frames={frames} walked={} ms={}",
        rig.view.transcript.search.walked,
        start.elapsed().as_millis()
    );
    assert_eq!(rig.view.transcript.search.matches.len(), 1);
}

#[test]
fn search_handles_edits_during_indexing_and_after_completion() {
    let mut rig = Rig::new(160);
    rig.view.transcript.search.open();
    type_text(&mut rig, "needle");
    rig.draw(80, 24);
    let edit = |rig: &mut Rig, id| {
        rig.store
            .transcript
            .update(&CellId::Local(id), |cell| {
                cell.body = CellBody::Notice(Notice {
                    level: NoticeLevel::Info,
                    text: "needle".to_string(),
                    status: false,
                });
            })
            .expect("notice exists");
    };
    edit(&mut rig, 1);
    edit(&mut rig, 157);
    settle(&mut rig, 80, 24);
    assert_eq!(rig.view.transcript.search.matches.len(), 2);
    let walked = rig.view.transcript.search.walked;
    let first = rig.view.transcript.search.selected;
    rig.key(KeyCode::Enter, KeyModifiers::NONE);
    rig.draw(80, 24);
    assert_ne!(rig.view.transcript.search.selected, first);
    assert_eq!(rig.view.transcript.search.walked, walked);
    edit(&mut rig, 160);
    rig.draw(80, 24);
    assert_eq!(rig.view.transcript.search.walked, walked + 1);
    assert_eq!(rig.view.transcript.search.matches.len(), 3);
    rig.store.transcript.remove(&CellId::Local(1));
    settle(&mut rig, 80, 24);
    let matches = &rig.view.transcript.search.matches;
    assert_eq!(matches.len(), 2);
    assert_eq!(matches[0].cell_idx, 155);
    assert_eq!(matches[1].cell_idx, 158);
}

#[test]
fn streaming_log_rollover_keeps_up_to_date_views_incremental() {
    let mut rig = Rig::new(1_200);
    rig.view.transcript.search.open();
    type_text(&mut rig, "note 1199");
    settle(&mut rig, 80, 24);
    let built = rig.view.transcript.rebuilds;
    let walked = rig.view.transcript.search.walked;
    for _ in 0..40 {
        for _ in 0..32 {
            rig.store
                .transcript
                .update(&CellId::Local(1_200), |_| ())
                .unwrap();
        }
        rig.draw(80, 24);
    }
    assert_eq!(
        rig.view.transcript.rebuilds, built,
        "a live view never fell behind"
    );
    assert_eq!(rig.view.transcript.search.walked - walked, 40);
}

#[test]
#[ignore = "manual streaming and scroll latency replay"]
fn large_session_stream_and_scroll() {
    let mut rig = Rig::new(50_000);
    rig.view.transcript.measure_budget = MeasureBudget {
        frame: Duration::ZERO,
        floor: Duration::ZERO,
    };
    rig.draw(100, 30);
    let built = rig.view.transcript.rebuilds;
    let mut samples = Vec::new();
    for _ in 0..100 {
        for _ in 0..32 {
            rig.store
                .transcript
                .update(&CellId::Local(50_000), |_| ())
                .unwrap();
        }
        rig.view.transcript.scroll_lines(-1, &rig.store);
        let start = Instant::now();
        rig.draw(100, 30);
        samples.push(start.elapsed().as_micros());
    }
    samples.sort_unstable();
    println!(
        "50k cells, 3200 updates, 100 scroll frames: p50={}us p95={}us max={}us rebuilds={}",
        samples[50],
        samples[95],
        samples[99],
        rig.view.transcript.rebuilds - built
    );
}

#[test]
fn a_drag_does_not_publish_frozen_rows_under_the_next_revision() {
    let mut rig = Rig::new(1);
    rig.view.transcript.search.open();
    type_text(&mut rig, "needle");
    settle(&mut rig, 80, 24);
    assert!(rig.view.transcript.search.matches.is_empty());
    rig.view.transcript.selection.dragging = true;
    rig.store
        .transcript
        .update(&CellId::Local(1), |cell| {
            cell.body = CellBody::Notice(Notice {
                level: NoticeLevel::Info,
                text: "needle".to_string(),
                status: false,
            });
        })
        .unwrap();
    rig.draw(80, 24);
    rig.view.transcript.selection.dragging = false;
    rig.draw(80, 24);
    assert_eq!(rig.view.transcript.search.matches.len(), 1);
}
