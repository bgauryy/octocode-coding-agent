//! JSON frames of the subagent pool: the commands the host sends the in-process addon (`NapiPoolHandle`) and the
//! events it sends back (1..=256 parallel subagent runs).

use crate::host::{HostCall, HostCancel, HostChunk, HostReply, HostTurns, ModelRef, ToolChoice};
use crate::messages::{ModelEndpointConfig, TokenUsage};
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

/// Request starting one run in the pool. Every run is host-backed: the host keeps its prompt, tools and messages, and
/// the pool refuses a request without `host_turns`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRunRequest {
    pub run_id: String,
    pub lease: RunCapabilityLease,
    /// The model endpoint: a host-backed run only names the provider, the model and the cache settings in it (the host
    /// sends every request).
    pub endpoint: ModelEndpointConfig,
    /// The model the `model.stream` port runs for a host-backed run, as the host's model registry names it (`api` is
    /// the host's api id, which can be one `endpoint.api` cannot spell). Absent: derived from `endpoint`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_model: Option<ModelRef>,
    /// Thinking level passed to the `model.stream` port of a host-backed run; absent: the model's default.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    /// Present only when TS decided the run waits for its siblings' cache entry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix_stagger: Option<PrefixStaggerConfig>,
    /// What the runtime needs to keep the run's cache ledger; absent: the ledger has no lifetime and no history.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache: Option<CacheStartConfig>,
    /// Model-visible texts rendered by TS; absent fields fall back to short literals.
    #[serde(default)]
    pub texts: LoopTexts,
    /// Present for a host-backed run (the main session): the host keeps the canonical messages and the runtime
    /// sequences the run through the turn, tool, event and model ports.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub host_turns: Option<HostTurns>,
    /// Which concurrency lane the run counts in; `subagent` when absent.
    #[serde(default, skip_serializing_if = "RunLane::is_default")]
    pub lane: RunLane,
}

/// The concurrency lane of a run. The pool's limit (`subagents.maxPool`) bounds the `subagent` lane only: the main
/// session's own run never takes a permit, so a main run that waits on the child it started cannot starve it.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum RunLane {
    #[default]
    Subagent,
    Main,
}

impl RunLane {
    #[must_use]
    pub const fn is_default(&self) -> bool {
        matches!(self, Self::Subagent)
    }
}

/// Why a prefix the provider cached no longer matches what the next request sends.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PrefixMove {
    /// The next request goes to another provider or model.
    Model,
    /// The next request uses another cache key.
    Key,
    /// The history was compacted after the last request.
    Compaction,
}

/// What the runtime saw of one agent's prompt cache: the last request and what its reply reported. TypeScript saves it
/// with the child's record and hands it back to the pure rule (`cache_state`), so the rule has one owner.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheFacts {
    pub provider: String,
    pub model: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_key: Option<String>,
    /// Lifetime of the history entry the last request wrote; absent when the catalog names none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lifetime_ms: Option<u64>,
    /// When the last request was made (epoch milliseconds); 0 before the first reply.
    pub request_at_ms: u64,
    /// Prompt tokens of the last request: input, cache reads and cache writes.
    pub prompt_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    /// Replies recorded, across every run of the agent.
    pub requests: u32,
    /// Whether any reply reported cache activity (a read or a write).
    pub reported_cache: bool,
    /// A change after the last request that moves the cached prefix.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prefix_moved: Option<PrefixMove>,
}

/// What a start request gives the run's cache ledger.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStartConfig {
    /// Lifetime of the history entry this run's requests write (from the catalog); absent: unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lifetime_ms: Option<u64>,
    /// The facts the agent's earlier run saved: a resumed run continues the same ledger entry.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prior: Option<CacheFacts>,
}

/// The state of an agent's prompt cache.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CacheStateKind {
    Warm,
    Cold,
    Unknown,
}

/// Why a cache is cold.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ColdCause {
    /// Past 90% of the entry's lifetime since the last request.
    Expired,
    /// The last reply read and wrote no cache tokens.
    NoCacheActivity,
    ModelChanged,
    KeyChanged,
    Compacted,
}

/// The result of the cache rule for one agent at one time.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheState {
    pub state: CacheStateKind,
    /// When a warm cache turns cold (epoch milliseconds); only when `state` is `warm`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub warm_until_ms: Option<u64>,
    /// Milliseconds left until `warm_until_ms`; only when `state` is `warm`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub remaining_ms: Option<u64>,
    /// Prompt tokens of the last request: the prefix a follow-up would read warm or rewrite cold.
    pub cached_prefix_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cold_cause: Option<ColdCause>,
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
    /// Error result of a tool call cut off by the output limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub truncated_turn: Option<String>,
    /// Error result of a call to a tool the run does not have.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub unknown_tool: Option<String>,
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
    /// A run that is unknown or already settled ignores it, as `CancelRun` does. With `toolChoice: "none"` the message
    /// is the run's last word: its next request and every later one declare no tool choice but `none` (the host's
    /// final request at the hard request limit).
    Steer {
        #[serde(rename = "runId")]
        run_id: String,
        content: String,
        #[serde(
            rename = "toolChoice",
            default,
            skip_serializing_if = "Option::is_none"
        )]
        tool_choice: Option<ToolChoice>,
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
        /// The run's cache ledger entry, when it made a request or continued an earlier one.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        cache: Option<CacheFacts>,
    },
}
