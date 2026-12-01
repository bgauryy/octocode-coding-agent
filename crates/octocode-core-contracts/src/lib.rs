//! Core serializable wire and domain contracts for the Octocode Rust agentic
//! runtime (`octocode-core`), session v3 JSONL transcripts, parallel subagent
//! pool, and Node TUI RPC bridge.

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
        HostRpcCommand, InitSessionRequest, PoolCommand, PoolEvent, RunCapabilityLease,
        StartRunRequest,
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
                initial_messages: vec![AgentMessage::User {
                    content: "Check loop".to_owned(),
                    timestamp: Some(1_700_000_000_000),
                }],
                tools: vec![ToolDeclaration {
                    name: "read".to_owned(),
                    description: "Read file".to_owned(),
                    parameters: json!({"type": "object"}),
                    read_only_hint: true,
                }],
                endpoint: endpoint.clone(),
                max_requests: 60,
                session_dir: Some("/tmp/scratch/session".to_owned()),
                session_id: Some("researcher-01".to_owned()),
                goal: Some("audit loop".to_owned()),
            }),
        };
        let s = serde_json::to_string(&pool_cmd)?;
        let parsed_cmd: PoolCommand = serde_json::from_str(&s)?;
        assert_eq!(parsed_cmd, pool_cmd);

        let host_cmd = HostRpcCommand::InitSession {
            init: Box::new(InitSessionRequest {
                session_id: "sess-1".to_owned(),
                cwd: "/tmp/repo".to_owned(),
                session_dir: "/tmp/sessions".to_owned(),
                system_prompt: "Main agent.".to_owned(),
                endpoint,
                tools: vec![],
                early_start: true,
                steering_mode: QueueDrainMode::All,
                follow_up_mode: QueueDrainMode::All,
            }),
        };
        let hs = serde_json::to_string(&host_cmd)?;
        let parsed_host: HostRpcCommand = serde_json::from_str(&hs)?;
        assert_eq!(parsed_host, host_cmd);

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
}
