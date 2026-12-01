//! Complete Rust agentic event loop (`AgentSessionLoop`): streaming SSE turns,
//! speculative `earlyStart` read-only tool execution, 8-step `GateJudge` + isolated
//! `FileGuard`, `Steer` / `FollowUp` queue draining, 429 retry backoff, soft/hard
//! request budgets, automatic context compaction, and v3 `.jsonl` persistence.

use crate::queues::TurnQueues;
use octocode_core_ai::cancellation::Cancellation;
use octocode_core_ai::stagger::{PrefixStagger, ProviderCooldownGate};
use octocode_core_ai::stream::stream_turn;
use octocode_core_contracts::events::AgentLoopEvent;
use octocode_core_contracts::messages::{
    AgentMessage, ModelEndpointConfig, TokenUsage, ToolCall, ToolDeclaration,
};
use octocode_core_contracts::rpc::{HostToolExecution, RunCapabilityLease};
use octocode_core_policy::file_guard::{FileGuard, LineRange, canonicalize_tool_path};
use octocode_core_policy::gate::{GateDecision, GateJudge};
use octocode_core_session::transcript::SessionWriter;
use octocode_core_tools::bash_tool::ShellSemaphore;
use octocode_core_tools::execute_native_tool;
use octocode_core_tools::read_search::{ToolExecutionOutput, execute_read, execute_search};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;
use std::time::Duration;
use tokio::task::JoinHandle;

const MAX_RATE_LIMIT_RETRIES: u32 = 3;
const CACHE_WARM_TTL: Duration = Duration::from_secs(240);

type SpeculativeReadCredit = (String, bool, usize, usize);
type SpeculativeTaskMap =
    BTreeMap<String, JoinHandle<(ToolExecutionOutput, Option<SpeculativeReadCredit>)>>;

/// Reply returned by the Node host when a tool call requires UI approval or host execution.
#[derive(Clone, Debug)]
pub struct HostGateReply {
    pub allowed: bool,
    pub reason: Option<String>,
    pub result: Option<HostToolExecution>,
}

pub type HostGateFuture = Pin<Box<dyn Future<Output = HostGateReply> + Send>>;

pub trait HostGateCallback: Send + Sync {
    fn ask_host(
        &self,
        tool_call: ToolCall,
        reason: String,
        execute_on_host: bool,
    ) -> HostGateFuture;
}

/// Shared infrastructure resources reused across 1..=256 concurrent agent loops.
#[derive(Clone)]
pub struct SharedRuntimeResources {
    pub http: reqwest::Client,
    pub stagger: PrefixStagger,
    pub cooldown: ProviderCooldownGate,
    pub shell_semaphore: ShellSemaphore,
}

/// Summary returned when an `AgentSessionLoop` settles.
#[derive(Clone, Debug)]
pub struct SessionLoopSummary {
    pub text: String,
    pub outcome: Option<String>,
    pub usage: TokenUsage,
    pub requests: u32,
    pub exposed: bool,
    pub cancelled: bool,
    pub error: Option<String>,
    pub session_file: Option<String>,
}

/// Parse the leading subagent status word (`done`, `blocked`, `findings`, `partial`).
#[must_use]
pub fn parse_leading_outcome(text: &str) -> Option<String> {
    let first = text.lines().find(|line| !line.trim().is_empty())?.trim();
    let token = first
        .split(|c: char| c.is_whitespace() || c == ':' || c == '-')
        .next()?
        .to_ascii_lowercase();
    matches!(token.as_str(), "done" | "blocked" | "findings" | "partial").then_some(token)
}

fn deterministic_jitter_ms(seed_str: &str) -> u64 {
    let mut hash = 2_166_136_261_u32;
    for byte in seed_str.bytes() {
        hash ^= u32::from(byte);
        hash = hash.wrapping_mul(16_777_619);
    }
    u64::from(hash % 400)
}

