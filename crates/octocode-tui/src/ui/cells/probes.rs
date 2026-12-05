//! Probes of what every cell kind draws for hard text (wide, combining and tabbed lines) and for streams that are
//! empty, cut, unfinished or aborted: no row wider than the transcript, and no cell that is only blank rows.

use serde_json::{Value, json};

use super::notice::testing::{cell, message, text_of, with_ctx};
use super::{CellLayout, StreamCaches};
use crate::protocol::Tool;
use crate::store::transcript::SortKey;
use crate::store::{Cell, CellBody, CellId, Store};
use crate::text::line_width;

fn message_cell(value: Value) -> Cell {
    cell(serde_json::from_value(value).expect("message json"))
}

fn tool_cell(value: Value) -> Cell {
    let tool: Tool = serde_json::from_value(value).expect("tool json");
    Cell {
        id: CellId::Tool(tool.tool_call_id.clone()),
        key: SortKey::default(),
        rev: 1,
        toggled: false,
        body: CellBody::Tool(Box::new(tool)),
    }
}

fn lay(cell: &Cell, width: u16) -> CellLayout {
    lay_in(&Store::new(), cell, width)
}

fn lay_in(store: &Store, cell: &Cell, width: u16) -> CellLayout {
    with_ctx(store, |ctx| {
        super::layout(cell, ctx, width, &mut StreamCaches::default())
    })
}

fn rows(layout: &CellLayout) -> Vec<String> {
    layout
        .lines
        .iter()
        .map(|line| text_of(line).trim_end().to_string())
        .collect()
}

fn hard_texts() -> Vec<(&'static str, String)> {
    vec![
        ("cjk", "日本語のテキストは幅が二倍です。".repeat(6)),
        (
            "cjk with spaces",
            "日本語 のテキスト は 幅が 二倍です。 ".repeat(6),
        ),
        ("zwj emoji", "👨‍👩‍👧‍👦".repeat(40)),
        ("zwj emoji and words", "family 👨‍👩‍👧‍👦 time 👩🏽‍💻 ".repeat(8)),
        ("combining marks", "e\u{301}a\u{308}".repeat(60)),
        (
            "combining and words",
            "cafe\u{301} nai\u{308}ve ".repeat(12),
        ),
        ("tabs", "a\tb\t日本\t🦀\tz\t".repeat(8)),
        (
            "tabs per line",
            "x\ty\t日\tz\nlong\tline\twith\ttabs\t🦀\there".repeat(4),
        ),
        ("flags and keycaps", "🇯🇵🇺🇸1\u{fe0f}\u{20e3}".repeat(30)),
    ]
}

fn kinds(text: &str) -> Vec<(&'static str, Cell)> {
    let long = |extra: Value| {
        let mut value = json!({ "id": "m", "role": "assistant", "text": text, "complete": true });
        for (key, item) in extra.as_object().into_iter().flatten() {
            value[key] = item.clone();
        }
        value
    };
    vec![
        (
            "assistant text",
            message_cell(long(json!({
                "content": [{ "type": "text", "id": "b", "text": text }]
            }))),
        ),
        (
            "assistant thinking",
            message_cell(long(json!({
                "content": [{ "type": "thinking", "id": "t", "text": text },
                    { "type": "text", "id": "b", "text": "done" }]
            }))),
        ),
        (
            "assistant error",
            message_cell(long(json!({
                "text": "", "content": [], "stopReason": "error", "errorMessage": text
            }))),
        ),
        ("user", {
            let mut user = message("u", "user", text);
            user.complete = true;
            cell(user)
        }),
        (
            "custom",
            message_cell(json!({
                "id": "c", "role": "custom", "customType": "notes", "complete": true, "text": text
            })),
        ),
        (
            "tool output",
            tool_cell(json!({
                "toolCallId": "t1", "toolName": "bash", "status": "completed", "text": "",
                "display": { "title": "Bash", "summary": text, "outcome": { "text": text },
                    "blocks": [{ "type": "output", "command": text, "exitCode": 0, "text": text }] }
            })),
        ),
        (
            "tool failure",
            tool_cell(json!({
                "toolCallId": "t2", "toolName": "bash", "status": "failed", "text": text,
                "display": { "title": "Bash", "summary": "run",
                    "blocks": [{ "type": "output", "command": "run", "exitCode": 1, "text": text }] }
            })),
        ),
    ]
}

