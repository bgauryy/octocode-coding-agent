//! ASCII and `NO_COLOR` surfaces: in an ASCII locale no surface draws a non-ASCII character, and under `NO_COLOR` no
//! cell carries a colour. Each surface renders through `glyphs::with_ascii` with the `NoColor` theme.

use ratatui::buffer::Buffer;
use ratatui::style::Color;
use ratatui::text::Line;
use serde_json::json;

use super::*;
use crate::store::Cell;
use crate::theme::ColorMode;
use crate::theme::glyphs;
use crate::ui::cells::notice::testing::text_of;

fn plain_theme() -> Theme {
    Theme::default().with_mode(ColorMode::NoColor)
}

fn assert_ascii_text(surface: &str, rows: &[String]) {
    for row in rows {
        assert!(
            row.is_ascii(),
            "{surface} draws non-ASCII {:?} in {row:?}",
            row.chars().filter(|ch| !ch.is_ascii()).collect::<String>()
        );
    }
}

fn assert_no_colour(surface: &str, buf: &Buffer) {
    for cell in &buf.content {
        let colour = |c: Color| c == Color::Reset;
        assert!(
            colour(cell.fg) && colour(cell.bg),
            "{surface} paints a colour under NO_COLOR: {cell:?}"
        );
    }
}

fn assert_lines_plain(surface: &str, lines: &[Line<'_>]) {
    let rows: Vec<String> = lines.iter().map(text_of).collect();
    assert_ascii_text(surface, &rows);
    for line in lines {
        for span in &line.spans {
            let colour = |c: Option<Color>| c.is_none_or(|c| c == Color::Reset);
            assert!(
                colour(span.style.fg) && colour(span.style.bg),
                "{surface} paints a colour under NO_COLOR: {span:?}"
            );
        }
    }
}

fn frame_rows(harness: &Harness) -> Vec<String> {
    harness.screen().lines().map(str::to_string).collect()
}

fn plain_harness(store: Store) -> Harness {
    let mut harness = Harness::new(store, 90, 30);
    harness.theme = plain_theme();
    harness
}

/// Plots have no ASCII marks, so they fall back to their text; bars and sparklines draw with ASCII ones.
#[test]
fn rich_blocks_are_ascii_and_keep_their_data() {
    use crate::protocol::DisplayBlock;
    use ratatui::layout::Rect;

    let bars =
        json!([{ "bars": [{ "label": "unit", "value": 4 }, { "label": "pty", "value": 1 }] }]);
    let blocks = [
        (
            "chart",
            "tokens rose",
            json!({ "type": "chart", "text": "tokens rose", "kind": "line",
            "series": [{ "name": "tokens", "points": [[0.0, 1.0], [5.0, 3.0]] }], "x": {}, "y": {} }),
        ),
        (
            "canvas",
            "a square",
            json!({ "type": "canvas", "text": "a square", "x": [0.0, 10.0], "y": [0.0, 10.0],
            "shapes": [{ "shape": "line", "x1": 0.0, "y1": 0.0, "x2": 10.0, "y2": 10.0 }] }),
        ),
        (
            "horizontal bars",
            "#",
            json!({ "type": "barChart", "text": "", "horizontal": true, "groups": bars }),
        ),
        (
            "vertical bars",
            "#",
            json!({ "type": "barChart", "text": "", "horizontal": false, "groups": bars }),
        ),
        (
            "sparkline",
            "#",
            json!({ "type": "sparkline", "text": "", "values": [1, null, 8] }),
        ),
        (
            "gauge",
            "#",
            json!({ "type": "gauge", "text": "", "label": "half", "ratio": 0.5, "line": false }),
        ),
    ];
    let store = Store::new();
    let theme = plain_theme();
    glyphs::with_ascii(|| {
        for (surface, expected, block) in blocks {
            let block: DisplayBlock = serde_json::from_value(block).unwrap();
            let rich = block.to_rich_block().unwrap();
            let ctx = Ctx::new(&store, &theme, Instant::now(), 0.0);
            let area = Rect::new(0, 0, 40, rich.desired_height(&ctx, 40));
            let mut buf = Buffer::empty(area);
            rich.render(&ctx, area, &mut buf, &mut ViewState::default());
            let rows: Vec<String> = (0..area.height)
                .map(|y| (0..area.width).map(|x| buf[(x, y)].symbol()).collect())
                .collect();
            assert_ascii_text(surface, &rows);
            assert!(
                rows.iter().any(|row| row.contains(expected)),
                "{surface}: {rows:?}"
            );
        }
    });
}

#[test]
fn the_approval_modal_is_ascii_and_colourless() {
    glyphs::with_ascii(|| {
        let mut store = demo_store();
        let request = json!({ "type": "ui.request", "request": { "type": "extension_ui_request", "id": "u1",
            "method": "select", "title": "Allow bash?", "options": ["Allow once", "Deny"], "approval": true } });
        reduce(
            &mut store,
            Action::Host(decode_host_line(&request.to_string()).unwrap()),
        );
        let mut harness = plain_harness(store);
        harness.draw();
        let rows = frame_rows(&harness);
        assert!(rows.iter().any(|row| row.contains("Allow bash?")));
        assert!(rows.iter().any(|row| row.contains("+-")), "{rows:#?}");
        assert_ascii_text("approval", &rows);
        assert_no_colour("approval", harness.terminal.backend().buffer());
    });
}

#[test]
fn the_picker_is_ascii_and_colourless() {
    glyphs::with_ascii(|| {
        let mut harness = plain_harness(demo_store());
        harness.apply(vec![Action::Overlay(crate::store::OverlayAction::Open(
            OverlayKind::ModelPicker,
        ))]);
        harness.draw();
        let rows = frame_rows(&harness);
        assert!(rows.iter().any(|row| row.contains("demo-fast")));
        assert_ascii_text("picker", &rows);
        assert_no_colour("picker", harness.terminal.backend().buffer());
    });
}

#[test]
fn the_footer_is_ascii_and_colourless() {
    glyphs::with_ascii(|| {
        let mut harness = plain_harness(demo_store());
        harness.draw();
        let rows = frame_rows(&harness);
        let footer: Vec<String> = rows.iter().rev().take(3).cloned().collect();
        assert!(footer.iter().any(|row| !row.trim().is_empty()), "{rows:#?}");
        assert_ascii_text("footer", &rows);
        assert_no_colour("footer", harness.terminal.backend().buffer());
    });
}

fn lay(cell: &Cell) -> Vec<Line<'static>> {
    let store = Store::new();
    let theme = plain_theme();
    let ctx = Ctx::new(&store, &theme, Instant::now(), 1_700_000_000_000.0);
    crate::ui::cells::layout(
        cell,
        &ctx,
        80,
        &mut crate::ui::cells::StreamCaches::default(),
    )
    .lines
}

