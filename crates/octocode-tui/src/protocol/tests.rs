//! Decode and encode tests. The JSON literals follow the TypeScript schemas (`packages/contracts/src/
//! application*.ts`, `content.ts`, `tool-display.ts`, `question.ts`, `modes/rpc/rpc-types.ts`) and WIRE.md.

use serde_json::{Value, json};

use super::*;

fn decode(value: Value) -> Result<HostFrame, DecodeError> {
    decode_host_line(&value.to_string())
}

fn cursor(sequence: u64) -> Value {
    json!({ "sessionId": "s1", "epoch": "e1", "sequence": sequence })
}

fn event(event: Value) -> Value {
    json!({ "type": "event", "protocolVersion": 1, "cursor": cursor(1), "at": 1.0, "event": event })
}

fn decoded_event(value: Value) -> ApplicationEvent {
    match decode(event(value)) {
        Ok(HostFrame::Event(frame)) => frame.event,
        other => panic!("not an event: {other:?}"),
    }
}

/// A snapshot with every field the contract defines.
pub fn full_snapshot() -> Value {
    json!({
        "type": "snapshot", "protocolVersion": 1, "cursor": cursor(0), "at": 1700000000000.0,
        "snapshot": {
            "sessionId": "s1", "runId": "r1", "streaming": true, "steering": ["steer me"], "followUp": ["later"],
            "receipts": [{ "id": "c1", "status": "completed" }],
            "capabilities": ["prompt", "steer", "followUp", "abort", "answer", "setModel", "setThinking", "futureThing"],
            "status": "retrying", "statusDetail": "attempt 2", "statusUntil": 1700000005000.0,
            "phase": { "state": "waiting", "agents": 2, "queued": 0, "bash": 1, "external": 0,
                "names": { "agents": ["scout", "fixer"], "bash": ["npm test"] } },
            "jobStartedAt": 1699999990000.0,
            "awaiting": {
                "kind": "question", "title": "Pick", "question": "Pick one or two", "id": "d1",
                "options": ["Yes", "No"], "allowsText": false, "meta": ["from: scout"],
                "body": { "text": "details", "collapsible": true, "previewLines": 3 },
                "details": [{ "text": "risk", "tone": "warning" }],
                "optionInfo": [{ "description": "go", "recommended": true }, { "danger": true }],
                "questions": [{ "id": "q1", "type": "choice", "question": "Which?", "header": "Q1",
                    "options": [{ "id": "a", "label": "A", "recommended": true }, { "id": "b", "label": "B", "tone": "danger" }],
                    "writeIn": false, "timeoutSeconds": 30 },
                    { "id": "q2", "type": "text", "question": "Why?",
                    "writeIn": { "label": "Other", "title": "Say why", "placeholder": "because" } }],
                "timeoutSeconds": 30, "writeIn": "Other"
            },
            "model": { "provider": "anthropic", "id": "m", "name": "M", "input": ["text", "image"],
                "thinkingLevel": "high", "thinkingLevels": ["off", "low", "high"], "billing": "plan", "kind": "subscription" },
            "models": [{ "provider": "anthropic", "id": "m", "name": "M", "billing": "metered",
                "cost": { "input": 3.0, "output": 15.0 }, "reasoning": true, "contextWindow": 200000, "kind": "API key" }],
            "usage": { "metered": 1.5, "planEstimate": 0.25, "unpriced": 1, "contextPercent": 34.5, "contextWindow": 271000, "compactAt": 200000 },
            "quota": [{ "provider": "anthropic", "window": "five_hour", "label": "5h", "usedFraction": 0.92,
                "resetsAt": 1700003600000.0, "kind": "plan", "source": "header", "observedAt": 1700000000000.0 }],
            "errors": [{ "type": "application.error", "id": "e1", "code": "content-unavailable", "message": "gone" }],
            "activities": [{ "id": "a1", "kind": "notice", "at": 5.0, "text": "Saved", "source": "live", "data": { "level": "warning" } }],
            "activityBefore": "a0", "hasMoreActivities": true,
            "messages": [
                { "id": "m1", "role": "user", "text": "hi", "complete": true, "order": 0, "timestamp": 1.0,
                  "content": [{ "id": "b1", "type": "text", "text": "hi" },
                              { "id": "b2", "type": "image", "asset": { "id": "x", "mimeType": "image/png", "size": 10, "name": "shot.png" } }] },
                { "id": "m2", "role": "assistant", "text": "ok", "complete": false, "order": 2, "status": "streaming",
                  "provider": "anthropic", "model": "m", "stopReason": "toolUse", "errorKind": "rate_limit",
                  "usage": { "input": 1 }, "durationMs": 1200.5,
                  "content": [{ "id": "b3", "type": "thinking", "text": "hmm", "redacted": false },
                              { "id": "b4", "type": "toolCall", "toolCallId": "t1", "name": "read", "arguments": { "path": "a" } },
                              { "id": "b5", "type": "resource", "uri": "file:///a", "name": "a" },
                              { "id": "b6", "type": "media", "mimeType": "audio/wav" },
                              { "id": "b7", "type": "unsupported", "providerType": "x", "text": "?" },
                              { "id": "b8", "type": "hologram", "text": "future block" }] },
                { "id": "m3", "role": "custom", "text": "context only", "complete": true, "order": 3, "display": false, "customType": "routing" }
            ],
            "tools": [{
                "toolCallId": "t1", "order": 1, "toolName": "read", "hint": "a.rs", "text": "", "status": "running",
                "progress": { "progress": 3, "total": 10, "message": "reading" },
                "startedAt": 1699999999000.0, "parentToolCallId": "t0", "messageId": "m2",
                "arguments": { "path": "a.rs" },
                "display": {
                    "title": "Read", "summary": "a.rs", "meta": ["background"], "subjects": ["a", "b"], "reason": "look",
                    "kind": "read", "locations": [{ "path": "a.rs", "line": 3 }], "state": "waiting",
                    "outcome": { "text": "3 lines", "tone": "success", "stopped": true },
                    "preface": [{ "type": "markdown", "text": "**prompt**" }],
                    "blocks": [
                        { "type": "text", "text": "plain", "preview": "tail", "tone": "muted" },
                        { "type": "output", "text": "out", "command": "ls", "exitCode": 1, "signal": "SIGTERM", "timedOut": true },
                        { "type": "diff", "text": "a +1 -0", "files": [{ "path": "a", "operation": "move", "from": "b", "additions": 1, "removals": 0, "patch": "+x" }] },
                        { "type": "list", "text": "l", "items": [{ "text": "i", "state": "done", "tone": "success", "detail": "d" }] },
                        { "type": "fields", "text": "f", "entries": [{ "label": "k", "value": "v" }] },
                        { "type": "path", "text": "p", "label": "saved", "path": "/tmp/x" },
                        { "type": "chart", "text": "a future block" },
                        { "type": "diff", "text": "a malformed known block" }
                    ]
                }
            }]
        }
    })
}