#[test]
fn no_cell_draws_a_row_wider_than_the_transcript() {
    for (name, text) in hard_texts() {
        for (kind, cell) in kinds(&text) {
            for width in [20u16, 40, 80] {
                for toggled in [false, true] {
                    let mut cell = cell.clone();
                    cell.toggled = toggled;
                    let layout = lay(&cell, width);
                    for line in &layout.lines {
                        assert!(
                            line_width(line) <= usize::from(width),
                            "{kind} / {name} at {width} (expanded {toggled}): {} wide: {:?}",
                            line_width(line),
                            text_of(line)
                        );
                    }
                }
            }
        }
    }
}

#[test]
fn a_cell_is_never_only_blank_rows() {
    let empty = |extra: Value| {
        let mut value = json!({ "id": "m", "role": "assistant", "text": "", "complete": true });
        for (key, item) in extra.as_object().into_iter().flatten() {
            value[key] = item.clone();
        }
        message_cell(value)
    };
    let cells = vec![
        ("no content", empty(json!({}))),
        ("empty content", empty(json!({ "content": [] }))),
        (
            "empty text block",
            empty(json!({ "content": [{ "type": "text", "id": "b", "text": "" }] })),
        ),
        (
            "cut mid-stream",
            empty(json!({ "complete": false, "text": "Hel",
                "content": [{ "type": "text", "id": "b", "text": "Hel" }] })),
        ),
        (
            "aborted",
            empty(json!({ "stopReason": "aborted", "status": "aborted" })),
        ),
        (
            "aborted after text",
            empty(
                json!({ "stopReason": "aborted", "status": "aborted", "text": "Part",
                "content": [{ "type": "text", "id": "b", "text": "Part" }] }),
            ),
        ),
    ];
    for (name, cell) in cells {
        let layout = lay(&cell, 60);
        let shown = rows(&layout);
        assert!(
            shown.is_empty() || shown.iter().any(|row| !row.trim().is_empty()),
            "{name} draws only blank rows: {shown:?}"
        );
    }
}

#[test]
fn an_aborted_reply_says_so() {
    let aborted = message_cell(json!({
        "id": "m", "role": "assistant", "text": "Part", "complete": true, "stopReason": "aborted",
        "status": "aborted", "content": [{ "type": "text", "id": "b", "text": "Part" }]
    }));
    let shown = rows(&lay(&aborted, 60)).join("\n");
    assert!(shown.contains("Part"), "{shown}");
    assert!(
        shown.to_lowercase().contains("abort") || shown.to_lowercase().contains("interrupt"),
        "an aborted reply names its state: {shown}"
    );
}

#[test]
fn a_tool_call_without_a_result_shows_its_running_row() {
    let running = tool_cell(json!({
        "toolCallId": "r1", "toolName": "bash", "status": "running", "text": "", "startedAt": 0.0,
        "display": { "title": "Bash", "summary": "cargo test", "blocks": [] }
    }));
    let shown = rows(&lay(&running, 60));
    assert!(
        shown.iter().any(|row| row.contains("Bash")),
        "a running tool names itself: {shown:?}"
    );
    let bare = tool_cell(json!({
        "toolCallId": "r2", "toolName": "read", "status": "running", "text": ""
    }));
    let shown = rows(&lay(&bare, 60));
    assert!(
        shown.iter().any(|row| row.contains("read")),
        "a running tool without a display names its tool: {shown:?}"
    );
}

#[test]
fn blank_reasoning_keeps_only_the_spacer_the_node_ui_draws() {
    // Parity with the Node UI's `hasVisibleContent`: a blank thinking block still counts, so one spacer row stays.
    let blank = message_cell(json!({
        "id": "m", "role": "assistant", "text": "", "complete": true,
        "content": [{ "type": "thinking", "id": "t", "text": "" }]
    }));
    assert_eq!(rows(&lay(&blank, 60)), vec![String::new()]);
}

/// The origin the host sends with each sample kind (the event loop's header, parsed once on the TS side).
pub(super) fn host_fields(custom_type: &str) -> Value {
    let mut fields = json!({ "origin": origin_of(custom_type) });
    let label = custom_type
        .trim_start_matches("octocode-")
        .replace(['-', '_'], " ");
    let label = match custom_type {
        "octocode-restored-files" => "after compaction".to_string(),
        _ => label,
    };
    fields["label"] = json!(label);
    if fields["origin"].get("kind").and_then(Value::as_str) == Some("system")
        || matches!(custom_type, "octocode-bash-job" | "octocode-restored-files")
    {
        fields["collapse"] = json!("notice");
    }
    fields
}

