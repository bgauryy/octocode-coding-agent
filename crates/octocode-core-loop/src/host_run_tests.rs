//! A run whose tools and model go through host ports: a fake host answers the `HostCall` frames in-test.

use crate::host_ports::HostPorts;
use crate::queues::TurnQueues;
use crate::session_loop::{AgentSessionLoop, HostRun, SessionLoopSummary, SharedRuntimeResources};
use octocode_core_ai::cancellation::Cancellation;
use octocode_core_ai::stagger::{PrefixStagger, ProviderCooldownGate};
use octocode_core_contracts::events::{AgentLoopEvent, AssistantDelta};
use octocode_core_contracts::host::{
    HostCall, HostChunk, HostError, HostPort, HostReply, ModelRef,
};
use octocode_core_contracts::messages::{
    AgentMessage, ModelEndpointConfig, ProviderWireApi, QueueDrainMode, Role, ToolDeclaration,
};
use octocode_core_contracts::rpc::{
    ModelTransportKind, PoolCommand, PoolEvent, PrefixStaggerConfig, RunCapabilityLease,
    RunToolDeclaration, StartRunRequest, ToolRunner,
};
use octocode_core_tools::bash_tool::ShellSemaphore;
use serde_json::{Value, json};
use std::collections::BTreeMap;
use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tempfile::tempdir;
use tokio::sync::mpsc;

/// What the fake host does for one call.
enum Step {
    Chunk(Value),
    Reply(Value),
    Fail(&'static str),
    /// Neither chunk nor reply: the call stays open.
    Silent,
}

type Handler = Box<dyn FnMut(&HostCall) -> Vec<Step> + Send>;

#[derive(Clone, Default)]
struct HostLog {
    calls: Arc<Mutex<Vec<HostCall>>>,
    cancelled: Arc<Mutex<Vec<String>>>,
}

impl HostLog {
    fn calls_of(&self, port: HostPort) -> Vec<HostCall> {
        self.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|call| call.port == port)
            .cloned()
            .collect()
    }
}

fn spawn_host(
    ports: HostPorts,
    mut rx: mpsc::UnboundedReceiver<PoolEvent>,
    mut handler: Handler,
) -> HostLog {
    let log = HostLog::default();
    let seen = log.clone();
    tokio::spawn(async move {
        while let Some(event) = rx.recv().await {
            match event {
                PoolEvent::HostCall(call) => {
                    seen.calls.lock().unwrap().push(call.clone());
                    for step in handler(&call) {
                        match step {
                            Step::Chunk(payload) => ports.handle_chunk(HostChunk {
                                call_id: call.call_id.clone(),
                                payload,
                            }),
                            Step::Reply(payload) => ports.handle_reply(HostReply {
                                call_id: call.call_id.clone(),
                                result: Ok(payload),
                            }),
                            Step::Fail(message) => ports.handle_reply(HostReply {
                                call_id: call.call_id.clone(),
                                result: Err(HostError {
                                    message: message.to_owned(),
                                    kind: None,
                                }),
                            }),
                            Step::Silent => {}
                        }
                    }
                }
                PoolEvent::HostCancel(cancel) => {
                    seen.cancelled.lock().unwrap().push(cancel.call_id);
                }
                _ => {}
            }
        }
    });
    log
}

fn declaration(name: &str) -> ToolDeclaration {
    ToolDeclaration {
        name: name.to_owned(),
        description: format!("The {name} tool."),
        parameters: json!({ "type": "object" }),
        read_only_hint: false,
    }
}

fn lease(cwd: &std::path::Path) -> RunCapabilityLease {
    RunCapabilityLease {
        run_id: "run-1".to_owned(),
        agent_id: "agent-1".to_owned(),
        cwd: cwd.to_string_lossy().into_owned(),
        permission_mode: "full".to_owned(),
        hooks: "off".to_owned(),
        ..RunCapabilityLease::default()
    }
}

