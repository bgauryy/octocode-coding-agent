use super::*;
use std::time::Instant;

use serde_json::json;

use crate::store::transcript::CellBody;
use crate::store::{CellId, Store};
use crate::theme::{ColorMode, Theme};

fn cell_of(tool: Value) -> Cell {
    let tool: Tool = serde_json::from_value(tool).unwrap_or_else(|error| panic!("tool: {error}"));
    Cell {
        id: CellId::Tool(tool.tool_call_id.clone()),
        key: Default::default(),
        rev: 1,
        toggled: false,
        body: CellBody::Tool(Box::new(tool)),
    }
}

struct Rendered {
    rows: Vec<String>,
    layout: CellLayout,
}

fn render_with(cell: &Cell, width: u16, wall_ms: f64, tweak: impl FnOnce(&mut Store)) -> Rendered {
    let mut store = Store::default();
    tweak(&mut store);
    let theme = Theme::octocode_dark(ColorMode::TrueColor);
    let ctx = Ctx::new(&store, &theme, Instant::now(), wall_ms);
    let CellBody::Tool(tool) = &cell.body else {
        panic!("not a tool");
    };
    let layout = layout(cell, tool, &ctx, width);
    let rows = layout
        .lines
        .iter()
        .map(|line| {
            line.spans
                .iter()
                .map(|span| span.content.as_ref())
                .collect::<String>()
                .trim_end()
                .to_string()
        })
        .collect();
    Rendered { rows, layout }
}

fn render(cell: &Cell, width: u16) -> Rendered {
    render_with(cell, width, 0.0, |_| {})
}

/// A header row of a card `width` cells wide: `left`, then `time` ending at the card's right edge.
fn timed(left: &str, time: &str, width: usize) -> String {
    let gap = width - 1 - str_width(left) - str_width(time);
    assert!(gap >= 2, "no gap before the time");
    format!("{left}{}{time}", " ".repeat(gap))
}

#[test]
fn the_header_is_a_bold_name_its_arguments_and_a_right_hand_time() {
    let cell = cell_of(bash_tool(json!({})));
    for width in [120u16, 80, 40] {
        let row = &render(&cell, width).rows[0];
        assert!(row.starts_with(" ● Bash cargo test"), "{width}: {row:?}");
        assert!(row.ends_with("  3.4s"), "{width}: {row:?}");
        assert_eq!(
            crate::text::str_width(row),
            usize::from(width) - 1,
            "{width}: {row:?}"
        );
    }
    let heard = render_with(&cell, 80, 0.0, |store| {
        store.session.meta.settings.screen_reader = true;
    });
    assert!(
        !heard.rows[0].trim_start().contains("  "),
        "{:?}",
        heard.rows[0]
    );
}

#[test]
fn a_long_path_keeps_its_file_name_and_the_time_its_gap() {
    let mut tool = bash_tool(json!({}));
    tool["display"]["title"] = json!("Read");
    tool["display"]["summary"] = json!("crates/octocode-tui/src/ui/cells/tool/header.rs");
    tool["display"]["meta"] = json!([]);
    let row = render(&cell_of(tool), 40).rows.remove(0);
    assert!(row.starts_with(" ● Read …"), "{row:?}");
    assert!(row.ends_with("tool/header.rs  3.4s"), "{row:?}");
    let mut long = bash_tool(json!({}));
    long["display"]["summary"] = json!("cargo test --release -p octocode-tui --bin octocode-tui");
    let row = render(&cell_of(long), 40).rows.remove(0);
    assert!(row.starts_with(" ● Bash cargo test --release"), "{row:?}");
    assert!(row.ends_with("…  3.4s"), "{row:?}");
}

fn open(mut cell: Cell) -> Cell {
    cell.toggled = true;
    cell
}

fn bash_tool(extra: Value) -> Value {
    let mut tool = json!({
        "toolCallId": "t1", "toolName": "bash", "status": "completed", "text": "", "durationMs": 3400.0,
        "display": {
            "title": "Bash", "summary": "cargo test", "meta": ["timeout 60s"],
            "outcome": { "text": "42 passed" },
            "blocks": [{ "type": "output", "command": "cargo test", "exitCode": 0,
                "text": "running 42 tests\n...\ntest result: ok" }]
        }
    });
    if let (Some(base), Some(extra)) = (tool.as_object_mut(), extra.as_object()) {
        for (key, value) in extra {
            base.insert(key.clone(), value.clone());
        }
    }
    tool
}

#[test]
fn success_with_a_summary_closes_to_the_summary_and_a_hint() {
    let rendered = render(&cell_of(bash_tool(json!({}))), 80);
    assert_eq!(
        rendered.rows,
        vec![
            timed(" ● Bash cargo test · timeout 60s", "3.4s", 80).as_str(),
            "   ⎿ 42 passed ▸",
        ]
    );
}

#[test]
fn expanded_success_hangs_the_body_under_the_gutter() {
    let rendered = render(&open(cell_of(bash_tool(json!({})))), 80);
    assert_eq!(
        rendered.rows,
        vec![
            timed(" ● Bash cargo test · timeout 60s", "3.4s", 80).as_str(),
            "   ⎿ 42 passed",
            "     running 42 tests",
            "     ...",
            "     test result: ok",
        ]
    );
}

#[test]
fn hint_names_only_what_works() {
    let cell = cell_of(bash_tool(json!({})));
    let no_mouse = render_with(&cell, 80, 0.0, |store| store.app.mouse_capture = false);
    assert_eq!(no_mouse.rows[1], "   ⎿ 42 passed (ctrl+o to expand)");
}

#[test]
fn failure_shows_five_tail_lines_with_an_earlier_count() {
    let output: String = (1..=20).map(|i| format!("line {i}\n")).collect();
    let tool = bash_tool(json!({
        "status": "failed",
        "display": {
            "title": "Bash", "summary": "make",
            "outcome": { "text": "exit 2", "tone": "error" },
            "blocks": [{ "type": "output", "text": output, "exitCode": 2 }]
        }
    }));
    let rows = render(&cell_of(tool), 80).rows;
    assert_eq!(rows[0], timed(" ✗ Bash make", "3.4s", 80));
    assert_eq!(rows[1], "   ⎿ Error: exit 2");
    assert!(rows[2].contains("… +15 earlier lines ▸"), "{rows:?}");
    assert_eq!(
        &rows[3..],
        &[
            "     line 16",
            "     line 17",
            "     line 18",
            "     line 19",
            "     line 20",
        ]
    );
}

#[test]
fn short_failure_shows_the_whole_body() {
    let tool = bash_tool(json!({
        "status": "failed",
        "display": {
            "title": "Bash", "outcome": { "text": "failed to run", "tone": "error" },
            "blocks": [{ "type": "output", "text": "a\nb\nc\nd\ne\nf\ng\nh" }]
        }
    }));
    let rows = render(&cell_of(tool), 80).rows;
    assert_eq!(rows.len(), 1 + 1 + 8, "{rows:?}");
    assert_eq!(rows[1], "   ⎿ failed to run");
    assert!(!rows.iter().any(|row| row.contains('▸')));
}

#[test]
fn without_a_summary_one_output_line_shows_and_many_fold() {
    let one = json!({
        "toolCallId": "t2", "toolName": "read", "status": "completed", "text": "",
        "display": { "title": "Read", "summary": "a.txt", "blocks": [{ "type": "output", "text": "only line" }] }
    });
    assert_eq!(render(&cell_of(one), 60).rows[1], "   ⎿ only line");
    let many = json!({
        "toolCallId": "t3", "toolName": "read", "status": "completed", "text": "",
        "display": { "title": "Read", "blocks": [{ "type": "output", "text": "a\nb\nc" }] }
    });
    let rows = render(&cell_of(many), 60).rows;
    assert_eq!(rows[1], "   ⎿ … +3 earlier lines ▸");
    assert_eq!(rows.len(), 2);
}

#[test]
fn stopped_calls_use_the_stopped_light_and_drop_the_error_prefix() {
    let tool = json!({
        "toolCallId": "t4", "toolName": "bash", "status": "failed", "text": "",
        "display": { "title": "Bash", "summary": "sleep 99", "outcome": { "text": "Error: aborted", "tone": "error", "stopped": true }, "blocks": [] }
    });
    let rows = render(&cell_of(tool), 60).rows;
    assert_eq!(rows[0], " ⊘ Bash sleep 99");
    assert_eq!(rows[1], "   ⎿ aborted");
}

/// A stopped call's summary is painted in the stopped state colour (muted), never the failure red.
#[test]
fn a_stopped_summary_uses_the_stopped_colour_not_the_error_colour() {
    let tool = json!({
        "toolCallId": "t4", "toolName": "bash", "status": "failed", "text": "",
        "display": { "title": "Bash", "summary": "sleep 99", "outcome": { "text": "Error: aborted", "tone": "error", "stopped": true }, "blocks": [] }
    });
    let theme = Theme::octocode_dark(ColorMode::TrueColor);
    let line = &render(&cell_of(tool), 60).layout.lines[1];
    let summary = line
        .spans
        .iter()
        .find(|span| span.content.contains("aborted"))
        .unwrap_or_else(|| panic!("no summary span: {line:?}"));
    assert_eq!(
        summary.style.fg,
        theme.style(state_token(&UiState::Stopped)).fg
    );
    assert_eq!(state_token(&UiState::Stopped), Token::Muted);
    assert_ne!(summary.style.fg, theme.style(Token::Error).fg);
}

#[test]
fn running_light_clock_and_waiting() {
    let running = json!({
        "toolCallId": "t5", "toolName": "bash", "status": "running", "text": "", "startedAt": 1000.0,
        "display": { "title": "Bash", "summary": "npm test", "blocks": [] }
    });
    let rows = render_with(&cell_of(running.clone()), 60, 4300.0, |_| {}).rows;
    // 4300 ms is phase step 39 of the 120 ms circle: the fourth frame.
    assert_eq!(rows[0], timed(" ◒ Bash npm test", "3.3s", 60));
    assert_eq!(rows.len(), 1);
    let waiting = json!({
        "toolCallId": "t6", "toolName": "bash", "status": "running", "text": "",
        "display": { "title": "Bash", "blocks": [] }
    });
    assert_eq!(
        render(&cell_of(waiting), 60).rows[0],
        timed(" ◇ Bash", "waiting", 60)
    );
}

#[test]
fn fast_calls_show_no_duration_and_waits_follow_the_time() {
    let fast = bash_tool(json!({ "durationMs": 400.0 }));
    assert_eq!(
        render(&cell_of(fast), 80).rows[0],
        " ● Bash cargo test · timeout 60s"
    );
    let waited = bash_tool(json!({ "details": { "checkMs": 1200.0, "queuedMs": 100.0 } }));
    assert_eq!(
        render(&cell_of(waited), 80).rows[0],
        timed(" ● Bash cargo test · timeout 60s", "3.4s · checks 1.2s", 80)
    );
}

