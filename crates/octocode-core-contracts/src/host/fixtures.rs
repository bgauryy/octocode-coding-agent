//! The host port fixtures. `packages/contracts/test/host-ports.test.ts` writes `fixtures/host/*.ndjson` from the
//! TypeScript schemas (`OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1` rewrites them); every line here must decode into its typed
//! frame and payload and encode back to the same JSON. A file is named `<kind>.<port>.ndjson` (`-` for the port's `.`),
//! or `cancel.ndjson` / `reply.error.ndjson`.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::*;

type TestResult = Result<(), Box<dyn std::error::Error>>;

fn fixture_dir() -> PathBuf {
    Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/host")
}

fn port_named(segment: &str) -> Option<HostPort> {
    let wire = segment.replacen('-', ".", 1);
    HostPort::ALL
        .into_iter()
        .find(|port| port.wire_name() == wire)
}

fn round_trip<T>(at: &str, line: &Value) -> Result<T, Box<dyn std::error::Error>>
where
    T: serde::Serialize + serde::de::DeserializeOwned,
{
    let typed: T =
        serde_json::from_value(line.clone()).map_err(|error| format!("{at}: {error}"))?;
    assert_eq!(
        &serde_json::to_value(&typed)?,
        line,
        "{at} changes on re-encode"
    );
    Ok(typed)
}

#[test]
fn every_fixture_line_decodes_into_its_typed_frame_and_encodes_back_unchanged() -> TestResult {
    let mut files: Vec<PathBuf> = std::fs::read_dir(fixture_dir())
        .map_err(|error| {
            format!(
                "{}: {error}; generate it with OCTOCODE_TEST_UPDATE_WIRE_FIXTURES=1 npx vitest --run \
                 test/host-ports.test.ts (in packages/contracts)",
                fixture_dir().display()
            )
        })?
        .flatten()
        .map(|entry| entry.path())
        .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("ndjson"))
        .collect();
    files.sort();
    let mut calls = BTreeSet::new();
    let mut replies = BTreeSet::new();
    let mut streamed = BTreeSet::new();
    let mut lines_read = 0;
    for path in &files {
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default();
        let mut parts = name.trim_end_matches(".ndjson").splitn(2, '.');
        let (kind, rest) = (parts.next().unwrap_or(""), parts.next());
        let port = rest.and_then(port_named);
        for (number, line) in std::fs::read_to_string(path)?.lines().enumerate() {
            let at = format!("{name}:{}", number + 1);
            let value: Value = serde_json::from_str(line)?;
            lines_read += 1;
            match (kind, rest, port) {
                ("call", _, Some(port)) => {
                    let Some(RuntimeFrame::Call(call)) =
                        Some(round_trip::<RuntimeFrame>(&at, &value)?)
                    else {
                        return Err(format!("{at}: not a host_call").into());
                    };
                    assert_eq!(call.port, port, "{at}");
                    let request = HostRequest::decode(call.port, call.payload.clone())?;
                    assert_eq!(request.encode()?, call.payload, "{at} payload");
                    calls.insert(port);
                }
                ("cancel", None, None) => {
                    assert!(matches!(
                        round_trip::<RuntimeFrame>(&at, &value)?,
                        RuntimeFrame::Cancel(_)
                    ));
                }
                ("chunk", _, Some(port)) => {
                    let HostFrame::Chunk(chunk) = round_trip::<HostFrame>(&at, &value)? else {
                        return Err(format!("{at}: not a host_chunk").into());
                    };
                    let body = HostChunkBody::decode(port, chunk.payload.clone())?;
                    assert_eq!(body.encode()?, chunk.payload, "{at} payload");
                    streamed.insert(port);
                }
                ("reply", _, Some(port)) => {
                    let HostFrame::Reply(reply) = round_trip::<HostFrame>(&at, &value)? else {
                        return Err(format!("{at}: not a host_reply"))?;
                    };
                    let payload = reply
                        .result
                        .map_err(|error| format!("{at}: {}", error.message))?;
                    let body = HostReplyBody::decode(port, payload.clone())?;
                    assert_eq!(body.encode()?, payload, "{at} payload");
                    replies.insert(port);
                }
                ("reply", Some("error"), None) => {
                    let HostFrame::Reply(reply) = round_trip::<HostFrame>(&at, &value)? else {
                        return Err(format!("{at}: not a host_reply"))?;
                    };
                    assert!(
                        reply.result.is_err(),
                        "{at}: a failed reply decodes as an error"
                    );
                }
                _ => return Err(format!("{at}: unexpected fixture file").into()),
            }
        }
    }
    assert!(lines_read >= 20, "read only {lines_read} fixture lines");
    let all: BTreeSet<HostPort> = HostPort::ALL.into_iter().collect();
    assert_eq!(calls.len(), all.len(), "a call fixture per port");
    assert_eq!(replies.len(), all.len(), "a reply fixture per port");
    let streaming: BTreeSet<HostPort> = HostPort::ALL.into_iter().filter(|p| p.streams()).collect();
    assert_eq!(
        streamed, streaming,
        "a chunk fixture for exactly the ports that stream"
    );
    Ok(())
}