fn endpoint() -> ModelEndpointConfig {
    ModelEndpointConfig {
        api: ProviderWireApi::AnthropicMessages,
        url: "http://127.0.0.1:1/unused".to_owned(),
        model: "model-x".to_owned(),
        provider: "bedrock".to_owned(),
        headers: BTreeMap::new(),
        max_tokens: Some(2048),
        temperature: None,
        prompt_cache_key: Some("cache-k".to_owned()),
        cache_retention: Some("short".to_owned()),
    }
}

struct Harness {
    lp: AgentSessionLoop,
    log: HostLog,
    queues: TurnQueues,
    stagger: PrefixStagger,
}

/// A run with host tools `read` and `mcp__docs__search`, the model on the host transport, and a fake host.
fn harness(cwd: &std::path::Path, handler: Handler) -> Harness {
    let (events_tx, events_rx) = mpsc::unbounded_channel();
    let ports = HostPorts::new(events_tx);
    let log = spawn_host(ports.clone(), events_rx, handler);
    let queues = TurnQueues::new(QueueDrainMode::All, QueueDrainMode::All);
    let stagger = PrefixStagger::new();
    let shared = SharedRuntimeResources {
        http: reqwest::Client::new(),
        stagger: stagger.clone(),
        cooldown: ProviderCooldownGate::new(),
        shell_semaphore: ShellSemaphore::new(1),
    };
    let mut lp = AgentSessionLoop::new(
        "session-1".to_owned(),
        lease(cwd),
        "System prompt.".to_owned(),
        endpoint(),
        vec![declaration("read"), declaration("mcp__docs__search")],
        vec![AgentMessage::user("go")],
        queues.clone(),
        true,
        10,
        None,
        shared,
        None,
    );
    lp.set_host_run(Some(HostRun {
        ports,
        run_id: "run-1".to_owned(),
        host_tools: ["read", "mcp__docs__search"]
            .into_iter()
            .map(str::to_owned)
            .collect::<BTreeSet<_>>(),
        model_transport: ModelTransportKind::Host,
        model: ModelRef {
            provider: "bedrock".to_owned(),
            id: "model-x".to_owned(),
            api: "bedrock-converse-stream".to_owned(),
        },
        thinking: Some("high".to_owned()),
    }));
    Harness {
        lp,
        log,
        queues,
        stagger,
    }
}

/// A `model.stream` reply: the assistant message as the host keeps it (with a thinking signature and provider
/// metadata Rust does not read) and its normalized form.
fn model_reply(text: &str, calls: &[(&str, &str, Value)], stop: &str) -> Value {
    let mut content = vec![
        json!({ "type": "thinking", "thinking": "hmm", "thinkingSignature": "sig==" }),
        json!({ "type": "text", "text": text }),
    ];
    for (id, name, arguments) in calls {
        content.push(
            json!({ "type": "toolCall", "id": id, "name": name, "arguments": arguments, "thoughtSignature": "ts" }),
        );
    }
    json!({
        "message": {
            "role": "assistant",
            "content": content,
            "stopReason": stop,
            "api": "bedrock-converse-stream",
            "provider": "bedrock",
            "model": "model-x",
            "responseId": "resp-1",
            "usage": { "input": 10, "output": 5, "cacheRead": 1, "cacheWrite": 0, "totalTokens": 16,
                       "cost": { "input": 0.1, "output": 0.2, "cacheRead": 0, "cacheWrite": 0, "total": 0.3 } },
            "timestamp": 1_764_590_402_000_u64
        },
        "normalized": {
            "text": text,
            "toolCalls": calls.iter().map(|(id, name, arguments)| json!({ "id": id, "name": name, "arguments": arguments })).collect::<Vec<_>>(),
            "stopReason": stop,
            "usage": { "input": 10, "output": 5, "cacheRead": 1, "cacheWrite": 0, "totalTokens": 16, "cost": 0.3 }
        }
    })
}

fn tool_reply(text: &str) -> Value {
    json!({ "content": [{ "type": "text", "text": text }], "isError": false })
}

fn model_calls(log: &HostLog) -> Vec<HostCall> {
    log.calls_of(HostPort::ModelStream)
}

fn message_values(call: &HostCall) -> Vec<Value> {
    call.payload["messages"].as_array().cloned().unwrap()
}