#[test]
fn meta_drops_before_the_summary_is_cut_and_the_time_stays() {
    let tool = bash_tool(json!({}));
    let rows = render(&cell_of(tool.clone()), 34).rows;
    assert_eq!(rows[0], timed(" ● Bash cargo test", "3.4s", 34));
    let long = json!({
        "toolCallId": "t7", "toolName": "bash", "status": "completed", "text": "", "durationMs": 2000.0,
        "display": { "title": "Bash", "summary": "a very long command line that does not fit the row", "meta": ["background"], "blocks": [] }
    });
    let rows = render(&cell_of(long), 30).rows;
    assert!(
        rows[0].ends_with("…  2s") && str_width(&rows[0]) == 29,
        "{rows:?}"
    );
    assert!(str_width(&rows[0]) <= 30, "{rows:?}");
}

#[test]
fn sub_lines_fold_above_four() {
    let subjects: Vec<String> = (1..=6).map(|i| format!("query {i}")).collect();
    let tool = json!({
        "toolCallId": "t8", "toolName": "search", "status": "completed", "text": "",
        "display": { "title": "Search", "subjects": subjects, "blocks": [] }
    });
    let rows = render(&cell_of(tool.clone()), 60).rows;
    assert_eq!(rows[1], "   query 1");
    assert_eq!(rows[3], "   query 3");
    assert_eq!(rows[4], "   … +3 more ▸");
    let open_rows = render(&open(cell_of(tool)), 60).rows;
    assert_eq!(open_rows.len(), 7);
    let four = json!({
        "toolCallId": "t9", "toolName": "search", "status": "completed", "text": "",
        "display": { "title": "Search", "subjects": ["1", "2", "3", "4"], "blocks": [] }
    });
    assert_eq!(render(&cell_of(four), 60).rows.len(), 5);
}

#[test]
fn reason_row_is_one_line_collapsed_and_wrapped_open() {
    let reason = "Check that the change compiles and passes before moving on to the next step";
    let tool = json!({
        "toolCallId": "t10", "toolName": "bash", "status": "completed", "text": "",
        "display": { "title": "Bash", "reason": reason, "blocks": [] }
    });
    let rows = render(&cell_of(tool.clone()), 40).rows;
    assert!(rows[1].starts_with("   ↳ Check that"), "{rows:?}");
    assert!(rows[1].ends_with('…'), "{rows:?}");
    assert!(rows[2].contains("… +"), "{rows:?}");
    let open_rows = render(&open(cell_of(tool)), 40).rows;
    assert!(open_rows.len() >= 3);
    assert!(open_rows.iter().all(|row| str_width(row) <= 40));
    assert!(open_rows.last().is_some_and(|row| row.contains("step")));
}

/// A reason cut by a few columns says so on one row: the note never wraps to hide less than the row it takes.
#[test]
fn a_cut_reason_note_takes_one_row_whatever_the_width() {
    for width in [24u16, 40, 60, 120] {
        for extra in 1..=60usize {
            let reason = "a".repeat(usize::from(width) - 6 + extra);
            let tool = json!({
                "toolCallId": "t10", "toolName": "bash", "status": "completed", "text": "",
                "display": { "title": "Bash", "reason": reason, "blocks": [] }
            });
            let rows = render_with(&cell_of(tool), width, 0.0, |store| {
                store.app.mouse_capture = true;
            })
            .rows;
            let notes = rows.iter().filter(|row| row.contains("… +")).count();
            assert!(notes <= 1, "width {width} cut {extra}: {rows:#?}");
            assert!(
                rows.iter().all(|row| {
                    let row = row.trim_start();
                    !row.starts_with("expand)")
                        && !row.starts_with("to expand")
                        && row.trim_end() != "▸"
                }),
                "width {width} cut {extra}: a hint wrapped onto its own row: {rows:#?}"
            );
            assert!(
                rows.iter().all(|row| str_width(row) <= usize::from(width)),
                "width {width}: {rows:#?}"
            );
            assert!(rows.len() <= 3, "width {width} cut {extra}: {rows:#?}");
        }
    }
}

/// A note is worth its row only when it hides more than it says: a shorter tail is drawn in that row instead.
#[test]
fn a_reason_with_a_short_tail_is_drawn_whole_and_needs_no_toggle() {
    let reason = "Compare the two token usage types before editing";
    let tool = |status: &str| {
        cell_of(json!({
            "toolCallId": "t11", "toolName": "bash", "status": status, "text": "", "startedAt": 1.0,
            "display": { "title": "Bash", "reason": reason, "blocks": [] }
        }))
    };
    let width = u16::try_from(str_width(reason) + 3).unwrap();
    let running = render(&tool("running"), width);
    assert_eq!(running.rows.len(), 3, "{:#?}", running.rows);
    assert!(
        running.rows.iter().all(|row| !row.contains('…')),
        "{:#?}",
        running.rows
    );
    assert!(running.rows[2].ends_with("editing"), "{:#?}", running.rows);
    assert!(running.layout.regions.is_empty(), "nothing is hidden");
}

/// A failed card keeps what its rich blocks say: their plain text stands in while it is folded.
#[test]
fn a_failed_folded_card_shows_the_text_of_its_rich_blocks() {
    let tool = json!({
        "toolCallId": "t12", "toolName": "custom", "status": "failed", "text": "",
        "display": {
            "title": "Custom", "outcome": { "text": "2 checks failed", "tone": "error" },
            "blocks": [{ "type": "table", "text": "lint: failed", "header": ["Check"],
                "rows": [["lint: failed"]] }]
        }
    });
    let cell = cell_of(tool);
    let display = cell.tool().unwrap().data.display.as_ref().unwrap();
    assert!(display.blocks[0].is_rich(), "the fixture is a real table");
    let rows = render(&cell, 70).rows;
    assert!(
        rows.iter().any(|row| row.contains("lint: failed")),
        "{rows:#?}"
    );
}

/// With room, the note keeps its expand hint; without, the hint goes first and the note stays.
#[test]
fn a_cut_reason_note_drops_its_hint_before_itself() {
    let reason = "b".repeat(300);
    let tool = json!({
        "toolCallId": "t10", "toolName": "bash", "status": "completed", "text": "",
        "display": { "title": "Bash", "reason": reason, "blocks": [] }
    });
    let wide = render_with(&cell_of(tool.clone()), 120, 0.0, |store| {
        store.app.mouse_capture = true;
    })
    .rows;
    assert!(
        wide.iter()
            .any(|row| row.contains("… +") && row.ends_with(" ▸")),
        "{wide:#?}"
    );
    let narrow = render_with(&cell_of(tool), 24, 0.0, |store| {
        store.app.mouse_capture = true;
    })
    .rows;
    let note = narrow.iter().find(|row| row.contains('+')).cloned();
    assert!(
        note.as_deref().is_some_and(|row| row.contains("chars")),
        "{narrow:#?}"
    );
    assert!(
        narrow.iter().all(|row| !row.contains("click to")),
        "{narrow:#?}"
    );
}

#[test]
fn diff_blocks_show_heads_and_toggle_to_the_patch() {
    let tool = json!({
        "toolCallId": "t11", "toolName": "file", "status": "completed", "text": "", "durationMs": 20.0,
        "display": {
            "title": "File", "summary": "edit src/a.rs", "outcome": { "text": "Applied 1 change" },
            "blocks": [{ "type": "diff", "text": "x", "files": [{
                "path": "src/a.rs", "operation": "modify", "additions": 1, "removals": 1,
                "patch": "@@ -1 +1 @@\n-old\n+new" }] }]
        }
    });
    let collapsed = render(&cell_of(tool.clone()), 70);
    assert_eq!(collapsed.rows[1], "   ⎿ Applied 1 change ▸");
    let expanded = render(&open(cell_of(tool)), 70);
    assert_eq!(expanded.rows[2], "     modify src/a.rs +1 -1");
    assert_eq!(expanded.rows[3], "     @@ -1 +1 @@");
    assert_eq!(expanded.rows[4], "     1   -old");
    assert_eq!(expanded.rows[5], "       1 +new");
    let path = expanded
        .layout
        .regions
        .iter()
        .find(|region| matches!(region.target, Target::Path { .. }))
        .unwrap_or_else(|| panic!("a path region"));
    assert_eq!((path.row, path.col, path.width), (2, 5 + 7, 8));
    assert_eq!(
        path.target,
        Target::Path {
            path: "src/a.rs".into(),
            line: Some(1),
        }
    );
}

#[test]
fn list_fields_and_unknown_blocks_use_their_forms() {
    let tool = json!({
        "toolCallId": "t12", "toolName": "agent", "status": "completed", "text": "",
        "display": { "title": "Agent", "blocks": [
            { "type": "list", "text": "x", "items": [
                { "text": "first", "state": "done" }, { "text": "second", "state": "failed", "detail": "why" } ] },
            { "type": "fields", "text": "x", "entries": [{ "label": "model", "value": "m1" }] },
            { "type": "sparkline", "text": "fallback text" } ] }
    });
    let rows = render(&open(cell_of(tool)), 60).rows;
    assert_eq!(rows[1], "   ⎿ ✓ first");
    assert_eq!(rows[2], "     ✗ second");
    assert_eq!(rows[3], "       why");
    assert_eq!(rows[4], "     model: m1");
    assert_eq!(rows[5], "     fallback text");
}

#[test]
fn saved_output_path_shows_only_when_expanded() {
    let tool = bash_tool(json!({
        "display": {
            "title": "Bash", "summary": "x", "outcome": { "text": "exit 0" },
            "blocks": [
                { "type": "output", "text": "out" },
                { "type": "path", "text": "saved", "label": "saved", "path": "/tmp/full.log" } ]
        }
    }));
    let collapsed = render(&cell_of(tool.clone()), 80).rows;
    assert_eq!(collapsed[1], "   ⎿ exit 0 ▸");
    let expanded = render(&open(cell_of(tool)), 80);
    assert_eq!(
        expanded.rows.last().map(String::as_str),
        Some("     saved: /tmp/full.log")
    );
}

#[test]
fn generic_call_has_a_key_value_header_and_plain_output() {
    let tool = json!({
        "toolCallId": "t13", "toolName": "mcp__octocode__localSearch", "status": "completed",
        "text": "one\ntwo", "durationMs": 10.0,
        "arguments": { "queries": [{ "pattern": "foo", "path": "src" }, { "pattern": "foo", "path": "src" }], "reason": "why" }
    });
    let rows = render(&cell_of(tool.clone()), 70).rows;
    assert_eq!(rows[0], " ● localSearch foo in src · octocode");
    assert_eq!(rows[1], "   ⎿ … +2 lines ▸");
    let open_rows = render(&open(cell_of(tool)), 70).rows;
    assert_eq!(open_rows[1], "   queries: [");
    assert!(
        open_rows.iter().any(|row| row == "   ⎿ one"),
        "{open_rows:?}"
    );
    assert!(
        open_rows.iter().any(|row| row == "     two"),
        "{open_rows:?}"
    );
    let plain = json!({
        "toolCallId": "t14", "toolName": "custom", "status": "completed", "text": "", "hint": "x",
        "arguments": { "a": 1, "b": "two" }
    });
    assert_eq!(render(&cell_of(plain), 70).rows[0], " ● custom a=1 b=two");
}

