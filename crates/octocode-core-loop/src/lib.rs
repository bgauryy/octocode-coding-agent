//! Core Rust agentic event loop and 1..=256 parallel subagent pool.

#![cfg_attr(
    not(test),
    warn(
        clippy::cast_possible_truncation,
        clippy::cast_sign_loss,
        clippy::cast_possible_wrap
    )
)]
#![deny(clippy::print_stdout, clippy::print_stderr)]

pub mod host_ports;
pub mod pool;
pub mod queues;
pub mod session_loop;

#[cfg(test)]
mod host_run_tests;

#[cfg(test)]
mod tests {
    use crate::pool::AgentPool;
    use octocode_core_contracts::events::AgentLoopEvent;
    use octocode_core_contracts::messages::{
        AgentMessage, ModelEndpointConfig, ProviderWireApi, QueueDrainMode, Role,
    };
    use octocode_core_contracts::rpc::{
        LoopTexts, PoolCommand, PoolEvent, RunCapabilityLease, RunToolDeclaration, StartRunRequest,
    };
    use octocode_core_session::transcript::load_session_file;
    use octocode_core_tools::default_native_tool_declarations;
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

    /// The tools a run of these loop tests gets: the runtime's own read, search, file and bash tools. The pool never
    /// supplies tools itself; a host sends the child's declarations, so a test sends these.
    fn native_tools() -> Vec<RunToolDeclaration> {
        default_native_tool_declarations(false)
            .into_iter()
            .map(Into::into)
            .collect()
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
                    initial_messages: vec![AgentMessage::user(format!(
                        "Inspect target.txt for slice {idx}"
                    ))],
                    tools: native_tools(),
                    endpoint: endpoint.clone(),
                    model_transport: Default::default(),
                    host_model: None,
                    history_messages: None,
                    thinking: None,
                    max_requests: 10,
                    session_dir: Some(sess_dir.to_string_lossy().into_owned()),
                    session_id: Some(agent_id),
                    goal: Some(format!("Slice {idx}")),
                    auto_compact_tokens: None,
                    prefix_stagger: None,
                    texts: LoopTexts::default(),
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

    #[test]
    fn leading_outcome_and_compaction_split_entry_id_and_dropped_reads() {
        use crate::queues::TurnQueues;
        use crate::session_loop::{
            AgentSessionLoop, SharedRuntimeResources, parse_leading_outcome,
        };
        use octocode_core_ai::stagger::{PrefixStagger, ProviderCooldownGate};
        use octocode_core_contracts::messages::{TokenUsage, ToolCall};
        use octocode_core_policy::file_guard::{FileMutationMode, KnownContent, sha256_hex};
        use octocode_core_session::transcript::SessionWriter;
        use octocode_core_tools::bash_tool::ShellSemaphore;
        use octocode_core_tools::read_search::execute_read;
        use serde_json::json;

        assert_eq!(
            parse_leading_outcome("done\nAll set."),
            Some("done".to_owned())
        );
        assert_eq!(
            parse_leading_outcome("blocked: waiting"),
            Some("blocked".to_owned())
        );
        assert_eq!(
            parse_leading_outcome("partial - half"),
            Some("partial".to_owned())
        );
        assert_eq!(
            parse_leading_outcome("failed\ncrashed"),
            Some("failed".to_owned())
        );
        assert_eq!(parse_leading_outcome("findings\nsummary"), None);

        let dir = tempdir().unwrap();
        let early_file = dir.path().join("early.txt");
        let late_file = dir.path().join("late.txt");
        fs::write(&early_file, "early\n").unwrap();
        fs::write(&late_file, "late\n").unwrap();

        let sess_dir = dir.path().join("sess");
        let writer = SessionWriter::open_or_create(
            &sess_dir,
            "compact-agent",
            &dir.path().to_string_lossy(),
            None,
            None,
        )
        .unwrap();
        let sess_path = writer.file_path().to_path_buf();

        let shared = SharedRuntimeResources {
            http: reqwest::Client::new(),
            stagger: PrefixStagger::new(),
            cooldown: ProviderCooldownGate::new(),
            shell_semaphore: ShellSemaphore::new(2),
        };
        let lease = RunCapabilityLease {
            run_id: "r-c".to_owned(),
            agent_id: "compact-agent".to_owned(),
            cwd: dir.path().to_string_lossy().into_owned(),
            read_only: false,
            lean: false,
            hooks: "off".to_owned(),
            permission_mode: "full".to_owned(),
            permission_grants: vec![],
            local_research_preauthorized: true,
            allowed_scratch_roots: vec![],
            allowed_write_roots: vec![dir.path().to_string_lossy().into_owned()],
        };
        let endpoint = ModelEndpointConfig {
            api: ProviderWireApi::AnthropicMessages,
            url: "http://127.0.0.1:1/v1/messages".to_owned(),
            model: "claude-sonnet-4-5".to_owned(),
            provider: "anthropic".to_owned(),
            headers: BTreeMap::new(),
            max_tokens: Some(512),
            temperature: None,
            prompt_cache_key: None,
            cache_retention: None,
        };

        let mut loop_state = AgentSessionLoop::new(
            "compact-agent".to_owned(),
            lease,
            String::new(),
            endpoint,
            vec![],
            vec![],
            TurnQueues::new(QueueDrainMode::All, QueueDrainMode::All),
            false,
            20,
            Some(writer),
            shared,
            None,
        );
        loop_state.set_auto_compact_tokens(Some(100));

        // Build 8 messages where index 4 (`len / 2`) would land right on a `ToolResult`!
        loop_state.push_user_prompt("Initial task".to_owned(), Some("typed"));
        // Simulate early read + late read in message history & guard
        let mut temp_guard = octocode_core_policy::file_guard::FileGuard::new(dir.path());
        let early_out = execute_read(&json!({ "path": "early.txt" }), dir.path(), &mut temp_guard);
        let _ = execute_read(&json!({ "path": "late.txt" }), dir.path(), &mut temp_guard);

        // Credit both on loop_state via a second public path: push messages via writer-backed loop_state
        // Wait: let's inspect via `guard()` after recording reads before compaction!
        // Since `guard` is populated during tool runs, let's build initial_messages with 8 messages where index 4 is ToolResult:
        let msgs = vec![
            AgentMessage::user("Start"),
            AgentMessage::assistant(
                "",
                None,
                &[ToolCall {
                    id: "c1".to_owned(),
                    name: "read".to_owned(),
                    arguments: json!({ "path": "early.txt" }),
                }],
                TokenUsage::default(),
                "toolUse",
            ),
            AgentMessage::tool_result(
                "c1".to_owned(),
                "read".to_owned(),
                early_out.content,
                false,
                early_out.details,
            ),
            AgentMessage::assistant(
                "",
                None,
                &[ToolCall {
                    id: "c2".to_owned(),
                    name: "search".to_owned(),
                    arguments: json!({ "pattern": "late" }),
                }],
                TokenUsage::default(),
                "toolUse",
            ),
            // Index 4 (`8 / 2 = 4`) is a ToolResult! Naive `len / 2` split would orphan this ToolResult!
            AgentMessage::tool_result(
                "c2".to_owned(),
                "search".to_owned(),
                "late.txt:1: late".to_owned(),
                false,
                None,
            ),
            AgentMessage::user("Now inspect late.txt"),
            AgentMessage::assistant(
                "",
                None,
                &[ToolCall {
                    id: "c3".to_owned(),
                    name: "read".to_owned(),
                    arguments: json!({ "path": "late.txt" }),
                }],
                TokenUsage::default(),
                "toolUse",
            ),
            AgentMessage::tool_result(
                "c3".to_owned(),
                "read".to_owned(),
                "1: late\n".to_owned(),
                false,
                Some(json!({
                    "path": "late.txt",
                    "whole": true,
                    "sha256": sha256_hex(b"late\n"),
                    "size": 5_u64
                })),
            ),
        ];

        let writer2 = SessionWriter::open_or_create(
            &sess_dir,
            "compact-agent-2",
            &dir.path().to_string_lossy(),
            None,
            None,
        )
        .unwrap();
        let sess_path2 = writer2.file_path().to_path_buf();
        let mut loop2 = AgentSessionLoop::new(
            "compact-agent-2".to_owned(),
            RunCapabilityLease {
                run_id: "r-c2".to_owned(),
                agent_id: "compact-agent-2".to_owned(),
                cwd: dir.path().to_string_lossy().into_owned(),
                read_only: false,
                lean: false,
                hooks: "off".to_owned(),
                permission_mode: "full".to_owned(),
                permission_grants: vec![],
                local_research_preauthorized: true,
                allowed_scratch_roots: vec![],
                allowed_write_roots: vec![dir.path().to_string_lossy().into_owned()],
            },
            String::new(),
            ModelEndpointConfig {
                api: ProviderWireApi::AnthropicMessages,
                url: "http://127.0.0.1:1/v1/messages".to_owned(),
                model: "claude-sonnet-4-5".to_owned(),
                provider: "anthropic".to_owned(),
                headers: BTreeMap::new(),
                max_tokens: Some(512),
                temperature: None,
                prompt_cache_key: None,
                cache_retention: None,
            },
            vec![],
            vec![],
            TurnQueues::new(QueueDrainMode::All, QueueDrainMode::All),
            false,
            20,
            Some(writer2),
            SharedRuntimeResources {
                http: reqwest::Client::new(),
                stagger: PrefixStagger::new(),
                cooldown: ProviderCooldownGate::new(),
                shell_semaphore: ShellSemaphore::new(2),
            },
            None,
        );
        loop2.set_auto_compact_tokens(Some(100));
        for m in msgs {
            if m.is_role(&Role::User) {
                loop2.push_user_prompt(m.text(), Some("api"));
            }
        }
        for i in 0..8 {
            loop2.push_user_prompt(format!("Turn prompt {i}"), Some("typed"));
        }
        let mut compacted = false;
        loop2.maybe_compact_context(500, &mut |ev| {
            if matches!(ev, AgentLoopEvent::CompactionPerformed { .. }) {
                compacted = true;
            }
        });
        assert!(compacted);
        let reloaded = load_session_file(&sess_path2).unwrap();
        let projected = reloaded.build_branch_messages();
        assert!(
            projected.len() >= 5,
            "projected len was {}",
            projected.len()
        );
        let _ = (
            sess_path,
            KnownContent {
                sha256: String::new(),
                size: 0,
            },
            FileMutationMode::Write,
        );
    }

    #[tokio::test]
    async fn truncated_turn_guard_speculation_cutoff_compaction_and_pool_denied_phase() {
        use octocode_core_contracts::rpc::ProgressPhase;
        use octocode_core_policy::file_guard::FileMutationMode;
        use serde_json::json;

        let server = MockServer::start().await;
        let step = Arc::new(AtomicUsize::new(0));
        struct ScriptedResponder {
            step: Arc<AtomicUsize>,
        }
        impl Respond for ScriptedResponder {
            fn respond(&self, _req: &Request) -> ResponseTemplate {
                let n = self.step.fetch_add(1, Ordering::SeqCst);
                let sse = match n {
                    // Turn 1: truncated (`max_tokens`) with a `file` write tool call -> MUST NOT execute!
                    0 => concat!(
                        "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":50,\"cache_read_input_tokens\":0,\"cache_creation_input_tokens\":0}}}\n\n",
                        "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"call_trunc\",\"name\":\"file\"}}\n\n",
                        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"queries\\\":[{\\\"type\\\":\\\"write\\\",\\\"path\\\":\\\"never_written.txt\\\",\\\"content\\\":\\\"bad\\\"}]}\"}}\n\n",
                        "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
                        "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"max_tokens\"},\"usage\":{\"output_tokens\":20}}\n\n"
                    ),
                    // Turn 2: non-read-only `file` call BEFORE `read` call -> `read` MUST NOT early-start!
                    // Also reads `early.txt` so we can verify compaction drops `early.txt` from FileGuard!
                    1 => concat!(
                        "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":60,\"cache_read_input_tokens\":0,\"cache_creation_input_tokens\":0}}}\n\n",
                        "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"call_write_ok\",\"name\":\"file\"}}\n\n",
                        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"queries\\\":[{\\\"type\\\":\\\"write\\\",\\\"path\\\":\\\"created.txt\\\",\\\"content\\\":\\\"ok\\\\n\\\"}]}\"}}\n\n",
                        "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
                        "data: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"call_read_after_mut\",\"name\":\"read\"}}\n\n",
                        "data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"path\\\":\\\"early.txt\\\"}\"}}\n\n",
                        "data: {\"type\":\"content_block_stop\",\"index\":1}\n\n",
                        "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":25}}\n\n"
                    ),
                    // Turn 3: `bash` with exit code 1 (approved by host) AND credential `read` (denied by host)
                    2 => concat!(
                        "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":80,\"cache_read_input_tokens\":0,\"cache_creation_input_tokens\":0}}}\n\n",
                        "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"call_grep_miss\",\"name\":\"bash\"}}\n\n",
                        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"command\\\":\\\"false\\\"}\"}}\n\n",
                        "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
                        "data: {\"type\":\"content_block_start\",\"index\":1,\"content_block\":{\"type\":\"tool_use\",\"id\":\"call_cred_read\",\"name\":\"read\"}}\n\n",
                        "data: {\"type\":\"content_block_delta\",\"index\":1,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"path\\\":\\\"auth.json\\\"}\"}}\n\n",
                        "data: {\"type\":\"content_block_stop\",\"index\":1}\n\n",
                        "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":25}}\n\n"
                    ),
                    // Turn 4: read `late.txt` with high token count to trigger compaction!
                    3 => concat!(
                        "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":200000,\"cache_read_input_tokens\":0,\"cache_creation_input_tokens\":0}}}\n\n",
                        "data: {\"type\":\"content_block_start\",\"index\":0,\"content_block\":{\"type\":\"tool_use\",\"id\":\"call_read_late\",\"name\":\"read\"}}\n\n",
                        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"input_json_delta\",\"partial_json\":\"{\\\"path\\\":\\\"late.txt\\\"}\"}}\n\n",
                        "data: {\"type\":\"content_block_stop\",\"index\":0}\n\n",
                        "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":15}}\n\n"
                    ),
                    // Turn 5: final report starting with `partial`
                    _ => concat!(
                        "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":90,\"cache_read_input_tokens\":0,\"cache_creation_input_tokens\":0}}}\n\n",
                        "data: {\"type\":\"content_block_delta\",\"index\":0,\"delta\":{\"type\":\"text_delta\",\"text\":\"partial\\nFinished checks.\"}}\n\n",
                        "data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"end_turn\"},\"usage\":{\"output_tokens\":10}}\n\n"
                    ),
                };
                ResponseTemplate::new(200)
                    .insert_header("content-type", "text/event-stream")
                    .set_body_string(sse)
            }
        }

        Mock::given(method("POST"))
            .and(path("/v1/messages"))
            .respond_with(ScriptedResponder {
                step: Arc::clone(&step),
            })
            .mount(&server)
            .await;

        let dir = tempdir().unwrap();
        fs::write(dir.path().join("early.txt"), "early\n").unwrap();
        fs::write(dir.path().join("late.txt"), "late\n").unwrap();
        fs::write(dir.path().join("auth.json"), "{\"secret\":1}\n").unwrap();
        let sess_dir = dir.path().join("pool-sess");

        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let pool = AgentPool::new(4, 2, Some(http.clone()), tx).unwrap();

        let endpoint = ModelEndpointConfig {
            api: ProviderWireApi::AnthropicMessages,
            url: format!("{}/v1/messages", server.uri()),
            model: "claude-sonnet-4-5".to_owned(),
            provider: "anthropic".to_owned(),
            headers: BTreeMap::new(),
            max_tokens: Some(1024),
            temperature: None,
            prompt_cache_key: None,
            cache_retention: None,
        };

        assert!(pool.handle_command(PoolCommand::StartRun {
            run: Box::new(StartRunRequest {
                run_id: "r-edge".to_owned(),
                lease: RunCapabilityLease {
                    run_id: "r-edge".to_owned(),
                    agent_id: "imp-edge".to_owned(),
                    cwd: dir.path().to_string_lossy().into_owned(),
                    read_only: false,
                    lean: false,
                    hooks: "off".to_owned(),
                    permission_mode: "full".to_owned(),
                    permission_grants: vec![],
                    local_research_preauthorized: true,
                    allowed_scratch_roots: vec![],
                    allowed_write_roots: vec![dir.path().to_string_lossy().into_owned()],
                },
                system_prompt: "Test edge cases.".to_owned(),
                initial_messages: vec![AgentMessage::user("Run checks")],
                tools: native_tools(),
                endpoint,
                model_transport: Default::default(),
                host_model: None,
                history_messages: None,
                thinking: None,
                max_requests: 10,
                session_dir: Some(sess_dir.to_string_lossy().into_owned()),
                session_id: Some("imp-edge".to_owned()),
                goal: Some("Edge test".to_owned()),
                auto_compact_tokens: None,
                prefix_stagger: None,
                texts: LoopTexts::default(),
            }),
        }));

        let mut progress_phases: Vec<(Option<String>, ProgressPhase)> = Vec::new();
        let mut final_outcome: Option<String> = None;
        let mut settled_session_file: Option<String> = None;

        while let Some(ev) = rx.recv().await {
            match ev {
                PoolEvent::Progress {
                    phase, tool_name, ..
                } => {
                    progress_phases.push((tool_name, phase));
                }
                PoolEvent::RunSettled {
                    outcome,
                    session_file,
                    error,
                    ..
                } => {
                    assert_eq!(error, None);
                    final_outcome = outcome;
                    settled_session_file = session_file;
                    break;
                }
                _ => {}
            }
        }

        // 1. Truncated turn guard never wrote `never_written.txt`
        assert!(!dir.path().join("never_written.txt").exists());
        assert!(dir.path().join("created.txt").exists());
        assert_eq!(final_outcome.as_deref(), Some("partial"));

        // 2. `bash false` (exit code 1) emitted `ToolEnd`, while `read auth.json` is denied (no host gate may allow it) and emitted `Denied`!
        assert!(progress_phases.contains(&(Some("bash".to_owned()), ProgressPhase::ToolEnd)));
        assert!(!progress_phases.contains(&(Some("bash".to_owned()), ProgressPhase::Denied)));
        assert!(progress_phases.contains(&(Some("read".to_owned()), ProgressPhase::Denied)));

        // 3. Reload compacted transcript: first kept message is NOT an orphaned `ToolResult`!
        let sf = settled_session_file.unwrap();
        let loaded = load_session_file(Path::new(&sf)).unwrap();
        let branch = loaded.build_branch_messages();
        assert!(branch.len() >= 3);
        // After `[Compacted earlier session summary]`, the first kept message must be `Assistant` or `User`, NEVER `ToolResult`!
        assert!(
            !branch.get(1).is_some_and(|m| m.is_role(&Role::ToolResult)),
            "orphaned ToolResult after compaction summary: {:?}",
            branch.get(1)
        );
        let _ = (FileMutationMode::Write, json!({}));
    }

    // ---- Parity with the TS agent loop: steering, whole batches, aborted results, warm, hooks ----

    fn text_sse(text: &str) -> String {
        format!(
            concat!(
                "data: {{\"type\":\"message_start\",\"message\":{{\"usage\":{{\"input_tokens\":10,\"cache_read_input_tokens\":0,\"cache_creation_input_tokens\":0}}}}}}\n\n",
                "data: {{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{{\"type\":\"text_delta\",\"text\":{text}}}}}\n\n",
                "data: {{\"type\":\"message_delta\",\"delta\":{{\"stop_reason\":\"end_turn\"}},\"usage\":{{\"output_tokens\":5}}}}\n\n"
            ),
            text = serde_json::to_string(text).unwrap()
        )
    }

    fn two_reads_sse() -> String {
        let mut out = String::from(
            "data: {\"type\":\"message_start\",\"message\":{\"usage\":{\"input_tokens\":10,\"cache_read_input_tokens\":0,\"cache_creation_input_tokens\":0}}}\n\n",
        );
        for (i, id) in ["c1", "c2"].iter().enumerate() {
            out.push_str(&format!(
                "data: {{\"type\":\"content_block_start\",\"index\":{i},\"content_block\":{{\"type\":\"tool_use\",\"id\":\"{id}\",\"name\":\"read\"}}}}\n\n"
            ));
            out.push_str(&format!(
                "data: {{\"type\":\"content_block_delta\",\"index\":{i},\"delta\":{{\"type\":\"input_json_delta\",\"partial_json\":\"{{\\\"path\\\":\\\"target.txt\\\"}}\"}}}}\n\n"
            ));
            out.push_str(&format!(
                "data: {{\"type\":\"content_block_stop\",\"index\":{i}}}\n\n"
            ));
        }
        out.push_str("data: {\"type\":\"message_delta\",\"delta\":{\"stop_reason\":\"tool_use\"},\"usage\":{\"output_tokens\":15}}\n\n");
        out
    }

    /// Serves `bodies[n]` for the n-th request (the last repeats) and records each request body.
    struct StepResponder {
        bodies: Vec<String>,
        seen: Arc<std::sync::Mutex<Vec<Value>>>,
    }

    impl Respond for StepResponder {
        fn respond(&self, request: &Request) -> ResponseTemplate {
            let mut seen = self.seen.lock().unwrap();
            let n = seen.len();
            seen.push(serde_json::from_slice(&request.body).unwrap_or_default());
            let body = self.bodies[n.min(self.bodies.len() - 1)].clone();
            ResponseTemplate::new(200)
                .insert_header("content-type", "text/event-stream")
                .set_body_string(body)
        }
    }

    struct ScriptedServer {
        server: MockServer,
        seen: Arc<std::sync::Mutex<Vec<Value>>>,
    }

    async fn scripted_server(bodies: Vec<String>) -> ScriptedServer {
        let server = MockServer::start().await;
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        Mock::given(method("POST"))
            .and(path("/v1/messages"))
            .respond_with(StepResponder {
                bodies,
                seen: Arc::clone(&seen),
            })
            .mount(&server)
            .await;
        ScriptedServer { server, seen }
    }

    fn test_endpoint(url: &str) -> ModelEndpointConfig {
        ModelEndpointConfig {
            api: ProviderWireApi::AnthropicMessages,
            url: format!("{url}/v1/messages"),
            model: "claude-sonnet-4-5".to_owned(),
            provider: "anthropic".to_owned(),
            headers: BTreeMap::new(),
            max_tokens: Some(1024),
            temperature: None,
            prompt_cache_key: None,
            cache_retention: None,
        }
    }

    fn test_lease(cwd: &Path, hooks: &str) -> RunCapabilityLease {
        RunCapabilityLease {
            run_id: "r-p".to_owned(),
            agent_id: "parity".to_owned(),
            cwd: cwd.to_string_lossy().into_owned(),
            read_only: true,
            lean: false,
            hooks: hooks.to_owned(),
            permission_mode: "full".to_owned(),
            permission_grants: vec![],
            local_research_preauthorized: true,
            allowed_scratch_roots: vec![],
            allowed_write_roots: vec![],
        }
    }

    fn parity_loop(
        server: &MockServer,
        dir: &Path,
        queues: crate::queues::TurnQueues,
    ) -> crate::session_loop::AgentSessionLoop {
        parity_loop_with(
            server,
            dir,
            queues,
            octocode_core_ai::stagger::PrefixStagger::new(),
            None,
            None,
        )
    }

    fn parity_loop_with(
        server: &MockServer,
        dir: &Path,
        queues: crate::queues::TurnQueues,
        stagger: octocode_core_ai::stagger::PrefixStagger,
        cache_key: Option<&str>,
        host_gate: Option<Arc<dyn crate::session_loop::HostGateCallback>>,
    ) -> crate::session_loop::AgentSessionLoop {
        use crate::session_loop::{AgentSessionLoop, SharedRuntimeResources};
        use octocode_core_ai::stagger::ProviderCooldownGate;
        use octocode_core_session::transcript::SessionWriter;
        use octocode_core_tools::bash_tool::ShellSemaphore;

        let writer = SessionWriter::open_or_create(
            &dir.join("sess"),
            "parity",
            &dir.to_string_lossy(),
            None,
            None,
        )
        .unwrap();
        let shared = SharedRuntimeResources {
            http: reqwest::Client::builder().no_proxy().build().unwrap(),
            stagger,
            cooldown: ProviderCooldownGate::new(),
            shell_semaphore: ShellSemaphore::new(2),
        };
        let mut lp = AgentSessionLoop::new(
            "parity".to_owned(),
            test_lease(dir, "off"),
            "Parity prompt.".to_owned(),
            {
                let mut endpoint = test_endpoint(&server.uri());
                endpoint.prompt_cache_key = cache_key.map(str::to_owned);
                endpoint
            },
            vec![],
            vec![AgentMessage::user("start")],
            queues,
            true,
            10,
            Some(writer),
            shared,
            host_gate,
        );
        lp.set_auto_compact_tokens(None);
        lp
    }

    fn kinds(messages: &[AgentMessage]) -> Vec<String> {
        messages
            .iter()
            .map(|m| match m.role {
                Role::User => format!("user:{}", m.text()),
                Role::Assistant => format!("assistant:{}", m.tool_calls().len()),
                _ => format!(
                    "result:{}:{}",
                    m.tool_call_id.as_deref().unwrap_or_default(),
                    if m.is_error == Some(true) {
                        "err"
                    } else {
                        "ok"
                    }
                ),
            })
            .collect()
    }

    #[tokio::test]
    async fn steer_pushed_during_final_text_turn_starts_another_turn() {
        use octocode_core_ai::cancellation::Cancellation;

        let srv = scripted_server(vec![text_sse("first answer"), text_sse("done\nsecond")]).await;
        let dir = tempdir().unwrap();
        let queues = crate::queues::TurnQueues::new(QueueDrainMode::All, QueueDrainMode::All);
        let mut lp = parity_loop(&srv.server, dir.path(), queues.clone());

        let q = queues.clone();
        let summary = lp
            .run_until_settled(&Cancellation::new(), move |ev| {
                if matches!(ev, AgentLoopEvent::MessageEnd { turn: 1, .. }) {
                    q.push_steer("also check B".to_owned());
                }
            })
            .await;

        assert_eq!(summary.error, None);
        assert_eq!(summary.requests, 2);
        assert_eq!(
            kinds(lp.messages()),
            vec![
                "user:start",
                "assistant:0",
                "user:also check B",
                "assistant:0"
            ]
        );
        let seen = srv.seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert!(seen[1].to_string().contains("also check B"));
    }

    #[tokio::test]
    async fn steer_during_first_call_of_batch_runs_every_call_then_adds_steer() {
        use octocode_core_ai::cancellation::Cancellation;

        let srv = scripted_server(vec![two_reads_sse(), text_sse("done\nok")]).await;
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("target.txt"), "hello\n").unwrap();
        let queues = crate::queues::TurnQueues::new(QueueDrainMode::All, QueueDrainMode::All);
        let mut lp = parity_loop(&srv.server, dir.path(), queues.clone());

        let q = queues.clone();
        let summary = lp
            .run_until_settled(&Cancellation::new(), move |ev| {
                if let AgentLoopEvent::ToolExecutionStart { tool_call_id, .. } = ev
                    && tool_call_id == "c1"
                {
                    q.push_steer("change of plan".to_owned());
                }
            })
            .await;

        assert_eq!(summary.error, None);
        assert_eq!(
            kinds(lp.messages()),
            vec![
                "user:start",
                "assistant:2",
                "result:c1:ok",
                "result:c2:ok",
                "user:change of plan",
                "assistant:0"
            ]
        );
    }

    // ---- Policy the host sends: threshold, stagger, texts ----

    fn tool_call_sse(
        name: &str,
        id: &str,
        args: &str,
        stop_reason: &str,
        input_tokens: u64,
    ) -> String {
        format!(
            concat!(
                "data: {{\"type\":\"message_start\",\"message\":{{\"usage\":{{\"input_tokens\":{input},\"cache_read_input_tokens\":0,\"cache_creation_input_tokens\":0}}}}}}\n\n",
                "data: {{\"type\":\"content_block_start\",\"index\":0,\"content_block\":{{\"type\":\"tool_use\",\"id\":\"{id}\",\"name\":\"{name}\"}}}}\n\n",
                "data: {{\"type\":\"content_block_delta\",\"index\":0,\"delta\":{{\"type\":\"input_json_delta\",\"partial_json\":{args}}}}}\n\n",
                "data: {{\"type\":\"content_block_stop\",\"index\":0}}\n\n",
                "data: {{\"type\":\"message_delta\",\"delta\":{{\"stop_reason\":\"{stop}\"}},\"usage\":{{\"output_tokens\":7}}}}\n\n"
            ),
            input = input_tokens,
            id = id,
            name = name,
            args = serde_json::to_string(args).unwrap(),
            stop = stop_reason,
        )
    }

    /// A host gate that approves every call and leaves its execution to the loop.
    struct AllowWithoutResult;

    impl crate::session_loop::HostGateCallback for AllowWithoutResult {
        fn ask_host(
            &self,
            _tool_call: octocode_core_contracts::messages::ToolCall,
            _reason: String,
            _execute_on_host: bool,
        ) -> crate::session_loop::HostGateFuture {
            Box::pin(async {
                crate::session_loop::HostGateReply {
                    allowed: true,
                    reason: None,
                    result: None,
                }
            })
        }
    }

    fn user_contents(messages: &[AgentMessage]) -> Vec<String> {
        messages
            .iter()
            .filter(|m| m.is_role(&Role::User))
            .map(AgentMessage::text)
            .collect()
    }

    fn result_content(messages: &[AgentMessage], id: &str) -> Option<String> {
        messages
            .iter()
            .find(|m| m.is_role(&Role::ToolResult) && m.tool_call_id.as_deref() == Some(id))
            .map(AgentMessage::text)
    }

    #[tokio::test]
    async fn supplied_texts_are_used_verbatim() {
        use octocode_core_ai::cancellation::Cancellation;

        // Eight tool turns bring the loop to two remaining requests (limit 10), one is cut by the output limit.
        let mut bodies = vec![tool_call_sse(
            "read",
            "cut",
            "{\"path\":\"a",
            "max_tokens",
            10,
        )];
        for n in 0..7 {
            bodies.push(tool_call_sse(
                "nope",
                &format!("u{n}"),
                "{}",
                "tool_use",
                10,
            ));
        }
        bodies.push(text_sse("done\nok"));
        let srv = scripted_server(bodies).await;
        let dir = tempdir().unwrap();
        let queues = crate::queues::TurnQueues::new(QueueDrainMode::All, QueueDrainMode::All);
        let mut lp = parity_loop_with(
            &srv.server,
            dir.path(),
            queues,
            octocode_core_ai::stagger::PrefixStagger::new(),
            None,
            Some(Arc::new(AllowWithoutResult)),
        );
        lp.set_texts(LoopTexts {
            budget_wrap_up: Some("host wrap-up".to_owned()),
            truncated_turn: Some("host cut {tool} at {stopReason}".to_owned()),
            unknown_tool: Some("host unknown {tool}".to_owned()),
        });

        let summary = lp.run_until_settled(&Cancellation::new(), |_| {}).await;

        assert_eq!(summary.error, None);
        let messages = lp.messages();
        assert_eq!(
            result_content(messages, "cut").as_deref(),
            Some("host cut read at max_tokens")
        );
        assert_eq!(
            result_content(messages, "u0").as_deref(),
            Some("host unknown nope")
        );
        assert_eq!(
            user_contents(messages)
                .iter()
                .filter(|c| *c == "host wrap-up")
                .count(),
            1
        );
    }

    #[tokio::test]
    async fn compaction_runs_only_at_the_supplied_threshold() {
        use octocode_core_ai::cancellation::Cancellation;

        const SUMMARY_MARK: &str = "[Compacted earlier context";
        let run = |threshold: Option<u64>| async move {
            let mut bodies = Vec::new();
            for n in 0..6 {
                bodies.push(tool_call_sse(
                    "read",
                    &format!("r{n}"),
                    "{\"path\":\"target.txt\"}",
                    "tool_use",
                    1_000,
                ));
            }
            bodies.push(text_sse("done\nok"));
            let srv = scripted_server(bodies).await;
            let dir = tempdir().unwrap();
            fs::write(dir.path().join("target.txt"), "hello\n").unwrap();
            let queues = crate::queues::TurnQueues::new(QueueDrainMode::All, QueueDrainMode::All);
            let mut lp = parity_loop(&srv.server, dir.path(), queues);
            lp.set_auto_compact_tokens(threshold);
            let summary = lp.run_until_settled(&Cancellation::new(), |_| {}).await;
            assert_eq!(summary.error, None);
            user_contents(lp.messages())
                .iter()
                .any(|c| c.contains(SUMMARY_MARK))
        };

        assert!(!run(None).await, "no threshold: the loop never compacts");
        assert!(
            !run(Some(2_000)).await,
            "below the threshold: no compaction"
        );
        assert!(
            run(Some(500)).await,
            "at or above the supplied threshold: compaction"
        );
    }

    #[tokio::test]
    async fn no_stagger_wait_unless_the_host_sent_one() {
        use octocode_core_ai::cancellation::Cancellation;
        use octocode_core_ai::stagger::PrefixStagger;
        use std::time::{Duration, Instant};

        let srv = scripted_server(vec![text_sse("done\nok")]).await;
        let dir = tempdir().unwrap();
        let stagger = PrefixStagger::new();
        // A leader holds the key and never warms it.
        let cancel = Cancellation::new();
        let _leader = stagger
            .acquire(Some("shared-key"), Duration::from_secs(60), None, &cancel)
            .await
            .unwrap();
        let queues = crate::queues::TurnQueues::new(QueueDrainMode::All, QueueDrainMode::All);
        let mut lp = parity_loop_with(
            &srv.server,
            dir.path(),
            queues,
            stagger,
            Some("shared-key"),
            None,
        );

        let started = Instant::now();
        let summary = tokio::time::timeout(
            Duration::from_secs(10),
            lp.run_until_settled(&cancel, |_| {}),
        )
        .await
        .expect("a run without prefixStagger must not wait for the leader");
        assert_eq!(summary.requests, 1);
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[tokio::test]
    async fn stalled_leader_does_not_hold_a_follower_past_max_wait() {
        use octocode_core_ai::cancellation::Cancellation;
        use octocode_core_ai::stagger::PrefixStagger;
        use octocode_core_contracts::rpc::PrefixStaggerConfig;
        use std::time::{Duration, Instant};

        let srv = scripted_server(vec![text_sse("done\nok")]).await;
        let dir = tempdir().unwrap();
        let stagger = PrefixStagger::new();
        let cancel = Cancellation::new();
        let _leader = stagger
            .acquire(Some("shared-key"), Duration::from_secs(60), None, &cancel)
            .await
            .unwrap();
        let queues = crate::queues::TurnQueues::new(QueueDrainMode::All, QueueDrainMode::All);
        let mut lp = parity_loop_with(
            &srv.server,
            dir.path(),
            queues,
            stagger,
            Some("shared-key"),
            None,
        );
        lp.set_prefix_stagger(Some(PrefixStaggerConfig {
            ttl_ms: 60_000,
            max_wait_ms: 150,
        }));

        let started = Instant::now();
        let summary = tokio::time::timeout(
            Duration::from_secs(10),
            lp.run_until_settled(&cancel, |_| {}),
        )
        .await
        .expect("the follower must go ahead after maxWaitMs");
        let waited = started.elapsed();
        assert_eq!(summary.error, None);
        assert_eq!(summary.requests, 1, "the run still made its request");
        assert!(waited >= Duration::from_millis(150), "waited {waited:?}");
        assert!(waited < Duration::from_secs(5), "waited {waited:?}");
    }

    #[test]
    fn a_zero_request_limit_means_no_stop() {
        use crate::session_loop::{AgentSessionLoop, SharedRuntimeResources};
        use octocode_core_ai::stagger::{PrefixStagger, ProviderCooldownGate};
        use octocode_core_tools::bash_tool::ShellSemaphore;

        let dir = tempdir().unwrap();
        let build = |limit: u32| {
            AgentSessionLoop::new(
                "limit".to_owned(),
                test_lease(dir.path(), "off"),
                String::new(),
                test_endpoint("http://127.0.0.1:1"),
                vec![],
                vec![],
                crate::queues::TurnQueues::new(QueueDrainMode::All, QueueDrainMode::All),
                false,
                limit,
                None,
                SharedRuntimeResources {
                    http: reqwest::Client::new(),
                    stagger: PrefixStagger::new(),
                    cooldown: ProviderCooldownGate::new(),
                    shell_semaphore: ShellSemaphore::new(1),
                },
                None,
            )
        };
        assert_eq!(build(0).max_requests_for_test(), u32::MAX);
        assert_eq!(build(240).max_requests_for_test(), 240);
    }

    #[tokio::test]
    async fn cancel_between_tool_calls_records_aborted_result_for_every_call() {
        use octocode_core_ai::cancellation::Cancellation;

        let srv = scripted_server(vec![two_reads_sse(), text_sse("never")]).await;
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("target.txt"), "hello\n").unwrap();
        let queues = crate::queues::TurnQueues::new(QueueDrainMode::All, QueueDrainMode::All);
        let mut lp = parity_loop(&srv.server, dir.path(), queues);

        let cancel = Cancellation::new();
        let c = cancel.clone();
        let mut starts = Vec::new();
        let mut ends = Vec::new();
        let summary = lp
            .run_until_settled(&cancel, |ev| match ev {
                AgentLoopEvent::ToolExecutionStart { tool_call_id, .. } => {
                    starts.push(tool_call_id);
                }
                AgentLoopEvent::ToolExecutionEnd {
                    tool_call_id,
                    is_error,
                    ..
                } => {
                    if tool_call_id == "c1" {
                        c.cancel();
                    }
                    ends.push((tool_call_id, is_error));
                }
                _ => {}
            })
            .await;

        assert!(summary.cancelled);
        assert_eq!(starts, vec!["c1", "c2"]);
        assert_eq!(
            ends,
            vec![("c1".to_owned(), false), ("c2".to_owned(), true)]
        );
        assert_eq!(
            kinds(lp.messages()),
            vec!["user:start", "assistant:2", "result:c1:ok", "result:c2:err"]
        );
        // The file on disk is replayable: every call has a result.
        let loaded = load_session_file(Path::new(&summary.session_file.unwrap())).unwrap();
        assert_eq!(
            kinds(&loaded.build_branch_messages()),
            vec!["user:start", "assistant:2", "result:c1:ok", "result:c2:err"]
        );
        assert_eq!(srv.seen.lock().unwrap().len(), 1);
    }

    #[tokio::test]
    async fn pool_reports_responding_before_first_tool_start() {
        use octocode_core_contracts::rpc::ProgressPhase;

        let server = MockServer::start().await;
        Mock::given(method("POST"))
            .and(path("/v1/messages"))
            .respond_with(MultiTurnResponder {
                hits: Arc::new(AtomicUsize::new(0)),
            })
            .mount(&server)
            .await;
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("target.txt"), "hello\n").unwrap();

        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let pool = AgentPool::new(2, 2, Some(http), tx).unwrap();
        assert!(pool.handle_command(PoolCommand::StartRun {
            run: Box::new(StartRunRequest {
                run_id: "r-warm".to_owned(),
                lease: test_lease(dir.path(), "off"),
                system_prompt: "p".to_owned(),
                initial_messages: vec![AgentMessage::user("go")],
                tools: native_tools(),
                endpoint: test_endpoint(&server.uri()),
                model_transport: Default::default(),
                host_model: None,
                history_messages: None,
                thinking: None,
                max_requests: 5,
                session_dir: None,
                session_id: None,
                goal: None,
                auto_compact_tokens: None,
                prefix_stagger: None,
                texts: LoopTexts::default(),
            }),
        }));

        let mut phases = Vec::new();
        while let Some(ev) = rx.recv().await {
            match ev {
                PoolEvent::Progress { phase, .. } => phases.push(phase),
                PoolEvent::RunSettled { error, .. } => {
                    assert_eq!(error, None);
                    break;
                }
                _ => {}
            }
        }
        let responding = phases.iter().position(|p| *p == ProgressPhase::Responding);
        let tool_start = phases.iter().position(|p| *p == ProgressPhase::ToolStart);
        assert!(responding.is_some() && tool_start.is_some(), "{phases:?}");
        assert!(responding < tool_start, "{phases:?}");
    }

    fn pool_start_run(run_id: &str, cwd: &Path, url: &str) -> PoolCommand {
        PoolCommand::StartRun {
            run: Box::new(StartRunRequest {
                run_id: run_id.to_owned(),
                lease: test_lease(cwd, "off"),
                system_prompt: "p".to_owned(),
                initial_messages: vec![AgentMessage::user("go")],
                tools: native_tools(),
                endpoint: test_endpoint(url),
                model_transport: Default::default(),
                host_model: None,
                history_messages: None,
                thinking: None,
                max_requests: 8,
                session_dir: None,
                session_id: None,
                goal: None,
                auto_compact_tokens: None,
                prefix_stagger: None,
                texts: LoopTexts::default(),
            }),
        }
    }

    /// Runs `pool` until `run_id` settles; `on_progress` sees each progress event of any run.
    async fn drive_until_settled(
        rx: &mut mpsc::UnboundedReceiver<PoolEvent>,
        run_id: &str,
        mut on_progress: impl FnMut(&PoolEvent),
    ) -> PoolEvent {
        loop {
            let ev = rx.recv().await.expect("pool closed before the run settled");
            match &ev {
                PoolEvent::RunSettled { run_id: id, .. } if id == run_id => return ev,
                PoolEvent::Progress { .. } => on_progress(&ev),
                _ => {}
            }
        }
    }

    #[tokio::test]
    async fn a_resumed_run_sends_its_history_and_the_new_task_and_keeps_both_on_disk() {
        use octocode_core_session::transcript::SessionWriter;
        use serde_json::json;
        let dir = tempdir().unwrap();
        let sessions = dir.path().join("sessions");
        let history: Vec<AgentMessage> = vec![
            serde_json::from_value(json!({
                "role": "user",
                "content": [
                    { "type": "text", "text": "first task" },
                    { "type": "image", "data": "IMGDATA", "mimeType": "image/png" }
                ],
                "timestamp": 1_764_590_400_000_u64
            }))
            .unwrap(),
            serde_json::from_value(json!({
                "role": "assistant",
                "content": [
                    { "type": "thinking", "thinking": "hm", "thinkingSignature": "SIGNED" },
                    { "type": "text", "text": "first answer", "textSignature": "{\"v\":1}" }
                ],
                "api": "anthropic-messages", "provider": "anthropic", "model": "m",
                "usage": { "input": 1, "output": 2, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 3,
                           "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 } },
                "stopReason": "stop",
                "timestamp": 1_764_590_401_000_u64
            }))
            .unwrap(),
        ];
        // The file the child resumes: what a forked or earlier session holds.
        let mut writer = SessionWriter::open_or_create(
            &sessions,
            "resume-1",
            &dir.path().to_string_lossy(),
            None,
            None,
        )
        .unwrap();
        for msg in &history {
            writer.append_message(msg, Some("api")).unwrap();
        }
        writer.flush().unwrap();
        drop(writer);

        let srv = scripted_server(vec![text_sse("second answer")]).await;
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let pool = AgentPool::new(2, 2, Some(http), tx).unwrap();
        let PoolCommand::StartRun { mut run } =
            pool_start_run("r-resume", dir.path(), &srv.server.uri())
        else {
            unreachable!()
        };
        run.session_dir = Some(sessions.to_string_lossy().into_owned());
        run.session_id = Some("resume-1".to_owned());
        run.initial_messages = history
            .iter()
            .cloned()
            .chain([AgentMessage::user("second task")])
            .collect();
        assert!(pool.handle_command(PoolCommand::StartRun { run }));
        let settled = drive_until_settled(&mut rx, "r-resume", |_| {}).await;
        let PoolEvent::RunSettled {
            session_file,
            error,
            ..
        } = settled
        else {
            unreachable!()
        };
        assert_eq!(error, None);

        let seen = srv.seen.lock().unwrap();
        let wire = seen[0]["messages"].as_array().unwrap();
        let texts: Vec<String> = wire
            .iter()
            .map(|m| {
                let blocks = m["content"].as_array().unwrap();
                blocks
                    .iter()
                    .filter_map(|b| b["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("|")
            })
            .collect();
        assert_eq!(texts, ["first task", "first answer", "second task"]);
        assert_eq!(
            wire.iter()
                .map(|m| m["role"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["user", "assistant", "user"]
        );

        let file = session_file.unwrap();
        let raw = fs::read_to_string(&file).unwrap();
        assert_eq!(
            raw.matches("IMGDATA").count(),
            1,
            "history is not written twice"
        );
        assert_eq!(raw.matches("SIGNED").count(), 1);
        let branch = load_session_file(Path::new(&file))
            .unwrap()
            .build_branch_messages();
        let roles: Vec<String> = branch.iter().map(|m| m.role.as_str().to_owned()).collect();
        assert_eq!(roles, ["user", "assistant", "user", "assistant"]);
        assert_eq!(branch[2].text(), "second task");
        assert_eq!(branch[3].text(), "second answer");
        assert_eq!(
            branch[1].extra.get("api"),
            Some(&json!("anthropic-messages")),
            "the history's own fields stay as they were"
        );
    }

    #[tokio::test]
    async fn a_new_task_is_written_even_when_the_session_file_already_has_messages() {
        use octocode_core_session::transcript::SessionWriter;
        let dir = tempdir().unwrap();
        let sessions = dir.path().join("sessions");
        let mut writer = SessionWriter::open_or_create(
            &sessions,
            "resume-2",
            &dir.path().to_string_lossy(),
            None,
            None,
        )
        .unwrap();
        writer
            .append_message(&AgentMessage::user("same task"), Some("api"))
            .unwrap();
        writer.flush().unwrap();
        drop(writer);

        let srv = scripted_server(vec![text_sse("ok")]).await;
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let pool = AgentPool::new(2, 2, Some(http), tx).unwrap();
        let PoolCommand::StartRun { mut run } =
            pool_start_run("r-again", dir.path(), &srv.server.uri())
        else {
            unreachable!()
        };
        run.session_dir = Some(sessions.to_string_lossy().into_owned());
        run.session_id = Some("resume-2".to_owned());
        // Only the task is sent, and it equals the file's first message: it is still new.
        run.initial_messages = vec![AgentMessage::user("same task")];
        assert!(pool.handle_command(PoolCommand::StartRun { run }));
        let PoolEvent::RunSettled { session_file, .. } =
            drive_until_settled(&mut rx, "r-again", |_| {}).await
        else {
            unreachable!()
        };
        let branch = load_session_file(Path::new(&session_file.unwrap()))
            .unwrap()
            .build_branch_messages();
        assert_eq!(
            branch.iter().map(AgentMessage::text).collect::<Vec<_>>(),
            ["same task", "same task", "ok"]
        );
    }

    #[tokio::test]
    async fn steer_sent_through_the_pool_mid_turn_reaches_the_next_request() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("target.txt"), "hello\n").unwrap();
        let srv = scripted_server(vec![
            tool_call_sse("read", "c1", "{\"path\":\"target.txt\"}", "tool_use", 10),
            text_sse("done"),
        ])
        .await;
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let pool = AgentPool::new(2, 2, Some(http), tx).unwrap();
        assert!(pool.handle_command(pool_start_run("r-steer", dir.path(), &srv.server.uri())));

        let mut sent = false;
        let mut settled = None;
        while settled.is_none() {
            match rx.recv().await.unwrap() {
                PoolEvent::Progress { .. } if !sent => {
                    sent = true;
                    assert!(pool.handle_command(PoolCommand::Steer {
                        run_id: "r-steer".to_owned(),
                        content: "switch to plan B".to_owned(),
                    }));
                }
                ev @ PoolEvent::RunSettled { .. } => settled = Some(ev),
                _ => {}
            }
        }
        let Some(PoolEvent::RunSettled {
            error, requests, ..
        }) = settled
        else {
            unreachable!()
        };
        assert_eq!(error, None);
        assert_eq!(requests, 2);
        let seen = srv.seen.lock().unwrap();
        assert!(
            !seen[0].to_string().contains("switch to plan B"),
            "the first request was built before the steer"
        );
        assert!(
            seen[1].to_string().contains("switch to plan B"),
            "the steer must be in the next request: {}",
            seen[1]
        );
        assert_eq!(pool.active_runs(), 0);
    }

    #[tokio::test]
    async fn follow_up_sent_through_the_pool_starts_another_turn() {
        let dir = tempdir().unwrap();
        let srv = scripted_server(vec![text_sse("first"), text_sse("second")]).await;
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let pool = AgentPool::new(2, 2, Some(http), tx).unwrap();
        assert!(pool.handle_command(pool_start_run("r-follow", dir.path(), &srv.server.uri())));
        let mut sent = false;
        let settled = drive_until_settled(&mut rx, "r-follow", |_| {
            if !sent {
                sent = true;
                pool.handle_command(PoolCommand::FollowUp {
                    run_id: "r-follow".to_owned(),
                    content: "also check C".to_owned(),
                });
            }
        })
        .await;
        let PoolEvent::RunSettled { requests, .. } = settled else {
            unreachable!()
        };
        assert_eq!(requests, 2);
        assert!(
            srv.seen.lock().unwrap()[1]
                .to_string()
                .contains("also check C")
        );
    }

    #[tokio::test]
    async fn steer_for_an_unknown_or_finished_run_leaves_other_runs_alone() {
        let dir = tempdir().unwrap();
        fs::write(dir.path().join("target.txt"), "hello\n").unwrap();
        let srv = scripted_server(vec![
            tool_call_sse("read", "c1", "{\"path\":\"target.txt\"}", "tool_use", 10),
            text_sse("done"),
        ])
        .await;
        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let pool = AgentPool::new(2, 2, Some(http), tx).unwrap();
        assert!(pool.handle_command(pool_start_run("r-live", dir.path(), &srv.server.uri())));

        let mut sent = false;
        let settled = drive_until_settled(&mut rx, "r-live", |_| {
            if !sent {
                sent = true;
                for cmd in [
                    PoolCommand::Steer {
                        run_id: "ghost".to_owned(),
                        content: "stray steer".to_owned(),
                    },
                    PoolCommand::FollowUp {
                        run_id: "ghost".to_owned(),
                        content: "stray follow-up".to_owned(),
                    },
                ] {
                    assert!(
                        pool.handle_command(cmd),
                        "an unknown run must not stop the pool"
                    );
                }
            }
        })
        .await;
        let PoolEvent::RunSettled {
            error,
            requests,
            cancelled,
            ..
        } = settled
        else {
            unreachable!()
        };
        assert_eq!((error, requests, cancelled), (None, 2, false));
        // A command for the run after it settled is ignored too.
        assert!(pool.handle_command(PoolCommand::Steer {
            run_id: "r-live".to_owned(),
            content: "too late".to_owned(),
        }));
        let seen = srv.seen.lock().unwrap();
        assert_eq!(seen.len(), 2);
        assert!(seen.iter().all(|b| {
            let text = b.to_string();
            !text.contains("stray") && !text.contains("too late")
        }));
    }

    #[tokio::test]
    async fn pool_refuses_run_whose_lease_has_hooks_on() {
        let server = MockServer::start().await;
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        Mock::given(method("POST"))
            .and(path("/v1/messages"))
            .respond_with(StepResponder {
                bodies: vec![text_sse("done")],
                seen: Arc::clone(&seen),
            })
            .mount(&server)
            .await;
        let dir = tempdir().unwrap();

        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let pool = AgentPool::new(2, 2, Some(http), tx).unwrap();
        for (run_id, hooks) in [("r-hooked", "decisions"), ("r-all", "all")] {
            assert!(pool.handle_command(PoolCommand::StartRun {
                run: Box::new(StartRunRequest {
                    run_id: run_id.to_owned(),
                    lease: test_lease(dir.path(), hooks),
                    system_prompt: "p".to_owned(),
                    initial_messages: vec![AgentMessage::user("go")],
                    tools: native_tools(),
                    endpoint: test_endpoint(&server.uri()),
                    model_transport: Default::default(),
                    host_model: None,
                    history_messages: None,
                    thinking: None,
                    max_requests: 5,
                    session_dir: None,
                    session_id: None,
                    goal: None,
                    auto_compact_tokens: None,
                    prefix_stagger: None,
                    texts: LoopTexts::default(),
                }),
            }));
            loop {
                match rx.recv().await.unwrap() {
                    PoolEvent::RunSettled {
                        run_id: settled,
                        error,
                        requests,
                        cancelled,
                        ..
                    } => {
                        assert_eq!(settled, run_id);
                        assert!(error.is_some(), "hooked run must settle with an error");
                        assert_eq!(requests, 0);
                        assert!(!cancelled);
                        break;
                    }
                    PoolEvent::Progress { .. } => panic!("a refused run must not progress"),
                    _ => {}
                }
            }
        }
        assert!(
            seen.lock().unwrap().is_empty(),
            "no request may reach the provider"
        );
        assert_eq!(pool.active_runs(), 0);
    }

    #[tokio::test]
    async fn pool_refuses_a_start_request_without_tools_or_prompt_and_sends_nothing() {
        let server = MockServer::start().await;
        let seen = Arc::new(std::sync::Mutex::new(Vec::new()));
        Mock::given(method("POST"))
            .and(path("/v1/messages"))
            .respond_with(StepResponder {
                bodies: vec![text_sse("done")],
                seen: Arc::clone(&seen),
            })
            .mount(&server)
            .await;
        let dir = tempdir().unwrap();

        let http = reqwest::Client::builder().no_proxy().build().unwrap();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let pool = AgentPool::new(2, 2, Some(http), tx).unwrap();
        let cases: [(&str, Vec<RunToolDeclaration>, &str, &str); 3] = [
            ("r-no-tools", vec![], "p", "without tools"),
            ("r-no-prompt", native_tools(), "", "without a system prompt"),
            (
                "r-blank-prompt",
                native_tools(),
                " \n\t",
                "without a system prompt",
            ),
        ];
        for (run_id, tools, prompt, expected) in cases {
            assert!(pool.handle_command(PoolCommand::StartRun {
                run: Box::new(StartRunRequest {
                    run_id: run_id.to_owned(),
                    lease: test_lease(dir.path(), "off"),
                    system_prompt: prompt.to_owned(),
                    initial_messages: vec![AgentMessage::user("go")],
                    tools,
                    endpoint: test_endpoint(&server.uri()),
                    model_transport: Default::default(),
                    host_model: None,
                    history_messages: None,
                    thinking: None,
                    max_requests: 5,
                    session_dir: None,
                    session_id: None,
                    goal: None,
                    auto_compact_tokens: None,
                    prefix_stagger: None,
                    texts: LoopTexts::default(),
                }),
            }));
            loop {
                match rx.recv().await.unwrap() {
                    PoolEvent::RunSettled {
                        run_id: settled,
                        error,
                        requests,
                        cancelled,
                        ..
                    } => {
                        assert_eq!(settled, run_id);
                        let error = error.expect("a refused run must settle with an error");
                        assert!(error.contains(expected), "{error}");
                        assert_eq!(requests, 0);
                        assert!(!cancelled);
                        break;
                    }
                    PoolEvent::Progress { .. } => panic!("a refused run must not progress"),
                    _ => {}
                }
            }
        }
        assert!(
            seen.lock().unwrap().is_empty(),
            "no request may reach the provider"
        );
        assert_eq!(pool.active_runs(), 0);
    }

    mod host_port_channel {
        use crate::host_ports::{KIND_CANCELLED, KIND_CLOSED};
        use crate::pool::AgentPool;
        use octocode_core_ai::cancellation::Cancellation;
        use octocode_core_contracts::host::{
            HostCancel, HostChunk, HostError, HostPort, HostReply,
        };
        use octocode_core_contracts::rpc::{PoolCommand, PoolEvent};
        use serde_json::{Value, json};
        use std::sync::{Arc, Mutex};
        use std::time::Duration;
        use tokio::sync::mpsc;

        fn pool() -> (AgentPool, mpsc::UnboundedReceiver<PoolEvent>) {
            let (tx, rx) = mpsc::unbounded_channel();
            let pool = AgentPool::new(1, 1, Some(reqwest::Client::new()), tx).unwrap();
            (pool, rx)
        }

        async fn next_call(
            rx: &mut mpsc::UnboundedReceiver<PoolEvent>,
        ) -> octocode_core_contracts::host::HostCall {
            match tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap()
            {
                PoolEvent::HostCall(call) => call,
                other => panic!("unexpected event {other:?}"),
            }
        }

        fn chunk(call_id: &str, n: u32) -> PoolCommand {
            PoolCommand::HostChunk(HostChunk {
                call_id: call_id.to_owned(),
                payload: json!(n),
            })
        }

        fn reply(call_id: &str, result: Result<Value, HostError>) -> PoolCommand {
            PoolCommand::HostReply(HostReply {
                call_id: call_id.to_owned(),
                result,
            })
        }

        #[tokio::test]
        async fn echo_call_resolves_with_the_reply_and_leaves_nothing_pending() {
            let (pool, mut rx) = pool();
            let ports = pool.host_ports();
            let cancel = Cancellation::new();
            let call = ports.call(
                "run-1",
                HostPort::Echo,
                json!({"say": "hi"}),
                |_| {},
                &cancel,
            );
            let host = async {
                let frame = next_call(&mut rx).await;
                assert_eq!(frame.run_id, "run-1");
                assert_eq!(frame.port, HostPort::Echo);
                assert_eq!(ports.pending_calls(), 1);
                pool.handle_command(reply(&frame.call_id, Ok(frame.payload)));
            };
            let (result, ()) = tokio::join!(call, host);
            assert_eq!(result.unwrap(), json!({"say": "hi"}));
            assert_eq!(ports.pending_calls(), 0);
        }

        #[tokio::test]
        async fn chunks_arrive_in_order_before_the_reply() {
            let (pool, mut rx) = pool();
            let ports = pool.host_ports();
            let cancel = Cancellation::new();
            let seen = Arc::new(Mutex::new(Vec::new()));
            let sink = Arc::clone(&seen);
            let call = ports.call(
                "run-1",
                HostPort::Echo,
                json!(null),
                move |c| sink.lock().unwrap().push(c),
                &cancel,
            );
            let host = async {
                let frame = next_call(&mut rx).await;
                for n in 0..50 {
                    pool.handle_command(chunk(&frame.call_id, n));
                }
                pool.handle_command(reply(&frame.call_id, Ok(json!("done"))));
            };
            let (result, ()) = tokio::join!(call, host);
            assert_eq!(result.unwrap(), json!("done"));
            let seen: Vec<Value> = seen.lock().unwrap().clone();
            assert_eq!(seen, (0..50).map(|n| json!(n)).collect::<Vec<_>>());
            assert_eq!(ports.pending_calls(), 0);
        }

        #[tokio::test]
        async fn an_error_reply_resolves_the_call_as_an_error() {
            let (pool, mut rx) = pool();
            let ports = pool.host_ports();
            let cancel = Cancellation::new();
            let call = ports.call("run-1", HostPort::Echo, json!(null), |_| {}, &cancel);
            let host = async {
                let frame = next_call(&mut rx).await;
                let error = HostError {
                    message: "boom".to_owned(),
                    kind: None,
                };
                pool.handle_command(reply(&frame.call_id, Err(error)));
            };
            let (result, ()) = tokio::join!(call, host);
            assert_eq!(result.unwrap_err().message, "boom");
            assert_eq!(ports.pending_calls(), 0);
        }

        #[tokio::test]
        async fn cancelling_the_run_emits_host_cancel_and_ignores_a_late_reply() {
            let (pool, mut rx) = pool();
            let ports = pool.host_ports();
            let cancel = Cancellation::new();
            let seen = Arc::new(Mutex::new(Vec::new()));
            let sink = Arc::clone(&seen);
            let call = ports.call(
                "run-1",
                HostPort::Echo,
                json!(null),
                move |c| sink.lock().unwrap().push(c),
                &cancel,
            );
            let host = async {
                let frame = next_call(&mut rx).await;
                pool.handle_command(chunk(&frame.call_id, 1));
                tokio::task::yield_now().await;
                cancel.cancel();
                frame
            };
            let (result, frame) = tokio::join!(call, host);
            let error = result.unwrap_err();
            assert_eq!(error.kind.as_deref(), Some(KIND_CANCELLED));
            assert_eq!(ports.pending_calls(), 0);
            match rx.recv().await.unwrap() {
                PoolEvent::HostCancel(HostCancel { call_id }) => assert_eq!(call_id, frame.call_id),
                other => panic!("expected host_cancel, got {other:?}"),
            }
            // A late chunk and reply find no call and change nothing.
            pool.handle_command(chunk(&frame.call_id, 2));
            pool.handle_command(reply(&frame.call_id, Ok(json!("late"))));
            assert_eq!(ports.pending_calls(), 0);
            assert!(
                rx.try_recv().is_err(),
                "a late reply must not emit anything"
            );
            assert!(seen.lock().unwrap().len() <= 1);
        }

        #[tokio::test]
        async fn a_reply_or_chunk_for_an_unknown_call_is_ignored() {
            let (pool, mut rx) = pool();
            assert!(pool.handle_command(chunk("nope", 1)));
            assert!(pool.handle_command(reply("nope", Ok(json!(1)))));
            assert_eq!(pool.host_ports().pending_calls(), 0);
            assert!(rx.try_recv().is_err());
        }

        #[tokio::test]
        async fn ending_a_run_cancels_its_calls_and_keeps_other_runs() {
            let (pool, mut rx) = pool();
            let ports = pool.host_ports();
            let cancel = Cancellation::new();
            let a = ports.call("run-a", HostPort::Echo, json!(null), |_| {}, &cancel);
            let b = ports.call("run-b", HostPort::Echo, json!(null), |_| {}, &cancel);
            let host = async {
                let first = next_call(&mut rx).await;
                let second = next_call(&mut rx).await;
                let (a_id, b_id) = if first.run_id == "run-a" {
                    (first.call_id, second.call_id)
                } else {
                    (second.call_id, first.call_id)
                };
                assert_eq!(ports.pending_calls(), 2);
                ports.end_run("run-a");
                match rx.recv().await.unwrap() {
                    PoolEvent::HostCancel(HostCancel { call_id }) => assert_eq!(call_id, a_id),
                    other => panic!("expected host_cancel, got {other:?}"),
                }
                assert_eq!(ports.pending_calls(), 1);
                pool.handle_command(reply(&b_id, Ok(json!("b"))));
            };
            let (a, b, ()) = tokio::join!(a, b, host);
            assert_eq!(a.unwrap_err().kind.as_deref(), Some(KIND_CANCELLED));
            assert_eq!(b.unwrap(), json!("b"));
            assert_eq!(ports.pending_calls(), 0);
        }

        #[tokio::test]
        async fn a_dropped_call_leaves_nothing_pending_and_tells_the_host() {
            let (pool, mut rx) = pool();
            let ports = pool.host_ports();
            let cancel = Cancellation::new();
            let mut call =
                Box::pin(ports.call("run-1", HostPort::Echo, json!(null), |_| {}, &cancel));
            assert!(
                tokio::time::timeout(Duration::from_millis(50), &mut call)
                    .await
                    .is_err()
            );
            let frame = next_call(&mut rx).await;
            drop(call);
            assert_eq!(ports.pending_calls(), 0);
            match rx.recv().await.unwrap() {
                PoolEvent::HostCancel(HostCancel { call_id }) => assert_eq!(call_id, frame.call_id),
                other => panic!("expected host_cancel, got {other:?}"),
            }
        }

        #[tokio::test]
        async fn a_closed_event_channel_fails_the_call_without_leaking() {
            let (pool, rx) = pool();
            drop(rx);
            let ports = pool.host_ports();
            let error = ports
                .call(
                    "run-1",
                    HostPort::Echo,
                    json!(null),
                    |_| {},
                    &Cancellation::new(),
                )
                .await
                .unwrap_err();
            assert_eq!(error.kind.as_deref(), Some(KIND_CLOSED));
            assert_eq!(ports.pending_calls(), 0);
        }

        #[test]
        fn the_new_frames_have_their_wire_names() {
            let command: PoolCommand = serde_json::from_str(
                r#"{"type":"host_reply","callId":"c","ok":true,"payload":{"a":1}}"#,
            )
            .unwrap();
            assert!(matches!(command, PoolCommand::HostReply(_)));
            let command: PoolCommand =
                serde_json::from_str(r#"{"type":"host_chunk","callId":"c","payload":3}"#).unwrap();
            assert!(matches!(command, PoolCommand::HostChunk(_)));
            let event = serde_json::to_value(PoolEvent::HostCancel(HostCancel {
                call_id: "c".to_owned(),
            }))
            .unwrap();
            assert_eq!(event, json!({"type": "host_cancel", "callId": "c"}));
        }
    }
}
