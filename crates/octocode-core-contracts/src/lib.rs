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

pub mod change_notice;
pub mod events;
pub mod gate;
pub mod host;
pub mod messages;
pub mod rpc;
pub mod session;
pub mod status_widgets;
pub mod task_callbacks;
pub mod team_route;

#[cfg(test)]
mod coordination_tests;

#[cfg(test)]
mod tests {
    use crate::events::{AgentLoopEvent, AssistantDelta};
    use crate::host::ModelRef;
    use crate::messages::{AgentMessage, ModelEndpointConfig, QueueDrainMode, TokenUsage};
    use crate::rpc::{
        CacheFacts, CacheStartConfig, LoopTexts, PoolCommand, PoolEvent, PrefixMove,
        PrefixStaggerConfig, RunCapabilityLease, StartRunRequest,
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
            "endpoint": { "model": "m", "provider": "p" },
            "hostModel": { "provider": "p", "id": "m", "api": "anthropic-messages" }
        });
        let bare: StartRunRequest = serde_json::from_value(base.clone())?;
        assert_eq!(bare.prefix_stagger, None);
        assert_eq!(bare.texts, LoopTexts::default());

        let mut full = base;
        full["prefixStagger"] = json!({ "ttlMs": 300_000, "maxWaitMs": 20_000 });
        full["texts"] = json!({ "truncatedTurn": "t", "unknownTool": "u" });
        let read: StartRunRequest = serde_json::from_value(full)?;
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
    fn start_run_reads_the_host_model_extras() -> Result<(), serde_json::Error> {
        let mut start = json!({
            "runId": "r-1",
            "lease": {
                "runId": "r-1", "agentId": "a", "cwd": "/tmp", "readOnly": false, "lean": false,
                "hooks": "off", "permissionMode": "full", "permissionGrants": [],
                "localResearchPreauthorized": false, "allowedScratchRoots": [], "allowedWriteRoots": []
            },
            "endpoint": { "model": "m", "provider": "p" }
        });
        // The host's model is required: a request without it is refused, never run on a guessed api.
        assert!(serde_json::from_value::<StartRunRequest>(start.clone()).is_err());

        start["hostModel"] =
            json!({ "provider": "bedrock", "id": "m", "api": "bedrock-converse-stream" });
        let bare: StartRunRequest = serde_json::from_value(start.clone())?;
        assert_eq!(bare.thinking, None);
        start["thinking"] = json!("high");
        let host: StartRunRequest = serde_json::from_value(start)?;
        assert_eq!(host.thinking.as_deref(), Some("high"));
        assert_eq!(host.host_model.api, "bedrock-converse-stream");
        Ok(())
    }

    #[test]
    fn round_trips_pool_and_host_rpc_envelopes() -> Result<(), serde_json::Error> {
        let endpoint = ModelEndpointConfig {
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
                endpoint: endpoint.clone(),
                host_model: ModelRef {
                    provider: "anthropic".to_owned(),
                    id: "claude-sonnet-4-5".to_owned(),
                    api: "anthropic-messages".to_owned(),
                },
                thinking: Some("high".to_owned()),
                session_id: Some("researcher-01".to_owned()),
                prefix_stagger: Some(PrefixStaggerConfig {
                    ttl_ms: 300_000,
                    max_wait_ms: 20_000,
                }),
                cache: Some(CacheStartConfig {
                    lifetime_ms: Some(300_000),
                    prior: Some(CacheFacts {
                        provider: "anthropic".to_owned(),
                        model: "claude-sonnet".to_owned(),
                        cache_key: Some("key-1".to_owned()),
                        lifetime_ms: Some(300_000),
                        request_at_ms: 1_700_000_000_000,
                        prompt_tokens: 41_000,
                        cache_read_tokens: 40_000,
                        cache_write_tokens: 1_000,
                        requests: 3,
                        reported_cache: true,
                        prefix_moved: Some(PrefixMove::Compaction),
                    }),
                }),
                texts: LoopTexts {
                    truncated_turn: Some("cut {tool}".to_owned()),
                    unknown_tool: None,
                },
                host_turns: None,
                lane: Default::default(),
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
            overloaded: false,
            session_file: Some("/tmp/scratch/session/2026_researcher-01.jsonl".to_owned()),
            cache: Some(CacheFacts {
                provider: "anthropic".to_owned(),
                model: "claude-sonnet".to_owned(),
                request_at_ms: 1_700_000_100_000,
                prompt_tokens: 42_000,
                cache_read_tokens: 41_000,
                requests: 4,
                reported_cache: true,
                ..CacheFacts::default()
            }),
        };
        let ss = serde_json::to_string(&settled)?;
        assert!(!ss.contains("overloaded"), "an admitted run omits the flag");
        let parsed_settled: PoolEvent = serde_json::from_str(&ss)?;
        assert_eq!(parsed_settled, settled);

        let refused: PoolEvent = serde_json::from_str(
            r#"{"type":"run_settled","runId":"r-2","text":"","usage":{"input":0,"output":0,"cacheRead":0,"cacheWrite":0,"totalTokens":0},"error":"full","requests":0,"overloaded":true}"#,
        )?;
        assert!(matches!(
            refused,
            PoolEvent::RunSettled {
                overloaded: true,
                ..
            }
        ));
        assert!(serde_json::to_string(&refused)?.contains(r#""overloaded":true"#));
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
                content: "wrap up".to_owned(),
                tool_choice: None,
            }
        );
        let last_word: PoolCommand = serde_json::from_str(
            r#"{"type":"steer","runId":"r-1","content":"answer now","toolChoice":"none"}"#,
        )?;
        assert_eq!(
            last_word,
            PoolCommand::Steer {
                run_id: "r-1".to_owned(),
                content: "answer now".to_owned(),
                tool_choice: Some(crate::host::ToolChoice::None),
            }
        );
        assert_eq!(
            serde_json::to_value(&last_word)?,
            json!({"type": "steer", "runId": "r-1", "content": "answer now", "toolChoice": "none"})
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
