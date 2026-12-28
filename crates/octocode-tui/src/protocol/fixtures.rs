//! The wire fixtures (`crates/octocode-tui/WIRE.md` 6). `packages/coding-agent/test/rust-tui-wire-fixtures.test.ts` writes
//! `fixtures/wire/` from the TypeScript schemas and the real host code: host frames at the top level, client frames
//! under `client/`, sanitizer pairs under `sanitize/`, activity rows under `activity/`. Every host line must decode to a
//! known frame, every client line must round-trip unchanged through the Rust types, and the Rust mirrors of the
//! sanitizer and of `isTerminalActivityRow` must agree. The other way,
//! `client/rust.ndjson` holds the frames these types serialize; the TypeScript test checks each against the schema.
//! Set `OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1` to rewrite it after changing a client type.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::*;

fn wire_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/wire")
}

/// The non-blank lines of every `.ndjson` file directly in `dir`, with their file and line number.
fn lines_in(dir: &Path) -> Vec<(String, String)> {
    let entries = std::fs::read_dir(dir).unwrap_or_else(|error| {
        panic!(
            "{}: {error}; generate it with OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 yarn vitest run \
             test/rust-tui-wire-fixtures.test.ts (in packages/coding-agent)",
            dir.display()
        )
    });
    let mut files: Vec<PathBuf> = entries
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().and_then(|extension| extension.to_str()) == Some("ndjson"))
        .collect();
    files.sort();
    let mut lines = Vec::new();
    for path in files {
        let text = std::fs::read_to_string(&path).unwrap();
        for (number, line) in text.lines().enumerate() {
            if !line.trim().is_empty() {
                lines.push((
                    format!("{}:{}", path.display(), number + 1),
                    line.to_string(),
                ));
            }
        }
    }
    lines
}

/// Decodes a response's `data` as the type its request expects when the fixture's id names the request
/// (`submit#3`); a response whose id has no `#` (a recorded bridge session) is checked as a frame only.
fn decode_response_data(at: &str, response: &ResponseFrame) {
    let (Some(data), Some((request, _))) = (response.data.clone(), response.id.split_once('#'))
    else {
        return;
    };
    let decoded: Result<(), serde_json::Error> = match request {
        "submit" => serde_json::from_value::<SubmitOutcome>(data).map(|outcome| {
            assert!(
                !matches!(outcome, SubmitOutcome::Unknown { .. }),
                "{at}: unknown submit outcome"
            );
        }),
        "app" => serde_json::from_value::<Receipt>(data).map(drop),
        "history" => serde_json::from_value::<History>(data).map(drop),
        "asset.read" => serde_json::from_value::<AssetPayload>(data).map(drop),
        "sessions.list" => serde_json::from_value::<SessionList>(data).map(drop),
        "sessions.remove" => serde_json::from_value::<SessionRemoval>(data).map(drop),
        "sessions.rename" => serde_json::from_value::<SessionInfo>(data).map(drop),
        "settings.list" => serde_json::from_value::<SettingsList>(data).map(drop),
        "themes.list" => serde_json::from_value::<ThemeList>(data).map(drop),
        "open" => serde_json::from_value::<OpenResult>(data).map(drop),
        // `rpc` and `invoke` carry what the host returned; `settings.set` and `theme.set` answer `{}`.
        "rpc" | "invoke" | "settings.set" | "theme.set" | "permission.cycle" => Ok(()),
        other => panic!(
            "{at}: response id `{}` names no request type ({other})",
            response.id
        ),
    };
    if let Err(error) = decoded {
        panic!("{at}: `{request}` response data: {error}");
    }
}