#[test]
fn a_tool_cell_is_ascii_and_colourless() {
    glyphs::with_ascii(|| {
        let tool: crate::protocol::Tool = serde_json::from_value(json!({
            "toolCallId": "t3", "toolName": "bash", "status": "failed", "text": "exit 1",
            "display": { "title": "Bash", "summary": "cargo test", "outcome": { "text": "exit 1", "tone": "error" },
                "blocks": [{ "type": "output", "command": "cargo test", "exitCode": 1, "text": "error[E0425]" }] }
        }))
        .unwrap();
        let cell = Cell {
            id: CellId::Tool("t3".into()),
            key: Default::default(),
            rev: 1,
            toggled: false,
            body: crate::store::CellBody::Tool(Box::new(tool)),
        };
        let lines = lay(&cell);
        assert!(lines.iter().any(|line| text_of(line).contains("Bash")));
        assert_lines_plain("tool cell", &lines);
    });
}

#[test]
fn a_diff_cell_is_ascii_and_colourless() {
    glyphs::with_ascii(|| {
        let store = Store::new();
        let theme = plain_theme();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 1_700_000_000_000.0);
        let lines = crate::ui::cells::diff::render_diff(
            "-1 let value = old_name;\n+1 let value = new_name;\n 2 keep",
            Some("a.rs"),
            &ctx,
        );
        assert!(lines.len() >= 3);
        assert_lines_plain("diff cell", &lines);
    });
}

#[test]
fn a_markdown_table_is_ascii_and_colourless() {
    glyphs::with_ascii(|| {
        let store = Store::new();
        let theme = plain_theme();
        let ctx = Ctx::new(&store, &theme, Instant::now(), 1_700_000_000_000.0);
        let rendered = crate::ui::markdown::render(
            "| a | b |\n|---|---|\n| 1 | 2 |\n",
            &ctx,
            40,
            theme.style(crate::theme::Token::Text),
            0,
        );
        let rows: Vec<String> = rendered.lines.iter().map(text_of).collect();
        assert!(rows.iter().any(|row| row.contains('+')), "{rows:#?}");
        assert_lines_plain("markdown table", &rendered.lines);
    });
}