#[test]
fn decodes_every_approval_role() {
    for (wire, role) in [
        ("allow_once", OptionRole::AllowOnce),
        ("allow_session", OptionRole::AllowSession),
        ("allow_kind", OptionRole::AllowKind),
        ("allow_all", OptionRole::AllowAll),
        ("deny", OptionRole::Deny),
        ("deny_session", OptionRole::DenySession),
        ("deny_note", OptionRole::DenyNote),
    ] {
        assert_eq!(OptionRole::parse(wire), role);
        assert_eq!(role.as_str(), wire);
    }
}

#[test]
fn decodes_a_full_snapshot() {
    let frame = decode(full_snapshot());
    let Ok(HostFrame::Snapshot(frame)) = frame else {
        panic!("snapshot did not decode: {frame:?}");
    };
    let snapshot = frame.snapshot;
    assert_eq!(frame.cursor.sequence, 0);
    assert!(
        matches!(&snapshot.phase, Some(Phase::Waiting(waiting)) if waiting.agents == 2 && waiting.bash == 1)
    );
    let awaiting = snapshot.awaiting.as_ref().unwrap();
    assert_eq!(awaiting.options, vec!["Yes".to_string(), "No".to_string()]);
    assert_eq!(awaiting.questions.as_ref().map(Vec::len), Some(2));
    assert!(matches!(
        awaiting.questions.as_ref().unwrap()[0].write_in,
        Some(WriteIn::Flag(false))
    ));
    assert_eq!(
        awaiting.questions.as_ref().unwrap()[1]
            .write_in_row()
            .map(|row| row.title.as_str()),
        Some("Say why")
    );
    let usage = snapshot.usage.as_ref().unwrap();
    assert_eq!(
        (usage.metered, usage.unpriced, usage.context_window),
        (1.5, 1, Some(271_000))
    );
    assert_eq!(
        snapshot.capabilities.last(),
        Some(&Capability::Other("futureThing".to_string()))
    );
    assert_eq!(snapshot.status, Some(SessionStatus::Retrying));
    assert_eq!(snapshot.quota[0].label, "5h");
    assert_eq!(
        snapshot.activities[0].notice_level(),
        Some(NoticeLevelWire::Warning)
    );

    let assistant = &snapshot.messages[1];
    assert_eq!(assistant.order, Some(2));
    assert_eq!(assistant.status, Some(MessageStatus::Streaming));
    let content = assistant.content.as_ref().unwrap();
    assert!(matches!(&content[1], ContentBlock::ToolCall(call) if call.tool_call_id == "t1"));
    assert!(
        matches!(&content[5], ContentBlock::Unknown { type_name, .. } if type_name == "hologram")
    );
    assert_eq!(content[5].plain_text(), "future block");
    assert!(!snapshot.messages[2].is_displayed());

    let tool = &snapshot.tools[0];
    assert_eq!(tool.order, Some(1));
    assert_eq!(tool.data.parent_tool_call_id.as_deref(), Some("t0"));
    assert_eq!(
        tool.data
            .progress
            .as_ref()
            .map(ToolProgress::text)
            .as_deref(),
        Some("3/10 (30%) · reading")
    );
    let display = tool.data.display.as_ref().unwrap();
    assert_eq!(display.state, Some(UiState::Waiting));
    assert_eq!(display.blocks.len(), 8);
    assert!(
        matches!(&display.blocks[1], DisplayBlock::Output(output) if output.exit_code == Some(1))
    );
    assert!(
        matches!(&display.blocks[2], DisplayBlock::Diff(diff) if diff.files[0].operation == DiffOperation::Move)
    );
    // A future block and a known block this client cannot read both fall back to their text.
    assert!(
        matches!(&display.blocks[6], DisplayBlock::Unknown { type_name, .. } if type_name == "chart")
    );
    assert!(
        matches!(&display.blocks[7], DisplayBlock::Unknown { type_name, .. } if type_name == "diff")
    );
    assert_eq!(display.blocks[7].text(), "a malformed known block");
}