#[test]
fn every_host_fixture_line_decodes_to_a_known_frame() {
    let dir = wire_dir();
    for required in ["application.ndjson", "ui-request.ndjson", "host.ndjson"] {
        assert!(
            dir.join(required).is_file(),
            "{required} is missing from {}",
            dir.display()
        );
    }
    let mut frames = BTreeSet::new();
    let mut events = BTreeSet::new();
    let mut methods = BTreeSet::new();
    let mut phases = BTreeSet::new();
    let lines = lines_in(&dir);
    for (at, line) in &lines {
        let frame = decode_host_line(line).unwrap_or_else(|error| panic!("{at}: {error}"));
        frames.insert(frame.tag().to_string());
        match &frame {
            // The extension frames (WIRE.md 4.11) arrive as `Unknown` and decode on their own.
            HostFrame::Unknown { type_name, raw } => {
                let decoded = extension::ExtensionFrame::decode(type_name, raw)
                    .unwrap_or_else(|error| panic!("{at}: {error}"));
                assert!(decoded.is_some(), "{at}: unknown frame `{type_name}`");
            }
            HostFrame::Event(event) => {
                assert!(
                    !matches!(event.event, ApplicationEvent::Unknown { .. }),
                    "{at}: unknown event `{}`",
                    event.event.tag()
                );
                if let ApplicationEvent::SessionPhase(phase) = &event.event {
                    assert!(
                        !matches!(phase.phase, Phase::Unknown { .. }),
                        "{at}: unknown phase"
                    );
                    phases.insert(phase.phase.tag().to_string());
                }
                events.insert(event.event.tag().to_string());
            }
            HostFrame::UiRequest(request) => {
                assert!(
                    !matches!(request.request, UiRequest::Unknown { .. }),
                    "{at}: unknown ui.request method `{}`",
                    request.request.tag()
                );
                methods.insert(request.request.tag().to_string());
            }
            HostFrame::Response(response) => decode_response_data(at, response),
            _ => {}
        }
    }
    let set = |names: &[&str]| {
        names
            .iter()
            .map(ToString::to_string)
            .collect::<BTreeSet<_>>()
    };
    // Every frame the new host sends appears at least once (the legacy `receipt` is never sent).
    assert_eq!(
        frames,
        set(&[
            "event",
            "host.commands",
            "host.footer",
            "host.meta",
            "host.nextSteps",
            "host.queue",
            "host.tick",
            "host.widgets",
            "editor.completions",
            "editor.suggestion",
            "editor.watch",
            "input.watch",
            "notify",
            "panel.close",
            "panel.lines",
            "panel.open",
            "report",
            "response",
            "resumed",
            "resync",
            "snapshot",
            "ui.dismiss",
            "ui.request",
        ])
    );
    assert_eq!(
        events,
        set(&[
            "application.error",
            "command.receipt",
            "message.completed",
            "message.delta",
            "message.started",
            "queue.changed",
            "run.settled",
            "run.started",
            "session.activity",
            "session.awaiting",
            "session.model",
            "session.models",
            "session.phase",
            "session.quota",
            "session.reset",
            "session.status",
            "session.usage",
            "tool.completed",
            "tool.progress",
            "tool.started",
        ])
    );
    assert_eq!(
        methods,
        set(&[
            "ask",
            "confirm",
            "editor",
            "input",
            "notify",
            "open_view",
            "page",
            "pickSession",
            "run_foreground",
            "select",
            "setTitle",
            "setWidget",
            "setWorkingIndicator",
            "setWorkingMessage",
            "set_editor_text",
            "terminal_diagnostics",
            "themeSelect",
            "trust",
        ])
    );
    assert_eq!(phases.len(), 9, "every phase state: {phases:?}");
}