#[test]
fn the_fixtures_carry_an_image_block_two_tool_calls_a_failure_and_rewritten_input() -> TestResult {
    let read = |name: &str| -> Result<Vec<Value>, Box<dyn std::error::Error>> {
        std::fs::read_to_string(fixture_dir().join(name))?
            .lines()
            .map(|line| serde_json::from_str(line).map_err(Into::into))
            .collect()
    };
    let tool: HostFrame = serde_json::from_value(read("reply.tool-execute.ndjson")?.remove(0))?;
    let HostFrame::Reply(HostReply {
        result: Ok(payload),
        ..
    }) = tool
    else {
        return Err("tool reply is not a success".into());
    };
    let result: HostToolResult = serde_json::from_value(payload)?;
    assert!(
        result
            .content
            .iter()
            .any(|b| matches!(b, ContentBlock::Image(i) if i.mime_type == "image/png"))
    );
    assert!(
        result
            .content
            .iter()
            .any(|b| matches!(b, ContentBlock::Other(v) if v["type"] == "resource"))
    );
    assert_eq!(result.usage.map(|u| u.total_tokens), Some(2285));

    let model: HostFrame = serde_json::from_value(read("reply.model-stream.ndjson")?.remove(0))?;
    let HostFrame::Reply(HostReply {
        result: Ok(payload),
        ..
    }) = model
    else {
        return Err("model reply is not a success".into());
    };
    let reply: ModelStreamReply = serde_json::from_value(payload)?;
    assert_eq!(reply.normalized.tool_calls.len(), 2);
    assert_eq!(reply.normalized.usage.cost, Some(0.0123));
    assert_eq!(reply.message["content"][0]["thinkingSignature"], "sig==");

    let failed: HostFrame = serde_json::from_value(read("reply.error.ndjson")?.remove(0))?;
    let HostFrame::Reply(HostReply {
        result: Err(error), ..
    }) = failed
    else {
        return Err("failed reply is not an error".into());
    };
    assert_eq!(error.kind.as_deref(), Some("unknown_tool"));
    Ok(())
}

#[test]
fn a_reply_states_a_payload_or_an_error_and_a_silent_port_takes_no_chunk() {
    for bad in [
        json!({"type": "host_reply", "callId": "c", "ok": false}),
        json!({"type": "host_reply", "callId": "c", "ok": false, "error": {}}),
        json!({"type": "host_reply", "ok": true, "payload": 1}),
        json!({"type": "host_chunk", "payload": 1}),
        json!({"type": "host_call", "callId": "c", "runId": "r", "port": "fs.read", "payload": {}}),
    ] {
        assert!(
            serde_json::from_value::<HostFrame>(bad.clone()).is_err()
                && serde_json::from_value::<RuntimeFrame>(bad.clone()).is_err(),
            "{bad}"
        );
    }
    let null_payload: HostFrame = serde_json::from_value(
        json!({"type": "host_reply", "callId": "c", "ok": true, "payload": null}),
    )
    .unwrap_or_else(|error| panic!("{error}"));
    assert_eq!(
        null_payload,
        HostFrame::Reply(HostReply {
            call_id: "c".to_owned(),
            result: Ok(Value::Null)
        })
    );
    assert!(HostChunkBody::decode(HostPort::ToolPrepare, json!({})).is_err());
    assert!(HostChunkBody::decode(HostPort::Event, json!({})).is_err());
    assert!(HostRequest::decode(HostPort::ModelStream, json!({})).is_ok());
    assert!(HostRequest::decode(HostPort::ModelStream, json!({"maxPendingUpdates": 0})).is_err());
    assert!(HostRequest::decode(HostPort::ModelStream, json!({"systemPrompt": ""})).is_err());
}

