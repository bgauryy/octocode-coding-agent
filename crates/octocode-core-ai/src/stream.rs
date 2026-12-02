//! Streaming SSE model execution across OpenAI Chat Completions, OpenAI
//! Responses, Anthropic Messages, and Google Gemini over a shared `reqwest::Client`.

use crate::cancellation::Cancellation;
use futures_util::StreamExt;
use octocode_core_contracts::events::AssistantDelta;
use octocode_core_contracts::messages::{
    AgentMessage, ContentBlock, ModelEndpointConfig, ProviderWireApi, Role, TokenUsage, ToolCall,
    ToolDeclaration,
};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::time::Duration;

const DEFAULT_READ_TIMEOUT: Duration = Duration::from_secs(300);

#[derive(Clone, Debug)]
pub struct CompletedAssistantTurn {
    pub text: String,
    pub thinking: Option<String>,
    pub tool_calls: Vec<ToolCall>,
    pub usage: TokenUsage,
    pub stop_reason: String,
}

#[derive(Clone, Debug)]
pub struct ProviderError {
    pub message: String,
    pub status: Option<u16>,
    pub retry_after: Option<Duration>,
    pub cancelled: bool,
}

/// Build a connection-pooled HTTP client suitable for 100+ concurrent SSE streams.
pub fn build_http_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .read_timeout(DEFAULT_READ_TIMEOUT)
        .pool_max_idle_per_host(128)
        .build()
        .map_err(|err| format!("Failed to initialize HTTP client: {err}"))
}

fn parse_retry_after(headers: &reqwest::header::HeaderMap) -> Option<Duration> {
    let raw = headers.get("retry-after")?.to_str().ok()?.trim();
    let secs = raw.parse::<u64>().ok()?;
    Some(Duration::from_secs(secs.min(300)))
}

/// One message as the text-only provider bodies send it. Blocks Rust does not read (images, documents, unknown
/// types) are skipped as text-only content always was; roles with no wire turn (system, summaries) are skipped.
enum WireTurn {
    User {
        content: String,
    },
    Assistant {
        text: String,
        tool_calls: Vec<ToolCall>,
    },
    ToolResult {
        tool_call_id: String,
        tool_name: String,
        content: String,
        is_error: bool,
    },
}

fn wire_turns(messages: &[AgentMessage]) -> Vec<WireTurn> {
    messages
        .iter()
        .filter_map(|msg| match msg.role {
            Role::User | Role::Custom => {
                let content = msg.text();
                let only_unread_blocks = content.is_empty()
                    && msg
                        .blocks()
                        .iter()
                        .any(|block| !matches!(block, ContentBlock::Text(_)));
                (!only_unread_blocks).then_some(WireTurn::User { content })
            }
            Role::Assistant => Some(WireTurn::Assistant {
                text: msg.text(),
                tool_calls: msg.tool_calls(),
            }),
            Role::ToolResult => Some(WireTurn::ToolResult {
                tool_call_id: msg.tool_call_id.clone().unwrap_or_default(),
                tool_name: msg
                    .tool_name
                    .clone()
                    .unwrap_or_else(|| "unknown".to_owned()),
                content: msg.text(),
                is_error: msg.is_error == Some(true),
            }),
            Role::System | Role::Other(_) => None,
        })
        .collect()
}