#[test]
fn the_new_frames_decode_with_their_fields() {
    let lines = lines_in(&wire_dir());
    let decoded: Vec<HostFrame> = lines
        .iter()
        .filter_map(|(_, line)| decode_host_line(line).ok())
        .collect();
    let meta = decoded.iter().find_map(|frame| match frame {
        HostFrame::HostMeta(meta) if meta.startup.is_some() => Some(meta),
        _ => None,
    });
    let Some(meta) = meta else {
        panic!("no host.meta with startup in the fixtures");
    };
    assert_eq!(meta.protocol, BRIDGE_PROTOCOL_VERSION);
    let strip = &meta.startup.as_ref().expect("startup").strip;
    assert_eq!(strip.len(), 2);
    assert_eq!(strip[0].label, "Skills");
    assert_eq!(strip[0].count.as_deref(), Some("17"));
    assert_eq!(strip[1].state, "attention");
    assert_eq!(meta.warnings.len(), 1);
    assert_eq!(meta.warnings[0].severity, "error");
    assert_eq!(
        meta.warnings[0]
            .fix
            .as_ref()
            .and_then(|fix| fix.command.as_deref()),
        Some("/mcp")
    );
    assert!(
        meta.theme
            .as_ref()
            .is_some_and(|theme| theme.colors.values().all(|color| color.len() == 7))
    );
    assert_eq!(meta.terminal.color_mode.as_deref(), Some("truecolor"));
    assert!(meta.terminal.kitty_placeholders);
    assert_eq!(meta.settings.interaction.wheel_model, "per-notch");
    assert_eq!(meta.settings.frame_queue_limit_bytes, Some(524_288));
    // `null` is meaningful: no limit.
    assert!(decoded.iter().any(|frame| matches!(frame,
        HostFrame::HostMeta(meta) if meta.settings.frame_queue_limit_bytes.is_none())));
    assert!(decoded.iter().any(|frame| matches!(frame,
        HostFrame::HostMeta(meta) if meta.settings.screen_reader && meta.settings.extras)));
    assert!(decoded.iter().any(|frame| matches!(frame,
        HostFrame::HostQueue(queue) if queue.compacting && queue.items.iter().any(|item| item.carried))));
    assert!(decoded.iter().any(|frame| matches!(frame,
        HostFrame::Notify(notify) if notify.sequence.starts_with("\u{1b}]9;"))));
    assert!(decoded.iter().any(|frame| matches!(frame,
        HostFrame::UiRequest(request) if matches!(&request.request,
            UiRequest::Page(page) if page.hints.as_ref().is_some_and(|hints| hints.len() == 2 && hints[0].2 == Some(0.0) && hints[1].2.is_none())))));
    assert!(decoded.iter().any(|frame| matches!(frame,
        HostFrame::UiRequest(request) if matches!(&request.request,
            UiRequest::Trust(trust) if trust.rows[0].value == "not-now"))));
}

/// The theme's faint and terminal-default tokens, hover, sixel, the editor's timeout and a trust row without a note.
#[test]
fn the_t15b_fields_decode() {
    let lines = lines_in(&wire_dir());
    let decoded: Vec<HostFrame> = lines
        .iter()
        .filter_map(|(_, line)| decode_host_line(line).ok())
        .collect();
    let theme = decoded.iter().find_map(|frame| match frame {
        HostFrame::HostMeta(meta) => meta.theme.as_ref().filter(|theme| !theme.dim.is_empty()),
        _ => None,
    });
    let Some(theme) = theme else {
        panic!("no host.meta theme with dim tokens in the fixtures");
    };
    assert!(!theme.defaults.is_empty());
    assert!(
        theme
            .terminal
            .as_ref()
            .is_some_and(|terminal| terminal.appearance.is_some())
    );
    // The JSON the theme loads from: a terminal-default token is `""`, the dim list and the report ride along.
    let json = theme.theme_json();
    for token in &theme.defaults {
        assert_eq!(json["colors"][token.as_str()], json!(""), "{token}");
    }
    assert_eq!(json["dim"].as_array().map(Vec::len), Some(theme.dim.len()));
    assert!(json["terminal"]["appearance"].is_string());
    assert!(decoded.iter().any(|frame| matches!(frame,
        HostFrame::HostMeta(meta) if meta.terminal.image_protocol.as_deref() == Some("sixel"))));
    assert!(
        decoded.iter().any(|frame| matches!(frame,
        HostFrame::HostMeta(meta) if meta.settings.hover && meta.settings.image_width_cells == 72))
    );
    let themes = decoded.iter().find_map(|frame| match frame {
        HostFrame::Response(response) if response.id.starts_with("themes.list#") => response
            .data
            .clone()
            .and_then(|data| serde_json::from_value::<ThemeList>(data).ok()),
        _ => None,
    });
    assert_eq!(
        themes.and_then(|list| list.auto),
        Some(ThemePair {
            light_theme: "light".to_string(),
            dark_theme: "dark".to_string()
        })
    );
    assert!(decoded.iter().any(|frame| matches!(frame,
        HostFrame::HostMeta(meta) if !meta.settings.hover)));
    assert!(decoded.iter().any(|frame| matches!(frame,
        HostFrame::UiRequest(request) if matches!(&request.request,
            UiRequest::Editor(editor) if editor.timeout == Some(20_000)))));
    assert!(decoded.iter().any(|frame| matches!(frame,
        HostFrame::UiRequest(request) if matches!(&request.request,
            UiRequest::Trust(trust) if trust.rows.iter().any(|row| row.note.is_empty())))));
}

