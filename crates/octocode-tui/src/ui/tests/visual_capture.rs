//! Manual, deterministic captures from the production draw path, without a terminal or provider.

use super::*;
use ratatui::style::Modifier;
use std::path::Path;

#[test]
fn optional_chip_metadata_does_not_hide_the_permission_mode() {
    for width in [44, 60, 100, 180] {
        let mut harness = Harness::new(demo_store(), width, 32);
        harness.draw();
        let screen = harness.screen();
        let footer = screen.lines().rev().nth(1).unwrap();
        assert!(
            footer.contains("workspace"),
            "permission mode missing at {width}: {footer}"
        );
        assert!(
            !footer.contains("·  ·"),
            "empty footer segment at {width}: {footer}"
        );
    }
}

fn queued_session() -> Harness {
    let mut queued = demo_store();
    queued.status.queue_view = crate::store::queue::QueueView::of_texts(
        &["Check the resume path", "Keep the current draft"],
        &["Review the diff", "Run focused tests"],
    );
    Harness::new(queued, 90, 32)
}

#[test]
fn the_queue_list_replaces_its_preview_and_closing_restores_it() {
    let mut harness = queued_session();
    harness.apply(vec![Action::Overlay(crate::store::OverlayAction::Open(
        OverlayKind::QueueList,
    ))]);
    harness.draw();
    let screen = harness.screen();
    assert!(screen.contains("Queued messages"), "{screen}");
    assert_eq!(
        screen.matches("Check the resume path").count(),
        1,
        "{screen}"
    );
    harness.key(KeyCode::Esc);
    harness.draw();
    assert!(harness.screen().contains("4 queued"));
}

fn capture(root: &Path, name: &str, harness: &mut Harness) {
    harness.draw();
    let buffer = harness.terminal.backend().buffer();
    let cells: Vec<_> = (0..buffer.area.height)
        .flat_map(|y| {
            (0..buffer.area.width).map(move |x| {
                let cell = &buffer[(x, y)];
                json!({
                    "x": x, "y": y, "text": cell.symbol(),
                    "fg": format!("{:?}", cell.fg), "bg": format!("{:?}", cell.bg),
                    "bold": cell.modifier.contains(Modifier::BOLD),
                    "dim": cell.modifier.contains(Modifier::DIM),
                    "italic": cell.modifier.contains(Modifier::ITALIC),
                    "underline": cell.modifier.contains(Modifier::UNDERLINED),
                    "reverse": cell.modifier.contains(Modifier::REVERSED),
                })
            })
        })
        .collect();
    let data = json!({
        "name": name, "columns": buffer.area.width, "rows": buffer.area.height,
        "source": "Ratatui TestBackend; production renderer; scripted demo data",
        "cells": cells,
    });
    std::fs::write(
        root.join(format!("{name}.json")),
        serde_json::to_vec(&data).unwrap(),
    )
    .unwrap();
    std::fs::write(root.join(format!("{name}.txt")), harness.screen()).unwrap();
}

#[test]
#[ignore = "manual UI captures; set OCTOCODE_TUI_CAPTURE_DIR to an output directory"]
fn capture_terminal_visuals() {
    let directory = std::env::var_os("OCTOCODE_TUI_CAPTURE_DIR")
        .expect("OCTOCODE_TUI_CAPTURE_DIR is required for manual captures");
    let root = Path::new(&directory);
    std::fs::create_dir_all(root).unwrap();
    capture(
        root,
        "transcript-wide",
        &mut Harness::new(demo_store(), 100, 40),
    );
    capture(
        root,
        "transcript-narrow",
        &mut Harness::new(demo_store(), 44, 28),
    );

    let mut expanded = Harness::new(demo_store(), 100, 44);
    expanded.apply(vec![Action::Transcript(
        crate::store::transcript::TranscriptAction::ToggleExpandAll,
    )]);
    capture(root, "tools-expanded", &mut expanded);

    let request = include_str!("../../../fixtures/wire/ui-request.ndjson")
        .lines()
        .find(|line| line.contains("\"id\":\"u7\""))
        .expect("permission fixture exists");
    for (name, width, height) in [("permission-wide", 100, 32), ("permission-narrow", 44, 28)] {
        let mut harness = Harness::new(demo_store(), width, height);
        harness.apply(vec![Action::Host(decode_host_line(request).unwrap())]);
        capture(root, name, &mut harness);
    }

    let mut queue = queued_session();
    capture(root, "queue-preview", &mut queue);
    queue.apply(vec![Action::Overlay(crate::store::OverlayAction::Open(
        OverlayKind::QueueList,
    ))]);
    capture(root, "queue-list", &mut queue);
    queue.key(KeyCode::Enter);
    crate::store::status::on_invoke(
        &mut queue.store,
        crate::protocol::InvokeOp::HoldQueuedInput,
        &json!({"id": "q1", "mode": "steer", "text": "Check the resume path", "imageCount": 0}),
    );
    queue.apply(Vec::new());
    capture(root, "queue-edit", &mut queue);

    let mut picker = Harness::new(demo_store(), 100, 32);
    picker.apply(vec![Action::Overlay(crate::store::OverlayAction::Open(
        OverlayKind::ModelPicker,
    ))]);
    capture(root, "model-picker", &mut picker);
}