#[test]
fn json_output_is_highlighted_as_a_language_when_nothing_else_applies() {
    let tool = json!({
        "toolCallId": "t15", "toolName": "x", "status": "failed", "text": "{\"a\": 1}"
    });
    let rows = render(&cell_of(tool), 60).rows;
    assert_eq!(rows[1], "   ⎿ {\"a\": 1}");
}

#[test]
fn progress_and_sanitized_text() {
    let tool = json!({
        "toolCallId": "t16", "toolName": "bash", "status": "completed", "text": "",
        "display": { "title": "Ba\u{1b}]0;x\u{7}sh", "summary": "ls\u{1b}[31m red", "blocks": [] }
    });
    assert_eq!(render(&cell_of(tool), 60).rows[0], " ● Bash ls red");
}

#[test]
fn every_row_toggles_and_the_header_is_registered_last() {
    let cell = cell_of(bash_tool(json!({})));
    let rendered = render(&cell, 80);
    let toggles: Vec<usize> = rendered
        .layout
        .regions
        .iter()
        .filter(|region| matches!(region.target, Target::ToggleCell(_)))
        .map(|region| region.row)
        .collect();
    assert_eq!(toggles, vec![1, 0]);
    let running = json!({
        "toolCallId": "t17", "toolName": "bash", "status": "running", "text": "", "startedAt": 1.0,
        "display": { "title": "Bash", "blocks": [] }
    });
    assert!(
        render(&cell_of(running), 60).layout.regions.is_empty(),
        "nothing to expand yet"
    );
}

#[test]
fn narrow_and_wide_widths_never_overflow() {
    let tool = json!({
        "toolCallId": "t18", "toolName": "bash", "status": "failed", "text": "", "durationMs": 5000.0,
        "display": {
            "title": "日本語ツール", "summary": "コマンド😀😀😀 --flag", "meta": ["メタ"],
            "reason": "理由の説明がここに入ります。😀",
            "outcome": { "text": "終了コード 1 エラーが発生しました", "tone": "error" },
            "blocks": [{ "type": "output", "text": "出力行その一\n出力行その二 😀😀😀😀😀😀\nsecond" }]
        }
    });
    for width in [1u16, 4, 10, 20, 33, 80] {
        for cell in [cell_of(tool.clone()), open(cell_of(tool.clone()))] {
            for row in render(&cell, width).layout.lines {
                let text: String = row.spans.iter().map(|s| s.content.as_ref()).collect();
                assert!(str_width(&text) <= usize::from(width), "{width}: {text:?}");
            }
        }
    }
}

#[test]
fn output_pad_and_bands_follow_the_host_settings() {
    let cell = cell_of(bash_tool(json!({})));
    let flush = render_with(&cell, 60, 0.0, |store| {
        store.session.meta.settings.output_pad = 0;
    });
    assert!(flush.rows[0].starts_with("● Bash"));
    let banded = render_with(&cell, 60, 0.0, |store| {
        store.session.meta.settings.tool_bands = true;
    });
    assert!(
        banded.layout.lines[0]
            .spans
            .iter()
            .all(|span| span.style.bg.is_some())
    );
    assert_eq!(
        banded.layout.lines[0]
            .spans
            .iter()
            .map(|s| str_width(&s.content))
            .sum::<usize>(),
        60
    );
    let plain = render(&cell, 60);
    assert!(
        plain.layout.lines[0]
            .spans
            .iter()
            .all(|span| span.style.bg.is_none())
    );
}

#[test]
fn animation_ticks_the_light_or_the_clock() {
    let running = json!({
        "toolCallId": "t19", "toolName": "bash", "status": "running", "text": "", "startedAt": 1000.0,
        "display": { "title": "Bash", "blocks": [] }
    });
    let cell = cell_of(running);
    let CellBody::Tool(tool) = &cell.body else {
        panic!("not a tool");
    };
    let store = Store::default();
    let theme = Theme::octocode_dark(ColorMode::TrueColor);
    let ctx = Ctx::new(&store, &theme, Instant::now(), 1450.0);
    let (tick, next) = animation(tool, &ctx).unwrap_or_else(|| panic!("animates"));
    assert_eq!((tick, next), (12, Duration::from_millis(110)));
    let mut reduced = ctx;
    reduced.reduced_motion = true;
    let (tick, next) = animation(tool, &reduced).unwrap_or_else(|| panic!("clock"));
    assert_eq!((tick, next), (0, Duration::from_millis(550)));
    // Unfocused, the light slows to the 500 ms grid (1450 ms is 50 ms short of 1500).
    let mut unfocused = ctx;
    unfocused.focused = false;
    let (_, slow) = animation(tool, &unfocused).unwrap_or_else(|| panic!("slows"));
    assert_eq!(slow, Duration::from_millis(50));
    let mut still = unfocused;
    still.reduced_motion = true;
    assert!(
        animation(tool, &still).is_some(),
        "the clock keeps counting"
    );
    let done = cell_of(bash_tool(json!({})));
    let CellBody::Tool(done) = &done.body else {
        panic!("not a tool");
    };
    assert!(animation(done, &ctx).is_none());
}

#[test]
fn shell_output_keeps_sgr_colours_and_drops_links_and_titles() {
    let tool = json!({
        "toolCallId": "t22", "toolName": "bash", "status": "completed", "text": "",
        "display": { "title": "Bash", "outcome": { "text": "exit 0" }, "blocks": [{ "type": "output",
            "text": "\u{1b}[31mred\u{1b}[0m ok \u{1b}]8;;http://evil\u{7}link\u{1b}]8;;\u{7}\u{1b}]0;title\u{7}" }] }
    });
    let rendered = render(&open(cell_of(tool)), 60);
    assert_eq!(rendered.rows[2], "     red ok link");
    assert!(
        rendered
            .rows
            .iter()
            .all(|row| !row.contains('\u{1b}') && !row.contains("evil"))
    );
    let colour = rendered.layout.lines[2]
        .spans
        .iter()
        .find(|span| span.content.contains("red"))
        .and_then(|span| span.style.fg);
    assert_eq!(colour, Some(ratatui::style::Color::Red));
}

/// The MCP tool-name split follows the table TypeScript tests too: server up to the first `__`, the tool the rest.
#[test]
fn mcp_tool_names_split_as_the_shared_table_says() {
    let table: Vec<Value> = serde_json::from_str(include_str!(
        "../../../../../../packages/common/test/fixtures/mcp-tool-names.json"
    ))
    .unwrap_or_else(|error| panic!("{error}"));
    assert!(!table.is_empty());
    for row in table {
        let name = row["name"].as_str().unwrap_or_else(|| panic!("{row}"));
        let expected = match (row["server"].as_str(), row["tool"].as_str()) {
            (Some(server), Some(tool)) => (tool, Some(server)),
            _ => (name, None),
        };
        assert_eq!(split_tool_name(name), expected, "{name}");
    }
}

/// A carriage return redraws its line, as a terminal shows it: a progress bar leaves its last state, coloured or
/// not, instead of a row per step.
#[test]
fn shell_output_keeps_only_the_last_state_of_a_redrawn_line() {
    for (id, text) in [
        ("t23", "get 10%\rget 50%\rget 100%\r\ndone"),
        ("t24", "\u{1b}[32mget 10%\rget 100%\u{1b}[0m\r\ndone"),
    ] {
        let tool = json!({
            "toolCallId": id, "toolName": "bash", "status": "completed", "text": "",
            "display": { "title": "Bash", "outcome": { "text": "exit 0" }, "blocks": [{ "type": "output",
                "text": text }] }
        });
        let rendered = render(&open(cell_of(tool)), 60);
        assert_eq!(
            rendered.rows[2], "     get 100%",
            "{text:?}: {:?}",
            rendered.rows
        );
        assert_eq!(
            rendered.rows[3], "     done",
            "{text:?}: {:?}",
            rendered.rows
        );
    }
}

#[test]
fn running_progress_shows_under_the_header() {
    let tool = json!({
        "toolCallId": "t21", "toolName": "bash", "status": "running", "text": "", "startedAt": 1000.0,
        "progress": { "progress": 3.0, "total": 10.0, "message": "indexing" },
        "display": { "title": "Index", "blocks": [] }
    });
    let rows = render_with(&cell_of(tool), 60, 2000.0, |_| {}).rows;
    assert_eq!(rows[1], "     3/10 (30%) · indexing");
}

#[test]
fn not_run_calls_are_stopped() {
    let tool = json!({
        "toolCallId": "t20", "toolName": "bash", "status": "failed", "text": "Not run", "notRun": true,
        "display": { "title": "Bash", "outcome": { "text": "Not run", "tone": "error" }, "blocks": [] }
    });
    let cell = cell_of(tool);
    let CellBody::Tool(tool) = &cell.body else {
        panic!("not a tool");
    };
    assert_eq!(state(tool), UiState::Stopped);
}

fn tool_of(cell: &Cell) -> &Tool {
    match &cell.body {
        CellBody::Tool(tool) => tool,
        _ => panic!("not a tool"),
    }
}

/// The layout's lines drawn into a buffer `width` wide, as the transcript draws a cell's rows.
fn draw(layout: &CellLayout, width: u16) -> ratatui::buffer::Buffer {
    let height = u16::try_from(layout.lines.len()).unwrap_or(u16::MAX).max(1);
    let area = ratatui::layout::Rect::new(0, 0, width, height);
    let mut buf = ratatui::buffer::Buffer::empty(area);
    for (row, line) in layout.lines.iter().enumerate() {
        let y = u16::try_from(row).unwrap_or(u16::MAX);
        buf.set_line(0, y, line, width);
    }
    buf
}

/// A buffer row's text: a wide glyph once, without the cell it hides.
fn buffer_row(buf: &ratatui::buffer::Buffer, y: u16) -> String {
    let mut text = String::new();
    let mut x = 0;
    while x < buf.area.width {
        let symbol = buf[(x, y)].symbol();
        text.push_str(symbol);
        x += u16::try_from(str_width(symbol).max(1)).unwrap_or(1);
    }
    text.trim_end().to_string()
}

fn file_change(path: &str, additions: u64, removals: u64) -> Value {
    json!({ "path": path, "operation": "modify", "additions": additions, "removals": removals,
        "patch": "@@ -1 +1 @@\n-old\n+new" })
}

#[test]
fn edit_calls_draw_like_file_edits_with_title_path_and_counts() {
    let tool = json!({
        "toolCallId": "e1", "toolName": "edit", "status": "completed", "text": "",
        "display": { "title": "Edit", "summary": "src/a.rs", "meta": ["+4 -1"], "blocks": [
            { "type": "diff", "text": "x", "files": [file_change("src/a.rs", 4, 1)] } ] }
    });
    let collapsed = render(&cell_of(tool.clone()), 60);
    assert!(collapsed.rows[0].contains("Edit"), "{:?}", collapsed.rows);
    assert!(
        collapsed.rows[0].contains("src/a.rs"),
        "{:?}",
        collapsed.rows
    );
    assert_eq!(collapsed.rows[1], "   ⎿ +4 -1 ▸");
    let expanded = render(&open(cell_of(tool)), 60);
    assert!(expanded.rows.iter().any(|row| row.ends_with("+new")));
}

