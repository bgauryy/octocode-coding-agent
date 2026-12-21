//! Renders one sample of every message kind the transcript shows, at 80 columns, so the kinds can be compared. Set
//! `OCTOCODE_DUMP_MESSAGES=<file>` and run this test to write the raw rows (`tui-messages.md` quotes them).

use std::fmt::Write as _;

use serde_json::{Value, json};

use super::notice::testing::{cell, text_of, with_ctx};
use super::{CellLayout, StreamCaches};
use crate::protocol::{Activity, Tool};
use crate::store::transcript::{Notice, NoticeLevel, SortKey};
use crate::store::{Cell, CellBody, CellId, Store};

fn message(value: Value) -> Cell {
    cell(serde_json::from_value(value).expect("message json"))
}

fn tool(value: Value) -> Cell {
    let tool: Tool = serde_json::from_value(value).expect("tool json");
    Cell {
        id: CellId::Tool(tool.tool_call_id.clone()),
        key: SortKey::default(),
        rev: 1,
        toggled: false,
        body: CellBody::Tool(Box::new(tool)),
    }
}

fn activity(value: Value) -> Cell {
    let activity: Activity = serde_json::from_value(value).expect("activity json");
    Cell {
        id: CellId::Activity(activity.id.clone()),
        key: SortKey::default(),
        rev: 1,
        toggled: false,
        body: CellBody::Activity(Box::new(activity)),
    }
}

fn notice(level: NoticeLevel, text: &str) -> Cell {
    Cell {
        id: CellId::Local(1),
        key: SortKey::default(),
        rev: 1,
        toggled: false,
        body: CellBody::Notice(Notice {
            level,
            text: text.to_string(),
            status: false,
        }),
    }
}

fn lay(cell: &Cell, width: u16) -> CellLayout {
    let store = Store::new();
    with_ctx(&store, |ctx| {
        super::layout(cell, ctx, width, &mut StreamCaches::default())
    })
}

fn custom(kind: &str, text: &str) -> Cell {
    let mut value = json!({ "id": kind, "role": "custom", "customType": kind, "text": text, "complete": true,
        "display": true });
    if let (Some(target), Some(extra)) = (
        value.as_object_mut(),
        super::probes::host_fields(kind).as_object(),
    ) {
        target.extend(extra.clone());
    }
    message(value)
}

