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

/// Every overlay at the audited widths, in an ASCII locale under `NO_COLOR`: nothing non-ASCII that the TUI itself
/// draws, and no colour. Text the host or the demo session supplies keeps its own characters.
#[test]
fn every_overlay_is_ascii_and_colourless_at_every_audited_width() {
    let kinds = [
        OverlayKind::ModelPicker,
        OverlayKind::ThinkingPicker,
        OverlayKind::TreePicker,
        OverlayKind::ForkPicker,
        OverlayKind::SettingsPicker,
        OverlayKind::ThemePicker,
        OverlayKind::Hotkeys,
        OverlayKind::QueueList,
        OverlayKind::Commands { query: None },
        OverlayKind::Links,
    ];
    let mut faults = Vec::new();
    for kind in kinds {
        for width in [40u16, 80, 120] {
            glyphs::with_ascii(|| {
                let store = demo_store();
                let host = format!("{:?}", store.session);
                let mut harness = plain_harness(store);
                harness.store.app.cols = width;
                harness.terminal = Terminal::new(TestBackend::new(width, 30)).unwrap();
                harness.apply(vec![Action::Overlay(crate::store::OverlayAction::Open(
                    kind.clone(),
                ))]);
                harness.draw();
                for row in frame_rows(&harness) {
                    if row.chars().any(|ch| !ch.is_ascii() && !host.contains(ch)) {
                        faults.push(format!("{kind:?} w={width}: non-ASCII in {row:?}"));
                    }
                }
                for cell in &harness.terminal.backend().buffer().content {
                    if cell.fg != Color::Reset || cell.bg != Color::Reset {
                        faults.push(format!("{kind:?} w={width}: colour {cell:?}"));
                        break;
                    }
                }
            });
        }
    }
    assert!(faults.is_empty(), "{}", faults.join("\n"));
}