#[test]
fn decodes_every_event_variant() {
    let message =
        json!({ "id": "m", "role": "assistant", "text": "", "complete": false, "order": 4 });
    let tool = json!({ "toolCallId": "t", "toolName": "bash", "order": 5, "hint": "ls", "text": "x", "failed": true,
        "display": { "title": "Bash", "blocks": [] }, "startedAt": 1.0, "notRun": true });
    let cases = vec![
        (
            json!({ "type": "application.error", "id": "e", "code": "content-unavailable", "message": "m" }),
            "application.error",
        ),
        (json!({ "type": "session.model" }), "session.model"),
        (
            json!({ "type": "session.activity", "activity": { "id": "a", "kind": "k", "at": 1, "text": "t", "source": "session" } }),
            "session.activity",
        ),
        (
            json!({ "type": "session.reset", "messages": [message.clone()], "tools": [] }),
            "session.reset",
        ),
        (
            json!({ "type": "message.started", "message": message.clone() }),
            "message.started",
        ),
        (
            json!({ "type": "message.completed", "message": message }),
            "message.completed",
        ),
        (
            json!({ "type": "message.delta", "messageId": "m", "delta": "x", "block": { "index": 0, "length": 3 } }),
            "message.delta",
        ),
        (
            {
                let mut t = tool.clone();
                t["type"] = json!("tool.started");
                t
            },
            "tool.started",
        ),
        (
            {
                let mut t = tool.clone();
                t["type"] = json!("tool.progress");
                t
            },
            "tool.progress",
        ),
        (
            {
                let mut t = tool;
                t["type"] = json!("tool.completed");
                t
            },
            "tool.completed",
        ),
        (
            json!({ "type": "run.started", "runId": "r" }),
            "run.started",
        ),
        (
            json!({ "type": "run.settled", "runId": "r", "aborted": true }),
            "run.settled",
        ),
        (
            json!({ "type": "queue.changed", "steering": ["a"], "followUp": [] }),
            "queue.changed",
        ),
        (
            json!({ "type": "session.status", "status": "compacting", "detail": "d", "until": 2 }),
            "session.status",
        ),
        (json!({ "type": "session.awaiting" }), "session.awaiting"),
        (
            json!({ "type": "session.phase", "phase": { "state": "scheduled", "timers": 1, "id": "x", "dueAt": 5 }, "jobStartedAt": 1 }),
            "session.phase",
        ),
        (
            json!({ "type": "command.receipt", "receipt": { "id": "c", "status": "failed", "message": "no" } }),
            "command.receipt",
        ),
        (
            json!({ "type": "session.usage", "usage": { "metered": 0, "planEstimate": 0, "unpriced": 0 } }),
            "session.usage",
        ),
        (
            json!({ "type": "session.quota", "quota": [] }),
            "session.quota",
        ),
        (
            json!({ "type": "session.models", "models": [] }),
            "session.models",
        ),
    ];
    for (value, tag) in cases {
        let event = decoded_event(value);
        assert_eq!(event.tag(), tag);
        assert!(
            !matches!(event, ApplicationEvent::Unknown { .. }),
            "{tag} decoded as unknown"
        );
    }
    match decoded_event(
        json!({ "type": "tool.completed", "toolCallId": "t", "toolName": "b", "failed": true, "notRun": true }),
    ) {
        ApplicationEvent::ToolCompleted(tool) => {
            assert_eq!(tool.failed, Some(true));
            assert_eq!(tool.data.not_run, Some(true));
        }
        other => panic!("{other:?}"),
    }
}

