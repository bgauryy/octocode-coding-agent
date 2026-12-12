use super::*;

fn heights_of(values: &[usize]) -> impl FnMut(usize) -> (usize, bool) + '_ {
    move |idx| (values[idx], true)
}

#[test]
fn scrolling_up_unsticks_and_a_jump_to_the_bottom_requests_follow() {
    let mut scroll = ScrollState::default();
    assert!(scroll.follow && !scroll.has_request());
    scroll.scroll(-5);
    scroll.scroll(2);
    assert_eq!(scroll.pending, -3);
    scroll.jump_to_bottom();
    assert_eq!(scroll.pending, 0);
    assert_eq!(scroll.jump, Some(Jump::Bottom));
}

#[test]
fn walks_across_cells_with_their_separators() {
    // Cells of 3, 2 and 4 rows: spans 4, 3 and 4 (the last has no blank after it).
    let sizes = [3, 2, 4];
    let mut heights = heights_of(&sizes);
    let start = Pos { idx: 0, off: 0 };
    assert_eq!(walk(start, 3, 3, 0, &mut heights), Pos { idx: 0, off: 3 });
    assert_eq!(walk(start, 4, 3, 0, &mut heights), Pos { idx: 1, off: 0 });
    assert_eq!(walk(start, 8, 3, 0, &mut heights), Pos { idx: 2, off: 1 });
    // Past the end it stops at the end.
    assert_eq!(walk(start, 99, 3, 0, &mut heights), Pos { idx: 2, off: 4 });
    // And back up.
    let from = Pos { idx: 2, off: 1 };
    assert_eq!(walk(from, -2, 3, 0, &mut heights), Pos { idx: 1, off: 2 });
    assert_eq!(walk(from, -99, 3, 0, &mut heights), top(0));
}

#[test]
fn the_history_header_adds_rows_above_the_first_cell() {
    let sizes = [2];
    let mut heights = heights_of(&sizes);
    let at = Pos { idx: 0, off: 1 };
    assert_eq!(walk(at, -9, 1, 1, &mut heights), Pos { idx: 0, off: -1 });
}

#[test]
fn the_bottom_position_shows_the_last_rows_and_short_content_sits_at_the_top() {
    let sizes = [3, 2, 4];
    let mut heights = heights_of(&sizes);
    // 3+1+2+1+4 = 11 rows; a 5-row viewport starts at row 6 = cell 2 row 0 -> total 11 - 5.
    assert_eq!(bottom(3, 0, 5, &mut heights), Pos { idx: 1, off: 2 });
    assert_eq!(bottom(3, 0, 40, &mut heights), top(0));
}

#[test]
fn normalizes_an_offset_past_a_cell_that_shrank() {
    let sizes = [3, 2];
    let mut heights = heights_of(&sizes);
    let pos = normalize(Pos { idx: 1, off: 9 }, 2, 0, &mut heights);
    assert_eq!(pos, Pos { idx: 1, off: 1 });
    let pos = normalize(Pos { idx: 7, off: 0 }, 2, 0, &mut heights);
    assert_eq!(pos.idx, 1);
}

#[test]
fn a_joined_pair_has_no_blank_row_between_in_estimate_and_walk() {
    let estimate = Estimate::new(&[3, 2, 4], &[false, true, true], 0);
    assert_eq!(estimate.total(), 3 + 2 + 1 + 4);
    assert_eq!(estimate.row_of(Pos { idx: 1, off: 0 }), 3);
    let sizes = [3, 2, 4];
    let mut heights = |idx: usize| (sizes[idx], idx != 0);
    let pos = walk(Pos { idx: 0, off: 0 }, 3, 3, 0, &mut heights);
    assert_eq!(pos, Pos { idx: 1, off: 0 });
    assert_eq!(end(3, &mut heights), Pos { idx: 2, off: 4 });
}

#[test]
fn patching_one_height_equals_rebuilding_the_estimate() {
    let gaps = [true, false, true, true];
    let mut heights = [3usize, 2, 4, 1];
    let mut estimate = Estimate::new(&heights, &gaps, 1);
    for (idx, height) in [(1usize, 5usize), (3, 0), (0, 0), (2, 7), (2, 7)] {
        let moved = estimate.patch(idx, height, gaps[idx]);
        assert_eq!(moved, heights[idx] != height, "cell {idx} to {height}");
        heights[idx] = height;
        let rebuilt = Estimate::new(&heights, &gaps, 1);
        for cell in 0..heights.len() {
            let pos = Pos { idx: cell, off: 0 };
            assert_eq!(estimate.row_of(pos), rebuilt.row_of(pos));
        }
        for row in 0..rebuilt.total() + 3 {
            assert_eq!(estimate.pos_of(row), rebuilt.pos_of(row));
        }
        assert_eq!(estimate.total(), rebuilt.total());
    }
    assert!(
        !estimate.patch(9, 1, true),
        "an unknown cell changes nothing"
    );
}

#[test]
fn estimates_rows_and_converts_both_ways() {
    let estimate = Estimate::new(&[3, 2, 4], &[true; 3], 1);
    assert_eq!(estimate.total(), 1 + 3 + 1 + 2 + 1 + 4);
    let pos = Pos { idx: 1, off: 1 };
    let row = estimate.row_of(pos);
    assert_eq!(row, 1 + 4 + 1);
    assert_eq!(estimate.pos_of(row), pos);
    assert_eq!(estimate.pos_of(0), Pos { idx: 0, off: -1 });
    assert_eq!(estimate.pos_of(1), Pos { idx: 0, off: 0 });
}

