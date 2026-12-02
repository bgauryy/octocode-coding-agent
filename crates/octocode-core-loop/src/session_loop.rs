//! Complete Rust agentic event loop (`AgentSessionLoop`): streaming SSE turns,
//! speculative `earlyStart` read-only tool execution, 8-step `GateJudge` + isolated
//! `FileGuard`, `Steer` / `FollowUp` queue draining, 429 retry backoff, soft/hard
//! request budgets, automatic context compaction, and v3 `.jsonl` persistence.

use crate::host_ports::{HostModelTransport, HostPorts, KIND_CANCELLED};
use crate::queues::TurnQueues;
use octocode_core_ai::cancellation::Cancellation;
use octocode_core_ai::stagger::{PrefixStagger, ProviderCooldownGate};
use octocode_core_ai::transport::{DirectTransport, ModelTransport, TurnRequest};
use octocode_core_contracts::events::{AgentLoopEvent, AssistantDelta};
use octocode_core_contracts::host::{
    HostPort, HostToolResult, ModelRef, ModelStreamOptions, ToolExecuteChunk, ToolExecuteRequest,
};
use octocode_core_contracts::messages::{
    AgentMessage, ContentBlock, MessageContent, ModelEndpointConfig, Role, TokenUsage, ToolCall,
    ToolDeclaration,
};
use octocode_core_contracts::rpc::{
    HostToolExecution, LoopTexts, ModelTransportKind, PrefixStaggerConfig, RunCapabilityLease,
};
use octocode_core_policy::file_guard::{
    FileGuard, KnownContent, LineRange, canonicalize_tool_path,
};
use octocode_core_policy::gate::{GateDecision, GateJudge};
use octocode_core_session::transcript::SessionWriter;
use octocode_core_tools::bash_tool::ShellSemaphore;
use octocode_core_tools::execute_native_tool;
use octocode_core_tools::read_search::{ToolExecutionOutput, execute_read, execute_search};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tokio::task::JoinHandle;

const MAX_RATE_LIMIT_RETRIES: u32 = 3;
/// Used only when the host sent no text (tests and bare loops); the pool always sends rendered texts.
const FALLBACK_BUDGET_WRAP_UP: &str = "Only 2 model requests remain. Write your final report now.";
const FALLBACK_TRUNCATED_TURN: &str = "Tool call `{tool}` was not executed: the turn hit the output limit (`stop_reason={stopReason}`).";
const FALLBACK_UNKNOWN_TOOL: &str = "Tool {tool} not found";

/// Fills the `{tool}` and `{stopReason}` slots of a host-supplied text.
fn fill_tool_text(text: &str, tool: &str, stop_reason: &str) -> String {
    text.replace("{tool}", tool)
        .replace("{stopReason}", stop_reason)
}
/// Result text for a tool call the loop did not reach because the run was cancelled
/// (`createErrorToolResult("Operation aborted")` in the TS agent loop).
const ABORTED_TOOL_RESULT: &str = "Operation aborted";

fn extract_plain_bash_read_path(cmd: &str) -> Option<&str> {
    let trimmed = cmd.trim();
    if trimmed
        .chars()
        .any(|c| matches!(c, '|' | ';' | '&' | '>' | '<' | '\n' | '\r'))
    {
        return None;
    }
    let parts: Vec<&str> = trimmed.split_whitespace().collect();
    match parts.as_slice() {
        ["cat", path] if !path.starts_with('-') => Some(path),
        ["sed", "-n", range, path] => {
            let unquoted = range.trim_matches(|c| c == '\'' || c == '"');
            let nums = unquoted.strip_suffix('p')?;
            let (a, b) = nums.split_once(',')?;
            if !a.is_empty()
                && !b.is_empty()
                && a.chars().all(|c| c.is_ascii_digit())
                && b.chars().all(|c| c.is_ascii_digit())
            {
                Some(path)
            } else {
                None
            }
        }
        _ => None,
    }
}

#[derive(Clone, Debug)]
struct SpeculativeReadCredit {
    path: String,
    whole: bool,
    from: usize,
    to: usize,
    known: Option<KnownContent>,
}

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

/// What a run needs from its TypeScript host: the port channel, which tools the host runs, and who streams the model.
#[derive(Clone)]
pub struct HostRun {
    pub ports: HostPorts,
    pub run_id: String,
    /// Tools the host runs through `tool.execute`: no gate and no native tool run for them.
    pub host_tools: BTreeSet<String>,
    pub model_transport: ModelTransportKind,
    /// The model of a `model.stream` call.
    pub model: ModelRef,
    pub thinking: Option<String>,
}