#[test]
fn the_turn_and_tool_prepare_fixtures_carry_input_batches_boundaries_and_a_halting_block()
-> TestResult {
    let replies = |name: &str| -> Result<Vec<Value>, Box<dyn std::error::Error>> {
        std::fs::read_to_string(fixture_dir().join(name))?
            .lines()
            .map(|line| {
                let frame: HostFrame = serde_json::from_str(line)?;
                match frame {
                    HostFrame::Reply(HostReply {
                        result: Ok(payload),
                        ..
                    }) => Ok(payload),
                    _ => Err("not a success reply".into()),
                }
            })
            .collect()
    };
    let prepares = replies("reply.tool-prepare.ndjson")?;
    let early: ToolPrepareReply = serde_json::from_value(prepares[1].clone())?;
    assert_eq!(early.run, ToolRun::Shared);
    assert_eq!(early.may_start_early, Some(true));
    assert_eq!(early.input, Some(json!({ "path": "b.rs", "limit": 50 })));
    let exclusive: ToolPrepareReply = serde_json::from_value(prepares[2].clone())?;
    assert_eq!(exclusive.abort_grace_ms, Some(2000));
    let blocked: ToolPrepareReply = serde_json::from_value(prepares[4].clone())?;
    assert_eq!(blocked.run, ToolRun::Blocked);
    assert_eq!(blocked.halt, Some(true));
    assert_eq!(blocked.result.and_then(|r| r.terminate), Some(true));
    let process: ToolPrepareReply = serde_json::from_value(prepares[5].clone())?;
    assert_eq!(process.launches_process, Some(true));
    assert_eq!(exclusive.launches_process, None);

    let begins = replies("reply.turn-begin.ndjson")?;
    let stop: TurnBeginReply = serde_json::from_value(begins[1].clone())?;
    assert!(!stop.proceed);
    assert_eq!(
        stop.stop.map(|s| s.reason).as_deref(),
        Some("input refused by a hook")
    );

    let finishes = replies("reply.turn-finish.ndjson")?;
    let queued: TurnFinishReply = serde_json::from_value(finishes[1].clone())?;
    assert!(queued.proceed);
    assert_eq!(queued.steering.map(|m| m.len()), Some(1));
    assert_eq!(queued.follow_ups.map(|m| m.len()), Some(1));
    assert_eq!(queued.messages.map(|m| m.len()), Some(1));
    let end: TurnFinishReply = serde_json::from_value(finishes[2].clone())?;
    assert!(!end.proceed);

    let prepares = replies("reply.turn-prepare.ndjson")?;
    let prepared: TurnPrepareReply = serde_json::from_value(prepares[1].clone())?;
    assert_eq!(prepared.messages.map(|m| m.len()), Some(1));
    let polls = replies("reply.turn-poll.ndjson")?;
    let polled: TurnPollReply = serde_json::from_value(polls[1].clone())?;
    assert_eq!(polled.steering.map(|m| m.len()), Some(1));
    let follow: TurnPollReply = serde_json::from_value(polls[2].clone())?;
    assert_eq!(follow.follow_ups.map(|m| m.len()), Some(1));
    let executes = replies("reply.tool-execute.ndjson")?;
    let timed: HostToolResult = serde_json::from_value(executes[2].clone())?;
    assert_eq!(timed.phases.and_then(|p| p.finalize_ms), Some(3));
    Ok(())
}
