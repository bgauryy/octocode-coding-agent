use serde::{Deserialize, Serialize};

/// Frames arriving from the Node `ApplicationService` over NDJSON.
/// Matches `ApplicationFrameSchema` in `packages/contracts/src/application.ts`
/// plus the initial `host.meta` frame from `modes/rust-tui/index.ts`.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type")]
pub enum WireMessage {
    #[serde(rename = "host.meta")]
    HostMeta {
        #[serde(default)]
        version: String,
        #[serde(default)]
        cwd: String,
        #[serde(rename = "gitBranch")]
        git_branch: Option<String>,
    },
    #[serde(rename = "snapshot")]
    Snapshot { snapshot: Box<ApplicationSnapshot> },
    #[serde(rename = "event")]
    Event { event: ApplicationEvent },
    #[serde(rename = "receipt")]
    Receipt {
        ok: bool,
        #[serde(default)]
        error: Option<String>,
    },
    #[serde(rename = "resumed")]
    Resumed {},
    #[serde(rename = "heartbeat")]
    Heartbeat {},
    #[serde(other)]
    Unknown,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationSnapshot {
    #[serde(default)]
    pub session_id: String,
    #[serde(default)]
    pub phase: Option<String>,
    #[serde(default)]
    pub status: Option<String>,
    #[serde(default)]
    pub status_detail: Option<String>,
    #[serde(default)]
    pub streaming: bool,
    #[serde(default)]
    pub model: Option<ModelInfo>,
    #[serde(default)]
    pub models: Vec<ModelInfo>,
    #[serde(default)]
    pub messages: Vec<ApplicationMessage>,
    #[serde(default)]
    pub tools: Vec<ApplicationTool>,
    #[serde(default)]
    pub steering: Vec<String>,
    #[serde(default)]
    pub follow_up: Vec<String>,
    #[serde(default)]
    pub usage: Option<UsageInfo>,
    #[serde(default)]
    pub awaiting: Option<AwaitingDialog>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub provider: Option<String>,
    #[serde(default)]
    pub name: Option<String>,
}

#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UsageInfo {
    #[serde(default)]
    pub input_tokens: Option<u64>,
    #[serde(default)]
    pub output_tokens: Option<u64>,
    #[serde(default)]
    pub cost_usd: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AwaitingOption {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub label: String,
    #[serde(default)]
    pub description: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AwaitingDialog {
    #[serde(default)]
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub options: Vec<AwaitingOption>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationMessage {
    pub id: String,
    pub role: String,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub content: Vec<ContentBlock>,
    #[serde(default)]
    pub error_message: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ApplicationTool {
    pub tool_call_id: String,
    pub tool_name: String,
    #[serde(default)]
    pub hint: Option<String>,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub status: String,
    #[serde(default)]
    pub duration_ms: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type")]
pub enum ContentBlock {
    #[serde(rename = "text")]
    Text {
        #[serde(default)]
        text: String,
    },
    #[serde(rename = "thinking")]
    Thinking {
        #[serde(default)]
        thinking: String,
        #[serde(default)]
        text: Option<String>,
    },
    #[serde(rename = "toolCall")]
    ToolCall {
        #[serde(default)]
        name: String,
    },
    #[serde(other)]
    Other,
}

#[derive(Debug, Clone, Deserialize)]
pub struct DeltaBlock {
    pub index: usize,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "type")]
pub enum ApplicationEvent {
    #[serde(rename = "message.started")]
    MessageStarted { message: ApplicationMessage },
    #[serde(rename = "message.completed")]
    MessageCompleted { message: ApplicationMessage },
    #[serde(rename = "message.delta")]
    MessageDelta {
        #[serde(rename = "messageId")]
        message_id: String,
        #[serde(default)]
        delta: String,
        #[serde(default)]
        block: Option<DeltaBlock>,
        #[serde(default)]
        text: Option<String>,
        #[serde(default)]
        content: Option<Vec<ContentBlock>>,
    },
    #[serde(rename = "tool.started")]
    ToolStarted {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        #[serde(rename = "toolName")]
        tool_name: String,
        #[serde(default)]
        hint: Option<String>,
        #[serde(default)]
        text: Option<String>,
    },
    #[serde(rename = "tool.progress")]
    ToolProgress {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        #[serde(rename = "toolName")]
        tool_name: String,
        #[serde(default)]
        hint: Option<String>,
        #[serde(default)]
        text: Option<String>,
    },
    #[serde(rename = "tool.completed")]
    ToolCompleted {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        #[serde(rename = "toolName")]
        tool_name: String,
        #[serde(default)]
        hint: Option<String>,
        #[serde(default)]
        text: Option<String>,
        #[serde(default)]
        failed: Option<bool>,
        #[serde(rename = "durationMs", default)]
        duration_ms: Option<u64>,
    },
    #[serde(rename = "session.phase")]
    SessionPhase { phase: String },
    #[serde(rename = "session.status")]
    SessionStatus {
        status: String,
        #[serde(default)]
        detail: Option<String>,
    },
    #[serde(rename = "session.model")]
    SessionModel { model: Option<ModelInfo> },
    #[serde(rename = "session.models")]
    SessionModels {
        #[serde(default)]
        models: Vec<ModelInfo>,
    },
    #[serde(rename = "session.usage")]
    SessionUsage { usage: UsageInfo },
    #[serde(rename = "session.awaiting")]
    SessionAwaiting { awaiting: Option<AwaitingDialog> },
    #[serde(rename = "session.reset")]
    SessionReset {
        #[serde(default)]
        messages: Vec<ApplicationMessage>,
        #[serde(default)]
        tools: Vec<ApplicationTool>,
    },
    #[serde(rename = "run.started")]
    RunStarted {},
    #[serde(rename = "run.settled")]
    RunSettled {
        #[serde(default)]
        aborted: bool,
    },
    #[serde(rename = "queue.changed")]
    QueueChanged {
        #[serde(default)]
        steering: Vec<String>,
        #[serde(rename = "followUp", default)]
        follow_up: Vec<String>,
    },
    #[serde(rename = "application.error")]
    ApplicationError { message: String },
    #[serde(other)]
    Other,
}

/// Commands sent from the Rust TUI to the Node `ApplicationService`.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "action")]
pub enum OutgoingCommand {
    #[serde(rename = "prompt")]
    Prompt {
        #[serde(rename = "commandId")]
        command_id: String,
        text: String,
    },
    #[serde(rename = "steer")]
    Steer {
        #[serde(rename = "commandId")]
        command_id: String,
        text: String,
    },
    #[serde(rename = "abort")]
    Abort {
        #[serde(rename = "commandId")]
        command_id: String,
    },
    #[serde(rename = "answer")]
    Answer {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(rename = "dialogId")]
        dialog_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        choice: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        text: Option<String>,
    },
    #[serde(rename = "setModel")]
    SetModel {
        #[serde(rename = "commandId")]
        command_id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        provider: Option<String>,
        #[serde(rename = "modelId")]
        model_id: String,
    },
}
