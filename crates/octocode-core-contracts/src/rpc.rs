//! NDJSON RPC frames for both `octocode-core pool` (1..=256 parallel subagent
//! execution) and `octocode-core rpc` (the full interactive/headless session host
//! consumed by the Node TUI).

use crate::events::AgentLoopEvent;
use crate::messages::{
    AgentMessage, ModelEndpointConfig, QueueDrainMode, TokenUsage, ToolDeclaration,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;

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

/// Request starting one concurrent subagent inside `octocode-core pool`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRunRequest {
    pub run_id: String,
    pub lease: RunCapabilityLease,
    pub system_prompt: String,
    pub initial_messages: Vec<AgentMessage>,
    #[serde(default)]
    pub tools: Vec<ToolDeclaration>,
    pub endpoint: ModelEndpointConfig,
    #[serde(default = "default_max_requests")]
    pub max_requests: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_dir: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub goal: Option<String>,
}

const fn default_max_requests() -> u32 {
    160
}

/// Inbound NDJSON command sent from Node coordinator to `octocode-core pool`.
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
    GateReply {
        #[serde(rename = "requestId")]
        request_id: String,
        allowed: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<HostToolExecution>,
    },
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

/// Outbound NDJSON event sent from `octocode-core pool` to the Node coordinator.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum PoolEvent {
    Ready {
        pid: u32,
        #[serde(rename = "maxConcurrency")]
        max_concurrency: usize,
        #[serde(rename = "shellConcurrency")]
        shell_concurrency: usize,
    },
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
    TranscriptTurn {
        #[serde(rename = "runId")]
        run_id: String,
        message: AgentMessage,
    },
    GateAsk {
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(rename = "runId")]
        run_id: String,
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        #[serde(rename = "toolName")]
        tool_name: String,
        input: Value,
        #[serde(rename = "executeOnHost")]
        execute_on_host: bool,
    },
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

/// Configuration payload initializing an interactive or headless session.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitSessionRequest {
    pub session_id: String,
    pub cwd: String,
    pub session_dir: String,
    pub system_prompt: String,
    pub endpoint: ModelEndpointConfig,
    #[serde(default)]
    pub tools: Vec<ToolDeclaration>,
    #[serde(default)]
    pub early_start: bool,
    #[serde(default)]
    pub steering_mode: QueueDrainMode,
    #[serde(default)]
    pub follow_up_mode: QueueDrainMode,
}

/// Inbound NDJSON command sent from the Node TUI / SDK to `octocode-core rpc`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HostRpcCommand {
    InitSession {
        init: Box<InitSessionRequest>,
    },
    Prompt {
        content: String,
    },
    Steer {
        content: String,
    },
    FollowUp {
        content: String,
    },
    Abort,
    ApprovalReply {
        #[serde(rename = "requestId")]
        request_id: String,
        allowed: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        result: Option<HostToolExecution>,
    },
    Shutdown,
}

/// Outbound NDJSON event sent from `octocode-core rpc` to the Node TUI / SDK.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum HostRpcEvent {
    SessionReady {
        #[serde(rename = "sessionId")]
        session_id: String,
        #[serde(rename = "sessionFile")]
        session_file: String,
    },
    LoopEvent {
        event: AgentLoopEvent,
    },
    ApprovalAsk {
        #[serde(rename = "requestId")]
        request_id: String,
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        #[serde(rename = "toolName")]
        tool_name: String,
        input: Value,
        reason: String,
        #[serde(rename = "executeOnHost")]
        execute_on_host: bool,
    },
    Error {
        message: String,
    },
}