#[test]
fn edit_calls_without_a_display_are_titled_edit_and_name_their_path() {
    let tool = json!({
        "toolCallId": "e2", "toolName": "edit", "status": "completed", "text": "Applied 1 change",
        "arguments": { "queries": [{ "path": "src/a.rs", "edits": [{ "oldText": "a", "newText": "b" }] }] }
    });
    let rows = render(&cell_of(tool), 60).rows;
    assert!(rows[0].contains("Edit"), "{rows:?}");
    assert!(rows[0].contains("src/a.rs"), "{rows:?}");
    assert!(!rows[0].contains("oldText"), "{rows:?}");
}

#[test]
fn a_single_file_change_closes_to_its_counts() {
    let tool = json!({
        "toolCallId": "f1", "toolName": "file", "status": "completed", "text": "",
        "display": { "title": "File", "summary": "edit src/a.rs", "blocks": [
            { "type": "diff", "text": "x", "files": [file_change("src/a.rs", 4, 1)] } ] }
    });
    let collapsed = render(&cell_of(tool.clone()), 60);
    assert_eq!(collapsed.rows.len(), 2, "{:?}", collapsed.rows);
    assert_eq!(collapsed.rows[1], "   ⎿ +4 -1 ▸");
    let theme = Theme::octocode_dark(ColorMode::TrueColor);
    let colours: Vec<_> = collapsed.layout.lines[1]
        .spans
        .iter()
        .filter(|span| span.content.starts_with(['+', '-']))
        .map(|span| span.style)
        .collect();
    assert_eq!(
        colours,
        vec![
            theme.style(Token::ToolDiffAdded),
            theme.style(Token::ToolDiffRemoved)
        ]
    );
    let expanded = render(&open(cell_of(tool)), 60);
    assert!(expanded.rows.iter().any(|row| row.ends_with("-old")));
    assert!(expanded.rows.iter().any(|row| row.ends_with("+new")));
}

#[test]
fn several_changes_list_a_row_per_file_and_count_the_diff_lines() {
    let tool = json!({
        "toolCallId": "f2", "toolName": "file", "status": "completed", "text": "",
        "display": { "title": "File", "summary": "3 changes",
            "outcome": { "text": "Applied 2 of 3 changes", "tone": "warning" },
            "blocks": [
                { "type": "diff", "text": "x", "files": [file_change("a.rs", 1, 1), file_change("b.rs", 2, 0)] },
                { "type": "list", "text": "x", "items": [{ "text": "edit c.rs: boom", "state": "failed" }] } ] }
    });
    let collapsed = render(&cell_of(tool.clone()), 70);
    assert_eq!(
        &collapsed.rows[1..],
        &[
            "   ⎿ Applied 2 of 3 changes",
            "     modify a.rs +1 -1",
            "     modify b.rs +2",
            "     ✗ edit c.rs: boom",
            "     … +6 diff lines ▸",
        ]
    );
    let paths: Vec<(usize, u16, &str)> = collapsed
        .layout
        .regions
        .iter()
        .filter_map(|region| match &region.target {
            Target::Path { path, .. } => Some((region.row, region.col, path.as_str())),
            _ => None,
        })
        .collect();
    assert_eq!(paths, vec![(2, 5 + 7, "a.rs"), (3, 5 + 7, "b.rs")]);
    let expanded = render(&open(cell_of(tool)), 70).rows;
    assert!(
        expanded.iter().any(|row| row == "     @@ -1 +1 @@"),
        "{expanded:?}"
    );
    assert!(!expanded.iter().any(|row| row.contains("diff lines")));
}

#[test]
fn only_an_error_toned_outcome_reads_as_a_failure() {
    let warned = json!({
        "toolCallId": "s1", "toolName": "x", "status": "failed", "text": "",
        "display": { "title": "X", "outcome": { "text": "aborted", "tone": "warning" }, "blocks": [] }
    });
    let cell = cell_of(warned);
    assert_eq!(state(tool_of(&cell)), UiState::Failed);
    assert_eq!(render(&cell, 40).rows[1], "   ⎿ aborted");
    let plain = json!({
        "toolCallId": "s2", "toolName": "x", "status": "failed", "text": "",
        "display": { "title": "X", "outcome": { "text": "it broke" }, "blocks": [] }
    });
    assert_eq!(render(&cell_of(plain), 40).rows[1], "   ⎿ it broke");
    let untoned_stop = json!({
        "toolCallId": "s3", "toolName": "x", "status": "failed", "text": "",
        "display": { "title": "X", "blocks": [] }
    });
    assert_eq!(state(tool_of(&cell_of(untoned_stop))), UiState::Failed);
}

#[test]
fn the_running_light_ramps_and_other_lights_tick_only_the_clock() {
    let store = Store::default();
    let theme = Theme::octocode_dark(ColorMode::TrueColor);
    let running = cell_of(json!({
        "toolCallId": "r1", "toolName": "bash", "status": "running", "text": "", "startedAt": 0.0,
        "display": { "title": "Bash", "blocks": [] }
    }));
    let light = |wall: f64| {
        let ctx = Ctx::new(&store, &theme, Instant::now(), wall);
        light_span(tool_of(&running), &state(tool_of(&running)), &ctx)
    };
    assert_eq!(light(100.0).style, theme.style(Token::Running));
    assert_eq!(
        light(500.0).style,
        light(100.0).style,
        "the colour never breathes"
    );
    assert_eq!(light(0.0).content, "◐");
    assert_ne!(
        light(120.0).content,
        light(0.0).content,
        "the phase circle steps"
    );
    let held = cell_of(json!({
        "toolCallId": "r2", "toolName": "ask", "status": "running", "text": "", "startedAt": 0.0,
        "display": { "title": "Ask", "state": "waiting", "blocks": [] }
    }));
    let ctx = Ctx::new(&store, &theme, Instant::now(), 1450.0);
    assert_eq!(
        animation(tool_of(&held), &ctx),
        Some((1, Duration::from_millis(550))),
        "a waiting light does not move: only the clock"
    );
    let plain = Theme::octocode_dark(ColorMode::NoColor);
    let coloured = Ctx::new(&store, &theme, Instant::now(), 1450.0);
    let ctx = Ctx::new(&store, &plain, Instant::now(), 1450.0);
    assert_eq!(
        animation(tool_of(&running), &ctx),
        animation(tool_of(&running), &coloured),
        "NO_COLOR drops the colour, not the motion"
    );
    let finished = cell_of(json!({
        "toolCallId": "r3", "toolName": "bash", "status": "completed", "text": "", "startedAt": 0.0,
        "durationMs": 1400.0, "display": { "title": "Bash", "blocks": [] }
    }));
    assert!(
        animation(tool_of(&finished), &coloured).is_some(),
        "the done light settles"
    );
    for mode in [ColorMode::NoColor, ColorMode::Ansi16] {
        let flat = Theme::octocode_dark(mode);
        assert_eq!(
            animation(
                tool_of(&finished),
                &Ctx::new(&store, &flat, Instant::now(), 1450.0)
            ),
            None,
            "a settle is only a blend, so it asks for no redraw where none shows: {mode:?}"
        );
    }
}

#[test]
fn a_cut_reason_or_folded_sub_lines_make_a_running_card_toggle() {
    let long = "A reason long enough that the one-line row at eighty columns has to cut it, and say how much";
    let reasoned = cell_of(json!({
        "toolCallId": "h1", "toolName": "bash", "status": "running", "text": "", "startedAt": 1.0,
        "display": { "title": "Bash", "reason": long, "blocks": [] }
    }));
    let regions = render(&reasoned, 80).layout.regions;
    assert!(
        regions
            .iter()
            .any(|region| region.row == 0 && matches!(region.target, Target::ToggleCell(_)))
    );
    assert!(
        render(&reasoned, 120).layout.regions.is_empty(),
        "fits at wide render width"
    );
    let folded = cell_of(json!({
        "toolCallId": "h2", "toolName": "search", "status": "running", "text": "", "startedAt": 1.0,
        "display": { "title": "Search", "subjects": ["1", "2", "3", "4", "5"], "blocks": [] }
    }));
    assert!(!render(&folded, 60).layout.regions.is_empty());
    let short = cell_of(json!({
        "toolCallId": "h3", "toolName": "bash", "status": "running", "text": "", "startedAt": 1.0,
        "display": { "title": "Bash", "reason": "short", "subjects": ["1", "2", "3", "4"], "blocks": [] }
    }));
    assert!(render(&short, 60).layout.regions.is_empty());
}

#[test]
fn expanded_arguments_wrap_instead_of_being_cut() {
    let value = "alpha beta gamma delta epsilon zeta eta theta iota kappa";
    let tool = json!({
        "toolCallId": "g1", "toolName": "custom", "status": "completed", "text": "",
        "arguments": { "note": value, "n": [1, 2] }
    });
    let rows = render(&open(cell_of(tool)), 24).rows;
    assert!(rows.iter().all(|row| str_width(row) <= 24), "{rows:?}");
    // Argument order is the map's: find the note's rows wherever they sit.
    let note: Vec<&String> = rows
        .iter()
        .skip_while(|row| !row.starts_with("   note: "))
        .take_while(|row| !row.starts_with("   n: "))
        .collect();
    assert!(
        note.first().is_some_and(|row| row.starts_with("   note: ")),
        "{rows:?}"
    );
    let joined = note
        .iter()
        .map(|row| row.trim())
        .collect::<Vec<_>>()
        .join(" ");
    assert_eq!(joined, format!("note: {value}"));
    assert!(
        note[1..]
            .iter()
            .all(|row| row.starts_with("   ") && !row.starts_with("    "))
    );
}

#[test]
fn the_saved_path_is_relative_to_the_working_directory() {
    let tool = bash_tool(json!({
        "display": { "title": "Bash", "outcome": { "text": "exit 0" }, "blocks": [
            { "type": "output", "text": "out" },
            { "type": "path", "text": "saved", "label": "saved", "path": "/work/logs/full.log" } ] }
    }));
    let rendered = render_with(&open(cell_of(tool)), 80, 0.0, |store| {
        store.session.meta.cwd = "/work".to_string();
        store.session.meta.home = Some("/home/me".to_string());
    });
    assert_eq!(
        rendered.rows.last().map(String::as_str),
        Some("     saved: logs/full.log")
    );
    let link = rendered
        .layout
        .regions
        .iter()
        .find_map(|region| match &region.target {
            Target::Path { path, .. } => Some((region.col, region.width, path.clone())),
            _ => None,
        });
    assert_eq!(
        link,
        Some((1 + 4 + 7, 13, "/work/logs/full.log".to_string()))
    );
}

