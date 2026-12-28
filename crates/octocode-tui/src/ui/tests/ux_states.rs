//! The UX states the design brief names, drawn through the production path: live action words, a running subagent,
//! an error, narrow footers, colour modes, reduced motion and an idle screen that asks for no frame.

use ratatui::style::Color;
use serde_json::json;
use std::time::Duration;

use super::*;
use crate::theme::ColorMode;

fn streaming_with_tool(tool: serde_json::Value, width: u16) -> Harness {
    let messages = json!([
        { "id": "u1", "role": "user", "complete": true, "order": 1, "timestamp": 1.0, "text": "go" }
    ]);
    timeline_harness(true, messages, json!([tool]), json!([]), width, 24)
}

fn running_tool(name: &str, title: &str, summary: &str) -> serde_json::Value {
    json!({
        "toolCallId": "t1", "toolName": name, "order": 2, "status": "running",
        "startedAt": 1_700_000_000_000.0, "text": "",
        "display": { "title": title, "summary": summary, "kind": name, "blocks": [] }
    })
}

fn screen_of(mut harness: Harness) -> String {
    harness.draw();
    harness.screen()
}

#[test]
fn the_working_line_names_a_running_read_in_plain_words() {
    let screen = screen_of(streaming_with_tool(
        running_tool("read", "Read", "src/app.rs"),
        100,
    ));
    assert!(screen.contains("Reading src/app.rs"), "{screen}");
}

#[test]
fn the_working_line_names_a_running_command_and_counts_the_tool() {
    let screen = screen_of(streaming_with_tool(
        running_tool("bash", "Bash", "yarn test"),
        100,
    ));
    assert!(screen.contains("Running yarn test"), "{screen}");
    assert!(screen.contains("1 tool"), "{screen}");
}

#[test]
fn a_running_subagent_is_named_on_the_working_line() {
    let screen = screen_of(streaming_with_tool(
        running_tool("agent", "Agent", "audit the footer"),
        100,
    ));
    assert!(
        screen.contains("Running agent: audit the footer"),
        "{screen}"
    );
}

#[test]
fn streaming_thinking_reads_as_thinking() {
    let mut harness = streaming_thinking_harness();
    harness.draw();
    assert!(
        harness.screen().contains("Thinking"),
        "{}",
        harness.screen()
    );
}

#[test]
fn a_failed_reply_shows_its_error_in_the_transcript() {
    let messages = json!([{
        "id": "m-err", "role": "assistant", "complete": true, "order": 1, "status": "error",
        "stopReason": "error", "errorMessage": "provider exploded", "timestamp": 2.0, "text": "partial"
    }]);
    let screen = screen_of(timeline_harness(
        false,
        messages,
        json!([]),
        json!([]),
        100,
        20,
    ));
    assert!(screen.contains("Error: provider exploded"), "{screen}");
}

#[test]
fn the_footer_keeps_one_line_of_model_context_and_cost_at_60_100_160() {
    for width in [60u16, 100, 160] {
        let mut harness = Harness::new(demo_store(), width, 32);
        harness.draw();
        let screen = harness.screen();
        let footer: Vec<&str> = screen
            .lines()
            .rev()
            .take(3)
            .filter(|row| row.contains("workspace"))
            .collect();
        assert_eq!(footer.len(), 1, "w={width}\n{screen}");
        assert!(footer[0].contains("12%"), "w={width}: {}", footer[0]);
        assert!(
            screen
                .lines()
                .all(|row| unicode_width::UnicodeWidthStr::width(row) <= width as usize),
            "w={width}"
        );
        if width >= 100 {
            assert!(footer[0].contains("0.42"), "w={width}: {}", footer[0]);
        }
    }
}

#[test]
fn sixteen_colour_draws_no_truecolor_or_indexed_cells() {
    for width in [60u16, 100, 160] {
        let mut harness = Harness::new(demo_store(), width, 36);
        harness.theme = Theme::builtin("octocode-dark", ColorMode::Ansi16).unwrap();
        harness.draw();
        let buffer = harness.terminal.backend().buffer();
        let bad = buffer.content.iter().find(|cell| {
            matches!(cell.fg, Color::Rgb(..) | Color::Indexed(_))
                || matches!(cell.bg, Color::Rgb(..) | Color::Indexed(_))
        });
        assert!(bad.is_none(), "w={width}: {bad:?}");
    }
}

#[test]
fn no_colour_draws_no_colour_at_60_100_160() {
    for width in [60u16, 100, 160] {
        let mut harness = Harness::new(demo_store(), width, 36);
        harness.theme = Theme::builtin("octocode-dark", ColorMode::NoColor).unwrap();
        harness.draw();
        let buffer = harness.terminal.backend().buffer();
        let bad = buffer
            .content
            .iter()
            .find(|cell| cell.fg != Color::Reset || cell.bg != Color::Reset);
        assert!(bad.is_none(), "w={width}: {bad:?}");
    }
}