/// The contract slice, as the TypeScript host writes it: how a run ended, a compaction's progress, the
/// startup default, the multiplexer facts, the light's change time, skill words, a notice's owner and link, and the
/// report block that grows in place.
#[test]
fn the_contract_slice_fields_decode() {
    let lines = lines_in(&wire_dir());
    let decoded: Vec<HostFrame> = lines
        .iter()
        .filter_map(|(_, line)| decode_host_line(line).ok())
        .collect();
    let events: Vec<&ApplicationEvent> = decoded
        .iter()
        .filter_map(|frame| match frame {
            HostFrame::Event(event) => Some(&event.event),
            _ => None,
        })
        .collect();

    let outcomes: Vec<&RunOutcome> = events
        .iter()
        .filter_map(|event| match event {
            ApplicationEvent::RunSettled(settled) => settled.outcome.as_ref(),
            _ => None,
        })
        .collect();
    assert!(outcomes.iter().any(|outcome| {
        outcome.status == RunOutcomeStatus::Truncated
            && outcome
                .error_message
                .as_deref()
                .is_some_and(|text| !text.is_empty())
    }));
    assert!(outcomes.iter().any(|outcome| outcome.warning.is_some()));
    // An older host's settled run carries no outcome.
    assert!(events.iter().any(|event| matches!(event,
        ApplicationEvent::RunSettled(settled) if settled.outcome.is_none())));

    let progress = events.iter().find_map(|event| match event {
        ApplicationEvent::SessionStatus(status) => status
            .compaction
            .as_ref()
            .filter(|compaction| compaction.received_chars.is_some()),
        _ => None,
    });
    assert_eq!(
        progress,
        Some(&SessionCompaction {
            reason: CompactionReasonWire::Manual,
            elapsed_ms: Some(65_000.0),
            received_chars: Some(8000),
        })
    );
    // A view that attaches mid-compaction reads it from the snapshot.
    assert!(
        decoded.iter().any(|frame| matches!(frame,
        HostFrame::Snapshot(snapshot) if snapshot.snapshot.status_compaction.as_ref() == progress))
    );
    assert!(events.iter().any(|event| matches!(event,
    ApplicationEvent::SessionModels(models) if models.startup_model == Some(StartupModel {
        source: StartupModelSource::Project,
        provider: Some("openai".to_string()),
        id: Some("gpt-x".to_string()),
        thinking_level: None,
    }))));

    let terminals: Vec<&HostTerminal> = decoded
        .iter()
        .filter_map(|frame| match frame {
            HostFrame::HostMeta(meta) => Some(&meta.terminal),
            _ => None,
        })
        .collect();
    assert!(terminals.iter().any(|terminal| terminal.multiplexer
        && terminal.multiplexer_facts
            == Some(MultiplexerFacts {
                kind: MultiplexerKind::Tmux,
                passthrough: true,
                client_term: Some("ghostty".to_string()),
            })));
    assert!(
        terminals
            .iter()
            .any(|terminal| !terminal.multiplexer && terminal.multiplexer_facts.is_none())
    );

    assert!(decoded.iter().any(|frame| matches!(frame,
        HostFrame::HostFooter(footer) if footer.state.quota.is_some() && footer.state.chip.is_some())));
    // The session's work crosses the wire as counts (`TerminalFooterState` `outputs`, `sources`, `agents`, `changes`, `checklist`).
    assert!(decoded.iter().any(|frame| matches!(frame,
        HostFrame::HostFooter(footer) if footer.state.agents == Some(FooterAgents { live: 1, done: 3, failed: 1, stopped: 1, merge_ready: 1 })
            && footer.state.checklist.len() == 5
            && footer.state.changes.as_ref().is_some_and(|changes| changes.plus == 88 && changes.modified == 2)
            && footer.state.outputs.as_ref().and_then(|outputs| outputs.last.as_deref()) == Some("report.md")
            && footer.state.sources == Some(FooterSources { web: 12, files: 31, mcp: 4 }))));
    assert!(decoded.iter().any(|frame| matches!(frame,
        HostFrame::HostCommands(commands) if commands.commands.iter().any(|command|
            command.source == CommandSource::Skill && command.triggers.iter().any(|word| word == "research")))));
    assert!(decoded.iter().any(|frame| matches!(frame,
        HostFrame::UiRequest(request) if matches!(&request.request,
            UiRequest::Notify(notify) if notify.owner.as_deref() == Some("model")
                && notify.link.as_ref().is_some_and(|link| link.url.starts_with("https://") && link.label.is_some())))));

    let reports: Vec<&ReportFrame> = decoded
        .iter()
        .filter_map(|frame| match frame {
            HostFrame::Report(report) => Some(report),
            _ => None,
        })
        .collect();
    assert!(reports.len() >= 2 && reports.iter().all(|report| report.id == reports[0].id));
    assert!(
        reports
            .last()
            .is_some_and(|report| report.markdown != reports[0].markdown)
    );

    let outcomes: Vec<SubmitOutcome> = decoded
        .iter()
        .filter_map(|frame| match frame {
            HostFrame::Response(response) if response.id.starts_with("submit#") => response
                .data
                .clone()
                .and_then(|data| serde_json::from_value(data).ok()),
            _ => None,
        })
        .collect();
    assert!(outcomes.iter().any(|outcome| matches!(outcome,
        SubmitOutcome::Ran(ran) if ran.owner.as_deref() == Some("model") && ran.link.is_some())));
    assert!(outcomes.iter().any(|outcome| matches!(outcome,
        SubmitOutcome::Report(report) if report.id.as_deref() == Some(reports[0].id.as_str()))));

    // The model picker's badges, and the bounds a settings input checks.
    let badges: Vec<&Vec<ModelBadge>> = decoded
        .iter()
        .filter_map(|frame| match frame {
            HostFrame::Snapshot(snapshot) => Some(&snapshot.snapshot.models),
            HostFrame::Event(event) => match &event.event {
                ApplicationEvent::SessionModels(models) => Some(&models.models),
                _ => None,
            },
            _ => None,
        })
        .flatten()
        .map(|model| &model.badges)
        .filter(|badges| !badges.is_empty())
        .collect();
    assert!(badges.contains(&&vec![ModelBadge::StartupDefault, ModelBadge::New]));
    assert!(badges.contains(&&vec![ModelBadge::Deprecated]));
    let rows: Vec<SettingItem> = decoded
        .iter()
        .filter_map(|frame| match frame {
            HostFrame::Response(response) if response.id.starts_with("settings.list#") => response
                .data
                .clone()
                .and_then(|data| serde_json::from_value::<SettingsList>(data).ok()),
            _ => None,
        })
        .flat_map(|list| list.settings)
        .collect();
    assert!(
        rows.iter()
            .any(|row| row.kind == "number" && row.minimum.is_some() && row.integer)
    );
    assert!(
        rows.iter()
            .any(|row| row.kind == "string" && row.max_length.is_some())
    );
    assert!(
        rows.iter()
            .any(|row| row.kind == "json" && row.value.is_string())
    );

    // The session picker's search hits and folder labels.
    let extras: Vec<SessionExtras> = decoded
        .iter()
        .filter_map(|frame| match frame {
            HostFrame::Response(response) if response.id.starts_with("sessions.list#") => response
                .data
                .clone()
                .and_then(|data| serde_json::from_value::<SessionList>(data).ok()),
            _ => None,
        })
        .flat_map(|list| list.extras.into_values())
        .collect();
    assert!(
        extras
            .iter()
            .any(|extras| extras.matched_transcript == Some(true)
                && extras.worktree.as_deref() == Some("worktree login"))
    );
}