#[test]
fn unknown_variants_decode_explicitly() {
    assert!(
        matches!(decode(json!({ "type": "host.telepathy", "x": 1 })), Ok(HostFrame::Unknown { type_name, .. }) if type_name == "host.telepathy")
    );
    assert!(
        matches!(decoded_event(json!({ "type": "session.mood", "mood": "good" })), ApplicationEvent::Unknown { type_name, .. } if type_name == "session.mood")
    );
    let phase = decoded_event(json!({ "type": "session.phase", "phase": { "state": "dreaming" } }));
    assert!(
        matches!(phase, ApplicationEvent::SessionPhase(event) if matches!(&event.phase, Phase::Unknown { type_name, .. } if type_name == "dreaming"))
    );
    let request = decode(
        json!({ "type": "ui.request", "request": { "type": "extension_ui_request", "id": "u", "method": "teleport" } }),
    );
    assert!(
        matches!(request, Ok(HostFrame::UiRequest(frame)) if frame.request.id() == "u" && frame.request.tag() == "teleport")
    );
}

#[test]
fn malformed_frames_are_errors_naming_their_type() {
    let error = decode(json!({ "type": "snapshot", "protocolVersion": 1, "cursor": cursor(0), "at": 0, "snapshot": { "messages": [] } }))
        .unwrap_err();
    assert_eq!(error.frame_type.as_deref(), Some("snapshot"));
    let error = decode(event(json!({ "type": "message.delta", "messageId": 5 }))).unwrap_err();
    assert_eq!(error.frame_type.as_deref(), Some("event:message.delta"));
    // The old Rust shape of `phase` (a string) is rejected, not silently dropped.
    let error = decode(event(
        json!({ "type": "session.phase", "phase": "working" }),
    ))
    .unwrap_err();
    assert_eq!(error.frame_type.as_deref(), Some("event:session.phase"));
    let error = decode_host_line("{not json").unwrap_err();
    assert_eq!(error.frame_type, None);
}

