//! The host-shaped messages the loop makes itself: tool results, the aborted assistant message, the failure message.
//! Everything else the host keeps (and sends) is opaque.

use crate::cache_ledger::now_ms;
use octocode_core_contracts::host::{
    ContentBlock, HostToolResult, ModelRef, TextBlock, ToolPhases,
};
use serde_json::{Map, Value, json};

/// The text blocks of a result, joined as the typed events carry them.
pub(crate) fn text_of(result: &HostToolResult) -> String {
    result
        .content
        .iter()
        .filter_map(|block| match block {
            ContentBlock::Text(text) => Some(text.text.as_str()),
            _ => None,
        })
        .collect::<Vec<_>>()
        .join("\n")
}

/// `createErrorToolResult`: a text block and empty details.
pub(crate) fn error_result(text: impl Into<String>) -> HostToolResult {
    HostToolResult {
        content: vec![ContentBlock::Text(TextBlock {
            text: text.into(),
            text_signature: None,
            annotations: None,
            extra: Map::new(),
        })],
        details: Some(json!({})),
        structured_content: None,
        is_error: true,
        terminate: None,
        usage: None,
        progress: None,
        phases: None,
    }
}

/// A user message for a string the runtime's queues hold.
pub(crate) fn user_message(text: &str) -> Value {
    json!({ "role": "user", "content": text, "timestamp": now_ms() })
}

fn empty_usage() -> Value {
    json!({
        "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "totalTokens": 0,
        "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 }
    })
}

/// The reply a provider gives a request whose run was cancelled before it was sent (`abortedAssistantResponse`).
pub(crate) fn aborted_assistant(model: &ModelRef, thinking: Option<&str>) -> Value {
    json!({
        "role": "assistant", "content": [], "api": model.api, "provider": model.provider, "model": model.id,
        "usage": empty_usage(), "stopReason": "aborted", "errorMessage": "Request was aborted",
        "timestamp": now_ms(), "thinkingLevel": thinking.unwrap_or("off"),
    })
}

/// The message that ends a run whose loop failed (`runFailureMessage`).
pub(crate) fn failure_assistant(model: &ModelRef, error: &str, aborted: bool) -> Value {
    json!({
        "role": "assistant", "content": [{ "type": "text", "text": "" }], "api": model.api,
        "provider": model.provider, "model": model.id, "usage": empty_usage(),
        "stopReason": if aborted { "aborted" } else { "error" }, "errorMessage": error, "timestamp": now_ms(),
    })
}

/// A tool result message as the agent loop records it (`createToolResultMessage`).
pub(crate) fn tool_result_message(
    tool_call_id: &str,
    tool_name: &str,
    result: &HostToolResult,
    is_error: bool,
    duration_ms: Option<u64>,
    phases: Option<ToolPhases>,
) -> Value {
    let mut message = Map::new();
    message.insert("role".to_owned(), json!("toolResult"));
    message.insert("toolCallId".to_owned(), json!(tool_call_id));
    message.insert("toolName".to_owned(), json!(tool_name));
    message.insert("content".to_owned(), json!(result.content));
    if let Some(details) = &result.details {
        message.insert("details".to_owned(), details.clone());
    }
    if let Some(structured) = &result.structured_content {
        message.insert("structuredContent".to_owned(), structured.clone());
    }
    if let Some(usage) = &result.usage {
        message.insert("usage".to_owned(), json!(usage));
    }
    message.insert("isError".to_owned(), json!(is_error));
    if let Some(duration) = duration_ms {
        message.insert("durationMs".to_owned(), json!(duration));
    }
    if let Some(phases) = phases {
        message.insert("phases".to_owned(), json!(phases));
    }
    message.insert("timestamp".to_owned(), json!(now_ms()));
    Value::Object(message)
}

/// The phases a result message records: the host's, merged with the runtime's (`toolCallPhases`): only the ones that
/// took a millisecond or more, `early` only when set, and none at all when nothing is left.
pub(crate) fn merged_phases(
    host: Option<&ToolPhases>,
    queued_ms: u64,
    held_ms: u64,
    early: bool,
) -> Option<ToolPhases> {
    let keep = |value: u64| u32::try_from(value).ok().filter(|ms| *ms >= 1);
    let phases = ToolPhases {
        prepare_ms: host.and_then(|p| p.prepare_ms).filter(|ms| *ms >= 1),
        finalize_ms: host.and_then(|p| p.finalize_ms).filter(|ms| *ms >= 1),
        queued_ms: keep(queued_ms).or(host.and_then(|p| p.queued_ms).filter(|ms| *ms >= 1)),
        held_ms: keep(held_ms),
        early: (early || host.and_then(|p| p.early) == Some(true)).then_some(true),
    };
    (phases != ToolPhases::default()).then_some(phases)
}

/// The `result` of a `tool_execution_end` event: `AgentToolResult` without the runtime's own fields.
pub(crate) fn result_event_value(result: &HostToolResult) -> Value {
    // Phases belong to the recorded result message, not to the tool's result.
    let mut value = json!(result);
    if let Some(map) = value.as_object_mut() {
        map.remove("phases");
    }
    value
}