async fn run(
    lp: &mut AgentSessionLoop,
    cancel: &Cancellation,
) -> (SessionLoopSummary, Vec<AgentLoopEvent>) {
    let mut events = Vec::new();
    let summary = tokio::time::timeout(
        Duration::from_secs(20),
        lp.run_until_settled(cancel, |event| events.push(event)),
    )
    .await
    .expect("the run settles");
    (summary, events)
}

fn label(event: &AgentLoopEvent) -> Option<String> {
    Some(match event {
        AgentLoopEvent::MessageUpdate { delta, .. } => match delta {
            AssistantDelta::Text { delta } => format!("update:text:{delta}"),
            AssistantDelta::Thinking { .. } => "update:thinking".to_owned(),
            AssistantDelta::ToolCallStart { id, name, .. } => format!("update:call:{id}:{name}"),
            AssistantDelta::ToolCallArguments { delta, .. } => format!("update:args:{delta}"),
            AssistantDelta::HostEvent { event } => {
                format!("update:event:{}", event["type"].as_str().unwrap_or("?"))
            }
        },
        AgentLoopEvent::MessageEnd { .. } => "message_end".to_owned(),
        AgentLoopEvent::ToolExecutionStart { tool_call_id, .. } => {
            format!("tool_start:{tool_call_id}")
        }
        AgentLoopEvent::ToolExecutionUpdate {
            tool_call_id,
            output,
        } => format!("tool_update:{tool_call_id}:{output}"),
        AgentLoopEvent::ToolExecutionEnd {
            tool_call_id,
            is_error,
            ..
        } => format!("tool_end:{tool_call_id}:{is_error}"),
        _ => return None,
    })
}

fn two_call_turn_handler(second_tool_result: Value) -> Handler {
    let mut model_turn = 0;
    Box::new(move |call| match call.port {
        HostPort::ModelStream => {
            model_turn += 1;
            if model_turn == 1 {
                let partial = json!({ "role": "assistant", "content": [
                    { "type": "thinking", "thinking": "" },
                    { "type": "text", "text": "" },
                    { "type": "toolCall", "id": "c1", "name": "read", "arguments": {} }
                ]});
                vec![
                    Step::Chunk(
                        json!({ "event": { "type": "text_delta", "contentIndex": 1, "delta": "Reading" } }),
                    ),
                    Step::Chunk(
                        json!({ "event": { "type": "toolcall_start", "contentIndex": 2, "partial": partial } }),
                    ),
                    Step::Chunk(
                        json!({ "event": { "type": "toolcall_delta", "contentIndex": 2, "delta": "{\"path\":" } }),
                    ),
                    Step::Chunk(json!({ "event": { "type": "toolcall_end", "contentIndex": 2 } })),
                    Step::Reply(model_reply(
                        "Reading",
                        &[
                            ("c1", "read", json!({ "path": "a.rs" })),
                            ("c2", "mcp__docs__search", json!({ "q": "loop" })),
                        ],
                        "toolUse",
                    )),
                ]
            } else {
                vec![Step::Reply(model_reply("done\nAll good.", &[], "stop"))]
            }
        }
        HostPort::ToolExecute => match call.payload["toolCallId"].as_str() {
            Some("c1") => vec![
                Step::Chunk(
                    json!({ "partial": { "content": [{ "type": "text", "text": "scanning" }], "isError": false } }),
                ),
                Step::Reply(json!({
                    "content": [
                        { "type": "text", "text": "a.rs body" },
                        { "type": "image", "data": "iVBORw0KGgo=", "mimeType": "image/png" }
                    ],
                    "details": { "path": "a.rs", "whole": true },
                    "structuredContent": { "lines": 1, "files": ["a.rs"] },
                    "isError": false
                })),
            ],
            _ => vec![Step::Reply(second_tool_result.clone())],
        },
        _ => vec![],
    })
}