#[test]
fn images_show_after_a_spacer_only_where_the_host_allows_them() {
    let tool = json!({
        "toolCallId": "i1", "toolName": "screenshot", "status": "completed", "text": "[image]",
        "content": [{ "type": "image", "id": "c1", "asset": { "id": "a1", "mimeType": "image/png", "size": 10 } }],
        "display": { "title": "Screenshot", "outcome": { "text": "1 image" }, "blocks": [] }
    });
    let cell = cell_of(tool);
    let shown = render_with(&cell, 60, 0.0, |store| {
        store.session.meta.settings.show_images = true;
        store.session.meta.terminal.images = true;
    });
    assert_eq!(shown.layout.blocks.len(), 1);
    let block = &shown.layout.blocks[0];
    assert_eq!(block.row, 3, "header, outcome, spacer, then the image");
    assert_eq!(shown.rows[2], "");
    assert!(
        shown
            .layout
            .regions
            .iter()
            .any(|region| region.row == block.row)
    );
    let hidden = render_with(&cell, 60, 0.0, |store| {
        store.session.meta.settings.show_images = false;
        store.session.meta.terminal.images = true;
    });
    assert!(hidden.layout.blocks.is_empty());
    let unsupported = render_with(&cell, 60, 0.0, |store| {
        store.session.meta.settings.show_images = true;
        store.session.meta.terminal.images = false;
    });
    assert!(unsupported.layout.blocks.is_empty());
}

#[test]
fn host_durations_too_large_for_a_duration_do_not_panic() {
    let tool = bash_tool(json!({ "durationMs": 1e300, "details": { "checkMs": 1e308 } }));
    let rows = render(&cell_of(tool), 80).rows;
    assert!(rows[0].starts_with(" ● Bash cargo test · "), "{rows:?}");
}

#[test]
fn cards_draw_into_a_buffer_at_every_width_with_wide_text() {
    let tool = json!({
        "toolCallId": "w1", "toolName": "bash", "status": "failed", "text": "", "durationMs": 2500.0,
        "display": {
            "title": "検索", "summary": "絵文字😀を探す --all", "meta": ["メタ"],
            "outcome": { "text": "見つかりません 😀", "tone": "error" },
            "blocks": [{ "type": "output", "text": "一行目\n二行目😀😀\nthird" }]
        }
    });
    for width in [1u16, 7, 13, 24, 80] {
        for cell in [cell_of(tool.clone()), open(cell_of(tool.clone()))] {
            let layout = render(&cell, width).layout;
            let buf = draw(&layout, width);
            let first = buffer_row(&buf, 0);
            assert!(width < 4 || first.starts_with(" ✗"), "{width}: {first:?}");
            // A wide character takes two cells: the second is left empty, never a half glyph.
            for y in 0..buf.area.height {
                for x in 0..buf.area.width {
                    let symbol = buf[(x, y)].symbol();
                    if str_width(symbol) == 2 {
                        assert!(
                            x + 1 < buf.area.width,
                            "{width}: a wide glyph overflows row {y}"
                        );
                    }
                }
            }
        }
    }
    let buf = draw(&render(&cell_of(tool), 80).layout, 80);
    assert_eq!(
        buffer_row(&buf, 0),
        timed(" ✗ 検索 絵文字😀を探す --all · メタ", "2.5s", 80)
    );
    assert_eq!(buffer_row(&buf, 1), "   ⎿ Error: 見つかりません 😀");
    assert_eq!(buf[(3, 0)].symbol(), "検");
    assert_eq!(buf[(5, 0)].symbol(), "索");
}

#[test]
fn a_location_the_summary_names_is_a_click_target_over_the_header() {
    let tool = json!({
        "toolCallId": "l1", "toolName": "file", "status": "completed", "text": "",
        "display": { "title": "File", "summary": "edit src/a.rs · 2 edits", "locations": [{ "path": "src/a.rs" }],
            "outcome": { "text": "+4 -1" }, "blocks": [] }
    });
    let rendered = render(&cell_of(tool.clone()), 60);
    let last = rendered
        .layout
        .regions
        .last()
        .unwrap_or_else(|| panic!("regions"));
    assert_eq!((last.row, last.col, last.width), (0, 1 + 6 + 1 + 5, 8));
    assert!(matches!(&last.target, Target::Path { path, .. } if path == "src/a.rs"));
    let text = &rendered.rows[0];
    let before: String = text.chars().take(usize::from(last.col)).collect();
    assert_eq!(before, " ● File edit ");
    // Cut out of the drawn summary, the path is not a target.
    let narrow = render(&cell_of(tool), 14);
    assert!(
        !narrow
            .layout
            .regions
            .iter()
            .any(|region| matches!(region.target, Target::Path { .. }))
    );
}

#[test]
fn shell_notices_stay_visible_under_a_collapsed_result() {
    let output: String = (1..=9).map(|i| format!("line {i}\n")).collect();
    let tool = json!({
        "toolCallId": "n1", "toolName": "bash", "status": "failed", "text": "", "durationMs": 2000.0,
        "display": { "title": "Bash", "summary": "make", "kind": "execute",
            "outcome": { "text": "exit 2", "tone": "error" },
            "blocks": [
                { "type": "output", "text": output },
                { "type": "text", "text": "Ran in the sandbox", "tone": "muted" } ] }
    });
    let rows = render(&cell_of(tool.clone()), 60).rows;
    assert_eq!(rows[1], "   ⎿ Error: exit 2");
    // The output keeps its tail preview: the whole body (9 lines) shows, as a short failure.
    assert_eq!(rows[2], "     line 1");
    assert_eq!(rows[10], "     line 9");
    assert_eq!(
        rows.last().map(String::as_str),
        Some("     Ran in the sandbox")
    );
    let job = json!({
        "toolCallId": "n2", "toolName": "bash", "status": "completed", "text": "",
        "display": { "title": "Bash", "kind": "execute", "outcome": { "text": "job bash-1 started (pid 7)" },
            "blocks": [
                { "type": "text", "text": "note one", "tone": "muted" },
                { "type": "path", "text": "log", "label": "log", "path": "/tmp/job.log" } ] }
    });
    let rows = render(&cell_of(job.clone()), 70).rows;
    assert_eq!(
        &rows[1..],
        &["   ⎿ job bash-1 started (pid 7) ▸", "     note one",]
    );
    let open_rows = render(&open(cell_of(job)), 60).rows;
    assert_eq!(
        &open_rows[2..],
        &["     log: /tmp/job.log", "     note one"]
    );
}

fn searched(preface: Value, status: &str) -> Value {
    json!({
        "toolCallId": "q1", "toolName": "localSearch", "status": status, "text": "", "durationMs": 1200.0,
        "display": {
            "title": "Search", "summary": "4 queries", "reason": "1 · Where is the loop",
            "outcome": { "text": "12 matches" }, "blocks": [], "preface": preface
        }
    })
}

fn reasons() -> Value {
    json!([{ "type": "list", "text": "\u{21b3} 1 · Where is the loop",
        "items": [
            { "text": "1 \u{b7} Where is the loop", "detail": "it decides retries" },
            { "text": "2 \u{b7} Who calls it" },
            { "text": "3 \u{b7} What tests pin it" },
            { "text": "4 \u{b7} What docs mention it" },
        ] }])
}

#[test]
fn each_query_has_its_reason_line_and_the_rest_fold_into_a_count() {
    let cell = cell_of(searched(reasons(), "completed"));
    let rows = render(&cell, 80).rows;
    assert_eq!(
        &rows[1..6],
        &[
            "   \u{21b3} 1 \u{b7} Where is the loop \u{b7} it decides retries",
            "   \u{21b3} 2 \u{b7} Who calls it",
            "   \u{21b3} 3 \u{b7} What tests pin it",
            "   \u{2026} +1 more query ▸",
            "   \u{23bf} 12 matches",
        ],
        "{rows:?}"
    );
    // The list is the reason row, not a block: expanded it lists all four wrapped, once.
    let open = render(&open(cell), 80).rows;
    assert_eq!(
        open.iter()
            .filter(|row| row.contains("Where is the loop"))
            .count(),
        1,
        "{open:?}"
    );
    assert!(
        open.contains(&"   \u{21b3} 4 \u{b7} What docs mention it".to_string()),
        "{open:?}"
    );
    assert!(
        !open.iter().any(|row| row.contains("more quer")),
        "{open:?}"
    );
}

#[test]
fn a_running_call_toggles_when_its_reason_list_is_cut_and_not_when_it_fits() {
    // Running with no output yet: only the reason rows can hold more (`hasHiddenContent` draws them at 80).
    let running = |detail: &str| {
        let mut tool = searched(
            json!([{ "type": "list", "text": "\u{21b3} 1 \u{b7} Where is the loop",
                "items": [
                    { "text": "1 \u{b7} Where is the loop", "detail": detail },
                    { "text": "2 \u{b7} Who calls it" },
                ] }]),
            "running",
        );
        tool["display"]["outcome"] = Value::Null;
        cell_of(tool)
    };
    let toggles = |cell: &Cell| {
        render(cell, 120)
            .layout
            .regions
            .iter()
            .any(|region| matches!(region.target, Target::ToggleCell(_)))
    };
    assert!(!toggles(&running("short")));
    assert!(toggles(&running(&"why ".repeat(30))));
}

#[test]
fn an_agents_whole_goal_leads_only_the_expanded_reason_rows() {
    let preface = json!([{ "type": "list", "text": "\u{21b3} the whole goal",
        "items": [
            { "text": "Audit every public entry point of the retry loop", "tone": "muted" },
            { "text": "Needs a second pair of eyes" },
        ] }]);
    let cell = cell_of(searched(preface, "completed"));
    let closed = render(&cell, 80).rows;
    assert!(
        !closed.iter().any(|row| row.contains("Audit every")),
        "{closed:?}"
    );
    assert!(
        closed.iter().any(|row| row.contains("Needs a second pair")),
        "{closed:?}"
    );
    let open = render(&open(cell), 80).rows;
    assert_eq!(
        open[1], "   \u{21b3} Audit every public entry point of the retry loop",
        "{open:?}"
    );
}

#[test]
fn a_finished_tool_whose_display_has_nothing_to_show_draws_nothing() {
    let empty = |status: &str| {
        json!({ "toolCallId": "e1", "toolName": "silent", "status": status, "text": "",
            "display": { "title": "", "blocks": [] } })
    };
    assert!(render(&cell_of(empty("completed")), 80).rows.is_empty());
    assert!(render(&cell_of(empty("failed")), 80).rows.is_empty());
    // Still running it keeps its row, and a display with any content keeps it too.
    assert!(!render(&cell_of(empty("running")), 80).rows.is_empty());
    let titled = json!({ "toolCallId": "e2", "toolName": "silent", "status": "completed", "text": "",
        "display": { "title": "Silent", "blocks": [] } });
    assert!(!render(&cell_of(titled), 80).rows.is_empty());
    // An untitled display that still says something (an error outcome, a reason) keeps its row, so a failure is
    // never hidden.
    let failed = json!({ "toolCallId": "e3", "toolName": "silent", "status": "failed", "text": "",
        "display": { "title": "", "outcome": { "text": "Error: boom", "tone": "error" }, "blocks": [] } });
    let rows = render(&cell_of(failed), 80).rows;
    assert!(
        rows.iter().any(|row| row.contains("Error: boom")),
        "{rows:?}"
    );
    let reasoned = json!({ "toolCallId": "e4", "toolName": "silent", "status": "completed", "text": "",
        "display": { "title": "", "reason": "Check the config first", "blocks": [] } });
    let rows = render(&cell_of(reasoned), 80).rows;
    assert!(
        rows.iter()
            .any(|row| row.contains("Check the config first")),
        "{rows:?}"
    );
}