#[test]
fn decodes_bridge_frames() {
    let meta = decode(json!({
        "type": "host.meta", "protocol": 2, "version": "1.3.0", "cwd": "/w", "home": "/h", "sessionId": "s1",
        "theme": { "name": "octocode-dark", "colors": { "accent": "#7aa2f7" } },
        "settings": { "reducedMotion": true, "outputPad": 0, "quietStartup": "header" },
        "startup": { "reason": "resume", "hasMessages": true },
        "keybindings": { "app.tools.expand": ["ctrl+e"] }, "terminal": { "hyperlinks": true },
        "futureField": 1
    }));
    let Ok(HostFrame::HostMeta(meta)) = meta else {
        panic!("{meta:?}")
    };
    assert!(meta.settings.reduced_motion);
    assert_eq!(meta.settings.output_pad, 0);
    assert_eq!(
        meta.settings.autocomplete_max_visible, 5,
        "defaults match the TypeScript defaults"
    );
    assert!(meta.terminal.hyperlinks);
    assert_eq!(
        meta.keybindings["app.tools.expand"],
        vec!["ctrl+e".to_string()]
    );

    let footer = decode(json!({ "type": "host.footer", "branch": null,
        "statuses": [{ "key": "octocode-plan", "text": "plan r2", "tone": "accent" }, { "key": "x", "text": "y" }],
        "state": { "cwd": "/w", "usage": { "input": 1, "cacheRead": 0, "output": 2, "cost": 0.5, "unpriced": false },
            "context": { "percent": null, "window": 1000 }, "reported": ["a"], "live": [{ "id": "a", "cost": 1.0, "billing": "plan" }],
            "chip": { "icon": "⏵⏵", "mode": "full", "counters": "3 actions", "key": "shift+tab" },
            "activity": { "tone": "working", "state": "running", "label": "Working" } } }));
    let Ok(HostFrame::HostFooter(footer)) = footer else {
        panic!("{footer:?}")
    };
    assert_eq!(footer.branch, None);
    assert_eq!(
        footer.state.context.as_ref().map(|context| context.percent),
        Some(None)
    );
    assert_eq!(footer.statuses[0].tone, Some(StatusTone::Accent));

    let commands = decode(
        json!({ "type": "host.commands", "commands": [{ "name": "compact", "aliases": [], "description": "Compact", "source": "builtin" }, { "name": "skill:x", "source": "skill" }] }),
    );
    assert!(
        matches!(commands, Ok(HostFrame::HostCommands(commands)) if commands.commands.len() == 2 && commands.commands[1].source == CommandSource::Skill)
    );

    let select = decode(
        json!({ "type": "ui.request", "request": { "type": "extension_ui_request", "id": "u1", "method": "select",
        "title": "Allow?", "options": ["Allow once", "Deny"], "timeout": 30000,
        "permission": { "toolName": "bash", "targets": ["rm -rf x"], "allowOnce": "Allow once", "rejectOnce": "Deny" }, "approval": true,
        "ask": { "question": "Run it?", "options": [{ "label": "Allow once", "recommended": true }, { "label": "Deny", "tone": "danger" }] } } }),
    );
    let Ok(HostFrame::UiRequest(frame)) = select else {
        panic!("{select:?}")
    };
    assert!(matches!(&frame.request, UiRequest::Select(select) if select.timeout == Some(30_000)));
    let ask = decode(
        json!({ "type": "ui.request", "request": { "type": "extension_ui_request", "id": "u2", "method": "ask",
        "questions": [{ "id": "q", "type": "approval", "question": "ok?", "options": [{ "id": "y", "label": "Yes", "role": "allow_once" }] }], "approval": true } }),
    );
    assert!(
        matches!(ask, Ok(HostFrame::UiRequest(frame)) if matches!(&frame.request, UiRequest::Ask(ask) if ask.questions[0].options[0].role == Some(OptionRole::AllowOnce)))
    );
    for request in [
        json!({ "method": "confirm", "title": "t", "message": "m" }),
        json!({ "method": "input", "title": "t", "placeholder": "p" }),
        json!({ "method": "editor", "title": "t", "prefill": "x" }),
        json!({ "method": "notify", "message": "m", "notifyType": "warning" }),
        json!({ "method": "setWidget", "widgetKey": "w", "widgetLines": ["a"], "widgetPlacement": "belowEditor" }),
        json!({ "method": "setTitle", "title": "t" }),
        json!({ "method": "set_editor_text", "text": "t" }),
        json!({ "method": "terminal_diagnostics" }),
    ] {
        let mut request = request;
        request["type"] = json!("extension_ui_request");
        request["id"] = json!("u");
        let frame = decode(json!({ "type": "ui.request", "request": request }));
        assert!(
            matches!(&frame, Ok(HostFrame::UiRequest(frame)) if !matches!(frame.request, UiRequest::Unknown { .. })),
            "{frame:?}"
        );
    }
    assert!(
        matches!(decode(json!({ "type": "ui.dismiss", "id": "u1" })), Ok(HostFrame::UiDismiss(frame)) if frame.id == "u1")
    );
    assert!(
        matches!(decode(json!({ "type": "response", "id": "tui-1", "ok": false, "error": "no" })), Ok(HostFrame::Response(response)) if !response.ok)
    );
    assert!(
        matches!(decode(json!({ "type": "resync", "protocolVersion": 1, "cursor": cursor(3), "at": 0, "reason": "overflow" })), Ok(HostFrame::Resync(frame)) if frame.reason == ResyncReason::Overflow)
    );
    assert!(matches!(
        decode(json!({ "type": "resumed", "protocolVersion": 1, "cursor": cursor(3), "at": 0 })),
        Ok(HostFrame::Resumed(_))
    ));
}