#[tokio::test]
async fn host_tools_and_host_transport_complete_a_two_turn_conversation() {
    let dir = tempdir().unwrap();
    let mut h = harness(dir.path(), two_call_turn_handler(tool_reply("search hit")));
    let (summary, events) = run(&mut h.lp, &Cancellation::new()).await;

    assert_eq!(summary.error, None);
    assert_eq!(summary.requests, 2);
    assert_eq!(summary.text, "done\nAll good.");
    assert_eq!(summary.usage.total_tokens, 32);
    assert!((summary.cost.unwrap() - 0.6).abs() < 1e-9);

    // No native tool ran: `read` has no file behind it, and the host ran each call.
    let executes = h.log.calls_of(HostPort::ToolExecute);
    assert_eq!(executes.len(), 2, "tools run one at a time, each once");
    assert_eq!(
        executes[0].payload,
        json!({ "toolCallId": "c1", "name": "read", "input": { "path": "a.rs" }, "early": false })
    );
    assert_eq!(executes[1].payload["name"], "mcp__docs__search");
    assert_eq!(executes[1].run_id, "run-1");

    // The model request carries the run's prompt, tools, model and options.
    let models = model_calls(&h.log);
    assert_eq!(models.len(), 2);
    let first = &models[0].payload;
    assert_eq!(first["systemPrompt"], "System prompt.");
    assert_eq!(
        first["model"],
        json!({ "provider": "bedrock", "id": "model-x", "api": "bedrock-converse-stream" })
    );
    assert_eq!(
        first["options"],
        json!({ "thinking": "high", "maxTokens": 2048, "promptCacheKey": "cache-k", "cacheRetention": "short" })
    );
    assert_eq!(first["tools"].as_array().unwrap().len(), 2);
    assert!(first["tools"][0].get("runner").is_none());

    // Turn 2 carries the history as it is: the host's assistant message untouched, then both results with their
    // image block, details and structured content unchanged.
    let reply_message = model_reply(
        "Reading",
        &[
            ("c1", "read", json!({ "path": "a.rs" })),
            ("c2", "mcp__docs__search", json!({ "q": "loop" })),
        ],
        "toolUse",
    )["message"]
        .clone();
    let history = message_values(&models[1]);
    assert_eq!(history.len(), 4);
    assert_eq!(history[1], reply_message);
    assert_eq!(history[2]["role"], "toolResult");
    assert_eq!(history[2]["toolCallId"], "c1");
    assert_eq!(history[2]["toolName"], "read");
    assert_eq!(history[2]["isError"], false);
    assert_eq!(
        history[2]["content"],
        json!([
            { "type": "text", "text": "a.rs body" },
            { "type": "image", "data": "iVBORw0KGgo=", "mimeType": "image/png" }
        ])
    );
    assert_eq!(
        history[2]["details"],
        json!({ "path": "a.rs", "whole": true })
    );
    assert_eq!(
        history[2]["structuredContent"],
        json!({ "lines": 1, "files": ["a.rs"] })
    );
    assert_eq!(history[3]["toolCallId"], "c2");
    assert_eq!(
        history[3]["content"],
        json!([{ "type": "text", "text": "search hit" }])
    );

    // Chunks surface in order: stream events of turn 1, the message, each tool with its update, then turn 2.
    let order: Vec<String> = events.iter().filter_map(label).collect();
    assert_eq!(
        order,
        vec![
            "update:text:Reading",
            "update:call:c1:read",
            "update:args:{\"path\":",
            "update:event:toolcall_end",
            "message_end",
            "tool_start:c1",
            "tool_update:c1:scanning",
            "tool_end:c1:false",
            "tool_start:c2",
            "tool_end:c2:false",
            "message_end",
        ]
    );
}