/// How a surface is drawn: its colours, and whether the glyph set is the ASCII one.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Look {
    Colour,
    NoColor,
    Ascii,
}

/// The surfaces the sweep opens: every overlay kind that needs no host data, and the host dialogs and panels, each
/// with plain ASCII text of its own (the TUI's own marks are what the sweep audits).
fn surface_actions(name: &str) -> Vec<Action> {
    let request = |request: serde_json::Value| {
        let line = json!({ "type": "ui.request", "request": request }).to_string();
        vec![Action::Host(decode_host_line(&line).unwrap())]
    };
    let kind = |kind: OverlayKind| vec![Action::Overlay(crate::store::OverlayAction::Open(kind))];
    match name {
        "approval" => request(json!({ "type": "extension_ui_request", "id": "u1", "method": "select",
            "title": "Allow bash?", "options": ["Allow once", "Deny"], "approval": true })),
        "ask" => request(json!({ "type": "extension_ui_request", "id": "a1", "method": "ask",
            "questions": [{ "id": "lang", "type": "choice", "question": "Which language?",
                "options": [{ "id": "rs", "label": "Rust", "description": "fast and safe" },
                    { "id": "ts", "label": "TypeScript", "recommended": true }] }] })),
        "trust" => request(json!({ "type": "extension_ui_request", "id": "t1", "method": "trust",
            "title": "Do you trust this folder?", "subject": "/work/app",
            "body": ["Octocode can read and change files here."], "detail": "Found here: AGENTS.md",
            "footnote": "Folders above this one cannot be trusted.",
            "rows": [{ "label": "Trust this folder", "note": "remember", "value": "trust" },
                { "label": "Do not trust", "note": "exit", "value": "refuse" }],
            "armDelayMs": 300 })),
        "confirm" => request(json!({ "type": "extension_ui_request", "id": "c1", "method": "confirm",
            "title": "Sure?", "message": "Stop 2 agents?" })),
        "input" => request(json!({ "type": "extension_ui_request", "id": "i1", "method": "input",
            "title": "Name" })),
        "panel" => vec![Action::Host(
            decode_host_line(
                &json!({ "type": "panel.open", "id": "p1", "title": "Gallery", "lines": ["one", "two"] })
                    .to_string(),
            )
            .unwrap(),
        )],
        "model" => kind(OverlayKind::ModelPicker),
        "thinking" => kind(OverlayKind::ThinkingPicker),
        "tree" => kind(OverlayKind::TreePicker),
        "fork" => kind(OverlayKind::ForkPicker),
        "settings" => kind(OverlayKind::SettingsPicker),
        "theme" => kind(OverlayKind::ThemePicker),
        "hotkeys" => kind(OverlayKind::Hotkeys),
        "queue" => kind(OverlayKind::QueueList),
        "commands" => kind(OverlayKind::Commands { query: None }),
        "links" => kind(OverlayKind::Links),
        "links empty" => kind(OverlayKind::Links),
        "tree empty" => kind(OverlayKind::TreePicker),
        "model miss" => kind(OverlayKind::ModelPicker),
        "session" | "session empty" => Vec::new(),
        "popup" => Vec::new(),
        "transcript search" => vec![Action::Transcript(
            crate::store::transcript::TranscriptAction::OpenSearch,
        )],
        "footer" => Vec::new(),
        "banner" => vec![Action::Host(
            decode_host_line(
                &json!({
                    "type": "host.meta", "protocol": 2, "version": "1.3.0", "cwd": "/work/app",
                    "sessionId": "s-ascii", "startup": { "reason": "resume", "hasMessages": false }
                })
                .to_string(),
            )
            .unwrap(),
        )],
        "footer flash" => vec![Action::Transcript(
            crate::store::transcript::TranscriptAction::Flash {
                text: "Copied".into(),
                ttl: std::time::Duration::from_secs(60),
            },
        )],
        other => panic!("no surface named {other}"),
    }
}

const SURFACES: [&str; 26] = [
    "banner",
    "approval",
    "ask",
    "trust",
    "confirm",
    "input",
    "panel",
    "model",
    "model miss",
    "thinking",
    "tree",
    "tree empty",
    "fork",
    "settings",
    "theme",
    "hotkeys",
    "queue",
    "commands",
    "links",
    "links empty",
    "session",
    "session empty",
    "popup",
    "transcript search",
    "footer",
    "footer flash",
];

