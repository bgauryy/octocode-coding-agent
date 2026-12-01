//! Core Rust agentic event loop, interactive RPC session controller, and
//! 1..=256 parallel subagent pool.

#![cfg_attr(
    not(test),
    warn(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_possible_wrap
    )
)]
#![deny(clippy::print_stdout, clippy::print_stderr)]

pub mod pool;
pub mod queues;
pub mod rpc_server;
pub mod session_loop;

#[cfg(test)]
mod tests {
    use crate::pool::AgentPool;
    use crate::rpc_server::RpcSessionController;
    use octocode_core_contracts::events::AgentLoopEvent;
    use octocode_core_contracts::messages::{
        AgentMessage, ModelEndpointConfig, ProviderWireApi, QueueDrainMode,
    };
    use octocode_core_contracts::rpc::{
        HostRpcCommand, HostRpcEvent, InitSessionRequest, PoolCommand, PoolEvent,
        RunCapabilityLease, StartRunRequest,
    };
    use octocode_core_session::transcript::load_session_file;
    use serde_json::Value;
    use std::collections::BTreeMap;
    use std::fs;
    use std::path::Path;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use tempfile::tempdir;
    use tokio::sync::mpsc;
    use wiremock::matchers::{method, path};
    use wiremock::{Mock, MockServer, Request, Respond, ResponseTemplate};

    struct MultiTurnResponder {
        hits: Arc<AtomicUsize>,
    }