/// Stateful single-agent session loop owning its isolated `FileGuard`, `GateJudge`,
/// message history, `TurnQueues`, and optional v3 `SessionWriter`.
pub struct AgentSessionLoop {
    session_id: String,
    system_prompt: String,
    endpoint: ModelEndpointConfig,
    tools: Vec<ToolDeclaration>,
    messages: Vec<AgentMessage>,
    guard: FileGuard,
    judge: GateJudge,
    queues: TurnQueues,
    early_start: bool,
    max_requests: u32,
    auto_compact_tokens: Option<u64>,
    writer: Option<SessionWriter>,
    shared: SharedRuntimeResources,
    host_gate: Option<Arc<dyn HostGateCallback>>,
}

impl AgentSessionLoop {
    pub fn new(
        session_id: String,
        lease: RunCapabilityLease,
        system_prompt: String,
        endpoint: ModelEndpointConfig,
        tools: Vec<ToolDeclaration>,
        initial_messages: Vec<AgentMessage>,
        queues: TurnQueues,
        early_start: bool,
        max_requests: u32,
        writer: Option<SessionWriter>,
        shared: SharedRuntimeResources,
        host_gate: Option<Arc<dyn HostGateCallback>>,
    ) -> Self {
        let mut guard = FileGuard::new(&lease.cwd);
        if !lease.allowed_write_roots.is_empty() {
            guard.set_allowed_write_roots(&lease.allowed_write_roots);
        }
        let judge = GateJudge::new(lease, false);
        Self {
            session_id,
            system_prompt,
            endpoint,
            tools,
            messages: initial_messages,
            guard,
            judge,
            queues,
            early_start,
            max_requests: max_requests.max(1),
            auto_compact_tokens: Some(180_000),
            writer,
            shared,
            host_gate,
        }
    }

    pub fn set_auto_compact_tokens(&mut self, threshold: Option<u64>) {
        self.auto_compact_tokens = threshold;
    }

    #[must_use]
    pub fn messages(&self) -> &[AgentMessage] {
        &self.messages
    }

    #[must_use]
    pub fn queues(&self) -> &TurnQueues {
        &self.queues
    }

    pub fn push_user_prompt(&mut self, content: String, origin: Option<&str>) {
        let msg = AgentMessage::User {
            content,
            timestamp: None,
        };
        if let Some(w) = &mut self.writer {
            let _ = w.append_message(&msg, origin);
            let _ = w.flush();
        }
        self.messages.push(msg);
    }

    fn maybe_compact_context<F>(&mut self, last_input_tokens: u64, on_event: &mut F)
    where
        F: FnMut(AgentLoopEvent),
    {
        let Some(limit) = self.auto_compact_tokens else {
            return;
        };
        if last_input_tokens < limit || self.messages.len() < 8 {
            return;
        }
        let split_at = self.messages.len() / 2;
        let mut summary_lines = Vec::new();
        for msg in &self.messages[..split_at] {
            match msg {
                AgentMessage::User { content, .. } => {
                    let head: String = content.chars().take(160).collect();
                    summary_lines.push(format!("- User: {head}"));
                }
                AgentMessage::Assistant {
                    text, tool_calls, ..
                } => {
                    let names: Vec<&str> = tool_calls.iter().map(|c| c.name.as_str()).collect();
                    let head: String = text.chars().take(160).collect();
                    summary_lines.push(format!("- Assistant ({names:?}): {head}"));
                }
                AgentMessage::ToolResult {
                    tool_name,
                    is_error,
                    ..
                } => {
                    summary_lines.push(format!("- Tool `{tool_name}` (error={is_error})"));
                }
            }
        }
        let summary_text = format!(
            "[Compacted earlier context ({} messages, {last_input_tokens} tokens)]\n{}",
            split_at,
            summary_lines.join("\n")
        );
        let kept = self.messages.split_off(split_at);
        self.messages = std::iter::once(AgentMessage::User {
            content: summary_text.clone(),
            timestamp: None,
        })
        .chain(kept)
        .collect();

        let entry_id = if let Some(w) = &mut self.writer {
            let leaf = w.leaf_id().unwrap_or("root").to_owned();
            let id = w
                .append_compaction(summary_text, leaf, last_input_tokens)
                .unwrap_or_else(|_| "compact".to_owned());
            let _ = w.flush();
            id
        } else {
            "compact".to_owned()
        };
        on_event(AgentLoopEvent::CompactionPerformed {
            entry_id,
            tokens_before: last_input_tokens,
        });
    }