fn origin_of(custom_type: &str) -> Value {
    match custom_type {
        "octocode-monitor-notice" => json!({ "kind": "system", "id": "monitor" }),
        "octocode-external-message" => json!({ "kind": "system", "id": "team" }),
        "octocode-bash-job" => json!({ "kind": "job", "id": "j7" }),
        "octocode-agent-result" => json!({ "kind": "child", "id": "warm-carp" }),
        "backlog-events" => json!({ "kind": "system", "id": "backlog" }),
        _ => Value::Null,
    }
}

fn custom_rows(kind: &str, text: &str, toggled: bool) -> Vec<String> {
    let mut value = json!({
        "id": kind, "role": "custom", "customType": kind, "complete": true, "display": true, "text": text
    });
    if let (Some(target), Some(extra)) = (value.as_object_mut(), host_fields(kind).as_object()) {
        target.extend(extra.clone());
    }
    let mut cell = message_cell(value);
    cell.toggled = toggled;
    rows(&lay(&cell, 80))
}

#[test]
fn host_notices_draw_as_one_dim_row_without_the_agent_facing_header() {
    let monitor = "monitor ci-watch is ongoing and yours: 3 events.";
    let collapsed = custom_rows("octocode-monitor-notice", monitor, false);
    let shown = collapsed.join("\n");
    assert!(!shown.contains("[src"), "{shown}");
    assert!(shown.contains("monitor ci-watch is ongoing"), "{shown}");
    assert_eq!(
        collapsed.iter().filter(|row| !row.is_empty()).count(),
        1,
        "one row: {collapsed:?}"
    );
    let open = custom_rows("octocode-monitor-notice", monitor, true).join("\n");
    assert!(!open.contains("[src"), "{open}");
}

#[test]
fn messages_from_others_keep_their_box_but_not_the_header() {
    let report = "Report from warm-carp: tests pass.";
    let shown = custom_rows("octocode-agent-result", report, false).join("\n");
    assert!(!shown.contains("[src"), "{shown}");
    assert!(shown.contains("Report from warm-carp"), "{shown}");
    assert!(shown.contains("[agent result]"), "{shown}");
}

#[test]
fn a_tool_left_running_by_a_settled_session_is_not_drawn_as_running() {
    let running = tool_cell(json!({
        "toolCallId": "r9", "toolName": "bash", "status": "running", "text": "", "startedAt": 1_699_999_990_000.0,
        "display": { "title": "Bash", "summary": "cargo test", "blocks": [] }
    }));
    let mut live = Store::new();
    live.session.streaming = true;
    let live_rows = rows(&lay_in(&live, &running, 60)).join("\n");
    assert!(
        live_rows.contains("10s"),
        "a live run shows its timer: {live_rows}"
    );
    let mut settled = Store::new();
    settled.session.session_id = "s1".to_string();
    let rows = rows(&lay_in(&settled, &running, 60)).join("\n");
    assert!(
        !rows.contains("10s") && !rows.contains("⏺"),
        "a settled session shows no running tool: {rows}"
    );
    assert!(rows.contains("⊘"), "{rows}");
}

#[test]
fn restores_after_a_compaction_are_one_dim_row_that_opens_on_demand() {
    let files = "The files you were working on, read again from disk just now.\n\nsrc/a.ts:\n1: x";
    let collapsed = custom_rows("octocode-restored-files", files, false);
    let shown = collapsed.join("\n");
    assert!(shown.contains("after compaction"), "{shown}");
    // The preview is the first line, clipped as the Node row clips it; the files come on demand.
    assert!(collapsed.len() <= 3, "{collapsed:?}");
    assert!(!shown.contains("src/a.ts"), "{shown}");
    let open = custom_rows("octocode-restored-files", files, true).join("\n");
    assert!(open.contains("src/a.ts"), "{open}");
}

fn notice_store(notices: &[(&str, &str)]) -> Store {
    notice_store_with(notices, &[])
}