#[test]
fn a_settled_session_asks_for_no_frame() {
    // Reduced motion also keeps the one-time startup reveal still, so nothing at all is due.
    let mut harness = settled_batch_harness();
    harness.store.session.meta.settings.reduced_motion = true;
    let report = harness.draw();
    assert_eq!(report.next_frame_in, None, "{}", harness.screen());
}

#[test]
fn a_running_tool_asks_for_frames_and_reduced_motion_slows_them() {
    let mut moving = streaming_with_tool(running_tool("read", "Read", "src/app.rs"), 100);
    let fast = moving
        .draw()
        .next_frame_in
        .expect("a running tool animates");

    let mut still = streaming_with_tool(running_tool("read", "Read", "src/app.rs"), 100);
    still.store.session.meta.settings.reduced_motion = true;
    let slow = still.draw().next_frame_in;
    assert!(
        slow.is_none_or(|delay| delay > fast),
        "reduced motion must not tick as fast: {slow:?} vs {fast:?}"
    );
}

fn assistant(streaming: bool, text: &str) -> Harness {
    let messages = json!([{
        "id": "m1", "role": "assistant", "complete": !streaming, "order": 1,
        "status": if streaming { "streaming" } else { "completed" },
        "timestamp": 2.0, "text": text,
        "content": [{ "id": "b1", "type": "text", "text": text }]
    }]);
    timeline_harness(streaming, messages, json!([]), json!([]), 80, 24)
}

#[test]
fn a_streaming_half_table_stays_plain_text_until_it_closes() {
    let screen = screen_of(assistant(
        true,
        "Costs:\n\n| name | cost |\n|---|---|\n| a | $1",
    ));
    assert!(!screen.contains('┌') && !screen.contains('┬'), "{screen}");
    let settled = screen_of(assistant(
        false,
        "Costs:\n\n| name | cost |\n|---|---|\n| a | $1 |\n",
    ));
    assert!(settled.contains('┌'), "{settled}");
}

#[test]
fn a_streaming_open_fence_keeps_its_code_and_never_shows_the_marker_row_twice() {
    let screen = screen_of(assistant(true, "Run:\n\n```rust\nfn main() {"));
    assert!(screen.contains("fn main() {"), "{screen}");
    assert!(screen.matches("```").count() <= 1, "{screen}");
}

#[test]
fn a_numeric_markdown_column_right_aligns_without_an_alignment_row() {
    let screen = screen_of(assistant(
        false,
        "| name | cost |\n|---|---|\n| alpha | 5 |\n| b | 12,345 |\n",
    ));
    let rows: Vec<&str> = screen
        .lines()
        .filter(|row| row.contains("alpha") || row.contains("12,345"))
        .collect();
    assert_eq!(rows.len(), 2, "{screen}");
    let end = |row: &str, needle: &str| {
        let at = row.find(needle).unwrap();
        unicode_width::UnicodeWidthStr::width(&row[..at + needle.len()])
    };
    assert_eq!(end(rows[0], "5"), end(rows[1], "12,345"), "{screen}");
}

#[test]
fn a_finished_tool_collapses_to_one_line_with_time_and_outcome() {
    let tool = json!({
        "toolCallId": "t1", "toolName": "bash", "order": 2, "status": "completed",
        "startedAt": 1_700_000_000_000.0, "durationMs": 1200.0, "text": "",
        "display": {
            "title": "Bash", "summary": "yarn test", "kind": "bash",
            "outcome": { "text": "34 lines", "tone": "success" }, "blocks": []
        }
    });
    let screen = screen_of(timeline_harness(
        false,
        json!([]),
        json!([tool]),
        json!([]),
        100,
        20,
    ));
    let row = screen
        .lines()
        .find(|row| row.contains("yarn test"))
        .expect(&screen);
    assert!(row.contains("1.2s") && row.contains("34 lines"), "{row}");
    assert_eq!(screen.matches("34 lines").count(), 1, "{screen}");
}

fn subagent_run() -> Harness {
    let messages = json!([
        { "id": "u1", "role": "user", "complete": true, "order": 1, "timestamp": 1.0, "text": "go" }
    ]);
    let tools = json!([
        {
            "toolCallId": "a1", "toolName": "agent", "order": 2, "status": "running",
            "startedAt": 1_699_999_988_000.0, "text": "",
            "display": { "title": "Agent", "summary": "audit the footer", "kind": "agent", "blocks": [] }
        },
        {
            "toolCallId": "c1", "toolName": "read", "order": 3, "status": "running",
            "startedAt": 1_699_999_997_000.0, "text": "", "parentToolCallId": "a1",
            "display": { "title": "Read", "summary": "src/footer.rs", "kind": "read", "blocks": [] }
        }
    ]);
    timeline_harness(true, messages, tools, json!([]), 100, 30)
}

#[test]
fn running_subagents_and_their_tools_nest_above_the_status_with_their_own_time() {
    let screen = screen_of(subagent_run());
    let rows: Vec<&str> = screen.lines().collect();
    let parent = rows
        .iter()
        .rposition(|row| row.contains("audit the footer") && row.contains("12s"))
        .unwrap_or_else(|| panic!("no agent row with its clock\n{screen}"));
    let child = rows
        .iter()
        .position(|row| row.contains("Reading src/footer.rs") && row.contains("3s"))
        .unwrap_or_else(|| panic!("no nested tool row with its clock\n{screen}"));
    assert!(child > parent, "{screen}");
    let indent = |row: &str| row.len() - row.trim_start().len();
    assert!(indent(rows[child]) > indent(rows[parent]), "{screen}");
}