#[test]
fn a_display_that_failed_on_the_host_reads_as_a_failed_card_with_the_plain_output() {
    // `buildToolDisplay` after a throwing `display()`: the generic display under an error outcome; the call itself
    // succeeded, so its light stays done (`rendererFailureRow` keeps the call's header).
    let tool = json!({ "toolCallId": "f1", "toolName": "web", "status": "completed", "text": "page",
        "display": { "title": "web",
            "outcome": { "text": "web display failed: Error: old shape \u{b7} showing plain output", "tone": "error" },
            "blocks": [{ "type": "text", "text": "page" }] } });
    let rendered = render(&cell_of(tool), 80);
    let rows = &rendered.rows;
    assert_eq!(rows[0], " \u{25cf} web");
    assert_eq!(
        rows[1],
        "   \u{23bf} web display failed: Error: old shape \u{b7} showing plain output"
    );
    // The failure line is in the error colour, and the plain output shows under it even collapsed.
    let theme = Theme::octocode_dark(ColorMode::TrueColor);
    let failure = rendered.layout.lines[1]
        .spans
        .iter()
        .find(|span| span.content.contains("display failed"))
        .and_then(|span| span.style.fg);
    assert_eq!(failure, theme.style(Token::Error).fg);
    assert!(rows[2..].iter().any(|row| row.trim() == "page"), "{rows:?}");
}

#[test]
fn a_real_subagent_display_reads_agent_goal_model_then_done_with_its_report() {
    // Built by the host from a finished run with denials, a
    // compaction, a notice and a session line.
    let display: Value = serde_json::from_str(include_str!(
        "../../../../fixtures/cards/subagent-done.json"
    ))
    .unwrap_or_else(|error| panic!("fixture: {error}"));
    let tool = json!({ "toolCallId": "a1", "toolName": "agent", "status": "completed", "text": "",
        "durationMs": 38000.0, "display": display });
    let cell = cell_of(tool);
    let closed = render(&cell, 100).rows;
    assert_eq!(
        closed[0],
        timed(
            " \u{25cf} Agent Audit the retry loop \u{b7} claude-sonnet",
            "38s",
            100
        )
    );
    assert!(
        closed[1]
            .starts_with("   \u{23bf} Done \u{b7} jolly-reef \u{b7} 4 tool calls \u{b7} 2 denied"),
        "{closed:?}"
    );
    let open = render(&open(cell), 100).rows;
    let all = open.join("\n");
    // The prompt leads the expanded view, then the report and the usage line.
    let at = |needle: &str| {
        all.find(needle)
            .unwrap_or_else(|| panic!("{needle:?} in {all}"))
    };
    assert!(at("Read the loop and list its retry rules.") < at("The loop retries 3 times."));
    assert!(at("The loop retries 3 times.") < at("1 compaction"));
    assert!(all.contains("\u{2193}2k"), "{all}");
}

#[test]
fn a_call_that_just_finished_settles_its_light_once_and_a_still_light_holds_under_reduced_motion() {
    let theme = Theme::octocode_dark(ColorMode::TrueColor);
    let done = cell_of(json!({
        "toolCallId": "d1", "toolName": "bash", "status": "completed", "text": "",
        "startedAt": 10_000.0, "durationMs": 500.0,
        "display": { "title": "Bash", "blocks": [] }
    }));
    let mut store = Store::default();
    store.app.focused = true;
    let tool = tool_of(&done);
    let at = |store: &Store, wall: f64| {
        let ctx = Ctx::new(store, &theme, Instant::now(), wall);
        (
            light_span(tool, &state(tool), &ctx).style,
            animation(tool, &ctx),
        )
    };
    let (fresh, moving) = at(&store, 10_510.0);
    let (settled, still) = at(&store, 11_500.0);
    assert_ne!(fresh, settled, "the light starts bright");
    assert_eq!(settled, theme.style(Token::Success));
    assert!(moving.is_some(), "the settle schedules frames");
    assert!(still.is_none(), "a settled card stops animating");
    // Reduced motion: no ramp, no frames, even right after the call.
    store.session.meta.settings.reduced_motion = true;
    let (held, frozen) = at(&store, 10_510.0);
    assert_eq!(held, theme.style(Token::Success));
    assert!(frozen.is_none());
    // A card loaded long after the call never flashes.
    store.session.meta.settings.reduced_motion = false;
    assert_eq!(at(&store, 99_999_999.0).0, theme.style(Token::Success));
    // A finished call whose display still names a running state is not on the clock: no frames while idle.
    let stale = cell_of(json!({
        "toolCallId": "d2", "toolName": "agent", "status": "completed", "text": "",
        "startedAt": 10_000.0, "durationMs": 500.0,
        "display": { "title": "Agent", "state": "running", "blocks": [] }
    }));
    let ctx = Ctx::new(&store, &theme, Instant::now(), 10_510.0);
    assert!(animation(tool_of(&stale), &ctx).is_none());
}

#[test]
fn huge_tool_output_stays_within_frame_budget_and_shows_truncation_notice() {
    let mut huge = String::with_capacity(1_100_000);
    for n in 0..20_000 {
        huge.push_str(&format!(
            "line {n:05}: output payload padding text for frame budget check\n"
        ));
    }
    assert!(huge.len() >= 1_000_000);

    let shell_cell = open(cell_of(bash_tool(json!({
        "display": {
            "title": "Bash",
            "summary": "cat big.log",
            "outcome": { "text": "20000 lines" },
            "blocks": [{ "type": "output", "command": "cat big.log", "exitCode": 0, "text": huge }]
        }
    }))));
    let start = Instant::now();
    let rendered = render(&shell_cell, 100);
    let elapsed = start.elapsed();
    assert!(
        rendered
            .rows
            .iter()
            .any(|row| row.contains("omitted for frame budget")),
        "expected truncation notice in huge expanded shell output, got {} rows in {elapsed:?}",
        rendered.rows.len()
    );
    assert!(
        rendered.rows.len() <= 2_050,
        "rendered rows unbounded: {} rows in {elapsed:?}",
        rendered.rows.len()
    );
    let budget = if cfg!(debug_assertions) {
        Duration::from_millis(500)
    } else {
        Duration::from_millis(25)
    };
    assert!(
        elapsed < budget,
        "1 MB shell tool layout took {elapsed:?} (budget {budget:?})"
    );

    let generic_cell = open(cell_of(json!({
        "toolCallId": "t-generic-huge",
        "toolName": "read",
        "status": "completed",
        "text": huge
    })));
    let start = Instant::now();
    let rendered = render(&generic_cell, 100);
    let elapsed = start.elapsed();
    assert!(
        rendered
            .rows
            .iter()
            .any(|row| row.contains("omitted for frame budget")),
        "expected truncation notice in huge generic tool output"
    );
    assert!(
        rendered.rows.len() <= 2_050,
        "generic rendered rows unbounded: {}",
        rendered.rows.len()
    );
    assert!(
        elapsed < budget,
        "1 MB generic tool layout took {elapsed:?} (budget {budget:?})"
    );
}

/// Wall time of a 1 MB tool cell's build and of streaming-append frames on a cell that is already over the budget:
/// `cargo test -p octocode-tui huge_cell_cost -- --ignored --nocapture` (add `--release` for production numbers).
#[test]
#[ignore = "measurement, run explicitly"]
fn huge_cell_cost_and_streaming_append_frames() {
    let line = "line 00000: output payload padding text for frame budget check\n";
    let huge = line.repeat(1_100_000 / line.len());
    let shell = |text: &str| {
        open(cell_of(bash_tool(json!({
            "display": {
                "title": "Bash", "summary": "cat big.log", "outcome": { "text": "" },
                "blocks": [{ "type": "output", "command": "cat big.log", "exitCode": 0, "text": text }]
            }
        }))))
    };
    let generic = |text: &str| {
        open(cell_of(json!({
            "toolCallId": "t-bench", "toolName": "read", "status": "completed", "text": text
        })))
    };
    for (name, cell) in [("shell", shell(&huge)), ("generic", generic(&huge))] {
        let start = Instant::now();
        let rows = render(&cell, 100).rows.len();
        eprintln!(
            "{name}: first build of {} bytes: {:?} ({rows} rows)",
            huge.len(),
            start.elapsed()
        );
    }
    // Streaming: each frame lays out the cell again with one more chunk appended.
    let mut text = huge.clone();
    let mut worst = Duration::ZERO;
    let mut total = Duration::ZERO;
    for _ in 0..50 {
        text.push_str(line);
        let cell = shell(&text);
        let start = Instant::now();
        render(&cell, 100);
        let took = start.elapsed();
        worst = worst.max(took);
        total += took;
    }
    eprintln!(
        "50 streaming append frames over a 1 MB cell: worst {worst:?}, mean {:?}",
        total / 50
    );
}

#[test]
fn render_tool_with_table_places_rich_block_and_renders_cells_while_collapsed() {
    let cell = cell_of(json!({
        "toolCallId": "t-render-table",
        "toolName": "render",
        "status": "completed",
        "text": "",
        "display": {
            "title": "Render",
            "summary": "table",
            "outcome": { "text": "Shown." },
            "blocks": [
                {
                    "type": "table",
                    "text": "Name | Count\nalpha | 42",
                    "header": ["Name", "Count"],
                    "rows": [["alpha", "42"]]
                }
            ]
        }
    }));
    let store = Store::new();
    let theme = crate::theme::Theme::default();
    let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
    let tool = cell.tool().expect("tool");
    let cell_layout = layout(&cell, tool, &ctx, 60);
    assert_eq!(cell_layout.blocks.len(), 1, "expected 1 RichBlock");
    let placed = &cell_layout.blocks[0];
    assert!(matches!(&*placed.block, RichBlock::Table(_)));
    let mut buf =
        ratatui::buffer::Buffer::empty(ratatui::layout::Rect::new(0, 0, 60, placed.height));
    let mut view = crate::ui::ViewState::new();
    placed.block.render(
        &ctx,
        ratatui::layout::Rect::new(0, 0, 60, placed.height),
        &mut buf,
        &mut view,
    );
    let rendered: String = (0..placed.height)
        .map(|y| (0..60u16).map(|x| buf[(x, y)].symbol()).collect::<String>())
        .collect::<Vec<_>>()
        .join("\n");
    assert!(
        rendered.contains("Name") && rendered.contains("Count"),
        "{rendered}"
    );
    assert!(
        rendered.contains("alpha") && rendered.contains("42"),
        "{rendered}"
    );
}

#[test]
fn render_tool_with_markdown_body_shows_content_while_collapsed() {
    let cell = cell_of(json!({
        "toolCallId": "t-render-md",
        "toolName": "render",
        "status": "completed",
        "text": "",
        "display": {
            "title": "Render",
            "summary": "status",
            "outcome": { "text": "Shown." },
            "blocks": [
                {
                    "type": "markdown",
                    "text": "**Build status**: all checks green"
                }
            ]
        }
    }));
    let rendered = render(&cell, 80);
    assert!(
        rendered
            .rows
            .iter()
            .any(|row| row.contains("Build status") && row.contains("all checks green")),
        "{:?}",
        rendered.rows
    );
}