fn notice_store_with(notices: &[(&str, &str)], tones: &[(&str, &str)]) -> Store {
    let mut store = Store::new();
    for (at, (kind, text)) in notices.iter().enumerate() {
        let mut value = json!({
            "id": format!("n{at}"), "role": "custom", "customType": kind, "complete": true, "display": true,
            "text": text
        });
        if let (Some(target), Some(extra)) = (value.as_object_mut(), host_fields(kind).as_object())
        {
            target.extend(extra.clone());
        }
        if let Some((_, tone)) = tones.iter().find(|(type_, _)| type_ == kind) {
            if text.contains("j8") {
                value["tone"] = json!(tone);
            }
        }
        let message: crate::protocol::Message =
            serde_json::from_value(value).expect("message json");
        let order = u64::try_from(at).unwrap_or_default();
        store.transcript.upsert(
            CellId::Message(message.id.clone()),
            SortKey { order, sub: 0 },
            CellBody::Message(Box::new(message)),
        );
    }
    store
}

fn shown(store: &Store, id: &str, toggled: bool, width: u16) -> Vec<String> {
    let mut cell = store
        .transcript
        .get(&CellId::Message(id.to_string()))
        .expect("cell")
        .clone();
    cell.toggled = toggled;
    rows(&lay_in(store, &cell, width))
}

const MONITOR: (&str, &str) = (
    "octocode-monitor-notice",
    "monitor ci-watch is ongoing and yours.",
);
const TEAM: (&str, &str) = (
    "octocode-external-message",
    "Changed under you: src/app.ts.",
);
const JOB: (&str, &str) = ("octocode-bash-job", "Background job j7 finished (exit 0).");

#[test]
fn consecutive_host_notices_group_into_one_dim_row() {
    let store = notice_store(&[MONITOR, TEAM, JOB]);
    let visible: Vec<_> = store
        .transcript
        .visible()
        .map(|cell| cell.id.clone())
        .collect();
    assert_eq!(
        visible,
        vec![CellId::Message("n0".to_string())],
        "followers fold into the first"
    );
    let collapsed = shown(&store, "n0", false, 80);
    let text = collapsed.join("\n");
    assert!(text.contains("3 notices: monitor, team, job"), "{text}");
    assert_eq!(
        collapsed.iter().filter(|row| !row.is_empty()).count(),
        1,
        "{collapsed:?}"
    );
    let open = shown(&store, "n0", true, 80).join("\n");
    for part in ["ci-watch", "Changed under you", "j7 finished"] {
        assert!(open.contains(part), "expanded shows each notice: {open}");
    }
}

#[test]
fn a_single_notice_stays_itself_and_a_failure_is_never_grouped() {
    let single = notice_store(&[MONITOR]);
    assert!(
        shown(&single, "n0", false, 80)
            .join("\n")
            .contains("monitor ci-watch")
    );
    let failure = (
        "octocode-bash-job",
        "Background job j8 ended (exit 2): yarn build",
    );
    // The host says it failed (`tone`); the words do not decide.
    let store = notice_store_with(&[MONITOR, failure, TEAM], &[("octocode-bash-job", "error")]);
    let words_only = ("octocode-bash-job", "Background job failed badly");
    let grouped = notice_store(&[MONITOR, words_only, TEAM]);
    assert_eq!(
        grouped.transcript.visible().count(),
        1,
        "words alone do not break a group"
    );
    let visible = store.transcript.visible().count();
    assert_eq!(visible, 3, "a failure breaks the run and stays visible");
}

#[test]
fn host_notices_stay_on_one_row_and_context_rows_wrap() {
    let long = "monitor ci-watch is ongoing and yours: three events since the last look, read them with monitor read or stop it now.";
    let notice = custom_rows("octocode-monitor-notice", long, false);
    assert_eq!(
        notice.iter().filter(|row| !row.is_empty()).count(),
        1,
        "{notice:?}"
    );
    assert!(notice.join("").ends_with('…'), "{notice:?}");
    let mut value = json!({ "id": "r", "role": "custom", "customType": "octocode-routing", "label": "routing",
        "collapse": "context", "complete": true, "display": true, "text": long });
    let _ = &mut value;
    let context = rows(&lay(&message_cell(value), 80));
    assert!(
        context.iter().filter(|row| !row.is_empty()).count() >= 2,
        "{context:?}"
    );
}