/// How one tool call ended.
struct ToolOutcome {
    message: AgentMessage,
    is_error: bool,
    /// The text of the result for the event stream.
    content: String,
    details: Option<Value>,
    /// The tool asked the run to stop after the batch.
    terminate: bool,
}

/// The text blocks of a host tool result, joined as the loop's events carry them.
fn text_of_blocks(content: &[octocode_core_contracts::host::ContentBlock]) -> String {
    content
        .iter()
        .filter_map(|block| match block {
            octocode_core_contracts::host::ContentBlock::Text(text) => Some(text.text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// The tool-result message of a host result: its content blocks, `details` and `structuredContent` as the host sent
/// them, so the next request carries them unchanged.
fn host_result_message(call: &ToolCall, result: &HostToolResult) -> Result<AgentMessage, String> {
    let blocks = result
        .content
        .iter()
        .map(|block| {
            serde_json::to_value(block)
                .and_then(serde_json::from_value::<ContentBlock>)
                .map_err(|err| err.to_string())
        })
        .collect::<Result<Vec<_>, _>>()?;
    let mut message = AgentMessage::tool_result(
        call.id.clone(),
        call.name.clone(),
        "",
        result.is_error,
        result.details.clone().filter(|details| !details.is_null()),
    );
    message.content = Some(MessageContent::Blocks(blocks));
    if let Some(structured) = &result.structured_content {
        message
            .extra
            .insert("structuredContent".to_owned(), structured.clone());
    }
    Ok(message)
}

fn error_outcome(call: &ToolCall, text: String) -> ToolOutcome {
    ToolOutcome {
        message: AgentMessage::tool_result(
            call.id.clone(),
            call.name.clone(),
            text.clone(),
            true,
            None,
        ),
        is_error: true,
        content: text,
        details: None,
        terminate: false,
    }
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
    /// Dollars the model requests cost, summed over the requests that reported a cost (a host transport does).
    pub cost: Option<f64>,
}

/// Parse the leading subagent status word (`done`, `blocked`, `partial`, `failed`).
#[must_use]
pub fn parse_leading_outcome(text: &str) -> Option<String> {
    let first = text.lines().find(|line| !line.trim().is_empty())?.trim();
    let token = first
        .split(|c: char| c.is_whitespace() || c == ':' || c == '-')
        .next()?
        .to_ascii_lowercase();
    matches!(token.as_str(), "done" | "blocked" | "partial" | "failed").then_some(token)
}

fn is_truncated_stop_reason(stop_reason: &str) -> bool {
    matches!(
        stop_reason,
        "length" | "max_tokens" | "MAX_TOKENS" | "max_output_tokens"
    )
}

fn deterministic_jitter_ms(seed_str: &str) -> u64 {
    let mut hash = 2_166_136_261_u32;
    for byte in seed_str.bytes() {
        hash ^= u32::from(byte);
        hash = hash.wrapping_mul(16_777_619);
    }
    u64::from(hash % 400)
}

fn collect_read_paths_in_slice(messages: &[AgentMessage], cwd: &Path) -> BTreeSet<PathBuf> {
    let mut paths = BTreeSet::new();
    let mut record = |raw: &str| {
        let cleaned = raw.trim().trim_matches(|c| c == '"' || c == '\'');
        if !cleaned.is_empty() {
            paths.insert(canonicalize_tool_path(cwd, Path::new(cleaned)));
        }
    };

    for msg in messages {
        match &msg.role {
            Role::Assistant => {
                for call in msg.tool_calls() {
                    match call.name.as_str() {
                        "read" => {
                            if let Some(p) = call
                                .arguments
                                .get("path")
                                .or_else(|| call.arguments.get("file_path"))
                                .and_then(Value::as_str)
                            {
                                record(p);
                            }
                        }
                        "file" => {
                            if let Some(queries) =
                                call.arguments.get("queries").and_then(Value::as_array)
                            {
                                for q in queries {
                                    if matches!(
                                        q.get("type").and_then(Value::as_str),
                                        Some("write" | "edit")
                                    ) && let Some(p) = q.get("path").and_then(Value::as_str)
                                    {
                                        record(p);
                                    }
                                }
                            }
                            if let Some(patch) = call.arguments.get("patch").and_then(Value::as_str)
                            {
                                for line in patch.lines() {
                                    for prefix in
                                        ["*** Add File: ", "*** Update File: ", "*** Move to: "]
                                    {
                                        if let Some(rest) = line.strip_prefix(prefix) {
                                            record(rest);
                                        }
                                    }
                                }
                            }
                        }
                        "bash" => {
                            if let Some(cmd) = call.arguments.get("command").and_then(Value::as_str)
                                && let Some(p) = extract_plain_bash_read_path(cmd)
                            {
                                record(p);
                            }
                        }
                        _ => {}
                    }
                }
            }
            Role::ToolResult => {
                if msg.is_error != Some(true)
                    && msg.tool_name.as_deref() == Some("read")
                    && let Some(p) = msg
                        .details()
                        .and_then(|d| d.get("path"))
                        .and_then(Value::as_str)
                {
                    record(p);
                }
            }
            _ => {}
        }
    }

    paths
}

fn find_clean_compaction_split(messages: &[AgentMessage]) -> Option<usize> {
    let len = messages.len();
    if len < 4 {
        return None;
    }
    let target = len / 2;

    // 1. Prefer a clean `User` turn boundary at or after `target`, else before `target`.
    if let Some(offset) = messages[target..]
        .iter()
        .position(|m| m.is_role(&Role::User))
    {
        return Some(target + offset);
    }
    if let Some(idx) = (1..target)
        .rev()
        .find(|&i| messages[i].is_role(&Role::User))
    {
        return Some(idx);
    }

    // 2. When a multi-turn tool loop has only `messages[0]` as `User`, split at an `Assistant`
    // message boundary so `kept` NEVER begins with an orphaned `ToolResult`.
    if let Some(offset) = messages[target..]
        .iter()
        .position(|m| m.is_role(&Role::Assistant))
    {
        return Some(target + offset);
    }
    (1..target)
        .rev()
        .find(|&i| messages[i].is_role(&Role::Assistant))
}

/// Stateful single-agent session loop owning its isolated `FileGuard`, `GateJudge`,
/// message history, `TurnQueues`, and optional v3 `SessionWriter`.
pub struct AgentSessionLoop {
    session_id: String,
    system_prompt: String,
    endpoint: ModelEndpointConfig,
    tools: Vec<ToolDeclaration>,
    messages: Vec<AgentMessage>,
    message_entry_ids: Vec<Option<String>>,
    guard: FileGuard,
    judge: GateJudge,
    queues: TurnQueues,
    early_start: bool,
    max_requests: u32,
    auto_compact_tokens: Option<u64>,
    prefix_stagger: Option<PrefixStaggerConfig>,
    texts: LoopTexts,
    writer: Option<SessionWriter>,
    shared: SharedRuntimeResources,
    host_gate: Option<Arc<dyn HostGateCallback>>,
    host_run: Option<HostRun>,
    /// How many leading messages the file already holds; `None`: all but the last.
    history_messages: Option<usize>,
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
        let judge = GateJudge::new(lease, false).with_host_gate(host_gate.is_some());
        let initial_len = initial_messages.len();
        Self {
            session_id,
            system_prompt,
            endpoint,
            tools,
            messages: initial_messages,
            message_entry_ids: vec![None; initial_len],
            guard,
            judge,
            queues,
            early_start,
            // 0 is "no stop": the host turned its request budget off.
            max_requests: if max_requests == 0 {
                u32::MAX
            } else {
                max_requests
            },
            auto_compact_tokens: None,
            prefix_stagger: None,
            texts: LoopTexts::default(),
            writer,
            shared,
            host_gate,
            host_run: None,
            history_messages: None,
        }
    }

    /// Says how many leading initial messages the session file already holds (a resumed run); the others are written
    /// at the start. `None` (the default): every message but the last, which is the task.
    pub fn set_history_messages(&mut self, count: Option<usize>) {
        self.history_messages = count;
    }

    /// Ties the run to its TypeScript host: the tools it runs and the model transport it uses. `None` (the default)
    /// keeps every tool native and the model direct.
    pub fn set_host_run(&mut self, host_run: Option<HostRun>) {
        self.host_run = host_run;
    }

    fn is_host_tool(&self, name: &str) -> bool {
        self.host_run
            .as_ref()
            .is_some_and(|host| host.host_tools.contains(name))
    }

    fn model_transport(&self) -> Box<dyn ModelTransport> {
        match &self.host_run {
            Some(host) if host.model_transport == ModelTransportKind::Host => {
                Box::new(HostModelTransport::new(
                    host.ports.clone(),
                    host.run_id.clone(),
                    host.model.clone(),
                    ModelStreamOptions {
                        thinking: host.thinking.clone(),
                        max_tokens: self.endpoint.max_tokens,
                        prompt_cache_key: self.endpoint.prompt_cache_key.clone(),
                        cache_retention: self.endpoint.cache_retention.clone(),
                        tool_choice: None,
                    },
                ))
            }
            _ => Box::new(DirectTransport::new(
                self.shared.http.clone(),
                self.endpoint.clone(),
            )),
        }
    }

    /// Context size at which the loop compacts; `None` (the default) never compacts.
    pub fn set_auto_compact_tokens(&mut self, threshold: Option<u64>) {
        self.auto_compact_tokens = threshold;
    }

    #[cfg(test)]
    pub(crate) const fn max_requests_for_test(&self) -> u32 {
        self.max_requests
    }

    /// Waits for a sibling's cache entry on the first turn; `None` (the default) never waits.
    pub fn set_prefix_stagger(&mut self, stagger: Option<PrefixStaggerConfig>) {
        self.prefix_stagger = stagger;
    }

    /// Model-visible texts the host rendered; a field left unset keeps a short literal.
    pub fn set_texts(&mut self, texts: LoopTexts) {
        self.texts = texts;
    }

    #[must_use]
    pub fn messages(&self) -> &[AgentMessage] {
        &self.messages
    }

    #[must_use]
    pub const fn guard(&self) -> &FileGuard {
        &self.guard
    }

    #[must_use]
    pub const fn queues(&self) -> &TurnQueues {
        &self.queues
    }

    fn record_message(&mut self, msg: AgentMessage, origin: Option<&str>, flush_now: bool) {
        let entry_id = if let Some(w) = &mut self.writer {
            let id = w.append_message(&msg, origin).ok();
            if flush_now {
                let _ = w.flush();
            }
            id
        } else {
            None
        };
        self.messages.push(msg);
        self.message_entry_ids.push(entry_id);
    }

    /// Move queued steering messages into the history; returns whether any were queued.
    fn drain_steering_into_history(&mut self) -> bool {
        let steered = self.queues.drain_steering();
        let any = !steered.is_empty();
        for content in steered {
            self.record_message(AgentMessage::user(content), Some("steer"), false);
        }
        if any && let Some(w) = &mut self.writer {
            let _ = w.flush();
        }
        any
    }

    pub fn push_user_prompt(&mut self, content: String, origin: Option<&str>) {
        self.record_message(AgentMessage::user(content), origin, true);
    }

    /// Trigger context compaction if `last_input_tokens` meets or exceeds `auto_compact_tokens`.
    pub fn maybe_compact_context<F>(&mut self, last_input_tokens: u64, on_event: &mut F)
    where
        F: FnMut(AgentLoopEvent),
    {
        let Some(limit) = self.auto_compact_tokens else {
            return;
        };
        if last_input_tokens < limit || self.messages.len() < 8 {
            return;
        }
        let Some(split_at) = find_clean_compaction_split(&self.messages) else {
            return;
        };

        let guard_cwd = self.guard.cwd().to_path_buf();
        let dropped_reads = collect_read_paths_in_slice(&self.messages[..split_at], &guard_cwd);
        let kept_reads = collect_read_paths_in_slice(&self.messages[split_at..], &guard_cwd);
        for dropped_only in dropped_reads.difference(&kept_reads) {
            self.guard.mark_dropped_from_context(dropped_only);
        }

        let mut summary_lines = Vec::new();
        for msg in &self.messages[..split_at] {
            match &msg.role {
                Role::Assistant => {
                    let calls = msg.tool_calls();
                    let names: Vec<&str> = calls.iter().map(|c| c.name.as_str()).collect();
                    let head: String = msg.text().chars().take(160).collect();
                    summary_lines.push(format!("- Assistant ({names:?}): {head}"));
                }
                Role::ToolResult => {
                    summary_lines.push(format!(
                        "- Tool `{}` (error={})",
                        msg.tool_name.as_deref().unwrap_or("unknown"),
                        msg.is_error == Some(true)
                    ));
                }
                _ => {
                    let head: String = msg.text().chars().take(160).collect();
                    summary_lines.push(format!("- User: {head}"));
                }
            }
        }
        let summary_text = format!(
            "[Compacted earlier context ({split_at} messages, {last_input_tokens} tokens)]\n{}",
            summary_lines.join("\n")
        );

        let kept_msgs = self.messages.split_off(split_at);
        let kept_ids = self.message_entry_ids.split_off(split_at);
        let first_kept_entry_id = kept_ids.iter().flatten().next().cloned();

        let entry_id = if let Some(w) = &mut self.writer {
            let kept_anchor =
                first_kept_entry_id.unwrap_or_else(|| w.leaf_id().unwrap_or("root").to_owned());
            let id = w
                .append_compaction(summary_text.clone(), kept_anchor, last_input_tokens)
                .unwrap_or_else(|_| "compact".to_owned());
            let _ = w.flush();
            id
        } else {
            "compact".to_owned()
        };

        self.messages = std::iter::once(AgentMessage::user(summary_text))
            .chain(kept_msgs)
            .collect();
        self.message_entry_ids = std::iter::once(Some(entry_id.clone()))
            .chain(kept_ids)
            .collect();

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

        // Persist the initial messages the file does not hold yet. A fresh file takes all of them. A file that already
        // has messages is being resumed: the initial messages are its history followed by the new task, so every message
        // but the last is already there and only the last (the task) is written, even if an earlier message equals it.
        if let Some(w) = &mut self.writer {
            let history = if w.has_messages() {
                self.history_messages
                    .unwrap_or_else(|| self.messages.len().saturating_sub(1))
                    .min(self.messages.len())
            } else {
                0
            };
            let held_ids = w.history_entry_ids(&self.messages[..history]);
            for (idx, msg) in self.messages.iter().enumerate() {
                let entry_id = if idx < history {
                    held_ids.get(idx).cloned()
                } else {
                    w.append_message(msg, Some("api")).ok()
                };
                if let Some(slot) = self.message_entry_ids.get_mut(idx) {
                    *slot = entry_id;
                }
            }
            let _ = w.flush();
        }

        let read_only_tools: BTreeSet<String> = self
            .tools
            .iter()
            .filter(|t| t.read_only_hint)
            .map(|t| t.name.clone())
            .collect();

        let host_tool_names: BTreeSet<String> = self
            .host_run
            .as_ref()
            .map(|host| host.host_tools.clone())
            .unwrap_or_default();
        let transport = self.model_transport();

        let mut total_usage = TokenUsage::default();
        let mut total_cost: Option<f64> = None;
        let mut requests = 0_u32;
        let mut last_text = String::new();
        let mut fatal_error: Option<String> = None;
        let mut wrap_up_injected = false;
        let jitter_ms = deterministic_jitter_ms(&self.session_id);

        // A steer typed while the run was waiting to start joins the first request.
        self.drain_steering_into_history();

        while requests < self.max_requests {
            if cancel.is_cancelled() {
                break;
            }

            if !wrap_up_injected && self.max_requests >= 6 && requests + 2 == self.max_requests {
                wrap_up_injected = true;
                let note = AgentMessage::user(
                    self.texts
                        .budget_wrap_up
                        .clone()
                        .unwrap_or_else(|| FALLBACK_BUDGET_WRAP_UP.to_owned()),
                );
                self.record_message(note, Some("api"), false);
            }

            let turn = requests + 1;
            on_event(AgentLoopEvent::TurnStart { turn });
            on_event(AgentLoopEvent::MessageStart { turn });

            let provider_key = if self.endpoint.provider.is_empty() {
                "default"
            } else {
                self.endpoint.provider.as_str()
            };

            // Only a run the host told to wait for its siblings' cache entry waits, and only that long.
            let mut stagger_permit = match self.prefix_stagger {
                Some(cfg) if turn == 1 => {
                    match self
                        .shared
                        .stagger
                        .acquire(
                            self.endpoint.prompt_cache_key.as_deref(),
                            Duration::from_millis(cfg.ttl_ms),
                            Some(Duration::from_millis(cfg.max_wait_ms)),
                            cancel,
                        )
                        .await
                    {
                        Ok(permit) => Some(permit),
                        Err(_) => break,
                    }
                }
                _ => None,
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
                let speculation_closed = AtomicBool::new(false);
                let cwd_buf = self.judge.cwd().to_path_buf();
                let judge_snapshot = self.judge.clone();
                let ro_set = &read_only_tools;
                let host_set = &host_tool_names;
                let spec_map = &mut speculative_tasks;
                let event_sink = std::sync::Mutex::new(&mut on_event);
                let warm_permit = &mut stagger_permit;

                // A host tool never runs speculatively (the host runs it once, in order) and, like any tool that is
                // not read-only, closes speculation for the calls after it.
                let mut on_delta = |delta: AssistantDelta| {
                    // First response bytes: the provider cache prefix is warm for waiters.
                    if let Some(permit) = warm_permit.as_mut() {
                        permit.mark_warm();
                    }
                    if let AssistantDelta::ToolCallStart { ref name, .. } = delta {
                        let ro_hint = !host_set.contains(name)
                            && (ro_set.contains(name)
                                || matches!(name.as_str(), "read" | "search"));
                        if !ro_hint {
                            speculation_closed.store(true, Ordering::SeqCst);
                        }
                    }
                    if let Ok(mut emit) = event_sink.lock() {
                        emit(AgentLoopEvent::MessageUpdate { turn, delta });
                    }
                };
                let mut on_early_call = |early_call: ToolCall| {
                    let ro_hint = !host_set.contains(&early_call.name)
                        && (ro_set.contains(&early_call.name)
                            || matches!(early_call.name.as_str(), "read" | "search"));
                    if !ro_hint {
                        speculation_closed.store(true, Ordering::SeqCst);
                        return;
                    }
                    if !can_speculate
                        || speculation_closed.load(Ordering::SeqCst)
                        || !judge_snapshot.can_early_start(
                            &early_call.name,
                            &early_call.arguments,
                            ro_hint,
                        )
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
                                let whole = d.get("whole").and_then(Value::as_bool).unwrap_or(true);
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
                                let known = match (
                                    d.get("sha256").and_then(Value::as_str),
                                    d.get("size").and_then(Value::as_u64),
                                ) {
                                    (Some(sha), Some(sz)) => Some(KnownContent {
                                        sha256: sha.to_owned(),
                                        size: sz,
                                    }),
                                    _ => None,
                                };
                                Some(SpeculativeReadCredit {
                                    path: p,
                                    whole,
                                    from,
                                    to,
                                    known,
                                })
                            });
                            (out, credit)
                        } else {
                            (execute_search(&call_args, &task_cwd), None)
                        }
                    });
                    spec_map.insert(early_call.id, handle);
                };
                let res = transport
                    .stream_turn(
                        TurnRequest {
                            system_prompt: &self.system_prompt,
                            messages: &self.messages,
                            tools: &self.tools,
                        },
                        cancel,
                        &mut on_delta,
                        &mut on_early_call,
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
            if let Some(cost) = completed.cost {
                total_cost = Some(total_cost.unwrap_or(0.0) + cost);
            }
            let host_message = completed.message;
            let completed = completed.turn;
            total_usage = total_usage.add(completed.usage);
            if !completed.text.trim().is_empty() {
                last_text.clone_from(&completed.text);
            }

            let stop_reason = completed.stop_reason;
            // A transport that owns the message shape (the host's) hands over the assistant message; it is kept as it
            // came, so thinking signatures and provider metadata survive into the next request.
            let assistant_msg = host_message.unwrap_or_else(|| {
                AgentMessage::assistant(
                    &completed.text,
                    completed.thinking.as_deref(),
                    &completed.tool_calls,
                    completed.usage,
                    &stop_reason,
                )
            });
            self.record_message(assistant_msg.clone(), None, false);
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
                // Steering is polled before follow-ups after every turn, as in the TS loop.
                if self.drain_steering_into_history() {
                    continue;
                }
                let follow_ups = self.queues.drain_follow_up();
                if follow_ups.is_empty() {
                    break;
                }
                for item in follow_ups {
                    self.record_message(AgentMessage::user(item), Some("follow-up"), false);
                }
                if let Some(w) = &mut self.writer {
                    let _ = w.flush();
                }
                continue;
            }

            // Truncated turn guard: NEVER execute partial/cutoff tool calls when `stop_reason`
            // indicates the assistant turn hit the output token ceiling.
            if is_truncated_stop_reason(&stop_reason) {
                for (call_id, handle) in speculative_tasks {
                    handle.abort();
                    on_event(AgentLoopEvent::ToolCallDiscarded {
                        tool_call_id: call_id,
                    });
                }
                for call in completed.tool_calls {
                    let err_content = fill_tool_text(
                        self.texts
                            .truncated_turn
                            .as_deref()
                            .unwrap_or(FALLBACK_TRUNCATED_TURN),
                        &call.name,
                        &stop_reason,
                    );
                    let err_details = Some(json!({
                        "truncatedTurn": true,
                        "stopReason": stop_reason,
                    }));
                    on_event(AgentLoopEvent::ToolExecutionEnd {
                        tool_call_id: call.id.clone(),
                        tool_name: call.name.clone(),
                        is_error: true,
                        content: err_content.clone(),
                        details: err_details.clone(),
                    });
                    let result_msg = AgentMessage::tool_result(
                        call.id,
                        call.name,
                        err_content,
                        true,
                        err_details,
                    );
                    self.record_message(result_msg, None, false);
                }
                self.drain_steering_into_history();
                if let Some(w) = &mut self.writer {
                    let _ = w.flush();
                }
                on_event(AgentLoopEvent::TurnEnd {
                    turn,
                    usage: completed.usage,
                });
                self.maybe_compact_context(completed.usage.total_tokens, &mut on_event);
                continue;
            }

            // The whole batch runs even when a steer arrives; the steer is added after the results.
            // A cancel stops the batch, and every call not reached still gets an aborted result.
            // `terminate_flags` holds, per call, whether its result asked the run to stop.
            let mut terminate_flags: Vec<bool> = Vec::new();
            for call in completed.tool_calls {
                terminate_flags.push(false);
                if cancel.is_cancelled() {
                    if let Some(handle) = speculative_tasks.remove(&call.id) {
                        handle.abort();
                        on_event(AgentLoopEvent::ToolCallDiscarded {
                            tool_call_id: call.id.clone(),
                        });
                    }
                    on_event(AgentLoopEvent::ToolExecutionStart {
                        tool_call_id: call.id.clone(),
                        tool_name: call.name.clone(),
                        input: call.arguments.clone(),
                    });
                    on_event(AgentLoopEvent::ToolExecutionEnd {
                        tool_call_id: call.id.clone(),
                        tool_name: call.name.clone(),
                        is_error: true,
                        content: ABORTED_TOOL_RESULT.to_owned(),
                        details: None,
                    });
                    let aborted =
                        AgentMessage::aborted_tool_result(call.id, call.name, ABORTED_TOOL_RESULT);
                    self.record_message(aborted, None, false);
                    continue;
                }

                on_event(AgentLoopEvent::ToolExecutionStart {
                    tool_call_id: call.id.clone(),
                    tool_name: call.name.clone(),
                    input: call.arguments.clone(),
                });

                // A host tool goes to the host's own pipeline (permission judge, hooks, execution): no gate here.
                if self.is_host_tool(&call.name) {
                    let outcome = self.run_host_tool(&call, cancel, &mut on_event).await;
                    if let Some(flag) = terminate_flags.last_mut() {
                        *flag = outcome.terminate;
                    }
                    on_event(AgentLoopEvent::ToolExecutionEnd {
                        tool_call_id: call.id,
                        tool_name: call.name,
                        is_error: outcome.is_error,
                        content: outcome.content,
                        details: outcome.details,
                    });
                    self.record_message(outcome.message, None, false);
                    continue;
                }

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
                            details: Some(json!({ "gateDenied": true })),
                        }
                    }
                    GateDecision::AskHost {
                        reason,
                        execute_on_host,
                        ..
                    } => {
                        if let Some(handle) = speculative_tasks.remove(&call.id) {
                            handle.abort();
                            on_event(AgentLoopEvent::ToolCallDiscarded {
                                tool_call_id: call.id.clone(),
                            });
                        }
                        if let Some(cb) = &self.host_gate {
                            let reply = cb.ask_host(call.clone(), reason, execute_on_host).await;
                            if !reply.allowed {
                                ToolExecutionOutput {
                                    content: reply
                                        .reason
                                        .unwrap_or_else(|| "Tool call denied by host.".to_owned()),
                                    is_error: true,
                                    details: Some(json!({ "gateDenied": true })),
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
                                content: reason,
                                is_error: true,
                                details: Some(json!({ "gateDenied": true })),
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

                let result_msg = AgentMessage::tool_result(
                    call.id,
                    call.name,
                    tool_output.content,
                    tool_output.is_error,
                    tool_output.details,
                );
                self.record_message(result_msg, None, false);
            }

            // Clean up any leftover speculative tasks
            for (call_id, handle) in speculative_tasks {
                handle.abort();
                on_event(AgentLoopEvent::ToolCallDiscarded {
                    tool_call_id: call_id,
                });
            }

            // Drain any steering messages queued during tool execution
            let steered = self.drain_steering_into_history();

            if let Some(w) = &mut self.writer {
                let _ = w.flush();
            }
            on_event(AgentLoopEvent::TurnEnd {
                turn,
                usage: completed.usage,
            });

            self.maybe_compact_context(completed.usage.total_tokens, &mut on_event);

            // As in the TypeScript loop: when every result of the batch asked to terminate, no request follows unless
            // steering or a follow-up is queued.
            if !terminate_flags.is_empty() && terminate_flags.iter().all(|flag| *flag) {
                if steered {
                    continue;
                }
                let follow_ups = self.queues.drain_follow_up();
                if follow_ups.is_empty() {
                    break;
                }
                for item in follow_ups {
                    self.record_message(AgentMessage::user(item), Some("follow-up"), false);
                }
                if let Some(w) = &mut self.writer {
                    let _ = w.flush();
                }
            }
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
            cost: total_cost,
        }
    }

    /// Runs a host tool through the `tool.execute` port and turns the host's reply into the tool result. Chunks become
    /// `ToolExecutionUpdate` events. A cancelled run (or a call the run's end cut off) records the aborted result; a
    /// failed or unreadable reply records an error result with the host's message.
    async fn run_host_tool<F>(
        &self,
        call: &ToolCall,
        cancel: &Cancellation,
        on_event: &mut F,
    ) -> ToolOutcome
    where
        F: FnMut(AgentLoopEvent) + Send,
    {
        let Some(host) = &self.host_run else {
            return error_outcome(call, format!("Tool {} has no host to run it", call.name));
        };
        let request = match serde_json::to_value(ToolExecuteRequest {
            tool_call_id: call.id.clone(),
            name: call.name.clone(),
            input: call.arguments.clone(),
            early: Some(false),
        }) {
            Ok(request) => request,
            Err(err) => return error_outcome(call, format!("tool.execute request failed: {err}")),
        };
        let reply = host
            .ports
            .call(
                &host.run_id,
                HostPort::ToolExecute,
                request,
                |chunk| {
                    let output = match serde_json::from_value::<ToolExecuteChunk>(chunk.clone()) {
                        Ok(chunk) => text_of_blocks(&chunk.partial.content),
                        Err(_) => chunk.to_string(),
                    };
                    on_event(AgentLoopEvent::ToolExecutionUpdate {
                        tool_call_id: call.id.clone(),
                        output,
                    });
                },
                cancel,
            )
            .await;
        let payload = match reply {
            Ok(payload) => payload,
            Err(err) if cancel.is_cancelled() || err.kind.as_deref() == Some(KIND_CANCELLED) => {
                return ToolOutcome {
                    message: AgentMessage::aborted_tool_result(
                        call.id.clone(),
                        call.name.clone(),
                        ABORTED_TOOL_RESULT,
                    ),
                    is_error: true,
                    content: ABORTED_TOOL_RESULT.to_owned(),
                    details: None,
                    terminate: false,
                };
            }
            Err(err) => return error_outcome(call, err.message),
        };
        let result = match serde_json::from_value::<HostToolResult>(payload) {
            Ok(result) => result,
            Err(err) => {
                return error_outcome(call, format!("tool.execute reply is malformed: {err}"));
            }
        };
        match host_result_message(call, &result) {
            Ok(message) => ToolOutcome {
                message,
                is_error: result.is_error,
                content: text_of_blocks(&result.content),
                details: result.details.filter(|details| !details.is_null()),
                terminate: result.terminate == Some(true),
            },
            Err(err) => error_outcome(call, format!("tool.execute reply is malformed: {err}")),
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
            if let Some(c) = credit {
                let resolved = canonicalize_tool_path(self.guard.cwd(), Path::new(&c.path));
                self.guard.record_read(
                    &resolved,
                    c.known,
                    !c.whole,
                    (!c.whole).then_some(LineRange {
                        from: c.from,
                        to: c.to,
                    }),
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
            content: fill_tool_text(
                self.texts
                    .unknown_tool
                    .as_deref()
                    .unwrap_or(FALLBACK_UNKNOWN_TOOL),
                &call.name,
                "",
            ),
            is_error: true,
            details: None,
        }
    }
}