    impl Respond for MultiTurnResponder {
        fn respond(&self, request: &Request) -> ResponseTemplate {
            self.hits.fetch_add(1, Ordering::SeqCst);
            let body: Value = serde_json::from_slice(&request.body).unwrap_or_default();
            let has_tool_result = body["messages"].as_array().is_some_and(|msgs| {
                msgs.iter().any(|m| {
                    m["content"]
                        .as_array()
                        .is_some_and(|c| c.iter().any(|b| b["type"] == "tool_result"))
                })
            });
            let sse = if has_tool_result {
                concat!(
                    "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":80,\"cache_read_input_tokens\":60,\"cache_creation_input_tokens\":0}}}\n\n",
                    "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"done\\nVerified target.txt successfully.\"}}\n\n",
                    "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":12}}\n\n"
                )
            } else {
                concat!(
                    "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":40,\"cache_read_input_tokens\":0,\"cache_creation_input_tokens\":40}}}\n\n",
                    "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"call_read_1\",\"name\":\"read\"}}\n\n",
                    "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"path\\\":\\\"target.txt\\\"}\"}}\n\n",
                    "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
                    "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":15}}\n\n"
                )
            };
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .set_body_string(sse)
        }
    }

    #[tokio::test]
    async fn executes_100_concurrent_multi_turn_subagents_with_speculative_early_read_and_v3_jsonl()
    {
        let server = MockServer::start().await;
        let hits = Arc::new(AtomicUsize::new(0));
        Mock::given(method("POST"))
            .and(path("/v1/messages"))
            .respond_with(MultiTurnResponder {
                hits: Arc::clone(&hits),
            })
            .mount(&server)
            .await;

        let dir = tempdir().unwrap();
        fs::write(dir.path().join("target.txt"), "hello from rust core\n").unwrap();
        let sess_dir = dir.path().join("sessions");

        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let pool = AgentPool::new(64, 8, Some(http), tx).unwrap();

        let endpoint = ModelEndpointConfig {
            api: ProviderWireApi::AnthropicMessages,
            url: format!("{}/v1/messages", server.uri()),
            model: "claude-sonnet-4-5".to_owned(),
            provider: "anthropic".to_owned(),
            headers: BTreeMap::new(),
            max_tokens: Some(1024),
            temperature: None,
            prompt_cache_key: Some("wave-100".to_owned()),
            cache_retention: None,
        };

        for idx in 0..100 {
            let run_id = format!("run-{idx:03}");
            let agent_id = format!("researcher-{idx:03}");
            assert!(pool.handle_command(PoolCommand::StartRun {
                run: Box::new(StartRunRequest {
                    run_id: run_id.clone(),
                    lease: RunCapabilityLease {
                        run_id,
                        agent_id: agent_id.clone(),
                        cwd: dir.path().to_string_lossy().into_owned(),
                        read_only: true,
                        lean: false,
                        hooks: "off".to_owned(),
                        permission_mode: "full".to_owned(),
                        permission_grants: vec![],
                        local_research_preauthorized: true,
                        allowed_scratch_roots: vec![],
                        allowed_write_roots: vec![],
                    },
                    system_prompt: "Shared prompt prefix for 100 agents.".to_owned(),
                    initial_messages: vec![AgentMessage::User {
                        content: format!("Inspect target.txt for slice {idx}"),
                        timestamp: None,
                    }],
                    tools: vec![],
                    endpoint: endpoint.clone(),
                    max_requests: 10,
                    session_dir: Some(sess_dir.to_string_lossy().into_owned()),
                    session_id: Some(agent_id),
                    goal: Some(format!("Slice {idx}")),
                }),
            }));
        }

        let mut settled = 0_usize;
        let mut sample_session_file: Option<String> = None;
        while settled < 100 {
            let ev = rx.recv().await.unwrap();
            if let PoolEvent::RunSettled {
                outcome,
                error,
                requests,
                cancelled,
                session_file,
                ..
            } = ev
            {
                assert_eq!(error, None);
                assert!(!cancelled);
                assert_eq!(outcome.as_deref(), Some("done"));
                assert_eq!(requests, 2);
                if sample_session_file.is_none() {
                    sample_session_file = session_file;
                }
                settled += 1;
            }
        }

        // 100 agents * 2 turns (tool_use `read` + final `done` report) = 200 HTTP turns!
        assert_eq!(hits.load(Ordering::SeqCst), 200);
        let sf = sample_session_file.unwrap();
        let loaded = load_session_file(Path::new(&sf)).unwrap();
        assert_eq!(loaded.build_branch_messages().len(), 4);
    }

    #[tokio::test]
    async fn rpc_session_controller_streams_loop_events_for_node_tui() {
        let server = MockServer::start().await;
        let hits = Arc::new(AtomicUsize::new(0));
        Mock::given(method("POST"))
            .and(path("/v1/messages"))
            .respond_with(MultiTurnResponder {
                hits: Arc::clone(&hits),
            })
            .mount(&server)
            .await;

        let dir = tempdir().unwrap();
        fs::write(dir.path().join("target.txt"), "rpc session test\n").unwrap();

        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let mut rpc = RpcSessionController::new(4, Some(http), tx).unwrap();

        rpc.handle_command(HostRpcCommand::InitSession {
            init: Box::new(InitSessionRequest {
                session_id: "tui-sess-1".to_owned(),
                cwd: dir.path().to_string_lossy().into_owned(),
                session_dir: dir.path().join("sess").to_string_lossy().into_owned(),
                system_prompt: "Interactive agent.".to_owned(),
                endpoint: ModelEndpointConfig {
                    api: ProviderWireApi::AnthropicMessages,
                    url: format!("{}/v1/messages", server.uri()),
                    model: "claude-sonnet-4-5".to_owned(),
                    provider: "anthropic".to_owned(),
                    headers: BTreeMap::new(),
                    max_tokens: Some(1024),
                    temperature: None,
                    prompt_cache_key: None,
                    cache_retention: None,
                },
                tools: vec![],
                early_start: true,
                steering_mode: QueueDrainMode::All,
                follow_up_mode: QueueDrainMode::All,
            }),
        });
        rpc.handle_command(HostRpcCommand::Prompt {
            content: "Check target.txt".to_owned(),
        });

        let mut saw_ready = false;
        let mut saw_early_start = false;
        let mut saw_settled = false;
        while !saw_settled {
            let ev = rx.recv().await.unwrap();
            match ev {
                HostRpcEvent::SessionReady { session_id, .. } => {
                    assert_eq!(session_id, "tui-sess-1");
                    saw_ready = true;
                }
                HostRpcEvent::LoopEvent {
                    event: AgentLoopEvent::ToolCallEarlyStart { call },
                } => {
                    assert_eq!(call.name, "read");
                    saw_early_start = true;
                }
                HostRpcEvent::LoopEvent {
                    event: AgentLoopEvent::AgentSettled { turns, error, .. },
                } => {
                    assert_eq!(turns, 2);
                    assert_eq!(error, None);
                    saw_settled = true;
                }
                _ => {}
            }
        }
        assert!(saw_ready);
        assert!(saw_early_start);
    }
}