fn build_openai_completions_body(
    endpoint: &ModelEndpointConfig,
    system_prompt: &str,
    messages: &[AgentMessage],
    tools: &[ToolDeclaration],
) -> Value {
    let mut wire = Vec::with_capacity(messages.len().saturating_add(1));
    if !system_prompt.is_empty() {
        wire.push(json!({ "role": "system", "content": system_prompt }));
    }
    for msg in &wire_turns(messages) {
        match msg {
            WireTurn::User { content } => {
                wire.push(json!({ "role": "user", "content": content }));
            }
            WireTurn::Assistant { text, tool_calls } => {
                if tool_calls.is_empty() {
                    wire.push(json!({ "role": "assistant", "content": text }));
                } else {
                    let calls: Vec<Value> = tool_calls
                        .iter()
                        .map(|c| {
                            json!({
                                "id": c.id,
                                "type": "function",
                                "function": { "name": c.name, "arguments": c.arguments.to_string() }
                            })
                        })
                        .collect();
                    wire.push(json!({
                        "role": "assistant",
                        "content": if text.is_empty() { Value::Null } else { Value::String(text.clone()) },
                        "tool_calls": calls,
                    }));
                }
            }
            WireTurn::ToolResult {
                tool_call_id,
                content,
                ..
            } => {
                wire.push(json!({
                    "role": "tool",
                    "tool_call_id": tool_call_id,
                    "content": content,
                }));
            }
        }
    }
    let mut body = json!({
        "model": endpoint.model,
        "messages": wire,
        "stream": true,
        "stream_options": { "include_usage": true },
    });
    if let Some(max) = endpoint.max_tokens {
        body["max_tokens"] = json!(max);
    }
    if let Some(temp) = endpoint.temperature {
        body["temperature"] = json!(temp);
    }
    if let Some(key) = &endpoint.prompt_cache_key {
        body["prompt_cache_key"] = json!(key);
    }
    if !tools.is_empty() {
        body["tools"] = Value::Array(
            tools
                .iter()
                .map(|t| {
                    json!({
                        "type": "function",
                        "function": {
                            "name": t.name,
                            "description": t.description,
                            "parameters": t.parameters,
                        }
                    })
                })
                .collect(),
        );
    }
    body
}

fn build_openai_responses_body(
    endpoint: &ModelEndpointConfig,
    system_prompt: &str,
    messages: &[AgentMessage],
    tools: &[ToolDeclaration],
) -> Value {
    let mut input = Vec::with_capacity(messages.len());
    for msg in &wire_turns(messages) {
        match msg {
            WireTurn::User { content } => {
                input.push(json!({
                    "type": "message",
                    "role": "user",
                    "content": [{ "type": "input_text", "text": content }],
                }));
            }
            WireTurn::Assistant { text, tool_calls } => {
                if !text.is_empty() {
                    input.push(json!({
                        "type": "message",
                        "role": "assistant",
                        "content": [{ "type": "output_text", "text": text }],
                    }));
                }
                for call in tool_calls {
                    input.push(json!({
                        "type": "function_call",
                        "call_id": call.id,
                        "name": call.name,
                        "arguments": call.arguments.to_string(),
                    }));
                }
            }
            WireTurn::ToolResult {
                tool_call_id,
                content,
                ..
            } => {
                input.push(json!({
                    "type": "function_call_output",
                    "call_id": tool_call_id,
                    "output": content,
                }));
            }
        }
    }
    let mut body = json!({
        "model": endpoint.model,
        "input": input,
        "stream": true,
    });
    if !system_prompt.is_empty() {
        body["instructions"] = json!(system_prompt);
    }
    if let Some(max) = endpoint.max_tokens {
        body["max_output_tokens"] = json!(max);
    }
    if let Some(key) = &endpoint.prompt_cache_key {
        body["prompt_cache_key"] = json!(key);
    }
    if !tools.is_empty() {
        body["tools"] = Value::Array(
            tools
                .iter()
                .map(|t| {
                    json!({
                        "type": "function",
                        "name": t.name,
                        "description": t.description,
                        "parameters": t.parameters,
                    })
                })
                .collect(),
        );
    }
    body
}