#[tokio::test]
async fn a_host_error_reply_becomes_an_error_result_the_model_sees() {
    let dir = tempdir().unwrap();
    let mut model_turn = 0;
    let mut h = harness(
        dir.path(),
        Box::new(move |call| match call.port {
            HostPort::ModelStream => {
                model_turn += 1;
                if model_turn == 1 {
                    vec![Step::Reply(model_reply(
                        "",
                        &[("c1", "read", json!({}))],
                        "toolUse",
                    ))]
                } else {
                    vec![Step::Reply(model_reply("done\nok", &[], "stop"))]
                }
            }
            _ => vec![Step::Fail("permission refused by the host")],
        }),
    );
    let (summary, events) = run(&mut h.lp, &Cancellation::new()).await;

    assert_eq!(summary.error, None);
    assert_eq!(summary.requests, 2);
    let history = message_values(&model_calls(&h.log)[1]);
    assert_eq!(history[2]["isError"], true);
    assert_eq!(
        history[2]["content"][0]["text"],
        "permission refused by the host"
    );
    assert!(
        events
            .iter()
            .filter_map(label)
            .any(|l| l == "tool_end:c1:true")
    );
}

#[tokio::test]
async fn a_malformed_tool_reply_becomes_an_error_result() {
    let dir = tempdir().unwrap();
    let mut model_turn = 0;
    let mut h = harness(
        dir.path(),
        Box::new(move |call| match call.port {
            HostPort::ModelStream => {
                model_turn += 1;
                if model_turn == 1 {
                    vec![Step::Reply(model_reply(
                        "",
                        &[("c1", "read", json!({}))],
                        "toolUse",
                    ))]
                } else {
                    vec![Step::Reply(model_reply("done\nok", &[], "stop"))]
                }
            }
            _ => vec![Step::Reply(json!({ "nonsense": true }))],
        }),
    );
    let (summary, _) = run(&mut h.lp, &Cancellation::new()).await;
    assert_eq!(summary.requests, 2);
    let history = message_values(&model_calls(&h.log)[1]);
    assert_eq!(history[2]["isError"], true);
}

fn terminate_handler(terminate_c1: bool, terminate_c2: bool) -> Handler {
    Box::new(move |call| match call.port {
        HostPort::ModelStream => vec![Step::Reply(model_reply(
            "",
            &[
                ("c1", "read", json!({})),
                ("c2", "mcp__docs__search", json!({})),
            ],
            "toolUse",
        ))],
        _ => {
            let terminate = if call.payload["toolCallId"] == "c1" {
                terminate_c1
            } else {
                terminate_c2
            };
            vec![Step::Reply(json!({
                "content": [{ "type": "text", "text": "ok" }], "isError": false, "terminate": terminate
            }))]
        }
    })
}

#[tokio::test]
async fn a_batch_where_every_result_terminates_ends_the_run_without_another_request() {
    let dir = tempdir().unwrap();
    let mut h = harness(dir.path(), terminate_handler(true, true));
    let (summary, _) = run(&mut h.lp, &Cancellation::new()).await;
    assert_eq!(summary.error, None);
    assert_eq!(summary.requests, 1);
    assert_eq!(model_calls(&h.log).len(), 1);
    let roles: Vec<Role> = h.lp.messages().iter().map(|m| m.role.clone()).collect();
    assert_eq!(
        roles,
        vec![
            Role::User,
            Role::Assistant,
            Role::ToolResult,
            Role::ToolResult
        ]
    );
}