fn encoded(frame: &ClientFrame) -> Value {
    let line = encode_client_frame(frame).unwrap();
    assert!(line.ends_with('\n'));
    serde_json::from_str(&line).unwrap()
}

#[test]
fn encodes_client_frames_in_the_contract_shapes() {
    let abort = CommandBody::Abort {
        run_id: "r1".to_string(),
    };
    assert_eq!(
        serde_json::to_value(&abort).unwrap(),
        json!({ "action": "abort", "runId": "r1" })
    );
    assert_eq!(
        serde_json::to_value(CommandBody::SetModel {
            provider: "p".to_string(),
            model_id: "m".to_string(),
            persist: false,
            scope: None,
        })
        .unwrap(),
        json!({ "action": "setModel", "provider": "p", "modelId": "m" })
    );
    assert_eq!(
        serde_json::to_value(CommandBody::SetThinking {
            level: ThinkingLevel::High,
            persist: false,
            scope: None,
        })
        .unwrap(),
        json!({ "action": "setThinking", "level": "high" })
    );
    assert_eq!(
        serde_json::to_value(CommandBody::SetModel {
            provider: "p".to_string(),
            model_id: "m".to_string(),
            persist: true,
            scope: Some("project".to_string()),
        })
        .unwrap(),
        json!({ "action": "setModel", "provider": "p", "modelId": "m", "persist": true, "scope": "project" })
    );
    assert_eq!(
        serde_json::to_value(CommandBody::SetThinking {
            level: ThinkingLevel::High,
            persist: true,
            scope: None,
        })
        .unwrap(),
        json!({ "action": "setThinking", "level": "high", "persist": true })
    );
    assert_eq!(
        serde_json::to_value(CommandBody::SetThinking {
            level: ThinkingLevel::High,
            persist: true,
            scope: Some("model".to_string()),
        })
        .unwrap(),
        json!({ "action": "setThinking", "level": "high", "persist": true, "scope": "model" })
    );

    let rpc = ClientFrame::Rpc {
        id: "r".to_string(),
        command: RpcCommand::AbortRetry,
    };
    assert_eq!(
        encoded(&rpc),
        json!({ "type": "rpc", "id": "r", "command": { "type": "abort_retry" } })
    );
    assert_eq!(
        serde_json::to_value(RpcCommand::GetAvailableThinkingLevels).unwrap(),
        json!({ "type": "get_available_thinking_levels" })
    );

    for (answer, field) in [
        (
            UiAnswer::Value("Allow once".to_string()),
            json!({ "value": "Allow once" }),
        ),
        (UiAnswer::Confirmed(true), json!({ "confirmed": true })),
        (UiAnswer::Cancelled(true), json!({ "cancelled": true })),
    ] {
        let mut expected = json!({ "type": "extension_ui_response", "id": "u1" });
        for (key, value) in field.as_object().unwrap() {
            expected[key] = value.clone();
        }
        assert_eq!(
            encoded(&ClientFrame::UiResponse {
                response: UiResponse::new("u1", answer)
            }),
            json!({ "type": "ui.response", "response": expected })
        );
    }
    assert_eq!(
        encoded(&ClientFrame::UiResponse {
            response: UiResponse::lines("d1", vec!["renderer=octocode-tui".to_string()]),
        }),
        json!({
            "type": "ui.response",
            "response": {
                "type": "extension_ui_response",
                "id": "d1",
                "value": "",
                "lines": ["renderer=octocode-tui"]
            }
        })
    );
    assert_eq!(
        encoded(&ClientFrame::SessionsList {
            id: "l".to_string(),
            all: false,
            picker: None,
            scope: None,
            query: None,
        }),
        json!({ "type": "sessions.list", "id": "l" })
    );
    let path = OpenTarget::Path {
        path: "src/main.rs".to_string(),
        line: Some(12),
    };
    assert_eq!(
        path.reference("/work").as_deref(),
        Some("file:///work/src/main.rs#L12")
    );
    let url = OpenTarget::Url {
        url: "https://example.com".to_string(),
    };
    assert_eq!(
        url.reference("/work").as_deref(),
        Some("https://example.com")
    );
    assert_eq!(
        encoded(&ClientFrame::Hello {
            protocol: 1,
            client: "octocode-tui".to_string(),
            terminal: None
        }),
        json!({ "type": "hello", "protocol": 1, "client": "octocode-tui" })
    );
    assert_eq!(
        encoded(&ClientFrame::Invoke {
            id: "i".to_string(),
            op: InvokeOp::StopActiveWork,
            args: Vec::new()
        }),
        json!({ "type": "invoke", "id": "i", "op": "stopActiveWork", "args": [] })
    );
    assert_eq!(
        encoded(&ClientFrame::AssetRead {
            id: "a".to_string(),
            asset_id: "x".to_string()
        }),
        json!({ "type": "asset.read", "id": "a", "assetId": "x" })
    );
}

