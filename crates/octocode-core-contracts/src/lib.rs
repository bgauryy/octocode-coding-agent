//! Core serializable wire and domain contracts for the Octocode Rust agentic
//! runtime (`octocode-core`), session v3 JSONL transcripts, and the parallel subagent
//! pool.

#![cfg_attr(
    not(test),
    warn(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_possible_wrap
    )
)]
#![deny(clippy::print_stdout, clippy::print_stderr)]

pub mod events;
pub mod host;
pub mod messages;
pub mod rpc;
pub mod session;

#[cfg(test)]
mod tests {
    use crate::events::{AgentLoopEvent, AssistantDelta};
    use crate::messages::{
        AgentMessage, ModelEndpointConfig, ProviderWireApi, QueueDrainMode, TokenUsage,
        ToolDeclaration,
    };
    use crate::rpc::{
        LoopTexts, ModelTransportKind, PoolCommand, PoolEvent, PrefixStaggerConfig,
        RunCapabilityLease, RunToolDeclaration, StartRunRequest, ToolRunner,
    };
    use crate::session::{CURRENT_SESSION_VERSION, SessionEntry, SessionHeader};
    use serde_json::json;
    use std::collections::BTreeMap;

    #[test]
    fn session_v3_header_and_entries_match_typescript_wire_format() -> Result<(), serde_json::Error>
    {
        let header = SessionHeader::new(
            "0196ed00-1111-7000-8000-000000000001".to_owned(),
            "2026-12-01T12:00:00.000Z".to_owned(),
            "/Users/dev/repo".to_owned(),
            None,
        );
        let json_line = serde_json::to_string(&header)?;
        assert!(json_line.contains("\"type\":\"session\""));
        assert!(json_line.contains("\"version\":3"));
        assert_eq!(header.version, CURRENT_SESSION_VERSION);

        let entry = SessionEntry::Message {
            id: "a1b2c3d4".to_owned(),
            parent_id: None,
            timestamp: "2026-12-01T12:00:01.000Z".to_owned(),
            message: json!({ "role": "user", "content": "Inspect core" }),
            origin: Some("typed".to_owned()),
            billing: None,
        };
        let encoded = serde_json::to_string(&entry)?;
        let decoded: SessionEntry = serde_json::from_str(&encoded)?;
        assert_eq!(decoded.id(), "a1b2c3d4");
        assert_eq!(decoded.parent_id(), None);
        Ok(())
    }

    #[test]
    fn start_run_reads_the_policy_fields_ts_sends_and_defaults_them_when_absent()
    -> Result<(), serde_json::Error> {
        let base = json!({
            "runId": "r-1",
            "lease": {
                "runId": "r-1", "agentId": "a", "cwd": "/tmp", "readOnly": true, "lean": false,
                "hooks": "off", "permissionMode": "full", "permissionGrants": [],
                "localResearchPreauthorized": true, "allowedScratchRoots": [], "allowedWriteRoots": []
            },
            "systemPrompt": "s",
            "initialMessages": [],
            "endpoint": {
                "api": "anthropic-messages", "url": "http://x", "model": "m", "provider": "p"
            },
            "maxRequests": 0
        });
        let bare: StartRunRequest = serde_json::from_value(base.clone())?;
        assert_eq!(bare.max_requests, 0);
        assert_eq!(bare.auto_compact_tokens, None);
        assert_eq!(bare.prefix_stagger, None);
        assert_eq!(bare.texts, LoopTexts::default());

        let mut full = base;
        full["autoCompactTokens"] = json!(115_200);
        full["prefixStagger"] = json!({ "ttlMs": 300_000, "maxWaitMs": 20_000 });
        full["texts"] = json!({ "budgetWrapUp": "w", "truncatedTurn": "t", "unknownTool": "u" });
        let read: StartRunRequest = serde_json::from_value(full)?;
        assert_eq!(read.auto_compact_tokens, Some(115_200));
        assert_eq!(
            read.prefix_stagger,
            Some(PrefixStaggerConfig {
                ttl_ms: 300_000,
                max_wait_ms: 20_000
            })
        );
        assert_eq!(read.texts.unknown_tool.as_deref(), Some("u"));
        Ok(())
    }