fn samples() -> Vec<(&'static str, Cell)> {
    let team = "Changed under you: src/app.ts by the user or another process, while your `sed -i` ran. Reread before editing.";
    let monitor = "monitor ci-watch is ongoing and yours: 3 events since the last look. Read them with monitor read, or stop it.";
    let backlog = "active item T-12 'fix footer': 2 peers changed it since you last read.";
    let compaction = "The files you were working on, read again from disk just now. Files shown whole count as read.";
    vec![
        (
            "user",
            message(
                json!({ "id": "u", "role": "user", "text": "fix the footer", "complete": true }),
            ),
        ),
        (
            "user with source header",
            message(
                json!({ "id": "u2", "role": "user", "text": "fix the footer", "complete": true }),
            ),
        ),
        (
            "assistant",
            message(
                json!({ "id": "a", "role": "assistant", "text": "The footer reads the usage from the host.", "complete": true,
                "stopReason": "stop", "content": [{ "type": "text", "id": "b", "text": "The footer reads the usage from the host." }] }),
            ),
        ),
        (
            "assistant thinking",
            message(
                json!({ "id": "a2", "role": "assistant", "text": "Done.", "complete": true,
                "content": [{ "type": "thinking", "id": "t", "text": "Check the owner first, then the test." },
                    { "type": "text", "id": "b", "text": "Done." }] }),
            ),
        ),
        (
            "assistant error",
            message(
                json!({ "id": "a3", "role": "assistant", "text": "", "complete": true, "stopReason": "error",
                "errorMessage": "429 rate limit: retry in 20s", "content": [] }),
            ),
        ),
        (
            "assistant retried attempt",
            message(
                json!({ "id": "a4", "role": "assistant", "text": "", "complete": true, "stopReason": "error",
                "retried": true, "errorMessage": "overloaded_error: try again", "content": [] }),
            ),
        ),
        (
            "assistant aborted",
            message(
                json!({ "id": "a5", "role": "assistant", "text": "Part", "complete": true, "stopReason": "aborted",
                "status": "aborted", "content": [{ "type": "text", "id": "b", "text": "Part" }] }),
            ),
        ),
        (
            "bash command",
            message(json!({
                "id": "b1", "role": "bashExecution", "text": "", "complete": true, "status": "completed",
                "content": [
                    { "id": "c0", "type": "text", "text": "$ cargo test" },
                    { "id": "c1", "type": "text", "text": "12 passed\nfinished in 2s" },
                ],
            })),
        ),
        (
            "agent activity",
            tool(
                json!({"toolCallId":"ag","toolName":"agent","status":"running","startedAt":1_699_999_998_000.0,"text":"",
            "display":{"kind":"agent","title":"Agent","summary":"Review the footer","outcome":{"text":"3 calls"},
            "blocks":[{"type":"text","tone":"muted","text":"Read footer.rs"},{"type":"text","tone":"muted","text":"Run footer tests"},{"type":"text","tone":"muted","text":"✻ Checking coverage…"}]}}),
            ),
        ),
        (
            "task list",
            tool(
                json!({"toolCallId":"pl","toolName":"backlog","status":"completed","text":"",
            "display":{"title":"Plan","blocks":[{"type":"list","text":"Tasks","items":[
            {"state":"done","text":"Implement"},{"state":"running","text":"Test"},{"state":"waiting","text":"Approve release"}]}]}}),
            ),
        ),
        (
            "browser",
            tool(
                json!({"toolCallId":"br","toolName":"mcp__browser__run","status":"completed","text":"Saved",
            "arguments":{"plan":{"steps":[{"op":"act","action":"click","ref":"e4"},{"op":"act","action":"fill","text":"hidden input"}]}}}),
            ),
        ),
        (
            "desktop",
            tool(
                json!({"toolCallId":"dt","toolName":"mcp__desktop__launch_app","status":"running","text":"",
            "arguments":{"name":"Calculator"}}),
            ),
        ),
        (
            "tool running",
            tool(
                json!({ "toolCallId": "t1", "toolName": "bash", "status": "running", "text": "", "startedAt": 1_699_999_998_000.0,
                "display": { "title": "Bash", "summary": "cargo test", "blocks": [] } }),
            ),
        ),
        (
            "tool done",
            tool(
                json!({ "toolCallId": "t2", "toolName": "bash", "status": "completed", "text": "ok",
                "display": { "title": "Bash", "summary": "cargo test", "outcome": { "text": "12 passed" },
                    "blocks": [{ "type": "output", "command": "cargo test", "exitCode": 0, "text": "12 passed" }] } }),
            ),
        ),
        (
            "tool failed",
            tool(
                json!({ "toolCallId": "t3", "toolName": "bash", "status": "failed", "text": "exit 1",
                "display": { "title": "Bash", "summary": "cargo test", "outcome": { "text": "exit 1", "tone": "error" },
                    "blocks": [{ "type": "output", "command": "cargo test", "exitCode": 1, "text": "error[E0425]" }] } }),
            ),
        ),
        (
            "custom: system team notice",
            custom("octocode-external-message", team),
        ),
        (
            "custom: system monitor",
            custom("octocode-monitor-notice", monitor),
        ),
        ("custom: system backlog", custom("backlog-events", backlog)),
        (
            "custom: after compaction",
            custom("octocode-restored-files", compaction),
        ),
        (
            "custom: child report",
            custom(
                "octocode-agent-result",
                "Report from warm-carp: the footer tests pass. 3 files changed.",
            ),
        ),
        (
            "custom: job finished",
            custom(
                "octocode-bash-job",
                "Background job j7 finished (exit 0): yarn test",
            ),
        ),
        (
            "notice info",
            notice(NoticeLevel::Info, "Switched to claude-sonnet-4"),
        ),
        (
            "notice warning",
            notice(NoticeLevel::Warning, "Context is 92% full"),
        ),
        (
            "notice error",
            notice(NoticeLevel::Error, "Provider returned 500"),
        ),
        (
            "activity: system line",
            activity(
                json!({ "id": "n", "kind": "notice", "at": 0.0, "text": "Changed under you: a.ts", "source": "host" }),
            ),
        ),
    ]
}

#[test]
fn message_inventory_fits_the_terminal_after_resize() {
    for (name, mut cell) in samples() {
        for expanded in [false, true] {
            cell.toggled = expanded;
            for width in [12, 24, 40, 80, 120] {
                for line in lay(&cell, width).lines {
                    assert!(
                        line.width() <= usize::from(width),
                        "{name} at {width}: {:?}",
                        text_of(&line)
                    );
                }
            }
        }
    }
}

#[test]
fn dump_one_sample_of_every_message_kind() {
    let Ok(path) = std::env::var("OCTOCODE_DUMP_MESSAGES") else {
        return;
    };
    let mut out = String::new();
    for (name, cell) in samples() {
        let layout = lay(&cell, 80);
        let _ = writeln!(out, "### {name}\n```text");
        for line in &layout.lines {
            let _ = writeln!(out, "{}", text_of(line).trim_end());
        }
        let _ = writeln!(out, "```\n");
    }
    std::fs::write(path, out).expect("write dump");
}

/// Prose cells draw their text at the transcript's content column and carry no mark: the user's bar and the
/// assistant's reply (a reply's own footer rows included).
const PROSE: &[&str] = &[
    "user",
    "user with source header",
    "assistant",
    "assistant aborted",
    "assistant thinking",
];

