//! Typed event stream emitted by the Rust agentic event loop to the Node TUI,
//! headless print mode, `/web` `ApplicationStream`, and parent coordinators.

use crate::messages::{AgentMessage, TokenUsage, ToolCall};
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Fine-grained delta emitted while an assistant turn streams from the model.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum AssistantDelta {
    Text {
        delta: String,
    },
    Thinking {
        delta: String,
    },
    ToolCallStart {
        index: usize,
        id: String,
        name: String,
    },
    ToolCallArguments {
        index: usize,
        delta: String,
    },
    /// A stream event of a host-transport model that no variant above names (block starts and ends, partial
    /// messages), passed through as the host sent it.
    HostEvent {
        event: Value,
    },
}

/// Live lifecycle events emitted in strict causal order by `AgentSessionLoop`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AgentLoopEvent {
    AgentStart {
        #[serde(rename = "sessionId")]
        session_id: String,
    },
    TurnStart {
        turn: u32,
    },
    MessageStart {
        #[serde(rename = "turn")]
        turn: u32,
    },
    MessageUpdate {
        turn: u32,
        delta: AssistantDelta,
    },
    MessageEnd {
        turn: u32,
        message: AgentMessage,
    },
    /// Speculative read-only tool call started before the assistant message finished streaming.
    ToolCallEarlyStart {
        call: ToolCall,
    },
    ToolCallDiscarded {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
    },
    ToolExecutionStart {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        #[serde(rename = "toolName")]
        tool_name: String,
        input: Value,
    },
    ToolExecutionUpdate {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        output: String,
    },
    ToolExecutionEnd {
        #[serde(rename = "toolCallId")]
        tool_call_id: String,
        #[serde(rename = "toolName")]
        tool_name: String,
        #[serde(rename = "isError")]
        is_error: bool,
        content: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        details: Option<Value>,
    },
    TurnEnd {
        turn: u32,
        usage: TokenUsage,
    },
    CompactionPerformed {
        #[serde(rename = "entryId")]
        entry_id: String,
        #[serde(rename = "tokensBefore")]
        tokens_before: u64,
    },
    AgentSettled {
        #[serde(rename = "sessionId")]
        session_id: String,
        turns: u32,
        usage: TokenUsage,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        error: Option<String>,
    },
}
