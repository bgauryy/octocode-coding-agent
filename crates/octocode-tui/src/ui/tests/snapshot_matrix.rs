//! Snapshot matrix of the key screens, each as text and as a style-run dump beside it: the text catches a moved or
//! changed glyph, the runs catch a token that drifted to another colour (success turning warning, a dim turning
//! bold). Motion is frozen so a frame is the same on every run. Review changes with `cargo insta review`, or accept
//! them with `INSTA_UPDATE=always cargo test -p octocode-tui snapshot_matrix`.

use std::fmt::Write as _;

use ratatui::style::{Color, Modifier};
use serde_json::json;

use super::*;
use crate::theme::{ColorMode, glyphs};

/// Rows of the cell buffer as `row  x0..x1  fg bg modifiers` for every run that is not the default style.
fn style_runs(harness: &Harness) -> String {
    let buffer = harness.terminal.backend().buffer();
    let colour = |color: Color| match color {
        Color::Reset => "-".to_string(),
        Color::Rgb(r, g, b) => format!("#{r:02x}{g:02x}{b:02x}"),
        Color::Indexed(index) => format!("i{index}"),
        other => format!("{other:?}").to_lowercase(),
    };
    let mut out = String::new();
    for y in 0..buffer.area.height {
        let mut x = 0;
        while x < buffer.area.width {
            let cell = &buffer[(x, y)];
            let key = (cell.fg, cell.bg, cell.modifier);
            let mut end = x + 1;
            while end < buffer.area.width && {
                let next = &buffer[(end, y)];
                (next.fg, next.bg, next.modifier) == key
            } {
                end += 1;
            }
            if key != (Color::Reset, Color::Reset, Modifier::empty()) {
                let _ = writeln!(
                    out,
                    "{y:>2} {x:>3}..{end:<3} fg={} bg={} {:?}",
                    colour(key.0),
                    colour(key.1),
                    key.2
                );
            }
            x = end;
        }
    }
    out
}

/// Draws and snapshots `name` (text) and `name_styles` (runs).
fn capture(name: &str, mut harness: Harness) {
    harness.store.session.meta.settings.reduced_motion = true;
    harness.draw();
    snapshot(name, &harness);
}

fn snapshot(name: &str, harness: &Harness) {
    let text: String = harness
        .screen()
        .lines()
        .map(|line| format!("|{}|\n", line.trim_end()))
        .collect();
    insta::assert_snapshot!(name.to_string(), text);
    insta::assert_snapshot!(format!("{name}_styles"), style_runs(harness));
}

fn themed(mode: ColorMode, width: u16, height: u16) -> Harness {
    let mut harness = Harness::new(demo_store(), width, height);
    harness.theme = Theme::builtin("octocode-dark", mode).unwrap();
    harness
}

#[test]
fn the_demo_session_at_60_100_and_160_columns_in_every_colour_mode() {
    for (label, mode) in [
        ("truecolor", ColorMode::TrueColor),
        ("ansi16", ColorMode::Ansi16),
        ("nocolor", ColorMode::NoColor),
    ] {
        for width in [60u16, 100, 160] {
            capture(&format!("demo_{label}_w{width}"), themed(mode, width, 36));
        }
    }
}

#[test]
fn parallel_tools_a_plan_an_agent_and_jobs() {
    for (name, theme, width, height, plan) in [
        ("parallel_w200", "octocode-dark", 200, 40, false),
        ("parallel_w120", "octocode-dark", 120, 40, false),
        ("parallel_w80", "octocode-dark", 80, 40, false),
        ("parallel_w40", "octocode-dark", 40, 40, false),
        ("parallel_light_w200", "octocode-light", 200, 40, false),
        ("parallel_light_w120", "octocode-light", 120, 40, false),
        ("parallel_light_w80", "octocode-light", 80, 40, false),
        ("parallel_plan_w120", "octocode-dark", 120, 40, true),
        ("parallel_plan_w40", "octocode-dark", 40, 40, true),
        ("parallel_short_w80", "octocode-dark", 80, 14, true),
    ] {
        let mut harness = parallel_work_harness(width, height, plan);
        harness.theme = Theme::builtin(theme, ColorMode::TrueColor).unwrap();
        harness.store.session.meta.settings.reduced_motion = true;
        draw_at(&mut harness, Instant::now(), PARALLEL_WORK_NOW_MS);
        snapshot(name, &harness);
    }
}

#[test]
fn an_empty_session() {
    capture(
        "empty_w100",
        Harness::new(crate::store::Store::new(), 100, 24),
    );
}

#[test]
fn a_streaming_reply_a_running_batch_and_a_finished_turn() {
    capture("streaming_thinking", streaming_thinking_harness());
    capture("batch_running", running_batch_harness());
    capture("turn_end", turn_end_open_harness());
}

#[test]
fn a_failed_tool_call() {
    let tool = json!({
        "toolCallId": "t1", "toolName": "bash", "order": 2, "status": "failed",
        "startedAt": 1_700_000_000_000.0, "durationMs": 800.0, "text": "",
        "display": {
            "title": "Bash", "summary": "yarn test", "kind": "bash",
            "outcome": { "text": "exit 1", "tone": "error" }, "blocks": []
        }
    });
    capture(
        "tool_error",
        timeline_harness(false, json!([]), json!([tool]), json!([]), 100, 16),
    );
}

#[test]
fn a_subagent_run() {
    let messages = json!([
        { "id": "u1", "role": "user", "complete": true, "order": 1, "timestamp": 1_699_999_988_000.0, "text": "go" }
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
    capture(
        "subagents",
        timeline_harness(true, messages, tools, json!([]), 100, 20),
    );
}

#[test]
fn the_screen_reader_and_ascii_lanes() {
    let mut reader = themed(ColorMode::NoColor, 100, 30);
    reader.store.session.meta.settings.screen_reader = true;
    capture("screen_reader_w100", reader);
    glyphs::with_ascii(|| capture("ascii_w100", themed(ColorMode::NoColor, 100, 30)));
}