    /// Run turns until the assistant stops without tool calls, queues empty, `max_requests`
    /// is reached, or `cancel` fires.
    pub async fn run_until_settled<F>(
        &mut self,
        cancel: &Cancellation,
        mut on_event: F,
    ) -> SessionLoopSummary
    where
        F: FnMut(AgentLoopEvent) + Send,
    {
        on_event(AgentLoopEvent::AgentStart {
            session_id: self.session_id.clone(),
        });

        // Persist initial messages if starting a brand-new transcript
        if let Some(w) = &mut self.writer
            && !w.has_messages()
        {
            for msg in &self.messages {
                let _ = w.append_message(msg, Some("api"));
            }
            let _ = w.flush();
        }

        let read_only_tools: BTreeSet<String> = self
            .tools
            .iter()
            .filter(|t| t.read_only_hint)
            .map(|t| t.name.clone())
            .collect();

        let mut total_usage = TokenUsage::default();
        let mut requests = 0_u32;
        let mut last_text = String::new();
        let mut fatal_error: Option<String> = None;
        let mut wrap_up_injected = false;
        let jitter_ms = deterministic_jitter_ms(&self.session_id);

        while requests < self.max_requests {
            if cancel.is_cancelled() {
                break;
            }

            if !wrap_up_injected && self.max_requests >= 6 && requests + 2 == self.max_requests {
                wrap_up_injected = true;
                let note = AgentMessage::User {
                    content: "[Budget notice] Only 2 model requests remain in this run. Stop starting broad exploration and produce your concise final report now.".to_owned(),
                    timestamp: None,
                };
                if let Some(w) = &mut self.writer {
                    let _ = w.append_message(&note, Some("api"));
                }
                self.messages.push(note);
            }

            let turn = requests + 1;
            on_event(AgentLoopEvent::TurnStart { turn });
            on_event(AgentLoopEvent::MessageStart { turn });

            let provider_key = if self.endpoint.provider.is_empty() {
                "default"
            } else {
                self.endpoint.provider.as_str()
            };

            let mut stagger_permit = if turn == 1 {
                match self
                    .shared
                    .stagger
                    .acquire(
                        self.endpoint.prompt_cache_key.as_deref(),
                        CACHE_WARM_TTL,
                        cancel,
                    )
                    .await
                {
                    Ok(permit) => Some(permit),
                    Err(_) => break,
                }
            } else {
                None
            };

            let mut speculative_tasks: SpeculativeTaskMap = BTreeMap::new();

            let mut retry = 0_u32;
            let turn_res = loop {
                if self
                    .shared
                    .cooldown
                    .wait_ready(provider_key, jitter_ms, cancel)
                    .await
                    .is_err()
                {
                    break Err(octocode_core_ai::stream::ProviderError {
                        message: "Cancelled".to_owned(),
                        status: None,
                        retry_after: None,
                        cancelled: true,
                    });
                }

                let can_speculate = self.early_start;
                let cwd_buf = self.judge.cwd().to_path_buf();
                let judge_snapshot = self.judge.clone();
                let ro_set = &read_only_tools;
                let spec_map = &mut speculative_tasks;
                let event_sink = std::sync::Mutex::new(&mut on_event);

                let res = stream_turn(
                    &self.shared.http,
                    &self.endpoint,
                    &self.system_prompt,
                    &self.messages,
                    &self.tools,
                    cancel,
                    |delta| {
                        if let Ok(mut emit) = event_sink.lock() {
                            emit(AgentLoopEvent::MessageUpdate { turn, delta });
                        }
                    },
                    |early_call| {
                        let ro_hint = ro_set.contains(&early_call.name)
                            || matches!(early_call.name.as_str(), "read" | "search");
                        if !can_speculate
                            || !judge_snapshot.can_early_start(&early_call.name, ro_hint)
                            || spec_map.contains_key(&early_call.id)
                        {
                            return;
                        }
                        if let Ok(mut emit) = event_sink.lock() {
                            emit(AgentLoopEvent::ToolCallEarlyStart {
                                call: early_call.clone(),
                            });
                        }
                        let call_name = early_call.name.clone();
                        let call_args = early_call.arguments.clone();
                        let task_cwd = cwd_buf.clone();
                        let handle = tokio::task::spawn_blocking(move || {
                            if call_name == "read" {
                                let mut temp_guard = FileGuard::new(&task_cwd);
                                let out = execute_read(&call_args, &task_cwd, &mut temp_guard);
                                let credit = out.details.as_ref().and_then(|d| {
                                    let p = d.get("path")?.as_str()?.to_owned();
                                    let whole =
                                        d.get("whole").and_then(Value::as_bool).unwrap_or(true);
                                    let from = d
                                        .get("from")
                                        .and_then(Value::as_u64)
                                        .and_then(|v| usize::try_from(v).ok())
                                        .unwrap_or(1);
                                    let to = d
                                        .get("to")
                                        .and_then(Value::as_u64)
                                        .and_then(|v| usize::try_from(v).ok())
                                        .unwrap_or(1);
                                    Some((p, whole, from, to))
                                });
                                (out, credit)
                            } else {
                                (execute_search(&call_args, &task_cwd), None)
                            }
                        });
                        spec_map.insert(early_call.id, handle);
                    },
                )
                .await;

                match res {
                    Ok(done) => break Ok(done),
                    Err(err) if err.status == Some(429) && retry < MAX_RATE_LIMIT_RETRIES => {
                        retry += 1;
                        let backoff = err.retry_after.unwrap_or_else(|| {
                            Duration::from_millis(250 * u64::from(1_u32 << retry))
                        });
                        self.shared.cooldown.note_rate_limit(provider_key, backoff);
                    }
                    Err(err) => break Err(err),
                }
            };

            let completed = match turn_res {
                Ok(done) => {
                    if let Some(ref mut permit) = stagger_permit {
                        permit.mark_warm();
                    }
                    done
                }
                Err(err) => {
                    for (call_id, handle) in speculative_tasks {
                        handle.abort();
                        on_event(AgentLoopEvent::ToolCallDiscarded {
                            tool_call_id: call_id,
                        });
                    }
                    if !err.cancelled {
                        fatal_error = Some(err.message);
                    }
                    break;
                }
            };

            requests += 1;
            total_usage = total_usage.add(completed.usage);
            if !completed.text.trim().is_empty() {
                last_text.clone_from(&completed.text);
            }

            let assistant_msg = AgentMessage::Assistant {
                text: completed.text.clone(),
                thinking: completed.thinking,
                tool_calls: completed.tool_calls.clone(),
                usage: completed.usage,
                stop_reason: completed.stop_reason,
                timestamp: None,
            };
            if let Some(w) = &mut self.writer {
                let _ = w.append_message(&assistant_msg, None);
            }
            self.messages.push(assistant_msg.clone());
            on_event(AgentLoopEvent::MessageEnd {
                turn,
                message: assistant_msg,
            });

            if completed.tool_calls.is_empty() {
                if let Some(w) = &mut self.writer {
                    let _ = w.flush();
                }
                on_event(AgentLoopEvent::TurnEnd {
                    turn,
                    usage: completed.usage,
                });
                let follow_ups = self.queues.drain_follow_up();
                if follow_ups.is_empty() {
                    break;
                }
                for item in follow_ups {
                    let fu_msg = AgentMessage::User {
                        content: item,
                        timestamp: None,
                    };
                    if let Some(w) = &mut self.writer {
                        let _ = w.append_message(&fu_msg, Some("follow-up"));
                    }
                    self.messages.push(fu_msg);
                }
                if let Some(w) = &mut self.writer {
                    let _ = w.flush();
                }
                continue;
            }

            let mut steered_mid_tools = false;
            let total_calls = completed.tool_calls.len();

            for (idx, call) in completed.tool_calls.into_iter().enumerate() {
                if cancel.is_cancelled() {
                    break;
                }
                if idx > 0 && self.queues.has_steering() {
                    steered_mid_tools = true;
                }
                if steered_mid_tools {
                    if let Some(handle) = speculative_tasks.remove(&call.id) {
                        handle.abort();
                        on_event(AgentLoopEvent::ToolCallDiscarded {
                            tool_call_id: call.id.clone(),
                        });
                    }
                    let skipped = AgentMessage::ToolResult {
                        tool_call_id: call.id.clone(),
                        tool_name: call.name.clone(),
                        content: "Skipped because a new user steering message arrived.".to_owned(),
                        is_error: true,
                        details: Some(
                            json!({ "skippedBySteer": true, "remaining": total_calls - idx }),
                        ),
                        timestamp: None,
                    };
                    if let Some(w) = &mut self.writer {
                        let _ = w.append_message(&skipped, None);
                    }
                    self.messages.push(skipped);
                    continue;
                }

                on_event(AgentLoopEvent::ToolExecutionStart {
                    tool_call_id: call.id.clone(),
                    tool_name: call.name.clone(),
                    input: call.arguments.clone(),
                });

                let decision = self.judge.evaluate(&call.name, &call.arguments, |_| None);
                let tool_output = match decision {
                    GateDecision::Deny { reason, .. } => {
                        if let Some(handle) = speculative_tasks.remove(&call.id) {
                            handle.abort();
                            on_event(AgentLoopEvent::ToolCallDiscarded {
                                tool_call_id: call.id.clone(),
                            });
                        }
                        ToolExecutionOutput {
                            content: reason,
                            is_error: true,
                            details: None,
                        }
                    }
                    GateDecision::AskHost {
                        reason,
                        execute_on_host,
                        ..
                    } => {
                        if let Some(handle) = speculative_tasks.remove(&call.id) {
                            handle.abort();
                        }
                        if let Some(cb) = &self.host_gate {
                            let reply = cb.ask_host(call.clone(), reason, execute_on_host).await;
                            if !reply.allowed {
                                ToolExecutionOutput {
                                    content: reply
                                        .reason
                                        .unwrap_or_else(|| "Tool call denied by host.".to_owned()),
                                    is_error: true,
                                    details: None,
                                }
                            } else if let Some(host_res) = reply.result {
                                if host_res.exposed {
                                    self.judge.provenance_mut().mark_exposed(call.name.clone());
                                }
                                ToolExecutionOutput {
                                    content: host_res.content,
                                    is_error: host_res.is_error,
                                    details: None,
                                }
                            } else {
                                self.run_approved_tool(&call, &mut speculative_tasks, cancel)
                                    .await
                            }
                        } else {
                            ToolExecutionOutput {
                                content: format!(
                                    "Tool `{}` requires host execution or interactive approval ({reason}), which is unavailable in standalone mode.",
                                    call.name
                                ),
                                is_error: true,
                                details: None,
                            }
                        }
                    }
                    GateDecision::Allow => {
                        self.run_approved_tool(&call, &mut speculative_tasks, cancel)
                            .await
                    }
                };

                self.judge.provenance_mut().observe_tool_result(&call.name);
                on_event(AgentLoopEvent::ToolExecutionEnd {
                    tool_call_id: call.id.clone(),
                    tool_name: call.name.clone(),
                    is_error: tool_output.is_error,
                    content: tool_output.content.clone(),
                    details: tool_output.details.clone(),
                });

                let result_msg = AgentMessage::ToolResult {
                    tool_call_id: call.id,
                    tool_name: call.name,
                    content: tool_output.content,
                    is_error: tool_output.is_error,
                    details: tool_output.details,
                    timestamp: None,
                };
                if let Some(w) = &mut self.writer {
                    let _ = w.append_message(&result_msg, None);
                }
                self.messages.push(result_msg);
            }

            // Clean up any leftover speculative tasks
            for (call_id, handle) in speculative_tasks {
                handle.abort();
                on_event(AgentLoopEvent::ToolCallDiscarded {
                    tool_call_id: call_id,
                });
            }

            // Drain any steering messages queued during tool execution
            for steered in self.queues.drain_steering() {
                let s_msg = AgentMessage::User {
                    content: steered,
                    timestamp: None,
                };
                if let Some(w) = &mut self.writer {
                    let _ = w.append_message(&s_msg, Some("steer"));
                }
                self.messages.push(s_msg);
            }

            if let Some(w) = &mut self.writer {
                let _ = w.flush();
            }
            on_event(AgentLoopEvent::TurnEnd {
                turn,
                usage: completed.usage,
            });

            self.maybe_compact_context(completed.usage.total_tokens, &mut on_event);
        }

        if let Some(w) = &mut self.writer {
            let _ = w.flush();
        }
        let cancelled = cancel.is_cancelled();
        let outcome = parse_leading_outcome(&last_text);
        let session_file = self
            .writer
            .as_ref()
            .map(|w| w.file_path().to_string_lossy().into_owned());

        on_event(AgentLoopEvent::AgentSettled {
            session_id: self.session_id.clone(),
            turns: requests,
            usage: total_usage,
            error: fatal_error.clone(),
        });

        SessionLoopSummary {
            text: last_text,
            outcome,
            usage: total_usage,
            requests,
            exposed: self.judge.provenance().is_exposed(),
            cancelled,
            error: fatal_error,
            session_file,
        }
    }