fn build_anthropic_body(
    endpoint: &ModelEndpointConfig,
    system_prompt: &str,
    messages: &[AgentMessage],
    tools: &[ToolDeclaration],
) -> Value {
    let mut wire: Vec<Value> = Vec::new();
    for msg in &wire_turns(messages) {
        match msg {
            WireTurn::User { content } => {
                wire.push(json!({
                    "role": "user",
                    "content": [{ "type": "text", "text": content }],
                }));
            }
            WireTurn::Assistant { text, tool_calls } => {
                let mut blocks = Vec::new();
                if !text.is_empty() {
                    blocks.push(json!({ "type": "text", "text": text }));
                }
                for call in tool_calls {
                    blocks.push(json!({
                        "type": "tool_use",
                        "id": call.id,
                        "name": call.name,
                        "input": call.arguments,
                    }));
                }
                wire.push(json!({ "role": "assistant", "content": blocks }));
            }
            WireTurn::ToolResult {
                tool_call_id,
                content,
                is_error,
                ..
            } => {
                let block = json!({
                    "type": "tool_result",
                    "tool_use_id": tool_call_id,
                    "content": content,
                    "is_error": is_error,
                });
                if let Some(last) = wire.last_mut()
                    && last.get("role").and_then(Value::as_str) == Some("user")
                    && let Some(arr) = last.get_mut("content").and_then(Value::as_array_mut)
                    && arr
                        .first()
                        .and_then(|b| b.get("type"))
                        .and_then(Value::as_str)
                        == Some("tool_result")
                {
                    arr.push(block);
                } else {
                    wire.push(json!({ "role": "user", "content": [block] }));
                }
            }
        }
    }
    let mut body = json!({
        "model": endpoint.model,
        "max_tokens": endpoint.max_tokens.unwrap_or(8192),
        "messages": wire,
        "stream": true,
    });
    if !system_prompt.is_empty() {
        body["system"] = json!([{
            "type": "text",
            "text": system_prompt,
            "cache_control": { "type": "ephemeral" }
        }]);
    }
    if !tools.is_empty() {
        body["tools"] = Value::Array(
            tools
                .iter()
                .map(|t| {
                    json!({
                        "name": t.name,
                        "description": t.description,
                        "input_schema": t.parameters,
                    })
                })
                .collect(),
        );
    }
    body
}

fn build_gemini_body(
    endpoint: &ModelEndpointConfig,
    system_prompt: &str,
    messages: &[AgentMessage],
    tools: &[ToolDeclaration],
) -> Value {
    let mut contents: Vec<Value> = Vec::new();
    for msg in &wire_turns(messages) {
        match msg {
            WireTurn::User { content } => {
                contents.push(json!({
                    "role": "user",
                    "parts": [{ "text": content }],
                }));
            }
            WireTurn::Assistant { text, tool_calls } => {
                let mut parts = Vec::new();
                if !text.is_empty() {
                    parts.push(json!({ "text": text }));
                }
                for call in tool_calls {
                    parts.push(json!({
                        "functionCall": { "name": call.name, "args": call.arguments }
                    }));
                }
                contents.push(json!({ "role": "model", "parts": parts }));
            }
            WireTurn::ToolResult {
                tool_name, content, ..
            } => {
                contents.push(json!({
                    "role": "user",
                    "parts": [{
                        "functionResponse": {
                            "name": tool_name,
                            "response": { "result": content }
                        }
                    }],
                }));
            }
        }
    }
    let mut body = json!({ "contents": contents });
    if !system_prompt.is_empty() {
        body["systemInstruction"] = json!({ "parts": [{ "text": system_prompt }] });
    }
    if let Some(max) = endpoint.max_tokens {
        body["generationConfig"] = json!({ "maxOutputTokens": max });
    }
    if !tools.is_empty() {
        body["tools"] = json!([{
            "functionDeclarations": tools.iter().map(|t| json!({
                "name": t.name,
                "description": t.description,
                "parameters": t.parameters,
            })).collect::<Vec<_>>()
        }]);
    }
    body
}

#[derive(Default)]
struct PartialCall {
    id: String,
    name: String,
    args_json: String,
    structured_args: Option<Value>,
    announced: bool,
}