fn ascii_session_info(path: &str, name: Option<&str>, first: &str) -> crate::protocol::SessionInfo {
    crate::protocol::SessionInfo {
        path: path.into(),
        id: path.trim_end_matches(".jsonl").into(),
        cwd: "/work/app".into(),
        name: name.map(str::to_string),
        name_source: None,
        parent_session_path: None,
        created: "2025-11-14T20:00:00.000Z".into(),
        modified: "2025-11-14T22:00:00.000Z".into(),
        message_count: 5,
        first_message: first.into(),
    }
}

fn draw_surface(name: &str, width: u16, look: Look) -> (Vec<String>, Buffer) {
    let mut store = if matches!(name, "links empty" | "banner") {
        Store::new()
    } else {
        demo_store()
    };
    store.app.cols = width;
    match name {
        "session" | "session empty" => {
            store.session.meta.session_file = Some("/s/current.jsonl".into());
            store
                .overlay
                .push_ui_request(crate::protocol::UiRequest::PickSession(
                    crate::protocol::PickSessionRequest {
                        id: "pick-ascii".into(),
                        initial_scope: "current".into(),
                        initial_query: None,
                        only_sessions: None,
                        actions: vec!["resume".into(), "rename".into(), "delete".into()],
                    },
                ));
            store.overlay.data.sessions = Some(if name == "session" {
                vec![
                    ascii_session_info("/s/current.jsonl", None, "fix the parser"),
                    ascii_session_info("/s/named.jsonl", Some("Audit work"), "check glyphs"),
                ]
            } else {
                Vec::new()
            });
            store.overlay.data.sessions_rev = 1;
        }
        "tree empty" => {
            store.overlay.data.tree = Some(crate::protocol::TreeData::default());
            store.overlay.data.tree_rev = 1;
        }
        "popup" => {
            store.session.files =
                std::sync::Arc::new(vec!["src/main.rs".into(), "src/lib.rs".into()]);
        }
        _ => {}
    }
    let actions = surface_actions(name);
    for action in actions {
        reduce(&mut store, action);
    }
    let mut harness = Harness::new(store, width, 30);
    if look == Look::NoColor {
        harness.theme = plain_theme();
    }
    harness.terminal = Terminal::new(TestBackend::new(width, 30)).unwrap();
    match name {
        "popup" => {
            harness.key(KeyCode::Char('@'));
        }
        "model miss" => {
            harness.draw();
            for _ in 0..3 {
                harness.key(KeyCode::Char('z'));
            }
        }
        "transcript search" => {
            harness.draw();
            for _ in 0..3 {
                harness.key(KeyCode::Char('z'));
            }
            harness.draw();
        }
        _ => {}
    }
    harness.draw();
    (
        frame_rows(&harness),
        harness.terminal.backend().buffer().clone(),
    )
}

#[test]
fn scrollbar_pill_is_ascii_under_ascii_locale() {
    glyphs::with_ascii(|| {
        let label = crate::ui::transcript::scroll::pill_label(12, 42, true, Some("End"));
        assert!(label.is_ascii(), "non-ASCII in scrollbar pill: {label:?}");
        assert!(label.contains(" | "), "missing ASCII sep in {label:?}");
        assert!(label.contains("12 rows below"), "{label:?}");
    });
}

/// Every surface at the audited widths in colour, under `NO_COLOR` and in an ASCII locale: it draws inside the
/// terminal, `NO_COLOR` paints no colour, and ASCII draws no non-ASCII character. The text is ASCII on both sides
/// (the demo session and the fixtures above), so a non-ASCII character is the TUI's own.
#[test]
fn every_surface_holds_at_every_audited_width_and_look() {
    let mut faults = Vec::new();
    for name in SURFACES {
        for width in [40u16, 80, 120] {
            for look in [Look::Colour, Look::NoColor, Look::Ascii] {
                let draw = || draw_surface(name, width, look);
                let (rows, buffer) = if look == Look::Ascii {
                    glyphs::with_ascii(draw)
                } else {
                    draw()
                };
                if rows.iter().all(|row| row.trim().is_empty()) {
                    faults.push(format!("{name} w={width} {look:?}: nothing drawn"));
                }
                if look == Look::Ascii {
                    for row in &rows {
                        if !row.is_ascii() {
                            faults.push(format!("{name} w={width}: non-ASCII in {row:?}"));
                        }
                    }
                }
                if look == Look::NoColor
                    && let Some(cell) = buffer
                        .content
                        .iter()
                        .find(|cell| cell.fg != Color::Reset || cell.bg != Color::Reset)
                {
                    faults.push(format!("{name} w={width}: colour {cell:?}"));
                }
            }
        }
    }
    assert!(faults.is_empty(), "{}", faults.join("\n"));
}