#[test]
fn live_child_activity_is_bounded_and_respects_thinking_visibility() {
    let value = json!({"toolCallId":"a","toolName":"agent","status":"running","startedAt":0,"text":"",
        "display":{"kind":"agent","title":"Agent","summary":"Review tests","outcome":{"text":"3 calls"},
        "preface":[{"type":"markdown","text":"Full instructions"}],
        "blocks":[{"type":"text","tone":"muted","text":"opened repo"},{"type":"text","tone":"muted","text":"read tests"},{"type":"text","tone":"muted","text":"✻ checking coverage…"}]}});
    let preview = render(&cell_of(value.clone()), 60).rows.join("\n");
    assert!(preview.contains("read tests") && preview.contains("checking coverage"));
    assert!(!preview.contains("opened repo") && !preview.contains("Full instructions"));
    for toggled in [true, false] {
        let mut cell = cell_of(value.clone());
        cell.toggled = toggled;
        let rows = render_with(&cell, 60, 1000., |s| s.transcript.thinking_hidden = true)
            .rows
            .join("\n");
        assert!(!rows.contains("checking coverage"));
        assert!(rows.contains("read tests"));
        assert_eq!(rows.contains("Full instructions"), toggled);
    }
}

#[test]
fn a_long_plan_surfaces_a_waiting_task_without_expanding_the_whole_list() {
    let mut items: Vec<_> = (0..100)
        .map(|i| json!({"state":"done","text":format!("step {i}")}))
        .collect();
    items[98] = json!({"state":"running","text":"testing"});
    items[99] = json!({"state":"waiting","text":"approve release","detail":"check the report"});
    let plan = json!({"toolCallId":"plan","toolName":"backlog","status":"completed","text":"",
    "display":{"title":"Plan","outcome":{"text":"Review"},"blocks":[{"type":"list","text":"Tasks","items":items}]}});
    let rows = render(&cell_of(plan.clone()), 72).rows;
    assert!(
        rows.len() <= 4 && rows[2].contains("98/100 done") && rows[2].contains("approve release"),
        "{rows:?}"
    );
    let all = render(&open(cell_of(plan)), 72).rows.join("\n");
    assert!(all.contains("step 0") && all.contains("testing") && all.contains("check the report"));
}

#[test]
fn browser_and_desktop_identify_the_surface_without_echoing_the_typed_payload() {
    for (name, args, expected) in [
        (
            "browser__run",
            json!({"plan":{"steps":[{"op":"act","action":"click","ref":"e4"},{"op":"act","action":"fill","text":"typed-value"}]}}),
            "Browser/run click e4 → fill",
        ),
        (
            "browser__open",
            json!({"url":"https://user:typed-value@example.org/docs"}),
            "Browser/open https://example.org/docs",
        ),
        (
            "desktop__browser_type",
            json!({"ref":"e5","text":"typed-value"}),
            "Desktop/browser_type e5",
        ),
        (
            "desktop__launch_app",
            json!({"name":"Calculator"}),
            "Desktop/launch_app Calculator",
        ),
        (
            "desktop__type_text",
            json!({"pid":123,"text":"typed-value"}),
            "Desktop/type_text pid 123",
        ),
    ] {
        let mut tool = json!({"toolCallId":"m","toolName":format!("mcp__{name}"),"arguments":args,"status":"completed","text":"done"});
        for with_display in [false, true] {
            if with_display {
                tool["display"] = json!({"title":"run","summary":"text=typed-value","blocks":[{"type":"text","text":"done"}]});
            }
            for width in [12, 24, 40, 96] {
                let rows = render(&open(cell_of(tool.clone())), width).rows;
                assert!(!rows.join("").contains("typed-value"));
                assert!(rows.iter().all(|r| str_width(r) <= usize::from(width)));
                if width == 96 {
                    assert!(rows[0].contains(expected), "{rows:?}");
                }
            }
        }
    }
}

#[test]
fn a_mirrored_progress_outcome_draws_once_and_a_multiline_progress_burst_folds() {
    let mut value = json!({"toolCallId":"p","toolName":"mcp__browser__run","status":"running","startedAt":0,"text":"",
        "progress":{"progress":1,"total":4,"message":"locating"},
        "display":{"title":"run","outcome":{"text":"1/4 (25%) · locating","tone":"muted"},"blocks":[]}});
    let rows = render(&cell_of(value.clone()), 60).rows;
    assert_eq!(rows.join("\n").matches("locating").count(), 1);
    value["progress"]["message"] = json!("progress\n".repeat(1000));
    value["display"]["outcome"] = Value::Null;
    let rows = render(&cell_of(value.clone()), 50).rows;
    assert!(rows.len() <= 5);
    assert!(
        render(&cell_of(value.clone()), 50)
            .layout
            .regions
            .iter()
            .any(|region| matches!(region.target, Target::ToggleCell(_)))
    );
    assert!(render(&open(cell_of(value)), 50).rows.len() > 999);
}

#[test]
fn idle_session_keeps_a_completed_agents_waiting_report_static() {
    let cell = cell_of(json!({
        "toolCallId":"blocked","toolName":"agent","status":"completed","text":"",
        "display":{"kind":"agent","title":"Agent","state":"waiting","blocks":[]}
    }));
    let mut store = Store::new();
    store.session.session_id = "idle".into();
    store.session.streaming = false;
    let theme = Theme::octocode_dark(ColorMode::TrueColor);
    let ctx = Ctx::new(&store, &theme, Instant::now(), 0.);
    assert_eq!(shown_state(tool_of(&cell), &ctx), UiState::Waiting);
    assert!(animation(tool_of(&cell), &ctx).is_none());
}

#[test]
fn a_single_wide_progress_row_is_expandable_at_the_current_width() {
    let cell = cell_of(
        json!({"toolCallId":"p","toolName":"task","status":"running","startedAt":1.0,"text":"",
        "progress":{"progress":3,"message":format!("{}finished", "waiting ".repeat(20))}}),
    );
    let small = render(&cell, 32);
    assert!(small.rows.len() <= 3);
    assert!(!small.rows.join("").contains("finished"));
    for (rendered, expected) in [
        (&small, true),
        (&render(&cell, 240), false),
        (&render(&open(cell.clone()), 32), true),
    ] {
        assert_eq!(
            rendered
                .layout
                .regions
                .iter()
                .any(|r| matches!(r.target, Target::ToggleCell(_))),
            expected
        );
    }
    let opened = render(&open(cell), 32);
    assert!(opened.rows.join("").contains("finished"));
    assert!(opened.layout.lines.iter().all(|line| line.width() <= 32));
}

#[test]
fn plain_tool_results_do_not_repeat_the_exact_outcome_or_offer_empty_expansion() {
    for name in [
        "codemode",
        "backlog",
        "coordinate",
        "mcp__browser__query",
        "agent",
    ] {
        for status in ["completed", "failed"] {
            let value = json!({
                "toolCallId": "t1", "toolName": name, "status": status, "text": "same result",
                "display": { "title": "Tool", "outcome": {"text":"same result", "tone": if status == "failed" {"error"} else {"success"}},
                    "blocks": [{ "type": "text", "text": "same result" }] }
            });
            for cell in [cell_of(value.clone()), open(cell_of(value))] {
                let text = render(&cell, 100).rows.join("\n");
                assert_eq!(text.matches("same result").count(), 1, "{text}");
                assert!(!text.contains('▸'), "{text}");
            }
        }
    }
}

#[test]
fn a_repeated_log_and_a_distinct_detail_survive_expansion() {
    let cell = cell_of(bash_tool(json!({
        "display": {"title": "Bash", "outcome": {"text": "again"},
            "blocks": [{"type": "output", "text": "again\nagain\nlast"}]}
    })));
    assert!(render(&cell, 100).rows.join("\n").contains('▸'));
    let text = render(&open(cell), 100).rows.join("\n");
    assert_eq!(text.matches("again").count(), 3);
    assert!(text.contains("last"));
}

#[test]
fn a_card_with_a_cut_reason_and_a_folded_result_shows_one_expand_hint_at_its_foot() {
    let long =
        "Delegate the investigation of the flaky retry loop to a background agent and report back";
    let tool = json!({
        "toolCallId": "h1", "toolName": "bash", "status": "completed", "text": "", "durationMs": 1200.0,
        "display": {
            "title": "Bash", "summary": "cargo test", "reason": long,
            "outcome": { "text": "42 passed" },
            "blocks": [{ "type": "output", "command": "cargo test", "exitCode": 0,
                "text": (1..=40).map(|n| format!("line {n}")).collect::<Vec<_>>().join("\n") }]
        }
    });
    let rows = render(&cell_of(tool), 60).rows;
    let hints = rows.iter().filter(|row| row.contains('▸')).count();
    assert_eq!(hints, 1, "{rows:#?}");
    // The reason row still says what was cut; only its copy of the hint went.
    assert!(
        rows.iter()
            .any(|row| row.contains("… +") && !row.contains('▸')),
        "{rows:#?}"
    );
    let last_hint = rows.iter().rposition(|row| row.ends_with('▸'));
    let reason = rows.iter().position(|row| row.contains("↳"));
    assert!(last_hint > reason, "{rows:#?}");
}

#[test]
fn keep_last_hint_cuts_every_earlier_copy_and_keeps_rows() {
    let hint = "(ctrl+o to expand)";
    let mut lines = vec![
        Line::from(vec![
            Span::raw("  "),
            Span::raw("… +40 chars"),
            Span::raw(" "),
            Span::raw(hint),
        ]),
        Line::from(Span::raw(format!("… +3 more {hint}"))),
        Line::from(Span::raw(format!("⎿  done {hint}"))),
    ];
    keep_last_hint(&mut lines, hint);
    let text = |line: &Line<'_>| {
        line.spans
            .iter()
            .map(|s| s.content.as_ref())
            .collect::<String>()
    };
    assert_eq!(lines.len(), 3);
    assert_eq!(text(&lines[0]), "  … +40 chars");
    assert_eq!(text(&lines[1]), "… +3 more");
    assert_eq!(text(&lines[2]), format!("⎿  done {hint}"));
    // The mark is cut only where it ends a row: the same glyph inside a tool's own words stays.
    let mut marked = vec![Line::from("File ▸ Open ▸"), Line::from("⎿ done ▸")];
    keep_last_hint(&mut marked, "▸");
    assert_eq!(text(&marked[0]), "File ▸ Open");
    assert_eq!(text(&marked[1]), "⎿ done ▸");
    // No hint (an unbound key, no mouse): nothing changes.
    let mut same = lines.clone();
    keep_last_hint(&mut same, "");
    assert_eq!(same, lines);
}

#[test]
fn the_reason_row_points_in_its_hue_and_reads_in_the_muted_tier() {
    let tool = json!({
        "toolCallId": "r1", "toolName": "bash", "status": "completed", "text": "",
        "display": { "title": "Bash", "reason": "check it compiles", "blocks": [] }
    });
    let rendered = render(&cell_of(tool), 60);
    let theme = Theme::octocode_dark(ColorMode::TrueColor);
    let row = &rendered.layout.lines[1];
    let mark = row
        .spans
        .iter()
        .find(|span| span.content == "↳")
        .expect("reason mark");
    assert_eq!(mark.style.fg, theme.style(Token::ToolReason).fg);
    let words = row
        .spans
        .iter()
        .find(|span| span.content.contains("check it compiles"))
        .expect("reason words");
    assert_eq!(words.style.fg, theme.style(Token::Muted).fg);
    assert!(
        words
            .style
            .add_modifier
            .contains(ratatui::style::Modifier::ITALIC)
    );
}

