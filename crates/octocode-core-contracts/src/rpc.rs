//! JSON frames of the subagent pool: the commands the host sends the in-process addon (`NapiPoolHandle`) and the
//! events it sends back (1..=256 parallel subagent runs).

use crate::host::{HostCall, HostCancel, HostChunk, HostReply, ModelRef};
use crate::messages::{AgentMessage, ModelEndpointConfig, TokenUsage, ToolDeclaration};
use serde::{Deserialize, Serialize};

/// Immutable capability lease evaluated at subagent start.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RunCapabilityLease {
    pub run_id: String,
    pub agent_id: String,
    pub cwd: String,
    #[serde(default)]
    pub read_only: bool,
    #[serde(default)]
    pub lean: bool,
    #[serde(default)]
    pub hooks: String,
    #[serde(default)]
    pub permission_mode: String,
    #[serde(default)]
    pub permission_grants: Vec<String>,
    #[serde(default)]
    pub local_research_preauthorized: bool,
    #[serde(default)]
    pub allowed_scratch_roots: Vec<String>,
    #[serde(default)]
    pub allowed_write_roots: Vec<String>,
}

/// Result of a tool executed by the Node host when a call requires UI/host state.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostToolExecution {
    pub content: String,
    #[serde(default)]
    pub is_error: bool,
    #[serde(default)]
    pub exposed: bool,
}

/// Request starting one concurrent subagent in the pool. The pool refuses a request with no `tools` or an empty
/// `system_prompt`: the host assembles both for the child's real tool set.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRunRequest {
    pub run_id: String,
    pub lease: RunCapabilityLease,
    pub system_prompt: String,
    pub initial_messages: Vec<AgentMessage>,
    /// How many leading `initial_messages` the session file already holds; the rest are written when the run starts.
    /// Absent: all but the last, the task, which a resumed run adds to its file.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub history_messages: Option<usize>,
    #[serde(default)]
    pub tools: Vec<RunToolDeclaration>,
    pub endpoint: ModelEndpointConfig,
    /// Who sends the model request. `direct` (the default) streams over `endpoint`; `host` asks the `model.stream`
    /// port, and `endpoint` then only names the provider, the model and the cache settings.
    #[serde(default)]
    pub model_transport: ModelTransportKind,
    /// The model the `model.stream` port runs, as the host's model registry names it (`api` is the host's api id,
    /// which can be one `endpoint.api` cannot spell). Absent: derived from `endpoint`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_model: Option<ModelRef>,
    /// Thinking level passed to the `model.stream` port; absent: the model's default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    #[serde(default = "default_max_requests")]
    pub max_requests: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<String>,
    /// Context size at which the loop compacts; absent: the loop never compacts.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto_compact_tokens: Option<u64>,
    /// Present only when TS decided the run waits for its siblings' cache entry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix_stagger: Option<PrefixStaggerConfig>,
    /// Model-visible texts rendered by TS; absent fields fall back to short literals.
    #[serde(default)]
    pub texts: LoopTexts,
}

/// Who runs a tool of a run.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolRunner {
    /// Rust runs the tool (its own read, search, file and bash tools) behind its own gate.
    #[default]
    Native,
    /// The host runs the tool through the `tool.execute` port, behind the host's own permission pipeline: Rust runs
    /// no gate for it and calls no native tool of that name.
    Host,
}

/// Who sends a run's model requests.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ModelTransportKind {
    /// Rust builds and sends the request over `endpoint`.
    #[default]
    Direct,
    /// The host streams the model through the `model.stream` port.
    Host,
}

/// A tool declaration of a start request: the declaration the model sees, flat, plus who runs it. `runner` is not part
/// of the declaration handed to a model.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct RunToolDeclaration {
    #[serde(flatten)]
    pub declaration: ToolDeclaration,
    #[serde(default)]
    pub runner: ToolRunner,
}

impl From<ToolDeclaration> for RunToolDeclaration {
    fn from(declaration: ToolDeclaration) -> Self {
        Self {
            declaration,
            runner: ToolRunner::Native,
        }
    }
}

/// Cache-prefix wait for a run: the lifetime of the entry it writes and how long a follower waits for a leader's.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PrefixStaggerConfig {
    pub ttl_ms: u64,
    pub max_wait_ms: u64,
}

/// Model-visible texts of the pooled loop. `{tool}` and `{stopReason}` are replaced by the loop.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LoopTexts {
    /// User note added when two requests remain.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub budget_wrap_up: Option<String>,
    /// Error result of a tool call cut off by the output limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated_turn: Option<String>,
    /// Error result of a call to a tool the run does not have.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unknown_tool: Option<String>,
}

const fn default_max_requests() -> u32 {
    160
}

/// Command sent from the host to the pool.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PoolCommand {
    Ping {
        id: String,
    },
    StartRun {
        run: Box<StartRunRequest>,
    },
    CancelRun {
        #[serde(rename = "runId")]
        run_id: String,
        #[serde(rename = "userStop", default)]
        user_stop: bool,
    },
    /// Queue a steering message for the active run; it reaches the model's next request.
    /// A run that is unknown or already settled ignores it, as `CancelRun` does.
    Steer {
        #[serde(rename = "runId")]
        run_id: String,
        content: String,
    },
    /// Queue a follow-up message for the active run; it starts another turn once the run would otherwise settle.
    FollowUp {
        #[serde(rename = "runId")]
        run_id: String,
        content: String,
    },
    /// A stream delta or progress for a `HostCall` the host is serving (wire `host_chunk`).
    HostChunk(HostChunk),
    /// The end of a `HostCall` (wire `host_reply`).
    HostReply(HostReply),
    Shutdown,
}

/// Progress phase reported by a pooled subagent run.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProgressPhase {
    Requesting,
    Responding,
    ToolStart,
    ToolEnd,
    Denied,
}

/// Event sent from the pool to the host.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PoolEvent {
    Pong {
        id: String,
        #[serde(rename = "activeRuns")]
        active_runs: usize,
    },
    Progress {
        #[serde(rename = "runId")]
        run_id: String,
        phase: ProgressPhase,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
        #[serde(rename = "toolName", default, skip_serializing_if = "Option::is_none")]
        tool_name: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<TokenUsage>,
    },
    /// Run a host port for a run (wire `host_call`).
    HostCall(HostCall),
    /// The run was cancelled or the call timed out; the host aborts the call (wire `host_cancel`).
    HostCancel(HostCancel),
    RunSettled {
        #[serde(rename = "runId")]
        run_id: String,
        text: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        outcome: Option<String>,
        usage: TokenUsage,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
        requests: u32,
        #[serde(default)]
        exposed: bool,
        #[serde(default)]
        cancelled: bool,
        #[serde(
            rename = "sessionFile",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        session_file: Option<String>,
    },
}