#[test]
fn the_activity_tree_is_gone_when_nothing_runs() {
    let mut harness = settled_batch_harness();
    harness.store.session.meta.settings.reduced_motion = true;
    let screen = screen_of(harness);
    assert!(!screen.contains("Reading"), "{screen}");
}

#[test]
fn the_activity_tree_ticks_only_the_clock_under_reduced_motion() {
    let mut harness = subagent_run();
    harness.store.session.meta.settings.reduced_motion = true;
    let delay = harness.draw().next_frame_in.expect("the clocks count");
    assert!(delay > Duration::from_millis(120), "{delay:?}");
    assert!(delay <= Duration::from_secs(1), "{delay:?}");
}

fn dimmed_rows_with(harness: &mut Harness, needle: &str) -> (bool, bool) {
    let report = harness.draw();
    let buffer = harness.terminal.backend().buffer();
    let mut seen = false;
    let mut dim = false;
    for y in 0..buffer.area.height {
        let row: String = (0..buffer.area.width)
            .map(|x| buffer[(x, y)].symbol())
            .collect();
        if row.contains(needle) {
            seen = true;
            dim |= (0..buffer.area.width).any(|x| {
                buffer[(x, y)]
                    .modifier
                    .contains(ratatui::style::Modifier::DIM)
                    && buffer[(x, y)].symbol().trim() != ""
            });
        }
    }
    let _ = report;
    (seen, dim)
}

fn with_fresh_notice() -> (Harness, crate::store::CellId) {
    let mut harness = Harness::new(demo_store(), 80, 24);
    let id = harness
        .store
        .transcript
        .push_notice(crate::store::NoticeLevel::Info, "freshly arrived");
    (harness, id)
}

#[test]
fn a_cell_added_live_fades_in_then_settles_and_stops_asking_for_frames() {
    let (mut harness, id) = with_fresh_notice();
    let (seen, dim) = dimmed_rows_with(&mut harness, "freshly arrived");
    assert!(seen && dim, "a new cell starts dim");
    assert!(
        harness.draw().next_frame_in.is_some(),
        "the fade asks for its next step"
    );

    harness.store.transcript.set_born(
        &id,
        std::time::Instant::now() - crate::store::transcript::FADE_IN * 2,
    );
    harness.store.transcript.invalidate_layout();
    let (seen, dim) = dimmed_rows_with(&mut harness, "freshly arrived");
    assert!(seen && !dim, "a settled cell is at full strength");
}

#[test]
fn reduced_motion_shows_a_new_cell_at_full_strength() {
    let (mut harness, _) = with_fresh_notice();
    harness.store.session.meta.settings.reduced_motion = true;
    let (seen, dim) = dimmed_rows_with(&mut harness, "freshly arrived");
    assert!(seen && !dim);
}

/// With a plan of three steps and three rows below the editor, the plan folds before the transcript has fewer than
/// four rows, and it stays open where four are left.
#[test]
fn a_plan_folds_to_keep_four_transcript_rows_on_a_short_terminal() {
    for inline in [false, true] {
        for (height, folded) in [(13, true), (14, true), (15, true), (16, false), (24, false)] {
            let mut harness = parallel_work_harness(80, height, true);
            harness.view.inline = inline.then(crate::ui::inline::InlineView::default);
            draw_at(&mut harness, Instant::now(), PARALLEL_WORK_NOW_MS);
            let screen = harness.screen();
            let rows: Vec<&str> = screen.lines().collect();
            let plan = rows
                .iter()
                .position(|row| row.starts_with(" Plan 1/3 "))
                .unwrap_or_else(|| panic!("inline {inline}, {height} rows: no plan\n{screen}"));
            let case = format!("inline {inline}, {height} rows\n{screen}");
            assert!(plan >= 4, "{case}");
            assert!(
                rows[plan - 1].contains("Confirm both types") || !folded,
                "{case}"
            );
            // One line with the step it is on, or a title over every step.
            assert_eq!(
                rows[plan].contains("Fix the cache ledger"),
                folded,
                "{case}"
            );
            assert_eq!(screen.contains("Run the focused suites"), !folded, "{case}");
            for row in ["glossy-otter", "bash-5", "bash-7", "518k tok"] {
                assert!(screen.contains(row), "{row}: {case}");
            }
        }
    }
}

#[test]
fn a_cell_loaded_from_a_snapshot_never_fades() {
    let messages = json!([
        { "id": "u1", "role": "user", "complete": true, "order": 1, "timestamp": 1.0, "text": "loaded earlier" }
    ]);
    let mut harness = timeline_harness(false, messages, json!([]), json!([]), 80, 24);
    let (seen, dim) = dimmed_rows_with(&mut harness, "loaded earlier");
    assert!(seen && !dim);
}