/// The cell column of the first non-blank character of `row`, counting display width.
fn first_column(row: &str) -> Option<usize> {
    row.chars().position(|ch| ch != ' ')
}

/// Why `rows` break the gutter rule, if they do.
fn gutter_fault(rows: &[String]) -> Option<String> {
    let first = rows.first()?;
    let chars: Vec<char> = first.chars().collect();
    let marked = chars.first() == Some(&' ')
        && chars.get(1).is_some_and(|ch| *ch != ' ')
        && chars.get(2) == Some(&' ')
        && chars.get(3).is_some_and(|ch| *ch != ' ');
    if !marked {
        return Some(format!(
            "mark in column 1, one space, title at column 3: {first:?}"
        ));
    }
    rows[1..]
        .iter()
        .find(|row| first_column(row).is_none_or(|column| column < 3))
        .map(|row| format!("continuation rows start at column 3 or deeper: {row:?}"))
}

/// The gutter rule: every marked cell puts its mark in column 1 (column 0 is the transcript pad), then one space,
/// so its title starts at column 3; continuation and child rows (`⎿`) start at column 3 or deeper.
#[test]
fn every_marked_cell_puts_its_body_in_the_same_column_at_80() {
    let mut faults = Vec::new();
    let compaction = message(json!({
        "id": "cs", "role": "compactionSummary", "complete": true,
        "text": "**Compacted 120,456 tokens into a ~8k-token summary**\n\nWe fixed the parser.",
        "details": { "tokensBefore": 120456 }
    }));
    let all = samples()
        .into_iter()
        .chain([("compaction summary", compaction)]);
    for (name, cell) in all {
        if PROSE.contains(&name) {
            continue;
        }
        let rows: Vec<String> = lay(&cell, 80)
            .lines
            .iter()
            .map(|line| text_of(line).trim_end().to_string())
            .filter(|row| !row.is_empty())
            .collect();
        if let Some(fault) = gutter_fault(&rows) {
            faults.push(format!("{name}: {fault}"));
        }
    }
    assert!(faults.is_empty(), "{}", faults.join("\n"));
}

/// The column where a prose row's text starts: past the user's `▎` bar (ASCII `|`) and its space.
fn body_column(row: &str) -> Option<usize> {
    let bar = [crate::theme::glyphs::set().user_bar, "▎", "|"];
    let after_bar = bar.iter().find_map(|bar| row.strip_prefix(bar));
    // The bar keeps one cell of air before the text; the prose column starts after both.
    let rest = after_bar.map_or(row, |rest| rest.strip_prefix(' ').unwrap_or(rest));
    let skipped = usize::from(after_bar.is_some());
    first_column(rest).map(|column| column + skipped)
}

/// Prose stays unmarked, but its text shares one column: user, assistant, thinking and their wrapped rows all start
/// at column 1, in colour-free ASCII too.
#[test]
fn prose_cells_put_their_text_in_column_one_wrapped_or_not() {
    let long = "word ".repeat(40);
    let user = message(json!({ "id": "ul", "role": "user", "text": long, "complete": true }));
    let assistant = message(
        json!({ "id": "al", "role": "assistant", "text": long, "complete": true,
        "stopReason": "stop", "content": [{ "type": "thinking", "id": "t", "text": long },
            { "type": "text", "id": "b", "text": long }] }),
    );
    let all = samples()
        .into_iter()
        .filter(|(name, _)| PROSE.contains(name))
        .chain([("user long", user), ("assistant long", assistant)]);
    let mut faults = Vec::new();
    for (name, mut cell) in all {
        cell.toggled = true;
        for ascii in [false, true] {
            for width in [40u16, 80, 120] {
                let render = || -> Vec<String> {
                    lay(&cell, width)
                        .lines
                        .iter()
                        .map(|line| text_of(line).trim_end().to_string())
                        .filter(|row| !row.trim_start_matches(['▎', '|']).trim().is_empty())
                        .collect()
                };
                let rows = if ascii {
                    crate::theme::glyphs::with_ascii(render)
                } else {
                    render()
                };
                for row in rows {
                    if body_column(&row) != Some(1) {
                        faults.push(format!("{name} ascii={ascii} w={width}: {row:?}"));
                    }
                }
            }
        }
    }
    assert!(faults.is_empty(), "{}", faults.join("\n"));
}