/// The multiplexer is its facts object; a flag or an object without its kind fails loudly.
#[test]
fn the_multiplexer_field_decodes_its_facts_and_refuses_anything_else() {
    let meta = |terminal: Value| {
        decode_host_line(
            &json!({ "type": "host.meta", "version": "1", "cwd": "/w", "terminal": terminal })
                .to_string(),
        )
    };
    assert!(meta(json!({ "multiplexer": true })).is_err());
    let Ok(HostFrame::HostMeta(screen)) =
        meta(json!({ "multiplexer": { "kind": "screen", "passthrough": true } }))
    else {
        panic!("screen facts decode");
    };
    assert!(
        screen
            .terminal
            .multiplexer_facts
            .is_some_and(|facts| facts.kind == MultiplexerKind::Screen
                && facts.passthrough
                && facts.client_term.is_none())
    );
    assert!(meta(json!({ "multiplexer": { "kind": "tmux" } })).is_err());
}

#[test]
fn every_client_fixture_line_round_trips_unchanged() {
    let lines = lines_in(&wire_dir().join("client"));
    let mut types = BTreeSet::new();
    for (at, line) in &lines {
        let original: Value =
            serde_json::from_str(line).unwrap_or_else(|error| panic!("{at}: {error}"));
        let frame: ClientFrame = serde_json::from_value(original.clone())
            .unwrap_or_else(|error| panic!("{at}: {error}"));
        let again = serde_json::to_value(&frame).unwrap();
        assert_eq!(
            again, original,
            "{at}: changed on the way through the Rust types"
        );
        if let Some(kind) = original.get("type").and_then(Value::as_str) {
            types.insert(kind.to_string());
        }
    }
    for kind in [
        "hello",
        "submit",
        "app",
        "rpc",
        "invoke",
        "ui.response",
        "ui.hold",
        "history",
        "asset.read",
        "sessions.list",
        "sessions.remove",
        "settings.list",
        "settings.set",
        "themes.list",
        "theme.set",
        "open",
        "permission.cycle",
        "focus",
        "keypress-activity",
        "terminal.appearance",
        "resync",
        "panel.key",
        "panel.size",
        "terminal.size",
        "widget.click",
        "input.key",
        "editor.change",
        "editor.complete",
    ] {
        assert!(types.contains(kind), "no `{kind}` line under client/");
    }
}