    async fn run_approved_tool(
        &mut self,
        call: &ToolCall,
        speculative_tasks: &mut SpeculativeTaskMap,
        cancel: &Cancellation,
    ) -> ToolExecutionOutput {
        if let Some(handle) = speculative_tasks.remove(&call.id)
            && let Ok((out, credit)) = handle.await
        {
            if let Some((raw_path, whole, from, to)) = credit {
                let resolved = canonicalize_tool_path(self.guard.cwd(), Path::new(&raw_path));
                self.guard.record_read(
                    &resolved,
                    None,
                    !whole,
                    (!whole).then_some(LineRange { from, to }),
                );
            }
            return out;
        }

        let cwd = self.judge.cwd().to_path_buf();
        if let Some(out) = execute_native_tool(
            &call.name,
            &call.arguments,
            &cwd,
            &mut self.guard,
            &self.shared.shell_semaphore,
            cancel,
        )
        .await
        {
            return out;
        }

        if let Some(cb) = &self.host_gate {
            let reply = cb
                .ask_host(
                    call.clone(),
                    format!("Execute host tool `{}`", call.name),
                    true,
                )
                .await;
            if let Some(res) = reply.result {
                if res.exposed {
                    self.judge.provenance_mut().mark_exposed(call.name.clone());
                }
                return ToolExecutionOutput {
                    content: res.content,
                    is_error: res.is_error,
                    details: None,
                };
            }
        }

        ToolExecutionOutput {
            content: format!("Unknown tool `{}`.", call.name),
            is_error: true,
            details: None,
        }
    }
}