#[test]
fn measures_lengths_in_utf16_code_units() {
    assert_eq!(js_length("abc"), 3);
    assert_eq!(js_length("🦀"), 2);
    assert_eq!(js_length("é"), 1);
}

/// Fixtures written by the TypeScript bridge test into `crates/octocode-tui/fixtures/wire/*.ndjson`: one host
/// frame per line, produced from the contract schemas. Every line must decode, and no known frame type may fall
/// back to `Unknown`. Passes trivially until the directory exists.
#[test]
fn decodes_typescript_fixtures() {
    let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/wire");
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.extension().and_then(|extension| extension.to_str()) != Some("ndjson") {
            continue;
        }
        let text = std::fs::read_to_string(&path).unwrap();
        for (number, line) in text
            .lines()
            .enumerate()
            .filter(|(_, line)| !line.trim().is_empty())
        {
            let frame = decode_host_line(line)
                .unwrap_or_else(|error| panic!("{}:{}: {error}", path.display(), number + 1));
            assert!(
                match &frame {
                    HostFrame::Unknown { type_name, raw } =>
                        extension::ExtensionFrame::decode(type_name, raw).is_ok_and(|f| f.is_some()),
                    _ => true,
                },
                "{}:{}: decoded as an unknown frame",
                path.display(),
                number + 1
            );
            if let HostFrame::Event(event) = &frame {
                assert!(
                    !matches!(event.event, ApplicationEvent::Unknown { .. }),
                    "{}:{}: decoded as an unknown event",
                    path.display(),
                    number + 1
                );
            }
        }
    }
}