impl PartialCall {
    fn to_tool_call(&self, fallback_idx: usize) -> Option<ToolCall> {
        if self.name.is_empty() {
            return None;
        }
        let arguments = if let Some(val) = &self.structured_args {
            val.clone()
        } else if self.args_json.trim().is_empty() {
            json!({})
        } else {
            serde_json::from_str::<Value>(&self.args_json)
                .unwrap_or_else(|_| json!({ "_raw": self.args_json }))
        };
        Some(ToolCall {
            id: if self.id.is_empty() {
                format!("call_{fallback_idx}_{}", self.name)
            } else {
                self.id.clone()
            },
            name: self.name.clone(),
            arguments,
        })
    }
}

#[derive(Default)]
struct TurnAccumulator {
    text: String,
    thinking: String,
    calls: BTreeMap<usize, PartialCall>,
    emitted_early: BTreeSet<usize>,
    usage: TokenUsage,
    stop_reason: String,
}

impl TurnAccumulator {
    fn maybe_emit_early(&mut self, idx: usize, on_early_call: &mut impl FnMut(ToolCall)) {
        if self.emitted_early.contains(&idx) {
            return;
        }
        if let Some(partial) = self.calls.get(&idx)
            && let Some(call) = partial.to_tool_call(idx)
        {
            self.emitted_early.insert(idx);
            on_early_call(call);
        }
    }

    fn finish(self) -> CompletedAssistantTurn {
        let tool_calls: Vec<ToolCall> = self
            .calls
            .into_iter()
            .filter_map(|(idx, partial)| partial.to_tool_call(idx))
            .collect();
        let stop_reason = if self.stop_reason.is_empty() {
            if tool_calls.is_empty() {
                "stop".to_owned()
            } else {
                "toolUse".to_owned()
            }
        } else {
            self.stop_reason
        };
        CompletedAssistantTurn {
            text: self.text,
            thinking: if self.thinking.is_empty() {
                None
            } else {
                Some(self.thinking)
            },
            tool_calls,
            usage: self.usage,
            stop_reason,
        }
    }
}

/// Stream one model turn with live `AssistantDelta` callbacks and early
/// tool-call notifications as soon as individual tool blocks close.
pub async fn stream_turn(
    http: &reqwest::Client,
    endpoint: &ModelEndpointConfig,
    system_prompt: &str,
    messages: &[AgentMessage],
    tools: &[ToolDeclaration],
    cancel: &Cancellation,
    mut on_delta: impl FnMut(AssistantDelta),
    mut on_early_call: impl FnMut(ToolCall),
) -> Result<CompletedAssistantTurn, ProviderError> {
    if cancel.is_cancelled() {
        return Err(ProviderError {
            message: "Cancelled".to_owned(),
            status: None,
            retry_after: None,
            cancelled: true,
        });
    }

    let body = match endpoint.api {
        ProviderWireApi::OpenaiCompletions => {
            build_openai_completions_body(endpoint, system_prompt, messages, tools)
        }
        ProviderWireApi::OpenaiResponses => {
            build_openai_responses_body(endpoint, system_prompt, messages, tools)
        }
        ProviderWireApi::AnthropicMessages => {
            build_anthropic_body(endpoint, system_prompt, messages, tools)
        }
        ProviderWireApi::GoogleGemini => {
            build_gemini_body(endpoint, system_prompt, messages, tools)
        }
    };

    let mut request = http.post(&endpoint.url).json(&body);
    for (name, value) in &endpoint.headers {
        request = request.header(name, value);
    }

    let response = tokio::select! {
        biased;
        () = cancel.cancelled() => {
            return Err(ProviderError {
                message: "Cancelled".to_owned(),
                status: None,
                retry_after: None,
                cancelled: true,
            });
        }
        res = request.send() => match res {
            Ok(resp) => resp,
            Err(err) => {
                return Err(ProviderError {
                    message: format!("Model HTTP send error: {err}"),
                    status: err.status().map(|s| s.as_u16()),
                    retry_after: None,
                    cancelled: false,
                });
            }
        }
    };

    let status = response.status();
    if !status.is_success() {
        let retry_after = parse_retry_after(response.headers());
        let body_text = response.text().await.unwrap_or_default();
        let preview: String = body_text.chars().take(600).collect();
        return Err(ProviderError {
            message: format!("Provider HTTP {}: {preview}", status.as_u16()),
            status: Some(status.as_u16()),
            retry_after,
            cancelled: false,
        });
    }

    let mut acc = TurnAccumulator::default();
    let mut stream = response.bytes_stream();
    let mut pending = String::new();

    loop {
        let next = tokio::select! {
            biased;
            () = cancel.cancelled() => {
                return Err(ProviderError {
                    message: "Cancelled".to_owned(),
                    status: None,
                    retry_after: None,
                    cancelled: true,
                });
            }
            item = stream.next() => item,
        };
        let Some(chunk_res) = next else {
            break;
        };
        let bytes = chunk_res.map_err(|err| ProviderError {
            message: format!("SSE stream read error: {err}"),
            status: None,
            retry_after: None,
            cancelled: false,
        })?;
        pending.push_str(&String::from_utf8_lossy(&bytes));

        while let Some(pos) = pending.find('\n') {
            let line = pending[..pos].trim_end_matches('\r').to_owned();
            pending.drain(..=pos);
            let Some(data) = line.strip_prefix("data:") else {
                continue;
            };
            let payload = data.trim();
            if payload.is_empty() || payload == "[DONE]" {
                continue;
            }
            let Ok(event) = serde_json::from_str::<Value>(payload) else {
                continue;
            };
            apply_sse_event(
                endpoint.api,
                &event,
                &mut acc,
                &mut on_delta,
                &mut on_early_call,
            );
        }
    }

    Ok(acc.finish())
}