/// In an ASCII locale no cell draws a non-ASCII character, and none outgrows the terminal, at every audited width.
#[test]
fn every_cell_sample_is_ascii_and_fits_at_every_audited_width() {
    let compaction = message(json!({
        "id": "cs", "role": "compactionSummary", "complete": true,
        "text": "**Compacted 120,456 tokens into a ~8k-token summary**\n\nWe fixed the parser.",
        "details": { "tokensBefore": 120456 }
    }));
    let mut faults = Vec::new();
    for (name, mut cell) in samples().into_iter().chain([("compaction", compaction)]) {
        for expanded in [false, true] {
            cell.toggled = expanded;
            for width in [12u16, 40, 80, 120] {
                let lines = crate::theme::glyphs::with_ascii(|| lay(&cell, width).lines);
                for line in lines {
                    let row = text_of(&line);
                    // Host-supplied text keeps its own characters; only what the TUI draws must be ASCII.
                    let host = format!("{cell:?}");
                    let ours = row.chars().any(|ch| !ch.is_ascii() && !host.contains(ch));
                    if ours || line.width() > usize::from(width) {
                        faults.push(format!("{name} open={expanded} w={width}: {row:?}"));
                    }
                }
            }
        }
    }
    assert!(faults.is_empty(), "{}", faults.join("\n"));
}

/// Verifies `transcript_layout` keeps `opaque_rows`, `breaks`, and `chrome_cols` aligned when stripping the leading
/// spacer row: fenced code line 1 is copied & searchable, `[copy]` header is opaque, and user `▎` chrome is stripped.
#[test]
fn transcript_layout_aligns_row_metadata_after_spacer_removal() {
    let store = Store::new();
    let code_reply = message(json!({
        "id": "code-1",
        "role": "assistant",
        "text": "```rust\nlet line_one = 1;\nlet line_two = 2;\n```",
        "complete": true,
        "stopReason": "stop",
        "content": [{
            "type": "text",
            "id": "b1",
            "text": "```rust\nlet line_one = 1;\nlet line_two = 2;\n```"
        }]
    }));
    let layout = with_ctx(&store, |ctx| {
        super::transcript_layout(&code_reply, ctx, 80, &mut StreamCaches::default())
    });
    let rows = super::text_rows(&layout);
    let copy_row = layout
        .lines
        .iter()
        .position(|line| line.to_string().contains("[copy]"))
        .expect("fenced code header with [copy]");
    let line1_row = rows
        .text
        .iter()
        .position(|r| r.contains("let line_one = 1;"))
        .expect("fenced code line 1");
    assert!(
        rows.opaque.get(copy_row).copied().unwrap_or(false) && rows.text[copy_row].is_empty(),
        "[copy] header row must be opaque and excluded from text_rows; rows={:?} opaque={:?}",
        rows.text,
        rows.opaque
    );
    assert!(
        !rows.opaque.get(line1_row).copied().unwrap_or(true),
        "fenced code line 1 must not be opaque; rows={:?} opaque={:?}",
        rows.text,
        rows.opaque
    );
    // Ctrl+F search corpus must match fenced code line 1 and never match the `[copy]` header row.
    let corpus = crate::ui::transcript::search::build_corpus(&rows);
    assert!(
        !crate::ui::transcript::search::find(&corpus, "let line_one = 1;").is_empty(),
        "Ctrl+F search must match fenced code line 1"
    );
    assert!(
        crate::ui::transcript::search::find(&corpus, "[copy]").is_empty(),
        "Ctrl+F search must exclude opaque [copy] header"
    );

    // Non-first user prompt (`first_visible == false` prepends `blank()`, which `transcript_layout` strips) wrapped
    // over multiple rows: every row must exclude the leading `▎` chrome (`output_pad == 1` renders `"▎alpha..."`).
    let mut user_store = Store::new();
    user_store
        .transcript
        .push_notice(crate::store::NoticeLevel::Info, "earlier");
    let long_user = message(json!({
        "id": "u-wrap",
        "role": "user",
        "text": "alpha beta gamma delta epsilon zeta eta theta iota kappa lambda mu nu xi omicron pi",
        "complete": true
    }));
    let user_layout = with_ctx(&user_store, |ctx| {
        super::transcript_layout(&long_user, ctx, 30, &mut StreamCaches::default())
    });
    let user_rows = super::text_rows(&user_layout);
    assert!(
        user_rows.text.len() >= 3,
        "expected wrapped user prompt, got {:?}",
        user_rows.text
    );
    let mut checked_content_rows = 0usize;
    for (idx, row) in user_rows.text.iter().enumerate() {
        let chrome = user_rows.chrome_cols.get(idx).copied().unwrap_or(0);
        if row.starts_with('▎') || row.starts_with('|') {
            assert!(
                chrome >= 1,
                "row {idx} ({row:?}) must exclude leading bar via chrome_cols >= 1, got {chrome}"
            );
            if !row.trim_start_matches(['▎', '|', ' ']).is_empty() {
                checked_content_rows += 1;
            }
        }
    }
    assert!(
        checked_content_rows >= 2,
        "must verify chrome_cols on wrapped user content rows: {:?}",
        user_rows.text
    );
}
