//! Manual, deterministic captures from the production draw path (`.txt`, `.json`, and TrueColor `.svg`), without a
//! live terminal or provider, plus full-screen UX invariant tests.

#[path = "layout_property.rs"]
mod layout_property;
#[path = "snapshot_matrix.rs"]
mod snapshot_matrix;
#[path = "ux_states.rs"]
mod ux_states;
#[path = "visual_capture_svg.rs"]
mod visual_capture_svg;

use std::path::Path;
use std::time::{Duration, Instant};

use ratatui::style::Modifier;
use serde_json::{Value, json};

use super::*;
use crate::theme::ColorMode;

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

fn write_capture_files(root: &Path, name: &str, harness: &Harness) {
    let buffer = harness.terminal.backend().buffer();
    let cells: Vec<_> = (0..buffer.area.height)
        .flat_map(|y| {
            (0..buffer.area.width).map(move |x| {
                let cell = &buffer[(x, y)];
                let visible = visual_capture_svg::visible_symbol(cell.symbol());
                json!({
                    "x": x, "y": y, "text": visible,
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
        "name": name,
        "theme": harness.theme.name,
        "columns": buffer.area.width,
        "rows": buffer.area.height,
        "source": "Ratatui TestBackend; production renderer; scripted demo data",
        "cells": cells,
    });
    std::fs::write(
        root.join(format!("{name}.json")),
        serde_json::to_vec(&data).unwrap(),
    )
    .unwrap();
    let clean_screen: String = (0..buffer.area.height)
        .map(|y| {
            (0..buffer.area.width)
                .map(|x| visual_capture_svg::visible_symbol(buffer[(x, y)].symbol()))
                .collect::<String>()
        })
        .collect::<Vec<_>>()
        .join("\n")
        + "\n";
    std::fs::write(root.join(format!("{name}.txt")), clean_screen).unwrap();
    let svg = visual_capture_svg::buffer_to_svg(buffer, &harness.theme, name);
    std::fs::write(root.join(format!("{name}.svg")), svg).unwrap();
}

fn capture(root: &Path, name: &str, harness: &mut Harness) {
    harness.draw();
    write_capture_files(root, name, harness);
}

fn draw_at(harness: &mut Harness, now: Instant, wall_ms: f64) {
    let (store, theme, view) = (&harness.store, &harness.theme, &mut harness.view);
    harness
        .terminal
        .draw(|frame| {
            let _ = draw(frame, store, theme, view, now, wall_ms);
        })
        .unwrap();
}

fn capture_at(root: &Path, name: &str, harness: &mut Harness, now: Instant, wall_ms: f64) {
    draw_at(harness, now, wall_ms);
    write_capture_files(root, name, harness);
}

/// When [`parallel_work_harness`]'s running tools have run for two seconds.
const PARALLEL_WORK_NOW_MS: f64 = 1_700_000_052_000.0;

fn fresh_startup_store() -> Store {
    let mut store = Store::new();
    let meta = include_str!("../../../fixtures/wire/host.ndjson")
        .lines()
        .next()
        .expect("host.meta fixture");
    reduce(&mut store, Action::Host(decode_host_line(meta).unwrap()));
    for action in crate::app::demo::initial_actions()
        .into_iter()
        .skip(1)
        .take(2)
    {
        reduce(&mut store, action);
    }
    store
}

#[test]
#[ignore = "manual UI captures; set OCTOCODE_TUI_CAPTURE_DIR to an output directory"]
fn capture_terminal_visuals() {
    let directory = std::env::var_os("OCTOCODE_TUI_CAPTURE_DIR")
        .expect("OCTOCODE_TUI_CAPTURE_DIR is required for manual captures");
    let root = Path::new(&directory);
    std::fs::create_dir_all(root).unwrap();
    let t0 = Instant::now();

    // 1. Startup banner reveal frames (typing cursor -> cos^2 shimmer -> settled) + Light/Colorblind/ASCII.
    {
        let mut startup = Harness::new(fresh_startup_store(), 96, 18);
        startup.store.app.focused = true;
        capture_at(root, "startup-reveal-start", &mut startup, t0, 1_000.0);
        capture_at(
            root,
            "startup-reveal-typing",
            &mut startup,
            t0 + Duration::from_millis(240),
            1_240.0,
        );
        capture_at(
            root,
            "startup-reveal-shimmer",
            &mut startup,
            t0 + Duration::from_millis(500),
            1_500.0,
        );
        capture_at(
            root,
            "startup-settled-dark",
            &mut startup,
            t0 + Duration::from_millis(700),
            1_700.0,
        );
    }
    for (theme_id, slug) in [
        ("octocode-light", "startup-settled-light"),
        ("octocode-colorblind", "startup-settled-colorblind"),
    ] {
        let mut startup = Harness::new(fresh_startup_store(), 96, 18);
        startup.theme = Theme::builtin(theme_id, ColorMode::TrueColor).unwrap();
        let (s, th, v) = (&startup.store, &startup.theme, &mut startup.view);
        startup
            .terminal
            .draw(|f| {
                let _ = draw(f, s, th, v, t0, 1_000.0);
            })
            .unwrap();
        capture_at(
            root,
            slug,
            &mut startup,
            t0 + Duration::from_millis(700),
            1_700.0,
        );
    }
    crate::theme::glyphs::with_ascii(|| {
        let mut startup = Harness::new(fresh_startup_store(), 96, 18);
        let (s, th, v) = (&startup.store, &startup.theme, &mut startup.view);
        startup
            .terminal
            .draw(|f| {
                let _ = draw(f, s, th, v, t0, 1_000.0);
            })
            .unwrap();
        capture_at(
            root,
            "startup-ascii",
            &mut startup,
            t0 + Duration::from_millis(700),
            1_700.0,
        );
    });

    // 2. Transcript across Dark, Light, Colorblind, Narrow & Expanded Tools.
    capture(
        root,
        "transcript-wide",
        &mut Harness::new(demo_store(), 100, 40),
    );
    for (theme_id, slug) in [
        ("octocode-light", "transcript-light"),
        ("octocode-colorblind", "transcript-colorblind"),
    ] {
        let mut themed = Harness::new(demo_store(), 100, 40);
        themed.theme = Theme::builtin(theme_id, ColorMode::TrueColor).unwrap();
        capture(root, slug, &mut themed);
    }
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

    // 3. Stage-aware loader strip (`Braille`, `Orbit`, `Snake`, `Pulse`).
    let mut first_token_h = timeline_harness_phase(
        true,
        json!({ "phase": { "state": "working", "startedAt": 1_699_999_998_500.0 } }),
        json!([{ "id": "u1", "role": "user", "complete": true, "order": 0, "timestamp": 1.0,
            "text": "Explain how BrandRamp cosine easing avoids sawtooth corners.",
            "content": [{ "id": "c1", "type": "text", "text": "Explain how BrandRamp cosine easing avoids sawtooth corners." }] }]),
        json!([]),
        json!([]),
        92,
        14,
    );
    capture_at(
        root,
        "loader-first-token",
        &mut first_token_h,
        t0,
        1_700_000_000_000.0,
    );

    let mut streaming_h = timeline_harness(
        true,
        json!([{
            "id": "m-spk", "role": "assistant", "complete": false, "order": 1,
            "status": "streaming", "timestamp": 1_699_999_997_000.0, "text": "",
            "content": [{ "id": "tx-spk", "type": "text",
                "text": "Cosine easing `0.5 - 0.5 * cos(TAU * i / n)` ensures zero velocity at both endpoints…" }]
        }]),
        json!([]),
        json!([]),
        92,
        14,
    );
    capture_at(
        root,
        "loader-streaming",
        &mut streaming_h,
        t0,
        1_700_000_000_160.0,
    );

    let mut braille_h = timeline_harness(
        true,
        json!([]),
        json!([{
            "toolCallId": "t-br", "toolName": "bash", "order": 1, "status": "running",
            "startedAt": 1_699_999_996_800.0, "text": "cargo test -p octocode-tui",
            "display": {
                "title": "Bash", "summary": "cargo test -p octocode-tui", "kind": "execute",
                "reason": "Run full Ratatui visual verification suite", "blocks": []
            }
        }]),
        json!([]),
        92,
        15,
    );
    capture_at(
        root,
        "loader-tools-braille",
        &mut braille_h,
        t0,
        1_700_000_000_400.0,
    );

    let mut snake_h = timeline_harness_phase(
        false,
        json!({ "status": "compacting", "statusCompaction": { "reason": "threshold", "elapsedMs": 4000 } }),
        json!([]),
        json!([]),
        json!([]),
        92,
        14,
    );
    capture_at(
        root,
        "loader-compacting-snake",
        &mut snake_h,
        t0,
        1_700_000_000_240.0,
    );

    let mut retry_h = timeline_harness_phase(
        false,
        json!({
            "status": "retrying",
            "statusDetail": "HTTP 429 rate_limit_exceeded",
            "statusUntil": 1_700_000_004_000.0,
            "statusRetry": { "kind": "attempt", "attempt": 2, "max": 4, "label": "Retrying (2/4)" }
        }),
        json!([]),
        json!([]),
        json!([]),
        92,
        14,
    );
    capture_at(
        root,
        "loader-retrying-countdown",
        &mut retry_h,
        t0,
        1_700_000_000_000.0,
    );

    // 4. Modals, Overlays & Queue Flows.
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

    for (overlay, slug) in [
        (OverlayKind::ModelPicker, "model-picker"),
        (OverlayKind::ThemePicker, "theme-picker"),
        (OverlayKind::Commands { query: None }, "command-palette"),
        (OverlayKind::Hotkeys, "hotkeys-modal"),
    ] {
        let mut picker = Harness::new(demo_store(), 100, 32);
        picker.apply(vec![Action::Overlay(crate::store::OverlayAction::Open(
            overlay,
        ))]);
        capture(root, slug, &mut picker);
    }

    let mut loading_modal = Harness::new(Store::new(), 100, 24);
    loading_modal.apply(vec![Action::Overlay(crate::store::OverlayAction::Open(
        OverlayKind::TreePicker,
    ))]);
    capture_at(
        root,
        "modal-session-loading",
        &mut loading_modal,
        t0,
        1_700_000_000_200.0,
    );

    let mut loading_output = spilled_output_loading_harness();
    capture_at(
        root,
        "tool-loading-output",
        &mut loading_output,
        t0,
        1_700_000_000_160.0,
    );

    let mut bash_running = running_bash_harness();
    capture_at(
        root,
        "bash-running-loader",
        &mut bash_running,
        t0,
        1_700_000_012_400.0,
    );

    // 5. Smart Timeline Cards (ToolBatchGroup, Thinking, TurnEnd, ASCII Batch).
    let mut batch_running = running_batch_harness();
    capture(root, "batch-running", &mut batch_running);

    let mut batch_settled = settled_batch_harness();
    capture(root, "batch-settled-collapsed", &mut batch_settled);
    batch_settled.apply(vec![Action::Transcript(
        crate::store::transcript::TranscriptAction::ToggleExpandAll,
    )]);
    capture(root, "batch-settled-expanded", &mut batch_settled);

    crate::theme::glyphs::with_ascii(|| {
        let mut batch_ascii = settled_batch_harness();
        capture(root, "batch-settled-ascii", &mut batch_ascii);
    });

    let mut thinking_settled = settled_thinking_harness();
    capture(root, "thinking-settled", &mut thinking_settled);

    let mut thinking_streaming = streaming_thinking_harness();
    capture(root, "thinking-streaming", &mut thinking_streaming);

    let mut thinking_interrupted = interrupted_thinking_harness();
    capture(root, "thinking-interrupted", &mut thinking_interrupted);

    let mut turn_end = turn_end_open_harness();
    capture(root, "turn-end-open", &mut turn_end);
}

/// Three tools running in parallel under two finished ones, with a subagent and two jobs below the editor.
fn parallel_work_harness(width: u16, height: u16, plan: bool) -> Harness {
    let start = 1_700_000_000_000.0;
    let bash = |id: &str, order: u32, summary: &str, reason: &str| {
        json!({
            "toolCallId": id, "toolName": "bash", "order": order, "status": "running",
            "startedAt": start + 50_000.0, "text": "",
            "display": { "title": "Bash", "summary": summary, "reason": reason, "blocks": [] }
        })
    };
    let tools = json!([
        {
            "toolCallId": "e1", "toolName": "edit", "order": 1, "status": "completed",
            "startedAt": start, "durationMs": 180.0, "text": "",
            "display": {
                "title": "Edit", "summary": "crates/octocode-core-loop/src/cache_ledger.rs",
                "reason": "Add the failing test for a cancelled, unsent request.",
                "outcome": { "text": "+11", "tone": "success" },
                "blocks": [{ "type": "output", "text": "fn a_cancelled_request() {\n    body();\n}" }]
            }
        },
        {
            "toolCallId": "b1", "toolName": "bash", "order": 2, "status": "completed",
            "startedAt": start + 1_000.0, "durationMs": 13_000.0, "text": "",
            "display": {
                "title": "Bash",
                "summary": "cd packages/agent && npx vitest run test/abort-ends-turn.test.ts 2>&1 | rg 'Tests'",
                "reason": "Rerun only the failing files, away from the parallel compile, to separate load from real breaks.",
                "outcome": { "text": "exit 0 \u{b7} 13 lines", "tone": "success" },
                "blocks": [{ "type": "output", "text": "line 1\nline 2\nline 3\nline 4" }]
            }
        },
        bash(
            "b2", 3,
            "git diff HEAD --stat -- packages/coding-agent/src/core | tail -30; git diff HEAD -- packages/coding-agent",
            "Find what the failing sessions have in common and whether local changes cause it."
        ),
        {
            "toolCallId": "e2", "toolName": "edit", "order": 4, "status": "running",
            "startedAt": start + 50_000.0, "text": "",
            "display": {
                "title": "Edit", "summary": "crates/octocode-core-loop/src/cache_ledger.rs",
                "reason": "Ignore a request the provider never answered.", "blocks": []
            }
        },
        bash(
            "b3", 5,
            "rg -n -B4 'pub struct TokenUsage' crates/octocode-core-contracts/src/messages.rs",
            "Confirm both types can be compared."
        ),
    ]);
    let mut harness = timeline_harness(true, json!([]), tools, json!([]), width, height);
    let widgets = json!({ "agents": {
        "rows": [
            {
                "id": "a1", "name": "glossy-otter", "state": "running",
                "model": "anthropic/sonnet-5-5:med", "detail": "Audit TUI components, sticky layout, indicators",
                "tokens": 133_000, "cost": 0.61, "startedAt": start - 60_000.0
            },
            {
                "id": "j5", "name": "bash-5", "state": "running",
                "detail": "Run the agent suite \u{b7} npx vitest run", "startedAt": start - 209_000.0
            },
            {
                "id": "j7", "name": "bash-7", "state": "running",
                "detail": "cargo test --release -p octocode-tui --bin octocode-tui action_queue",
                "startedAt": start - 33_000.0
            }
        ]
    }});
    let store = &mut harness.store;
    store
        .status
        .apply_structured_widgets(serde_json::from_value(widgets).unwrap());
    let footer = &mut store.session.footer;
    footer.state.context =
        Some(serde_json::from_value(json!({ "percent": 65.0, "window": 271_000 })).unwrap());
    footer.state.context_alarm_at = Some(81.0);
    footer.state.usage = serde_json::from_value(
        json!({ "input": 16_600_000, "output": 20_000, "cacheRead": 16_102_000, "cacheWrite": 0 }),
    )
    .unwrap();
    if plan {
        footer.state.checklist = serde_json::from_value(json!([
            { "id": "1", "kind": "step", "label": "Reproduce the unsent request", "state": "done" },
            { "id": "2", "kind": "step", "label": "Fix the cache ledger", "state": "running" },
            { "id": "3", "kind": "step", "label": "Run the focused suites", "state": "pending" }
        ]))
        .unwrap();
    }
    harness
}

#[test]
#[ignore = "manual UI captures; set OCTOCODE_TUI_CAPTURE_DIR to an output directory"]
fn capture_parallel_work() {
    let directory = std::env::var_os("OCTOCODE_TUI_CAPTURE_DIR")
        .expect("OCTOCODE_TUI_CAPTURE_DIR is required for manual captures");
    let root = Path::new(&directory);
    std::fs::create_dir_all(root).unwrap();
    let scenes: [(&str, u16, bool); 3] = [
        ("three-tools", 40, false),
        ("plan", 40, true),
        ("short", 14, true),
    ];
    for (theme_id, slug) in [("octocode-dark", "dark"), ("octocode-light", "light")] {
        for width in [200u16, 120, 80, 40] {
            for (scene, height, plan) in scenes {
                let mut harness = parallel_work_harness(width, height, plan);
                harness.theme = Theme::builtin(theme_id, ColorMode::TrueColor).unwrap();
                let name = format!("{scene}-{width}-{slug}");
                capture_at(
                    root,
                    &name,
                    &mut harness,
                    Instant::now(),
                    PARALLEL_WORK_NOW_MS,
                );
            }
            let mut idle = Harness::new(demo_store(), width, 40);
            idle.theme = Theme::builtin(theme_id, ColorMode::TrueColor).unwrap();
            capture(root, &format!("finished-{width}-{slug}"), &mut idle);
        }
    }
}

fn timeline_harness(
    streaming: bool,
    messages: Value,
    tools: Value,
    activities: Value,
    width: u16,
    height: u16,
) -> Harness {
    timeline_harness_phase(
        streaming,
        json!({ "phase": { "state": if streaming { "working" } else { "idle" } } }),
        messages,
        tools,
        activities,
        width,
        height,
    )
}

/// `state`: the snapshot fields that say what the session does (`phase`, `status`, …).
fn timeline_harness_phase(
    streaming: bool,
    state: Value,
    messages: Value,
    tools: Value,
    activities: Value,
    width: u16,
    height: u16,
) -> Harness {
    let mut store = demo_store();
    let mut frame = json!({
        "type": "snapshot",
        "protocolVersion": 1,
        "cursor": { "sessionId": "demo-session", "epoch": "demo", "sequence": 1 },
        "at": 1_699_999_998_000.0,
        "snapshot": {
            "sessionId": "demo-session",
            "streaming": streaming,
            "steering": [],
            "followUp": [],
            "receipts": [],
            "capabilities": ["prompt", "steer", "followUp", "abort", "answer", "setModel", "setThinking"],
            "messages": messages,
            "tools": tools,
            "activities": activities,
            "model": {
                "provider": "demo", "id": "demo-model", "name": "Demo Model", "input": ["text"],
                "thinkingLevel": "medium", "thinkingLevels": ["off", "low", "medium", "high"]
            },
            "models": [],
            "usage": { "metered": 0.42, "planEstimate": 0.0, "unpriced": 0, "contextPercent": 12.0, "contextWindow": 200000 }
        }
    });
    if let (Some(snapshot), Value::Object(state)) = (frame["snapshot"].as_object_mut(), state) {
        snapshot.extend(state);
    }
    reduce(
        &mut store,
        Action::Host(decode_host_line(&frame.to_string()).unwrap()),
    );
    Harness::new(store, width, height)
}

fn running_batch_harness() -> Harness {
    let tools = json!([
        {
            "toolCallId": "tb1", "toolName": "read", "order": 1, "status": "completed",
            "startedAt": 1_700_000_000_000.0, "durationMs": 120.0, "text": "",
            "display": {
                "title": "Read", "summary": "src/main.rs", "kind": "read",
                "outcome": { "text": "42 lines", "tone": "success" }, "blocks": []
            }
        },
        {
            "toolCallId": "tb2", "toolName": "grep", "order": 2, "status": "running",
            "startedAt": 1_700_000_000_120.0, "text": "",
            "display": { "title": "Search", "summary": "ToolBatchGroup", "kind": "search", "blocks": [] }
        }
    ]);
    timeline_harness(true, json!([]), tools, json!([]), 100, 22)
}

fn settled_batch_harness() -> Harness {
    let tools = json!([
        {
            "toolCallId": "tb1", "toolName": "read", "order": 1, "status": "completed",
            "startedAt": 1_700_000_000_000.0, "durationMs": 120.0, "text": "",
            "display": {
                "title": "Read", "summary": "src/main.rs", "kind": "read",
                "outcome": { "text": "42 lines", "tone": "success" }, "blocks": []
            }
        },
        {
            "toolCallId": "tb2", "toolName": "grep", "order": 2, "status": "completed",
            "startedAt": 1_700_000_000_120.0, "durationMs": 200.0, "text": "",
            "display": {
                "title": "Search", "summary": "ToolBatchGroup", "kind": "search",
                "outcome": { "text": "3 hits", "tone": "success" }, "blocks": []
            }
        }
    ]);
    timeline_harness(false, json!([]), tools, json!([]), 100, 22)
}

fn settled_thinking_harness() -> Harness {
    let messages = json!([{
        "id": "m-settled", "role": "assistant", "complete": true, "order": 1,
        "status": "completed", "timestamp": 2.0, "text": "",
        "content": [
            { "id": "th-settled", "type": "thinking", "text": "Comparing batch repaint bounds with the scroll cache." },
            { "id": "tx-settled", "type": "text", "text": "The bounds match." }
        ]
    }]);
    let mut harness = timeline_harness(false, messages, json!([]), json!([]), 100, 22);
    harness.store.transcript.thinking_spans.clear();
    harness
        .store
        .transcript
        .thinking_spans
        .observe("th-settled", 10, false, 1_000.0, true);
    harness
        .store
        .transcript
        .thinking_spans
        .observe("th-settled", 52, true, 5_000.0, true);
    harness
}

fn streaming_thinking_harness() -> Harness {
    let messages = json!([{
        "id": "m-stream", "role": "assistant", "complete": false, "order": 1,
        "status": "streaming", "timestamp": 1_699_999_998_000.0, "text": "",
        "content": [
            {
                "id": "th-stream",
                "type": "thinking",
                "text": "First reasoning line about layout.\nSecond reasoning line about repaint.\nThird reasoning line about viewport."
            }
        ]
    }]);
    timeline_harness(true, messages, json!([]), json!([]), 100, 22)
}

fn interrupted_thinking_harness() -> Harness {
    let messages = json!([{
        "id": "m-stop", "role": "assistant", "complete": true, "order": 1,
        "status": "completed", "stopReason": "aborted", "timestamp": 2.0, "text": "",
        "content": [
            { "id": "th-stop", "type": "thinking", "text": "Half-finished reasoning before cancel." }
        ]
    }]);
    timeline_harness(false, messages, json!([]), json!([]), 100, 22)
}

fn turn_end_open_harness() -> Harness {
    let activities = json!([{
        "id": "turn-1",
        "kind": "custom",
        "at": 10.0,
        "source": "session",
        "text": "Done",
        "data": {
            "customType": "octocode-turn",
            "state": "done",
            "ms": 252_000,
            "waitedMs": 65_000,
            "tools": 23,
            "agents": 2,
            "costText": "$0.41",
            "cache": 61,
            "files": { "added": 1, "modified": 2, "deleted": 0, "plus": 88, "minus": 12 },
            "open": ["B1"]
        }
    }]);
    let messages = json!([{
        "id": "m1", "role": "assistant", "text": "Fixed the parser.", "complete": true, "order": 0, "timestamp": 5.0
    }]);
    timeline_harness(false, messages, json!([]), activities, 120, 20)
}

/// A compacted session: the host still lists the job lines and memory lines of the messages the summary replaced.
#[test]
fn a_compacted_session_opens_with_its_summary_and_no_stray_job_lines() {
    let job = |id: &str, at: f64| {
        json!({ "id": id, "kind": "custom", "at": at, "source": "session", "text": "Done", "data": {
            "customType": "octocode-turn", "state": "done", "ms": 103_000, "waitedMs": 67_000, "tools": 21,
            "costText": "≈$0.86", "cache": 97, "files": { "modified": 4, "plus": 50, "minus": 3 } } })
    };
    let mut activities: Vec<Value> = (0..9u8)
        .map(|n| job(&format!("old{n}"), 10.0 + f64::from(n)))
        .collect();
    activities.push(json!({ "id": "memory", "kind": "custom", "at": 1.0, "source": "session",
        "text": "Memory tidied: 3 changes to saved notes.", "data": { "customType": "octocode-memory-pass" } }));
    activities.push(job("own", 80.0));
    let messages = json!([
        { "id": "s", "role": "compactionSummary", "text": "## Goal\nFix the parser", "complete": true, "order": 0, "timestamp": 60.0 },
        { "id": "u", "role": "user", "text": "fix them then", "complete": true, "order": 1, "timestamp": 50.0 },
        { "id": "a", "role": "assistant", "text": "Both are fixed.", "complete": true, "order": 2, "timestamp": 70.0 }
    ]);
    let mut harness = timeline_harness(false, messages, json!([]), json!(activities), 120, 36);
    harness.draw();
    let screen = harness.screen();
    println!("{screen}");
    assert_eq!(screen.matches("Done 1m43s").count(), 1, "{screen}");
    assert!(!screen.contains("Memory tidied"), "{screen}");
    assert!(screen.contains("4 files (+50 −3)"), "{screen}");
    let at = |text: &str| {
        screen
            .find(text)
            .unwrap_or_else(|| panic!("{text}: {screen}"))
    };
    assert!(at("Both are fixed.") < at("Done 1m43s"), "{screen}");
}

fn spilled_output_loading_harness() -> Harness {
    let tools = json!([{
        "toolCallId": "t-spill",
        "toolName": "bash",
        "order": 1,
        "status": "completed",
        "startedAt": 1_699_999_990_000.0,
        "durationMs": 840.0,
        "text": "[Full tool data available]",
        "full": { "id": "tool:t-spill:full", "mimeType": "application/json", "size": 24576 },
        "display": {
            "title": "Bash",
            "summary": "cargo test --workspace",
            "kind": "execute",
            "reason": "Verify workspace tests before release",
            "outcome": { "text": "exit 0 · 24 KiB spilled", "tone": "success" },
            "blocks": []
        }
    }]);
    let mut h = timeline_harness(false, json!([]), tools, json!([]), 92, 14);
    h.apply(vec![Action::Transcript(
        crate::store::transcript::TranscriptAction::ToggleCell(crate::store::CellId::Tool(
            "t-spill".into(),
        )),
    )]);
    h
}

fn running_bash_harness() -> Harness {
    let messages = json!([{
        "id": "b-run",
        "role": "bashExecution",
        "complete": false,
        "order": 1,
        "status": "streaming",
        "timestamp": 1_700_000_000_000.0,
        "text": "$ cargo test -p octocode-tui",
        "content": [
            { "id": "bc0", "type": "text", "text": "$ cargo test -p octocode-tui" },
            { "id": "bc1", "type": "text", "text": "   Compiling octocode-tui v1.3.0\n    Running unittests src/main.rs" }
        ]
    }]);
    timeline_harness(false, messages, json!([]), json!([]), 92, 16)
}

#[test]
fn smart_timeline_states_render_expected_screen_text() {
    let mut running = running_batch_harness();
    running.draw();
    let running_screen = running.screen();
    assert!(running_screen.contains("Read & Search"), "{running_screen}");

    let mut loading_modal = Harness::new(Store::new(), 100, 24);
    loading_modal.apply(vec![Action::Overlay(crate::store::OverlayAction::Open(
        OverlayKind::TreePicker,
    ))]);
    let report = loading_modal.draw();
    assert!(
        report.next_frame_in.is_some(),
        "async loading picker modal must schedule BrandRamp spinner frames until data arrives"
    );
    assert!(loading_modal.screen().contains("Loading…"));

    let mut spill = spilled_output_loading_harness();
    let spill_report = spill.draw();
    assert!(
        spill_report.next_frame_in.is_some(),
        "spilled output loader must schedule Snake spinner frames"
    );
    assert!(spill.screen().contains("Loading full output…"));
    assert!(running_screen.contains(" · 1/2 calls"), "{running_screen}");
    assert!(running_screen.contains("├─"), "{running_screen}");
    assert!(running_screen.contains("└─"), "{running_screen}");
    assert!(running_screen.contains("src/main.rs"), "{running_screen}");
    assert!(
        running_screen.contains("ToolBatchGroup"),
        "{running_screen}"
    );

    let mut settled = settled_batch_harness();
    settled.draw();
    let collapsed_screen = settled.screen();
    assert!(
        collapsed_screen.contains("✓ Read & Search"),
        "{collapsed_screen}"
    );
    assert!(
        collapsed_screen.contains(" · 2 calls"),
        "{collapsed_screen}"
    );
    assert!(!collapsed_screen.contains("├─"), "{collapsed_screen}");
    assert!(!collapsed_screen.contains("└─"), "{collapsed_screen}");

    settled.apply(vec![Action::Transcript(
        crate::store::transcript::TranscriptAction::ToggleExpandAll,
    )]);
    settled.draw();
    let expanded_screen = settled.screen();
    assert!(
        expanded_screen.contains("✓ Read & Search"),
        "{expanded_screen}"
    );
    assert!(expanded_screen.contains("├─"), "{expanded_screen}");
    assert!(expanded_screen.contains("└─"), "{expanded_screen}");

    let mut thinking_settled = settled_thinking_harness();
    thinking_settled.draw();
    let settled_think_screen = thinking_settled.screen();
    assert!(
        settled_think_screen.contains("▸ ∴ Thought for 4s"),
        "{settled_think_screen}"
    );
    assert!(
        settled_think_screen.contains("The bounds match."),
        "{settled_think_screen}"
    );

    let mut thinking_streaming = streaming_thinking_harness();
    thinking_streaming.draw();
    let streaming_screen = thinking_streaming.screen();
    assert!(
        streaming_screen.contains("▾ ∴ Thinking…"),
        "{streaming_screen}"
    );
    // The summary is readable while live. The border keeps only the elapsed clock.
    assert!(
        streaming_screen.contains("Third reasoning line about viewport."),
        "{streaming_screen}"
    );
    assert!(
        streaming_screen.matches("Thinking").count() == 1 && streaming_screen.contains("(2s)"),
        "{streaming_screen}"
    );

    let mut thinking_interrupted = interrupted_thinking_harness();
    thinking_interrupted.draw();
    let interrupted_screen = thinking_interrupted.screen();
    assert!(
        interrupted_screen.contains("▸ ∴ Thinking stopped"),
        "{interrupted_screen}"
    );

    let mut turn_end = turn_end_open_harness();
    turn_end.draw();
    let turn_screen = turn_end.screen();
    assert!(turn_screen.contains("▲ Done 4m12s"), "{turn_screen}");
    assert!(turn_screen.contains("(+88 −12)"), "{turn_screen}");
    assert!(turn_screen.contains("/rewind"), "{turn_screen}");
    assert!(turn_screen.contains("1 open"), "{turn_screen}");
}