#[test]
fn a_meta_without_its_folder_and_a_footer_without_usage_do_not_decode() {
    use crate::protocol::decode_host_line;
    for line in [
        r#"{"type":"host.meta","version":"1"}"#,
        r#"{"type":"host.footer","branch":null,"statuses":[],"state":{}}"#,
        // The folder, home and session name are `host.meta`'s: the footer state carries none of them.
        r#"{"type":"host.footer","branch":null,"statuses":[],"state":{"usage":{},"cwd":"/w"}}"#,
    ] {
        let decoded = decode_host_line(line);
        // The last one is tolerated as an unknown key; the first two are contract drift.
        if line.contains(r#""cwd""#) {
            assert!(decoded.is_ok(), "{line}");
        } else {
            assert!(decoded.is_err(), "{line}");
        }
    }
}

#[test]
fn a_widget_click_serializes_as_the_widget_key_and_line() {
    let frame = ClientFrame::WidgetClick {
        key: "octocode-agents".to_string(),
        line: 2,
    };
    assert_eq!(
        serde_json::to_value(&frame).unwrap(),
        serde_json::json!({"type": "widget.click", "key": "octocode-agents", "line": 2})
    );
    assert_eq!(frame.request_id(), None);
}

#[test]
fn decodes_host_widgets_with_defaults_and_full_payload() {
    let empty: HostFrame = serde_json::from_value(json!({ "type": "host.widgets" })).unwrap();
    assert_eq!(empty, HostFrame::HostWidgets(Box::default()));

    let full: HostFrame = serde_json::from_value(json!({
        "type": "host.widgets",
        "agents": {
            "header": "Agents 1 active",
            "totals": "30k tok",
            "rows": [{
                "id": "wily-hare",
                "prefix": "└─ ",
                "name": "wily-hare",
                "role": "implementer",
                "state": "running",
                "detail": "editing decor.rs",
                "sublines": ["cargo test"],
                "startedAt": 1_700_000_000_000.0,
                "clickable": true,
                "lineIndex": 1
            }],
            "more": 2,
            "footer": "1 peer"
        },
        "delivery": {
            "items": [{ "label": "report", "preview": "done" }],
            "more": 1
        }
    }))
    .unwrap();
    let HostFrame::HostWidgets(widgets) = full else {
        panic!("expected HostWidgets");
    };
    let agents = widgets.agents.expect("agents");
    assert_eq!(agents.totals.as_deref(), Some("30k tok"));
    assert_eq!(agents.rows.len(), 1);
    assert_eq!(agents.rows[0].state, AgentRowState::Running);
    assert_eq!(agents.rows[0].started_at, Some(1_700_000_000_000.0));
    let delivery = widgets.delivery.expect("delivery");
    assert_eq!(delivery.items.len(), 1);
    assert_eq!(delivery.items[0].label, "report");
}