    #[test]
    fn start_run_tools_and_transport_default_to_native_and_direct_and_read_host()
    -> Result<(), serde_json::Error> {
        let mut start = json!({
            "runId": "r-1",
            "lease": {
                "runId": "r-1", "agentId": "a", "cwd": "/tmp", "readOnly": false, "lean": false,
                "hooks": "off", "permissionMode": "full", "permissionGrants": [],
                "localResearchPreauthorized": false, "allowedScratchRoots": [], "allowedWriteRoots": []
            },
            "systemPrompt": "s",
            "initialMessages": [],
            "tools": [
                { "name": "read", "description": "d", "parameters": { "type": "object" } },
                { "name": "mcp__x__y", "description": "d", "parameters": { "type": "object" }, "runner": "host" }
            ],
            "endpoint": { "api": "anthropic-messages", "url": "http://x", "model": "m", "provider": "p" }
        });
        let bare: StartRunRequest = serde_json::from_value(start.clone())?;
        assert_eq!(bare.model_transport, ModelTransportKind::Direct);
        assert_eq!(bare.host_model, None);
        assert_eq!(bare.thinking, None);
        assert_eq!(bare.tools[0].runner, ToolRunner::Native);
        assert_eq!(bare.tools[1].runner, ToolRunner::Host);
        assert_eq!(bare.tools[1].declaration.name, "mcp__x__y");

        start["modelTransport"] = json!("host");
        start["hostModel"] =
            json!({ "provider": "bedrock", "id": "m", "api": "bedrock-converse-stream" });
        start["thinking"] = json!("high");
        let host: StartRunRequest = serde_json::from_value(start)?;
        assert_eq!(host.model_transport, ModelTransportKind::Host);
        assert_eq!(host.thinking.as_deref(), Some("high"));
        assert_eq!(
            host.host_model.as_ref().map(|model| model.api.as_str()),
            Some("bedrock-converse-stream")
        );
        // The wire form stays flat: the runner sits beside the declaration's own fields.
        let wire = serde_json::to_value(&host.tools[1])?;
        assert_eq!(wire["runner"], "host");
        assert_eq!(wire["name"], "mcp__x__y");
        let _: RunToolDeclaration = serde_json::from_value(wire)?;
        Ok(())
    }