fn apply_sse_event(
    api: ProviderWireApi,
    event: &Value,
    acc: &mut TurnAccumulator,
    on_delta: &mut impl FnMut(AssistantDelta),
    on_early_call: &mut impl FnMut(ToolCall),
) {
    match api {
        ProviderWireApi::OpenaiCompletions => {
            if let Some(usage) = event.get("usage") {
                let input = usage
                    .get("prompt_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(acc.usage.input);
                let output = usage
                    .get("completion_tokens")
                    .and_then(Value::as_u64)
                    .unwrap_or(acc.usage.output);
                let cached = usage
                    .get("prompt_tokens_details")
                    .and_then(|d| d.get("cached_tokens"))
                    .and_then(Value::as_u64)
                    .unwrap_or(acc.usage.cache_read);
                acc.usage = TokenUsage {
                    input: input.saturating_sub(cached),
                    output,
                    cache_read: cached,
                    cache_write: 0,
                    total_tokens: input.saturating_add(output),
                };
            }
            let Some(choice) = event
                .get("choices")
                .and_then(Value::as_array)
                .and_then(|a| a.first())
            else {
                return;
            };
            if let Some(reason) = choice.get("finish_reason").and_then(Value::as_str) {
                acc.stop_reason = if reason == "tool_calls" {
                    "toolUse".to_owned()
                } else {
                    reason.to_owned()
                };
                if reason == "tool_calls" {
                    let indices: Vec<usize> = acc.calls.keys().copied().collect();
                    for idx in indices {
                        acc.maybe_emit_early(idx, on_early_call);
                    }
                }
            }
            let Some(delta) = choice.get("delta") else {
                return;
            };
            if let Some(thinking) = delta.get("reasoning_content").and_then(Value::as_str)
                && !thinking.is_empty()
            {
                acc.thinking.push_str(thinking);
                on_delta(AssistantDelta::Thinking {
                    delta: thinking.to_owned(),
                });
            }
            if let Some(text) = delta.get("content").and_then(Value::as_str)
                && !text.is_empty()
            {
                acc.text.push_str(text);
                on_delta(AssistantDelta::Text {
                    delta: text.to_owned(),
                });
            }
            if let Some(calls) = delta.get("tool_calls").and_then(Value::as_array) {
                for call in calls {
                    let idx = call
                        .get("index")
                        .and_then(Value::as_u64)
                        .and_then(|v| usize::try_from(v).ok())
                        .unwrap_or(0);
                    if idx > 0 {
                        acc.maybe_emit_early(idx - 1, on_early_call);
                    }
                    let entry = acc.calls.entry(idx).or_default();
                    if let Some(id) = call.get("id").and_then(Value::as_str) {
                        entry.id.push_str(id);
                    }
                    if let Some(func) = call.get("function") {
                        if let Some(name) = func.get("name").and_then(Value::as_str) {
                            entry.name.push_str(name);
                        }
                        if !entry.announced && !entry.name.is_empty() {
                            entry.announced = true;
                            on_delta(AssistantDelta::ToolCallStart {
                                index: idx,
                                id: entry.id.clone(),
                                name: entry.name.clone(),
                            });
                        }
                        if let Some(args) = func.get("arguments").and_then(Value::as_str)
                            && !args.is_empty()
                        {
                            entry.args_json.push_str(args);
                            on_delta(AssistantDelta::ToolCallArguments {
                                index: idx,
                                delta: args.to_owned(),
                            });
                        }
                    }
                }
            }
        }
        ProviderWireApi::OpenaiResponses => {
            let Some(kind) = event.get("type").and_then(Value::as_str) else {
                return;
            };
            let idx = event
                .get("output_index")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(0);
            match kind {
                "response.output_text.delta" => {
                    if let Some(delta) = event.get("delta").and_then(Value::as_str)
                        && !delta.is_empty()
                    {
                        acc.text.push_str(delta);
                        on_delta(AssistantDelta::Text {
                            delta: delta.to_owned(),
                        });
                    }
                }
                "response.reasoning_summary_text.delta" => {
                    if let Some(delta) = event.get("delta").and_then(Value::as_str)
                        && !delta.is_empty()
                    {
                        acc.thinking.push_str(delta);
                        on_delta(AssistantDelta::Thinking {
                            delta: delta.to_owned(),
                        });
                    }
                }
                "response.output_item.added" => {
                    if let Some(item) = event.get("item")
                        && item.get("type").and_then(Value::as_str) == Some("function_call")
                    {
                        let entry = acc.calls.entry(idx).or_default();
                        if let Some(id) = item.get("call_id").and_then(Value::as_str) {
                            entry.id = id.to_owned();
                        }
                        if let Some(name) = item.get("name").and_then(Value::as_str) {
                            entry.name = name.to_owned();
                        }
                        entry.announced = true;
                        on_delta(AssistantDelta::ToolCallStart {
                            index: idx,
                            id: entry.id.clone(),
                            name: entry.name.clone(),
                        });
                    }
                }
                "response.function_call_arguments.delta" => {
                    if let Some(delta) = event.get("delta").and_then(Value::as_str)
                        && !delta.is_empty()
                    {
                        acc.calls.entry(idx).or_default().args_json.push_str(delta);
                        on_delta(AssistantDelta::ToolCallArguments {
                            index: idx,
                            delta: delta.to_owned(),
                        });
                    }
                }
                "response.output_item.done" => {
                    acc.maybe_emit_early(idx, on_early_call);
                }
                "response.completed" => {
                    if let Some(usage) = event.get("response").and_then(|r| r.get("usage")) {
                        let input = usage
                            .get("input_tokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        let output = usage
                            .get("output_tokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        let cached = usage
                            .get("input_tokens_details")
                            .and_then(|d| d.get("cached_tokens"))
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        acc.usage = TokenUsage {
                            input: input.saturating_sub(cached),
                            output,
                            cache_read: cached,
                            cache_write: 0,
                            total_tokens: input.saturating_add(output),
                        };
                    }
                }
                _ => {}
            }
        }
        ProviderWireApi::AnthropicMessages => {
            let Some(kind) = event.get("type").and_then(Value::as_str) else {
                return;
            };
            let idx = event
                .get("index")
                .and_then(Value::as_u64)
                .and_then(|v| usize::try_from(v).ok())
                .unwrap_or(0);
            match kind {
                "message_start" => {
                    if let Some(usage) = event.get("message").and_then(|m| m.get("usage")) {
                        acc.usage.input = usage
                            .get("input_tokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        acc.usage.cache_read = usage
                            .get("cache_read_input_tokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                        acc.usage.cache_write = usage
                            .get("cache_creation_input_tokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(0);
                    }
                }
                "content_block_start" => {
                    if let Some(block) = event.get("content_block")
                        && block.get("type").and_then(Value::as_str) == Some("tool_use")
                    {
                        let entry = acc.calls.entry(idx).or_default();
                        if let Some(id) = block.get("id").and_then(Value::as_str) {
                            entry.id = id.to_owned();
                        }
                        if let Some(name) = block.get("name").and_then(Value::as_str) {
                            entry.name = name.to_owned();
                        }
                        entry.announced = true;
                        on_delta(AssistantDelta::ToolCallStart {
                            index: idx,
                            id: entry.id.clone(),
                            name: entry.name.clone(),
                        });
                    }
                }
                "content_block_delta" => {
                    if let Some(delta) = event.get("delta") {
                        match delta.get("type").and_then(Value::as_str) {
                            Some("text_delta") => {
                                if let Some(t) = delta.get("text").and_then(Value::as_str)
                                    && !t.is_empty()
                                {
                                    acc.text.push_str(t);
                                    on_delta(AssistantDelta::Text {
                                        delta: t.to_owned(),
                                    });
                                }
                            }
                            Some("thinking_delta") => {
                                if let Some(t) = delta.get("thinking").and_then(Value::as_str)
                                    && !t.is_empty()
                                {
                                    acc.thinking.push_str(t);
                                    on_delta(AssistantDelta::Thinking {
                                        delta: t.to_owned(),
                                    });
                                }
                            }
                            Some("input_json_delta") => {
                                if let Some(p) = delta.get("partial_json").and_then(Value::as_str)
                                    && !p.is_empty()
                                {
                                    acc.calls.entry(idx).or_default().args_json.push_str(p);
                                    on_delta(AssistantDelta::ToolCallArguments {
                                        index: idx,
                                        delta: p.to_owned(),
                                    });
                                }
                            }
                            _ => {}
                        }
                    }
                }
                "content_block_stop" => {
                    acc.maybe_emit_early(idx, on_early_call);
                }
                "message_delta" => {
                    if let Some(reason) = event
                        .get("delta")
                        .and_then(|d| d.get("stop_reason"))
                        .and_then(Value::as_str)
                    {
                        acc.stop_reason = if reason == "tool_use" {
                            "toolUse".to_owned()
                        } else {
                            reason.to_owned()
                        };
                    }
                    if let Some(usage) = event.get("usage") {
                        acc.usage.output = usage
                            .get("output_tokens")
                            .and_then(Value::as_u64)
                            .unwrap_or(acc.usage.output);
                        acc.usage.total_tokens = acc
                            .usage
                            .input
                            .saturating_add(acc.usage.cache_read)
                            .saturating_add(acc.usage.cache_write)
                            .saturating_add(acc.usage.output);
                    }
                }
                _ => {}
            }
        }
        ProviderWireApi::GoogleGemini => {
            if let Some(meta) = event.get("usageMetadata") {
                let prompt = meta
                    .get("promptTokenCount")
                    .and_then(Value::as_u64)
                    .unwrap_or(acc.usage.input);
                let out = meta
                    .get("candidatesTokenCount")
                    .and_then(Value::as_u64)
                    .unwrap_or(acc.usage.output);
                let cached = meta
                    .get("cachedContentTokenCount")
                    .and_then(Value::as_u64)
                    .unwrap_or(acc.usage.cache_read);
                acc.usage = TokenUsage {
                    input: prompt.saturating_sub(cached),
                    output: out,
                    cache_read: cached,
                    cache_write: 0,
                    total_tokens: prompt.saturating_add(out),
                };
            }
            if let Some(parts) = event
                .get("candidates")
                .and_then(Value::as_array)
                .and_then(|c| c.first())
                .and_then(|c| c.get("content"))
                .and_then(|c| c.get("parts"))
                .and_then(Value::as_array)
            {
                for part in parts {
                    if let Some(text) = part.get("text").and_then(Value::as_str)
                        && !text.is_empty()
                    {
                        acc.text.push_str(text);
                        on_delta(AssistantDelta::Text {
                            delta: text.to_owned(),
                        });
                    }
                    if let Some(fc) = part.get("functionCall")
                        && let Some(name) = fc.get("name").and_then(Value::as_str)
                    {
                        let next_idx = acc.calls.len();
                        let args = fc.get("args").cloned().unwrap_or_else(|| json!({}));
                        let id = format!("gemini_call_{next_idx}");
                        acc.calls.insert(
                            next_idx,
                            PartialCall {
                                id: id.clone(),
                                name: name.to_owned(),
                                args_json: String::new(),
                                structured_args: Some(args),
                                announced: true,
                            },
                        );
                        on_delta(AssistantDelta::ToolCallStart {
                            index: next_idx,
                            id,
                            name: name.to_owned(),
                        });
                        acc.maybe_emit_early(next_idx, on_early_call);
                    }
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture(name: &str) -> AgentMessage {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../octocode-core-contracts/fixtures/messages")
            .join(format!("{name}.ndjson"));
        let raw = std::fs::read_to_string(path).unwrap_or_else(|e| panic!("{name}: {e}"));
        serde_json::from_str(raw.lines().next().unwrap_or("{}"))
            .unwrap_or_else(|e| panic!("{name}: {e}"))
    }

    fn endpoint() -> ModelEndpointConfig {
        ModelEndpointConfig {
            api: ProviderWireApi::AnthropicMessages,
            url: "http://x".to_owned(),
            model: "m".to_owned(),
            provider: "p".to_owned(),
            headers: BTreeMap::new(),
            max_tokens: None,
            temperature: None,
            prompt_cache_key: None,
            cache_retention: None,
        }
    }

    #[test]
    fn typescript_history_reaches_the_bodies_as_text_and_tool_calls_only() {
        let history = vec![
            fixture("system"),
            fixture("user"),
            fixture("assistant"),
            fixture("tool-result"),
            fixture("custom"),
        ];
        let body = build_anthropic_body(&endpoint(), "sys", &history, &[]);
        let wire = body["messages"].as_array().cloned().unwrap_or_default();
        // user text (image skipped), assistant text + two calls (thinking skipped), tool result, custom as user text.
        assert_eq!(wire.len(), 4);
        assert_eq!(
            wire[0]["content"],
            json!([{ "type": "text", "text": "What does this screenshot show?" }])
        );
        let assistant = wire[1]["content"].as_array().cloned().unwrap_or_default();
        assert_eq!(
            assistant
                .iter()
                .map(|b| b["type"].clone())
                .collect::<Vec<_>>(),
            [json!("text"), json!("tool_use"), json!("tool_use")]
        );
        assert_eq!(wire[2]["content"][0]["tool_use_id"], "toolu_01");
        assert_eq!(wire[2]["content"][0]["content"], "fn main() {}");

        let completions = build_openai_completions_body(&endpoint(), "sys", &history, &[]);
        let roles: Vec<String> = completions["messages"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .iter()
            .map(|m| m["role"].as_str().unwrap_or_default().to_owned())
            .collect();
        assert_eq!(roles, ["system", "user", "assistant", "tool", "user"]);

        let image_only: AgentMessage = serde_json::from_value(json!({
            "role": "user",
            "content": [{ "type": "image", "data": "AA", "mimeType": "image/png" }],
        }))
        .unwrap_or_else(|e| panic!("{e}"));
        let body = build_gemini_body(&endpoint(), "", &[image_only], &[]);
        assert_eq!(body["contents"], json!([]));
    }
}