/// Every client frame of the bridge protocol, as these types build it: what the TypeScript test checks against the
/// schema.
fn rust_client_frames() -> Vec<ClientFrame> {
    let id = |n: u32| format!("tui-{n}");
    let mut frames = vec![
        ClientFrame::Hello {
            protocol: BRIDGE_PROTOCOL_VERSION,
            client: "octocode-tui".to_string(),
            terminal: None,
        },
        ClientFrame::Hello {
            protocol: BRIDGE_PROTOCOL_VERSION,
            client: "octocode-tui".to_string(),
            terminal: Some(HelloTerminal {
                appearance: ProbedAppearance::Unknown,
                colors: None,
            }),
        },
        ClientFrame::Hello {
            protocol: BRIDGE_PROTOCOL_VERSION,
            client: "octocode-tui".to_string(),
            terminal: Some(HelloTerminal {
                appearance: ProbedAppearance::Dark,
                colors: Some(TerminalColorsWire {
                    foreground: Some("#d0d0d0".to_string()),
                    background: Some("#1c1c1c".to_string()),
                    palette: Some((0..16).map(|n| format!("#{n:02x}{n:02x}{n:02x}")).collect()),
                }),
            }),
        },
        ClientFrame::Submit {
            id: id(1),
            text: "fix the login page".to_string(),
            intent: SubmitIntent::Send,
            next_steps: true,
        },
        ClientFrame::Submit {
            id: id(2),
            text: String::new(),
            intent: SubmitIntent::FollowUp,
            next_steps: false,
        },
    ];
    let command = |n: u32, body: CommandBody| ApplicationCommand {
        id: id(n),
        session_id: "session-1".to_string(),
        body,
    };
    for (n, body) in [
        (
            3,
            CommandBody::Abort {
                run_id: "run-1".to_string(),
            },
        ),
        (
            4,
            CommandBody::SetModel {
                provider: "openai".to_string(),
                model_id: "gpt-x".to_string(),
                persist: false,
                scope: None,
            },
        ),
        (
            5,
            CommandBody::SetThinking {
                level: ThinkingLevel::parse("high"),
                persist: false,
                scope: None,
            },
        ),
    ] {
        frames.push(ClientFrame::App {
            id: id(n),
            command: command(n, body),
        });
    }
    let queue_id = || "q1".to_string();
    let rpc = [
        RpcCommand::RemoveQueued {
            queue_id: queue_id(),
        },
        RpcCommand::MoveQueued {
            queue_id: queue_id(),
            direction: QueueDirection::Up,
        },
        RpcCommand::ClearQueue,
        RpcCommand::GetTree,
        RpcCommand::GetForkMessages,
        RpcCommand::Fork {
            entry_id: "e12".to_string(),
        },
        RpcCommand::SetThinkingLevel {
            level: ThinkingLevel::parse("low"),
        },
        RpcCommand::CycleThinkingLevel,
        RpcCommand::GetAvailableThinkingLevels,
        RpcCommand::AbortRetry,
        RpcCommand::AbortBash,
    ];
    frames.extend(
        rpc.into_iter()
            .enumerate()
            .map(|(n, command)| ClientFrame::Rpc {
                id: format!("tui-rpc-{n}"),
                command,
            }),
    );
    let ops = [
        (
            InvokeOp::NavigateTree,
            vec![json!("e12"), json!({ "summarize": false })],
        ),
        (InvokeOp::AbortCompaction, Vec::new()),
        (InvokeOp::StopActiveWork, Vec::new()),
        (InvokeOp::HoldQueuedInput, vec![json!("q1")]),
        (InvokeOp::ReleaseQueuedInput, vec![json!("q1")]),
        (
            InvokeOp::SetQueuedInputMode,
            vec![json!("q1"), json!("steer")],
        ),
        (InvokeOp::CycleModel, vec![json!("backward")]),
        (
            InvokeOp::SetEntryLabel,
            vec![json!("e12"), json!("before refactor")],
        ),
        (InvokeOp::SetEntryLabel, vec![json!("e12"), Value::Null]),
    ];
    frames.extend(
        ops.into_iter()
            .enumerate()
            .map(|(n, (op, args))| ClientFrame::Invoke {
                id: format!("tui-invoke-{n}"),
                op,
                args,
            }),
    );
    let answers = [
        UiResponse::new("u1", UiAnswer::Value("gpt-x".to_string())),
        UiResponse::new("u2", UiAnswer::Confirmed(true)),
        UiResponse::new(
            "u3",
            UiAnswer::Replies(vec![
                Reply::Answer {
                    id: "q1".to_string(),
                    picks: vec!["allow".to_string()],
                    text: None,
                    auto: None,
                },
                Reply::Cancelled {
                    id: "q2".to_string(),
                    cancelled: CancelReason::parse("declined"),
                },
            ]),
        ),
        UiResponse::new("u4", UiAnswer::Cancelled(true)),
        UiResponse {
            key: Some("d".to_string()),
            ..UiResponse::new("g1", UiAnswer::Value("r1".to_string()))
        },
        UiResponse {
            action: Some("Open in a new window".to_string()),
            ..UiResponse::new("p1", UiAnswer::Value("/s/session-0.jsonl".to_string()))
        },
    ];
    frames.extend(
        answers
            .into_iter()
            .map(|response| ClientFrame::UiResponse { response }),
    );
    frames.extend([
        ClientFrame::UiHold {
            id: "u3".to_string(),
        },
        ClientFrame::History {
            id: id(6),
            before: Some("m12".to_string()),
            activity_before: Some("act-3".to_string()),
            limit: Some(50),
        },
        ClientFrame::History {
            id: id(7),
            before: None,
            activity_before: None,
            limit: None,
        },
        ClientFrame::AssetRead {
            id: id(9),
            asset_id: "asset-1".to_string(),
        },
        ClientFrame::SessionsList {
            id: id(10),
            all: true,
            picker: None,
            scope: None,
            query: None,
        },
        ClientFrame::SessionsList {
            id: id(11),
            all: false,
            picker: Some("p1".to_string()),
            scope: Some("current".to_string()),
            query: None,
        },
        ClientFrame::SessionsList {
            id: id(23),
            all: true,
            picker: Some("p1".to_string()),
            scope: Some("all".to_string()),
            query: Some("login loop".to_string()),
        },
        ClientFrame::SessionsRemove {
            id: id(12),
            picker: "p1".to_string(),
            paths: vec!["/s/session-2.jsonl".to_string()],
        },
        ClientFrame::SettingsList {
            id: id(13),
            scope: None,
        },
        ClientFrame::SettingsList {
            id: id(21),
            scope: Some("project".to_string()),
        },
        ClientFrame::SessionsRename {
            id: id(22),
            picker: "p1".to_string(),
            path: "/s/session-2.jsonl".to_string(),
            name: "release notes".to_string(),
        },
        ClientFrame::SettingsSet {
            id: id(14),
            key: "autoCompact".to_string(),
            value: json!(false),
            scope: None,
        },
        ClientFrame::SettingsSet {
            id: id(20),
            key: "outputPad".to_string(),
            value: json!(0),
            scope: Some("project".to_string()),
        },
        ClientFrame::ThemesList { id: id(15) },
        ClientFrame::ThemeSet {
            id: id(16),
            name: "light".to_string(),
            preview: true,
            auto: None,
        },
        ClientFrame::ThemeSet {
            id: id(17),
            name: "dark".to_string(),
            preview: false,
            auto: Some(ThemePair {
                light_theme: "light".to_string(),
                dark_theme: "dark".to_string(),
            }),
        },
        ClientFrame::Open {
            id: id(18),
            target: OpenTarget::Path {
                path: "src/main.rs".to_string(),
                line: Some(12),
            }
            .reference("/work")
            .unwrap_or_default(),
        },
        ClientFrame::PermissionCycle { id: id(19) },
        ClientFrame::FocusChanged { focused: true },
        ClientFrame::KeypressActivity,
        ClientFrame::TerminalAppearance {
            appearance: Appearance::Dark,
            colors: None,
        },
        ClientFrame::TerminalAppearance {
            appearance: Appearance::Light,
            colors: Some(TerminalColorsWire {
                background: Some("#fafafa".to_string()),
                ..TerminalColorsWire::default()
            }),
        },
        ClientFrame::Resync {
            reason: "delta length mismatch".to_string(),
        },
        ClientFrame::PanelKey {
            id: "panel-1".to_string(),
            data: "\u{1b}[A".to_string(),
        },
        ClientFrame::PanelSize {
            id: "panel-1".to_string(),
            width: 100,
            height: 30,
        },
        ClientFrame::TerminalSize {
            columns: 100,
            rows: 30,
        },
        ClientFrame::WidgetClick {
            key: "octocode-agents".to_string(),
            line: 2,
        },
        ClientFrame::InputKey {
            data: "\u{1b}".to_string(),
        },
        ClientFrame::EditorChange {
            text: "!git st".to_string(),
            cursor: 7,
        },
        ClientFrame::EditorComplete {
            id: "complete-1".to_string(),
            text: "!git sta".to_string(),
            cursor: 8,
        },
    ]);
    frames
}