#[tokio::test]
async fn a_batch_where_only_some_results_terminate_goes_on() {
    let dir = tempdir().unwrap();
    // The model answers the same tool turn forever unless the run stops: three requests exhaust the budget set below.
    let mut h = harness(dir.path(), terminate_handler(true, false));
    let _ = &h.queues;
    let cancel = Cancellation::new();
    let stop = cancel.clone();
    let log = h.log.clone();
    tokio::spawn(async move {
        while log.calls_of(HostPort::ModelStream).len() < 2 {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        stop.cancel();
    });
    let (summary, _) = run(&mut h.lp, &cancel).await;
    assert!(
        summary.requests >= 2,
        "a terminate on one call of two must not stop the run"
    );
}

#[tokio::test]
async fn a_terminating_batch_still_runs_a_queued_follow_up() {
    let dir = tempdir().unwrap();
    let mut model_turn = 0;
    let mut h = harness(
        dir.path(),
        Box::new(move |call| match call.port {
            HostPort::ModelStream => {
                model_turn += 1;
                if model_turn == 1 {
                    vec![Step::Reply(model_reply(
                        "",
                        &[("c1", "read", json!({}))],
                        "toolUse",
                    ))]
                } else {
                    vec![Step::Reply(model_reply(
                        "done\nafter follow-up",
                        &[],
                        "stop",
                    ))]
                }
            }
            _ => vec![Step::Reply(json!({
                "content": [{ "type": "text", "text": "ok" }], "isError": false, "terminate": true
            }))],
        }),
    );
    h.queues.push_follow_up("and then this".to_owned());
    let (summary, _) = run(&mut h.lp, &Cancellation::new()).await;
    assert_eq!(summary.requests, 2);
    let history = message_values(&model_calls(&h.log)[1]);
    assert_eq!(
        history.last().unwrap()["content"][0]["text"],
        "and then this"
    );
}

#[tokio::test]
async fn cancel_during_a_host_tool_sends_host_cancel_and_leaves_every_call_a_result() {
    let dir = tempdir().unwrap();
    let cancel = Cancellation::new();
    let on_tool = cancel.clone();
    let mut h = harness(
        dir.path(),
        Box::new(move |call| match call.port {
            HostPort::ModelStream => vec![Step::Reply(model_reply(
                "",
                &[
                    ("c1", "read", json!({})),
                    ("c2", "read", json!({})),
                    ("c3", "read", json!({})),
                ],
                "toolUse",
            ))],
            _ => {
                on_tool.cancel();
                vec![Step::Silent]
            }
        }),
    );
    let (summary, events) = run(&mut h.lp, &cancel).await;

    assert!(summary.cancelled);
    let executes = h.log.calls_of(HostPort::ToolExecute);
    assert_eq!(executes.len(), 1, "no call starts after the cancel");
    // Let the fake host drain the cancel frame.
    tokio::time::sleep(Duration::from_millis(50)).await;
    assert_eq!(
        *h.log.cancelled.lock().unwrap(),
        vec![executes[0].call_id.clone()]
    );
    let results: Vec<&AgentMessage> =
        h.lp.messages()
            .iter()
            .filter(|m| m.role == Role::ToolResult)
            .collect();
    assert_eq!(
        results
            .iter()
            .map(|m| m.tool_call_id.clone().unwrap())
            .collect::<Vec<_>>(),
        vec!["c1", "c2", "c3"]
    );
    assert!(results.iter().all(|m| m.is_error == Some(true)));
    let ends: Vec<String> = events
        .iter()
        .filter_map(label)
        .filter(|l| l.starts_with("tool_end"))
        .collect();
    assert_eq!(
        ends,
        vec!["tool_end:c1:true", "tool_end:c2:true", "tool_end:c3:true"]
    );
}

#[tokio::test]
async fn a_rate_limit_reply_retries_the_model_request_after_the_hosts_delay() {
    let dir = tempdir().unwrap();
    let mut model_turn = 0;
    let mut h = harness(
        dir.path(),
        Box::new(move |_| {
            model_turn += 1;
            if model_turn == 1 {
                vec![Step::Reply(json!({
                    "message": { "role": "assistant", "content": [], "stopReason": "error" },
                    "normalized": {
                        "text": "", "toolCalls": [], "stopReason": "error",
                        "usage": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0 },
                        "errorKind": "rate_limit", "errorMessage": "429", "retryAfterMs": 20
                    }
                }))]
            } else {
                vec![Step::Reply(model_reply("done\nok", &[], "stop"))]
            }
        }),
    );
    let (summary, _) = run(&mut h.lp, &Cancellation::new()).await;
    assert_eq!(summary.error, None);
    assert_eq!(summary.requests, 1, "the failed attempt is not a request");
    assert_eq!(model_calls(&h.log).len(), 2);
}

#[tokio::test]
async fn another_error_kind_ends_the_run_with_the_hosts_message() {
    let dir = tempdir().unwrap();
    let mut h = harness(
        dir.path(),
        Box::new(|_| {
            vec![Step::Reply(json!({
                "message": { "role": "assistant", "content": [], "stopReason": "error" },
                "normalized": {
                    "text": "", "toolCalls": [], "stopReason": "error",
                    "usage": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0 },
                    "errorKind": "auth", "errorMessage": "bad credentials"
                }
            }))]
        }),
    );
    let (summary, _) = run(&mut h.lp, &Cancellation::new()).await;
    assert_eq!(summary.error.as_deref(), Some("bad credentials"));
    assert_eq!(model_calls(&h.log).len(), 1);
}