#[test]
fn changing_and_zero_height_cells_match_linear_row_positions() {
    let mut heights: Vec<usize> = (0..127).map(|i| i % 7).collect();
    let gaps: Vec<bool> = (0..127).map(|i| i % 3 != 0).collect();
    let mut estimate = Estimate::new(&heights, &gaps, 3);
    for step in 0..200 {
        let index = (step * 31) % heights.len();
        heights[index] = step % 11;
        estimate.patch(index, heights[index], gaps[index]);
        let mut prefix = vec![0];
        for (height, gap) in heights.iter().zip(&gaps) {
            prefix.push(
                prefix.last().copied().unwrap_or(0)
                    + if *height > 0 {
                        *height + usize::from(*gap)
                    } else {
                        0
                    },
            );
        }
        assert_eq!(
            estimate.total(),
            3 + prefix.last().copied().unwrap_or(0) - 1
        );
        for (idx, before) in prefix.iter().enumerate().take(heights.len()) {
            assert_eq!(estimate.row_of(Pos { idx, off: 0 }), 3 + before);
        }
        for row in 0..estimate.total() + 3 {
            let expected = if row < 3 {
                Pos {
                    idx: 0,
                    off: -((3 - row) as i64),
                }
            } else {
                let offset = row - 3;
                let idx = prefix
                    .partition_point(|before| *before <= offset)
                    .saturating_sub(1)
                    .min(heights.len() - 1);
                Pos {
                    idx,
                    off: (offset - prefix[idx]) as i64,
                }
            };
            assert_eq!(estimate.pos_of(row), expected, "step {step}, row {row}");
        }
    }
}

#[test]
fn scrollbar_thumb_is_proportional_with_a_two_row_minimum() {
    let geometry = scrollbar_geometry(79, 0, 20, 400, 0);
    assert_eq!(geometry.map(|g| g.thumb_height), Some(2));
    assert_eq!(geometry.map(|g| g.thumb_top), Some(0));
    let geometry = scrollbar_geometry(79, 2, 20, 40, 20);
    let Some(geometry) = geometry else {
        panic!("scrollable");
    };
    assert_eq!(geometry.thumb_height, 10);
    assert_eq!(geometry.thumb_top, 2 + 10, "scrolled to the end");
    assert_eq!(scrollbar_geometry(79, 0, 20, 20, 0), None);
    assert!(geometry.on_thumb(13));
    assert!(!geometry.on_thumb(5));
    assert_eq!(geometry.fraction_at(2, 0), 0.0);
    assert_eq!(geometry.fraction_at(21, 0), 1.0);
    assert!((geometry.fraction_at(7, 0) - 0.5).abs() < 1e-9);
    assert!((geometry.fraction_at(9, 2) - 0.5).abs() < 1e-9);
}

#[test]
fn the_pill_label_carries_arrivals_and_the_bound_key_only_when_present() {
    assert_eq!(
        pill_label(42, 17, false, Some("ctrl+end")),
        " ↓ 42 rows below · 17% · Jump to latest message · ctrl+end "
    );
    assert_eq!(
        pill_label(3, 100, true, None),
        " ↓ New output · 3 rows below · 100% · Jump to latest message "
    );
    assert_eq!(percent(50, 150, 50), 50);
    assert_eq!(percent(0, 10, 20), 0);
}

#[test]
fn arrivals_count_growth_below_a_reader_who_stayed_put() {
    let basis = Some((80, 0, false, false));
    let mut arrivals = Arrivals::default();
    arrivals.track(false, 10, 100, 20, basis);
    assert_eq!(arrivals.arrived, 0);
    arrivals.track(false, 10, 105, 20, basis);
    assert_eq!(arrivals.arrived, 5);
    // The reader moved: growth is not new output.
    arrivals.track(false, 12, 110, 20, basis);
    assert_eq!(arrivals.arrived, 5);
    arrivals.track(true, 90, 110, 20, basis);
    assert_eq!(arrivals.arrived, 0);
}

#[test]
fn rows_from_a_resize_or_measured_estimates_are_not_new_output() {
    let mut arrivals = Arrivals::default();
    arrivals.track(false, 0, 100, 20, Some((80, 0, false, false)));
    // A narrower width rewraps everything below: more rows, none new.
    arrivals.track(false, 0, 140, 20, Some((40, 0, false, false)));
    assert_eq!(arrivals.arrived, 0);
    // Estimated heights get measured: still nothing new.
    arrivals.track(false, 0, 150, 20, None);
    arrivals.track(false, 0, 160, 20, Some((40, 0, false, false)));
    assert_eq!(arrivals.arrived, 0);
    // Then real growth counts again.
    arrivals.track(false, 0, 163, 20, Some((40, 0, false, false)));
    assert_eq!(arrivals.arrived, 3);
}

#[test]
fn auto_scroll_ramps_with_distance_and_hold_time() {
    let mut auto = AutoScroll::default();
    auto.update(Position { x: 5, y: 30 }, 0, 20);
    assert!(auto.is_active());
    let start = Instant::now();
    let first = auto.tick(start);
    assert_eq!(first, 1, "the first tick moves a line at once");
    let later = auto.tick(start + Duration::from_millis(400));
    assert!(later > 0, "ticks accumulate: {later}");
    auto.update(Position { x: 5, y: 10 }, 0, 20);
    assert!(!auto.is_active());
    assert_eq!(auto.tick(start + Duration::from_secs(5)), 0);
}