#[test]
fn rust_client_frames_are_written_for_the_schema_check() {
    let mut content = String::new();
    for frame in rust_client_frames() {
        content.push_str(&encode_client_frame(&frame).unwrap());
    }
    let path = wire_dir().join("client/rust.ndjson");
    if std::env::var("OCTOCODE_TEST_UPDATE_WIRE_FIXTURES").as_deref() == Ok("1") {
        std::fs::write(&path, &content).unwrap();
        return;
    }
    let written = std::fs::read_to_string(&path).unwrap_or_else(|error| {
        panic!(
            "{}: {error}; write it with OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 cargo test -p octocode-tui protocol::fixtures",
            path.display()
        )
    });
    assert_eq!(
        written, content,
        "client/rust.ndjson is stale: rewrite it with OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 and rerun the TypeScript test"
    );
}

/// The Rust mirror of `sanitizeTerminalText` (`text/sanitize.rs`) gives the TypeScript answers.
#[test]
fn the_sanitizer_mirror_matches_typescript() {
    let lines = lines_in(&wire_dir().join("sanitize"));
    assert!(!lines.is_empty(), "no sanitizer pairs under sanitize/");
    for (at, line) in &lines {
        let pair: Value = serde_json::from_str(line).unwrap();
        let input = pair["input"].as_str().unwrap();
        let expected = pair["sanitizeTerminalText"].as_str().unwrap();
        assert_eq!(
            crate::text::sanitize_terminal_text(input),
            expected,
            "{at}: sanitizeTerminalText({input:?})"
        );
    }
}

/// `isTerminalActivityRow` (`terminal-activity.ts`): the Rust mirror draws the same activities as rows.
#[test]
fn the_activity_row_mirror_matches_typescript() {
    let lines = lines_in(&wire_dir().join("activity"));
    assert!(!lines.is_empty(), "no activity pairs under activity/");
    for (at, line) in &lines {
        let pair: Value = serde_json::from_str(line).unwrap();
        let mut activity = pair["activity"].clone();
        if let Some(fields) = activity.as_object_mut() {
            for (key, value) in [
                ("id", json!("a1")),
                ("at", json!(0)),
                ("text", json!("t")),
                ("source", json!("live")),
            ] {
                fields.insert(key.to_string(), value);
            }
        }
        let decoded: Activity = serde_json::from_value(activity).unwrap();
        assert_eq!(
            decoded.is_terminal_row(),
            pair["row"].as_bool().unwrap(),
            "{at}: isTerminalActivityRow({})",
            pair["activity"]
        );
    }
}