    #[test]
    fn round_trips_pool_and_host_rpc_envelopes() -> Result<(), serde_json::Error> {
        let endpoint = ModelEndpointConfig {
            api: ProviderWireApi::AnthropicMessages,
            url: "https://api.anthropic.com/v1/messages".to_owned(),
            model: "claude-sonnet-4-5".to_owned(),
            provider: "anthropic".to_owned(),
            headers: BTreeMap::new(),
            max_tokens: Some(8192),
            temperature: None,
            prompt_cache_key: None,
            cache_retention: Some("short".to_owned()),
        };

        let pool_cmd = PoolCommand::StartRun {
            run: Box::new(StartRunRequest {
                run_id: "r-1".to_owned(),
                lease: RunCapabilityLease {
                    run_id: "r-1".to_owned(),
                    agent_id: "researcher-01".to_owned(),
                    cwd: "/tmp/repo".to_owned(),
                    read_only: true,
                    lean: false,
                    hooks: "off".to_owned(),
                    permission_mode: "full".to_owned(),
                    permission_grants: vec![],
                    local_research_preauthorized: true,
                    allowed_scratch_roots: vec![],
                    allowed_write_roots: vec![],
                },
                system_prompt: "Investigate.".to_owned(),
                initial_messages: vec![
                    AgentMessage::user("Check loop").with_timestamp(1_700_000_000_000),
                ],
                tools: vec![
                    ToolDeclaration {
                        name: "read".to_owned(),
                        description: "Read file".to_owned(),
                        parameters: json!({"type": "object"}),
                        read_only_hint: true,
                    }
                    .into(),
                    RunToolDeclaration {
                        declaration: ToolDeclaration {
                            name: "mcp__docs__search".to_owned(),
                            description: "Search docs".to_owned(),
                            parameters: json!({"type": "object"}),
                            read_only_hint: false,
                        },
                        runner: ToolRunner::Host,
                    },
                ],
                endpoint: endpoint.clone(),
                model_transport: ModelTransportKind::Host,
                host_model: None,
                history_messages: None,
                thinking: Some("high".to_owned()),
                max_requests: 60,
                session_dir: Some("/tmp/scratch/session".to_owned()),
                session_id: Some("researcher-01".to_owned()),
                goal: Some("audit loop".to_owned()),
                auto_compact_tokens: Some(115_200),
                prefix_stagger: Some(PrefixStaggerConfig {
                    ttl_ms: 300_000,
                    max_wait_ms: 20_000,
                }),
                texts: LoopTexts {
                    budget_wrap_up: Some("wrap up".to_owned()),
                    truncated_turn: Some("cut {tool}".to_owned()),
                    unknown_tool: None,
                },
            }),
        };
        let s = serde_json::to_string(&pool_cmd)?;
        let parsed_cmd: PoolCommand = serde_json::from_str(&s)?;
        assert_eq!(parsed_cmd, pool_cmd);

        let ev = AgentLoopEvent::MessageUpdate {
            turn: 1,
            delta: AssistantDelta::Text {
                delta: "Hello".to_owned(),
            },
        };
        let es = serde_json::to_string(&ev)?;
        let parsed_ev: AgentLoopEvent = serde_json::from_str(&es)?;
        assert_eq!(parsed_ev, ev);

        let settled = PoolEvent::RunSettled {
            run_id: "r-1".to_owned(),
            text: "done\nChecked.".to_owned(),
            outcome: Some("done".to_owned()),
            usage: TokenUsage {
                input: 10,
                output: 5,
                cache_read: 0,
                cache_write: 0,
                total_tokens: 15,
            }
            .add(TokenUsage {
                input: 2,
                output: 3,
                cache_read: 0,
                cache_write: 0,
                total_tokens: 5,
            }),
            error: None,
            requests: 1,
            exposed: false,
            cancelled: false,
            session_file: Some("/tmp/scratch/session/2026_researcher-01.jsonl".to_owned()),
        };
        let ss = serde_json::to_string(&settled)?;
        let parsed_settled: PoolEvent = serde_json::from_str(&ss)?;
        assert_eq!(parsed_settled, settled);
        Ok(())
    }