#[test]
fn a_failed_call_flares_once_then_holds_still() {
    let tool = json!({
        "toolCallId": "f1", "toolName": "bash", "status": "failed", "text": "",
        "startedAt": 1_000.0, "durationMs": 500.0,
        "display": { "title": "Bash", "outcome": { "text": "exit 1", "tone": "error" }, "blocks": [] }
    });
    let cell = cell_of(tool);
    let CellBody::Tool(tool) = &cell.body else {
        panic!("not a tool");
    };
    let store = Store::default();
    let theme = Theme::octocode_dark(ColorMode::TrueColor);
    let at = |wall_ms: f64| {
        let ctx = Ctx::new(&store, &theme, Instant::now(), wall_ms);
        (
            animation(tool, &ctx),
            layout(&cell, tool, &ctx, 60).lines[0].spans[1].style.fg,
        )
    };
    // The call ended at 1500 ms: a bright red mark, on the clock until the 450 ms flash is over.
    let (fresh_tick, fresh_fg) = at(1_500.0);
    assert!(fresh_tick.is_some());
    assert_ne!(fresh_fg, theme.style(Token::Error).fg);
    let (settled_tick, settled_fg) = at(2_500.0);
    assert_eq!(settled_tick, None);
    assert_eq!(settled_fg, theme.style(Token::Error).fg);
    // Reduced motion: the plain error mark from the start, and no frames.
    let mut ctx = Ctx::new(&store, &theme, Instant::now(), 1_500.0);
    ctx.reduced_motion = true;
    assert_eq!(animation(tool, &ctx), None);
    assert_eq!(
        layout(&cell, tool, &ctx, 60).lines[0].spans[1].style.fg,
        theme.style(Token::Error).fg
    );
}

fn read_tool(status: &str, kind: &str) -> Value {
    json!({
        "toolCallId": "rd", "toolName": "read", "status": status, "text": "", "startedAt": 1.0,
        "display": { "title": "Read", "summary": "a.rs", "kind": kind,
            "outcome": { "text": "40 lines" },
            "blocks": [{ "type": "output", "text": "line one\nline two" }] }
    })
}

#[test]
fn a_finished_read_only_call_is_its_header_and_outcome_until_opened() {
    let folded = render(&cell_of(read_tool("completed", "read")), 60);
    assert!(
        !folded.rows.iter().any(|row| row.contains("line one")),
        "{:?}",
        folded.rows
    );
    assert!(
        folded.rows.iter().any(|row| row.contains("40 lines")),
        "{:?}",
        folded.rows
    );
    let opened = render(&open(cell_of(read_tool("completed", "read"))), 60);
    assert!(
        opened.rows.iter().any(|row| row.contains("line one")),
        "{:?}",
        opened.rows
    );
}

#[test]
fn a_code_fence_in_a_tool_markdown_block_keeps_its_copy_button_and_is_not_copyable_text() {
    let cell = cell_of(json!({
        "toolCallId": "md", "toolName": "render", "status": "completed", "text": "",
        "display": {
            "title": "Render", "summary": "status", "outcome": { "text": "Shown." },
            "blocks": [{ "type": "markdown", "text": "```rust\nfn main() {}\n```" }]
        }
    }));
    let rendered = render(&cell, 60);
    let copies: Vec<_> = rendered
        .layout
        .regions
        .iter()
        .filter_map(|region| match &region.target {
            Target::CopyCode(code) => Some((region.row, code.clone())),
            _ => None,
        })
        .collect();
    assert_eq!(copies.len(), 1, "{:?}", rendered.rows);
    assert_eq!(copies[0].1.as_ref(), "fn main() {}");
    let row = copies[0].0;
    assert!(rendered.rows[row].contains("rust") && rendered.rows[row].ends_with("[copy]"));
    assert!(rendered.layout.opaque_rows.contains(&row));
    let text = crate::ui::cells::text_rows(&rendered.layout);
    assert!(text.opaque[row] && text.text[row].is_empty());
}

fn background_cell() -> Cell {
    cell_of(json!({
        "toolCallId":"bg","toolName":"agent","status":"running","startedAt":1.0,"text":"",
        "display":{"kind":"agent","title":"Agent","blocks":[]}
    }))
}

#[test]
fn a_tool_the_session_lists_as_background_work_keeps_running() {
    use crate::protocol::{Phase, PhaseWaiting};
    let cell = background_cell();
    let mut store = Store::new();
    store.session.session_id = "s".into();
    store.session.streaming = false;
    let theme = Theme::octocode_dark(ColorMode::TrueColor);
    let ctx = Ctx::new(&store, &theme, Instant::now(), 500.0);
    // No run and no background work: a lost call shows stopped.
    assert_eq!(shown_state(tool_of(&cell), &ctx), UiState::Stopped);
    store.session.phase = Some(Phase::Waiting(PhaseWaiting {
        agents: 1,
        ..PhaseWaiting::default()
    }));
    let ctx = Ctx::new(&store, &theme, Instant::now(), 500.0);
    assert_eq!(shown_state(tool_of(&cell), &ctx), UiState::Running);
    assert!(animation(tool_of(&cell), &ctx).is_some());
}

#[test]
fn narrow_50_col_60_char_reason_toggles_and_header_location_preserves_line() {
    let reason = "x".repeat(60);
    let cell = cell_of(json!({
        "toolCallId": "narrow-1",
        "toolName": "read",
        "status": "running",
        "startedAt": 1.0,
        "text": "",
        "display": {
            "title": "Read",
            "summary": "src/main.rs",
            "reason": reason,
            "locations": [{ "path": "src/main.rs", "line": 42 }],
            "blocks": []
        }
    }));
    let narrow = render(&cell, 50);
    assert!(
        narrow
            .layout
            .regions
            .iter()
            .any(|r| r.row == 0 && matches!(r.target, Target::ToggleCell(_))),
        "60-char reason at 50 cols must expose ToggleCell"
    );
    assert!(
        narrow.layout.regions.iter().any(|r| matches!(
            &r.target,
            Target::Path { path, line: Some(42) } if path == "src/main.rs"
        )),
        "header Target::Path must preserve Location.line == Some(42): {:?}",
        narrow.layout.regions
    );
    let wide = render(&cell, 100);
    assert!(
        !wide
            .layout
            .regions
            .iter()
            .any(|r| matches!(r.target, Target::ToggleCell(_))),
        "60-char reason fits at 100 cols"
    );
}

#[test]
fn disabled_tool_images_render_fallback_text() {
    let cell = cell_of(json!({
        "toolCallId": "img-1",
        "toolName": "read",
        "status": "done",
        "text": "",
        "content": [{
            "type": "image",
            "id": "c1",
            "asset": { "id": "a1", "mimeType": "image/png", "size": 128 }
        }],
        "display": { "title": "Read", "summary": "pic.png", "blocks": [] }
    }));
    let mut store = Store::new();
    store.session.meta.settings.show_images = false;
    store.session.meta.terminal.images = true;
    let theme = Theme::octocode_dark(ColorMode::TrueColor);
    let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
    let layout = layout(&cell, tool_of(&cell), &ctx, 60);
    let rows: Vec<String> = layout
        .lines
        .iter()
        .map(|l| l.spans.iter().map(|s| s.content.as_ref()).collect())
        .collect();
    assert!(
        rows.iter()
            .any(|r| r.contains("[Image attachment: image/png]")),
        "expected image fallback text, got {rows:?}"
    );
}

#[test]
fn running_tool_duration_cadence_and_json_spans_whitespace_batching() {
    let cell = cell_of(json!({
        "toolCallId": "run-cadence",
        "toolName": "bash",
        "status": "running",
        "startedAt": 1000.0,
        "text": "",
        "display": { "title": "Bash", "blocks": [] }
    }));
    let store = Store::new();
    let dark = Theme::octocode_dark(ColorMode::TrueColor);
    let mut focused_ctx = Ctx::new(&store, &dark, Instant::now(), 2340.0);
    focused_ctx.focused = true;
    assert_eq!(time_parts(tool_of(&cell), &focused_ctx), vec!["1.3s"]);

    let mut unfocused_ctx = Ctx::new(&store, &dark, Instant::now(), 2340.0);
    unfocused_ctx.focused = false;
    assert_eq!(time_parts(tool_of(&cell), &unfocused_ctx), vec!["1s"]);

    let mut reduced_ctx = Ctx::new(&store, &dark, Instant::now(), 2340.0);
    reduced_ctx.reduced_motion = true;
    assert_eq!(time_parts(tool_of(&cell), &reduced_ctx), vec!["1s"]);

    let nocolor = Theme::octocode_dark(ColorMode::NoColor);
    let nocolor_ctx = Ctx::new(&store, &nocolor, Instant::now(), 2340.0);
    assert_eq!(time_parts(tool_of(&cell), &nocolor_ctx), vec!["1.3s"]);

    let lines = rows::json_spans("{\n    \"k\":   1\n}", &focused_ctx);
    assert!(
        lines[1].spans.iter().any(|s| s.content == "    "),
        "4-space indent should be batched into one span: {:?}",
        lines[1].spans
    );
    assert!(
        lines[1].spans.iter().any(|s| s.content == "   "),
        "3-space run should be batched into one span: {:?}",
        lines[1].spans
    );
}

#[test]
fn narrow_tool_markdown_fence_header_remains_opaque_when_copy_button_is_hidden() {
    let cell = cell_of(json!({
        "toolCallId": "md-narrow",
        "toolName": "render",
        "status": "completed",
        "text": "",
        "display": {
            "title": "Render",
            "blocks": [{
                "type": "markdown",
                "text": "```typescript\nconst x = 1;\n```"
            }]
        }
    }));
    // At width 18 (minus gutter/pad -> <17 inner cols), `"typescript"` + `"[copy]"` cannot fit `[copy]`,
    // yet the `"typescript"` fence header row must still be marked in `opaque_rows`.
    let rendered = render(&cell, 18);
    let header_row = rendered
        .rows
        .iter()
        .position(|r| r.contains("typescript"))
        .expect("narrow fence language header row");
    assert!(
        !rendered.rows[header_row].contains("[copy]"),
        "expected [copy] hidden at narrow width: {:?}",
        rendered.rows
    );
    assert!(
        rendered.layout.opaque_rows.contains(&header_row),
        "narrow fence header must remain in opaque_rows: opaque={:?} rows={:?}",
        rendered.layout.opaque_rows,
        rendered.rows
    );
}

#[test]
fn a_fold_never_says_plus_zero_lines() {
    for preview in [Preview::Tail, Preview::Head] {
        let zero = hidden_label(preview, 0);
        assert!(!zero.contains("+0"), "{zero:?}");
        assert!(hidden_label(preview, 1).contains("+1 "));
        assert!(hidden_label(preview, 5).contains("+5 "));
    }
}