#[tokio::test]
async fn the_first_host_chunk_warms_the_stagger_key_for_waiting_siblings() {
    let dir = tempdir().unwrap();
    let mut h = harness(
        dir.path(),
        Box::new(|call| match call.port {
            HostPort::ModelStream => vec![
                Step::Chunk(
                    json!({ "event": { "type": "text_delta", "contentIndex": 0, "delta": "x" } }),
                ),
                Step::Silent,
            ],
            _ => vec![],
        }),
    );
    h.lp.set_prefix_stagger(Some(PrefixStaggerConfig {
        ttl_ms: 60_000,
        max_wait_ms: 5_000,
    }));
    let stagger = h.stagger.clone();
    let log = h.log.clone();
    let cancel = Cancellation::new();
    let stop = cancel.clone();
    let follower = tokio::spawn(async move {
        while log.calls_of(HostPort::ModelStream).is_empty() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
        let started = Instant::now();
        let permit = stagger
            .acquire(
                Some("cache-k"),
                Duration::from_secs(60),
                Some(Duration::from_secs(5)),
                &Cancellation::new(),
            )
            .await;
        let waited = started.elapsed();
        stop.cancel();
        (permit.is_ok(), waited)
    });
    let _ = run(&mut h.lp, &cancel).await;
    let (ok, waited) = follower.await.unwrap();
    assert!(ok);
    assert!(
        waited < Duration::from_secs(2),
        "the follower waited {waited:?} for a warm key"
    );
}

#[tokio::test]
async fn the_pool_serves_a_start_request_with_host_tools_and_host_model_and_allows_hooks() {
    use crate::pool::AgentPool;

    let dir = tempdir().unwrap();
    let (tx, mut rx) = mpsc::unbounded_channel();
    let pool = AgentPool::new(1, 1, Some(reqwest::Client::new()), tx).unwrap();
    let mut run_lease = lease(dir.path());
    run_lease.hooks = "on".to_owned();
    let mut tools: Vec<RunToolDeclaration> = vec![declaration("read").into()];
    tools[0].runner = ToolRunner::Host;
    pool.handle_command(PoolCommand::StartRun {
        run: Box::new(StartRunRequest {
            run_id: "run-1".to_owned(),
            lease: run_lease,
            system_prompt: "p".to_owned(),
            initial_messages: vec![AgentMessage::user("go")],
            history_messages: None,
            tools,
            endpoint: endpoint(),
            model_transport: ModelTransportKind::Host,
            host_model: Some(ModelRef {
                provider: "bedrock".to_owned(),
                id: "model-x".to_owned(),
                api: "bedrock-converse-stream".to_owned(),
            }),
            thinking: None,
            max_requests: 5,
            session_dir: None,
            session_id: None,
            goal: None,
            auto_compact_tokens: None,
            prefix_stagger: None,
            texts: Default::default(),
        }),
    });
    let mut turn = 0;
    let settled = loop {
        match tokio::time::timeout(Duration::from_secs(10), rx.recv())
            .await
            .unwrap()
            .unwrap()
        {
            PoolEvent::HostCall(call) => {
                let result = match call.port {
                    HostPort::ModelStream => {
                        turn += 1;
                        if turn == 1 {
                            model_reply("", &[("c1", "read", json!({}))], "toolUse")
                        } else {
                            model_reply("done\nok", &[], "stop")
                        }
                    }
                    _ => tool_reply("body"),
                };
                pool.handle_command(PoolCommand::HostReply(HostReply {
                    call_id: call.call_id,
                    result: Ok(result),
                }));
            }
            PoolEvent::RunSettled {
                error,
                requests,
                text,
                ..
            } => break (error, requests, text),
            _ => {}
        }
    };
    assert_eq!(settled, (None, 2, "done\nok".to_owned()));
}