    #[test]
    fn steer_and_follow_up_commands_use_the_ts_wire_names() -> Result<(), serde_json::Error> {
        let steer: PoolCommand =
            serde_json::from_str(r#"{"type":"steer","runId":"r-1","content":"wrap up"}"#)?;
        assert_eq!(
            steer,
            PoolCommand::Steer {
                run_id: "r-1".to_owned(),
                content: "wrap up".to_owned()
            }
        );
        let follow_up = PoolCommand::FollowUp {
            run_id: "r-2".to_owned(),
            content: "and C".to_owned(),
        };
        let wire = serde_json::to_value(&follow_up)?;
        assert_eq!(
            wire,
            json!({"type": "follow_up", "runId": "r-2", "content": "and C"})
        );
        assert_eq!(serde_json::from_value::<PoolCommand>(wire)?, follow_up);
        Ok(())
    }

    #[test]
    fn queue_mode_wire_api_lease_and_ts_session_entries_round_trip() -> Result<(), serde_json::Error>
    {
        let m1: QueueDrainMode = serde_json::from_str("\"one\"")?;
        let m2: QueueDrainMode = serde_json::from_str("\"one-at-a-time\"")?;
        assert_eq!(m1, QueueDrainMode::One);
        assert_eq!(m2, QueueDrainMode::One);
        assert_eq!(
            serde_json::to_string(&QueueDrainMode::One)?,
            "\"one-at-a-time\""
        );

        let g1: ProviderWireApi = serde_json::from_str("\"google-gemini\"")?;
        let g2: ProviderWireApi = serde_json::from_str("\"google-generative-ai\"")?;
        assert_eq!(g1, ProviderWireApi::GoogleGemini);
        assert_eq!(g2, ProviderWireApi::GoogleGemini);

        for raw in [
            json!({"type":"thinking_level_change","id":"t1","parentId":null,"timestamp":"2026-12-01T00:00:00Z","thinkingLevel":"high"}),
            json!({"type":"model_change","id":"m1","parentId":"t1","timestamp":"2026-12-01T00:00:01Z","provider":"anthropic","modelId":"claude-sonnet-4-5"}),
            json!({"type":"branch_summary","id":"b1","parentId":"m1","timestamp":"2026-12-01T00:00:02Z","fromId":"t1","summary":"Branched context"}),
            json!({"type":"label","id":"l1","parentId":"b1","timestamp":"2026-12-01T00:00:03Z","targetId":"m1","label":"checkpoint"}),
            json!({"type":"usage","id":"u1","parentId":"l1","timestamp":"2026-12-01T00:00:04Z","source":"classifier","usage":{"totalTokens":42}}),
            json!({"type":"future_ts_entry_v4","id":"f1","parentId":"u1","timestamp":"2026-12-01T00:00:05Z","extra":true}),
        ] {
            let parsed: SessionEntry = serde_json::from_value(raw.clone())?;
            assert_eq!(parsed.id(), raw["id"].as_str().unwrap_or(""));
            let back = serde_json::to_value(&parsed)?;
            assert_eq!(back["type"], raw["type"]);
        }
        Ok(())
    }
    fn message_fixture(name: &str) -> Result<serde_json::Value, Box<dyn std::error::Error>> {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("fixtures/messages")
            .join(format!("{name}.ndjson"));
        let raw = std::fs::read_to_string(&path)?;
        let line = raw.lines().next().ok_or("empty fixture")?;
        Ok(serde_json::from_str(line)?)
    }

    #[test]
    fn typescript_messages_round_trip_unchanged_and_expose_what_the_loop_reads()
    -> Result<(), Box<dyn std::error::Error>> {
        use crate::messages::{ContentBlock, Role};
        let mut seen = 0;
        for entry in std::fs::read_dir(
            std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("fixtures/messages"),
        )? {
            let path = entry?.path();
            let raw = std::fs::read_to_string(&path)?;
            for line in raw.lines() {
                let value: serde_json::Value = serde_json::from_str(line)?;
                let message: AgentMessage = serde_json::from_value(value.clone())
                    .map_err(|error| format!("{}: {error}", path.display()))?;
                assert_eq!(
                    serde_json::to_value(&message)?,
                    value,
                    "{} changes on re-encode",
                    path.display()
                );
                seen += 1;
            }
        }
        assert_eq!(seen, 5);

        let user: AgentMessage = serde_json::from_value(message_fixture("user")?)?;
        assert_eq!(user.role, Role::User);
        assert_eq!(user.text(), "What does this screenshot show?");
        assert!(matches!(user.blocks()[1], ContentBlock::Other(_)));
        assert_eq!(user.timestamp(), Some(1_764_590_400_000));

        let assistant: AgentMessage = serde_json::from_value(message_fixture("assistant")?)?;
        assert_eq!(assistant.text(), "Reading the two files now.");
        assert_eq!(
            assistant.thinking().as_deref(),
            Some("I should read both files.")
        );
        let calls = assistant.tool_calls();
        assert_eq!(
            calls.iter().map(|c| c.id.as_str()).collect::<Vec<_>>(),
            ["toolu_01", "toolu_02"]
        );
        assert_eq!(calls[0].name, "read");
        assert_eq!(calls[1].arguments, json!({"command": "ls", "timeout": 5}));
        assert_eq!(assistant.stop_reason(), Some("toolUse"));
        let usage = assistant.usage();
        assert_eq!(
            (
                usage.input,
                usage.output,
                usage.cache_read,
                usage.cache_write,
                usage.total_tokens
            ),
            (1200, 85, 1000, 20, 2305)
        );
        let ContentBlock::Thinking(thought) = &assistant.blocks()[0] else {
            return Err("first block is not thinking".into());
        };
        assert_eq!(
            thought.extra.get("thinkingSignature"),
            Some(&json!("EqQBCkYIBxgCKkDsig=="))
        );

        let result: AgentMessage = serde_json::from_value(message_fixture("tool-result")?)?;
        assert_eq!(result.role, Role::ToolResult);
        assert_eq!(result.text(), "fn main() {}");
        assert_eq!(result.tool_call_id.as_deref(), Some("toolu_01"));
        assert_eq!(result.is_error, Some(false));
        assert_eq!(
            result.details(),
            Some(&json!({"path": "src/main.rs", "whole": true}))
        );
        assert!(result.extra.contains_key("structuredContent"));

        let system: AgentMessage = serde_json::from_value(message_fixture("system")?)?;
        assert_eq!(system.role, Role::System);
        assert_eq!(system.text(), "You are a research agent.");

        let custom: AgentMessage = serde_json::from_value(message_fixture("custom")?)?;
        assert_eq!(custom.role, Role::Custom);
        assert_eq!(custom.text(), "verify finished");
        Ok(())
    }

    #[test]
    fn unknown_roles_blocks_and_fields_survive_a_round_trip() -> Result<(), serde_json::Error> {
        use crate::messages::{ContentBlock, Role};
        let value = json!({
            "role": "bashExecution",
            "command": "ls",
            "content": [
                { "type": "audio", "data": "AAAA", "format": "wav" },
                { "type": "text", "text": 7 },
                { "type": "toolCall", "id": "x" },
                { "type": "text", "text": "kept", "annotations": [{ "kind": "a" }] }
            ],
            "futureField": { "nested": [1, 2, 3] }
        });
        let message: AgentMessage = serde_json::from_value(value.clone())?;
        assert_eq!(message.role, Role::Other("bashExecution".to_owned()));
        assert!(matches!(message.blocks()[0], ContentBlock::Other(_)));
        assert!(matches!(message.blocks()[1], ContentBlock::Other(_)));
        assert!(matches!(message.blocks()[2], ContentBlock::Other(_)));
        assert_eq!(message.text(), "kept");
        assert!(message.tool_calls().is_empty());
        assert_eq!(serde_json::to_value(&message)?, value);

        let bare = json!({ "role": "branchSummary", "summary": "s", "content": null });
        let message: AgentMessage = serde_json::from_value(bare.clone())?;
        assert_eq!(serde_json::to_value(&message)?, bare);
        Ok(())
    }

    #[test]
    fn messages_rust_creates_serialize_in_the_typescript_shape() -> Result<(), serde_json::Error> {
        use crate::messages::ToolCall;
        let call = ToolCall {
            id: "c1".to_owned(),
            name: "read".to_owned(),
            arguments: json!({"path": "a"}),
        };
        let assistant = AgentMessage::assistant(
            "hi",
            Some("hm"),
            std::slice::from_ref(&call),
            TokenUsage {
                input: 3,
                output: 4,
                cache_read: 1,
                cache_write: 2,
                total_tokens: 10,
            },
            "toolUse",
        );
        let value = serde_json::to_value(&assistant)?;
        assert_eq!(value["role"], "assistant");
        assert_eq!(value["stopReason"], "toolUse");
        assert_eq!(value["usage"]["totalTokens"], 10);
        assert_eq!(value["usage"]["cost"]["total"], 0);
        assert_eq!(value["content"][0]["type"], "thinking");
        assert_eq!(value["content"][2]["type"], "toolCall");
        assert!(value["timestamp"].is_u64());
        let back: AgentMessage = serde_json::from_value(value)?;
        assert_eq!(back.tool_calls(), vec![call]);

        let result = AgentMessage::tool_result("c1", "read", "out", true, Some(json!({"k": 1})));
        let value = serde_json::to_value(&result)?;
        assert_eq!(value["role"], "toolResult");
        assert_eq!(value["toolCallId"], "c1");
        assert_eq!(value["isError"], true);
        assert_eq!(value["details"], json!({"k": 1}));
        assert_eq!(value["content"], json!([{ "type": "text", "text": "out" }]));
        Ok(())
    }
}
