//! Canonical model messages, tool calls, token usage, and provider wire descriptors.

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::collections::BTreeMap;

/// What a run names about its model and cache settings. The host sends every model request, so no wire protocol or url
/// travels with it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelEndpointConfig {
    pub model: String,
    #[serde(default)]
    pub provider: String,
    #[serde(default)]
    pub headers: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub temperature: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_retention: Option<String>,
}

/// JSON Schema declaration of one tool exposed to the model.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolDeclaration {
    pub name: String,
    pub description: String,
    pub parameters: Value,
    #[serde(default)]
    pub read_only_hint: bool,
}

/// Structured tool invocation emitted by an assistant turn.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolCall {
    pub id: String,
    pub name: String,
    pub arguments: Value,
}

/// Token counters accumulated per request and across a run.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TokenUsage {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub total_tokens: u64,
}

impl TokenUsage {
    #[must_use]
    pub const fn add(self, other: Self) -> Self {
        Self {
            input: self.input.saturating_add(other.input),
            output: self.output.saturating_add(other.output),
            cache_read: self.cache_read.saturating_add(other.cache_read),
            cache_write: self.cache_write.saturating_add(other.cache_write),
            total_tokens: self.total_tokens.saturating_add(other.total_tokens),
        }
    }
}

/// Delivery policy for queued steering or follow-up user messages (`all` vs `one-at-a-time`).
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum QueueDrainMode {
    #[default]
    All,
    #[serde(rename = "one-at-a-time", alias = "one")]
    One,
}

/// Message role as TypeScript writes it: the roles Rust decides on are typed, any other role is kept as written.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum Role {
    User,
    Assistant,
    ToolResult,
    System,
    Custom,
    Other(String),
}

impl Role {
    #[must_use]
    pub fn as_str(&self) -> &str {
        match self {
            Self::User => "user",
            Self::Assistant => "assistant",
            Self::ToolResult => "toolResult",
            Self::System => "system",
            Self::Custom => "custom",
            Self::Other(name) => name,
        }
    }
}

impl From<String> for Role {
    fn from(value: String) -> Self {
        match value.as_str() {
            "user" => Self::User,
            "assistant" => Self::Assistant,
            "toolResult" => Self::ToolResult,
            "system" => Self::System,
            "custom" => Self::Custom,
            _ => Self::Other(value),
        }
    }
}

impl Serialize for Role {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        serializer.serialize_str(self.as_str())
    }
}

impl<'de> Deserialize<'de> for Role {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        String::deserialize(deserializer).map(Self::from)
    }
}

/// A `text` block; everything else on the block (signatures, annotations) stays in `extra`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TextBlock {
    pub text: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// A `thinking` block; the signature and the redacted flag stay in `extra`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ThinkingBlock {
    pub thinking: String,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// A `toolCall` block; `thoughtSignature`, `namespace`, `rawArguments` and the like stay in `extra`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ToolCallBlock {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub arguments: Value,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// One content block. Blocks Rust does not read (images, documents, resources, unknown types) are carried whole.
#[derive(Clone, Debug, PartialEq)]
pub enum ContentBlock {
    Text(TextBlock),
    Thinking(ThinkingBlock),
    ToolCall(ToolCallBlock),
    Other(Value),
}

impl ContentBlock {
    #[must_use]
    pub fn text(text: impl Into<String>) -> Self {
        Self::Text(TextBlock {
            text: text.into(),
            extra: Map::new(),
        })
    }

    fn tagged<T: Serialize>(kind: &str, typed: &T) -> Value {
        let mut value = serde_json::to_value(typed).unwrap_or(Value::Null);
        if let Some(object) = value.as_object_mut() {
            object.insert("type".to_owned(), Value::String(kind.to_owned()));
        }
        value
    }

    fn parse(mut value: Value) -> Self {
        let valid = match value.get("type").and_then(Value::as_str) {
            Some("text") => value.get("text").is_some_and(Value::is_string),
            Some("thinking") => value.get("thinking").is_some_and(Value::is_string),
            Some("toolCall") => {
                value.get("id").is_some_and(Value::is_string)
                    && value.get("name").is_some_and(Value::is_string)
                    && value.get("arguments").is_some()
            }
            _ => false,
        };
        if !valid {
            return Self::Other(value);
        }
        let kind = value
            .as_object_mut()
            .and_then(|obj| obj.remove("type"))
            .unwrap_or(Value::Null);
        let restore = |mut body: Value, kind_val: Value| {
            if let Some(obj) = body.as_object_mut() {
                obj.insert("type".to_owned(), kind_val);
            }
            Self::Other(body)
        };
        match kind.as_str() {
            Some("text") => serde_json::from_value::<TextBlock>(value)
                .map_or_else(|_| Self::Other(Value::Null), Self::Text),
            Some("thinking") => serde_json::from_value::<ThinkingBlock>(value)
                .map_or_else(|_| Self::Other(Value::Null), Self::Thinking),
            Some("toolCall") => serde_json::from_value::<ToolCallBlock>(value)
                .map_or_else(|_| Self::Other(Value::Null), Self::ToolCall),
            _ => restore(value, kind),
        }
    }
}

impl Serialize for ContentBlock {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Text(block) => Self::tagged("text", block).serialize(serializer),
            Self::Thinking(block) => Self::tagged("thinking", block).serialize(serializer),
            Self::ToolCall(block) => Self::tagged("toolCall", block).serialize(serializer),
            Self::Other(value) => value.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for ContentBlock {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        Value::deserialize(deserializer).map(Self::parse)
    }
}

/// Message content: a plain string, an ordered list of blocks, or (for a shape Rust does not know) the value as written.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum MessageContent {
    Text(String),
    Blocks(Vec<ContentBlock>),
    Other(Value),
}

fn present_content<'de, D: serde::Deserializer<'de>>(
    deserializer: D,
) -> Result<Option<MessageContent>, D::Error> {
    MessageContent::deserialize(deserializer).map(Some)
}

/// One conversation message in the TypeScript JSON shape. Rust types the fields it decides on (`role`, `content`,
/// `stopReason`, and the tool-result ids); every other field (`usage`, `timestamp`, `api`, `provider`, `model`,
/// `responseId`, `errorKind`, `details`, `customType`, ...) is kept in `extra` and written back unchanged.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct AgentMessage {
    pub role: Role,
    #[serde(
        default,
        deserialize_with = "present_content",
        skip_serializing_if = "Option::is_none"
    )]
    pub content: Option<MessageContent>,
    #[serde(
        default,
        rename = "stopReason",
        skip_serializing_if = "Option::is_none"
    )]
    pub stop_reason: Option<String>,
    #[serde(
        default,
        rename = "toolCallId",
        skip_serializing_if = "Option::is_none"
    )]
    pub tool_call_id: Option<String>,
    #[serde(default, rename = "toolName", skip_serializing_if = "Option::is_none")]
    pub tool_name: Option<String>,
    #[serde(default, rename = "isError", skip_serializing_if = "Option::is_none")]
    pub is_error: Option<bool>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

fn now_epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |elapsed| {
            u64::try_from(elapsed.as_millis()).unwrap_or(u64::MAX)
        })
}

impl AgentMessage {
    fn base(role: Role, content: Vec<ContentBlock>, timestamp: Option<u64>) -> Self {
        let mut extra = Map::new();
        extra.insert(
            "timestamp".to_owned(),
            Value::from(timestamp.unwrap_or_else(now_epoch_ms)),
        );
        Self {
            role,
            content: Some(MessageContent::Blocks(content)),
            stop_reason: None,
            tool_call_id: None,
            tool_name: None,
            is_error: None,
            extra,
        }
    }

    /// A user message with one text block, stamped now.
    #[must_use]
    pub fn user(text: impl Into<String>) -> Self {
        Self::base(Role::User, vec![ContentBlock::text(text)], None)
    }

    /// An assistant reply Rust itself produced (a streamed turn): optional thinking, text, tool calls, usage and stop reason.
    #[must_use]
    pub fn assistant(
        text: &str,
        thinking: Option<&str>,
        tool_calls: &[ToolCall],
        usage: TokenUsage,
        stop_reason: &str,
    ) -> Self {
        let mut blocks = Vec::new();
        if let Some(thought) = thinking
            && !thought.is_empty()
        {
            blocks.push(ContentBlock::Thinking(ThinkingBlock {
                thinking: thought.to_owned(),
                extra: Map::new(),
            }));
        }
        if !text.is_empty() {
            blocks.push(ContentBlock::text(text));
        }
        for call in tool_calls {
            blocks.push(ContentBlock::ToolCall(ToolCallBlock {
                id: call.id.clone(),
                name: call.name.clone(),
                arguments: call.arguments.clone(),
                extra: Map::new(),
            }));
        }
        let mut message = Self::base(Role::Assistant, blocks, None);
        message.stop_reason = Some(if stop_reason.is_empty() {
            "stop".to_owned()
        } else {
            stop_reason.to_owned()
        });
        message.extra.insert(
            "usage".to_owned(),
            serde_json::json!({
                "input": usage.input,
                "output": usage.output,
                "cacheRead": usage.cache_read,
                "cacheWrite": usage.cache_write,
                "totalTokens": usage.total_tokens,
                "cost": { "input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0, "total": 0 },
            }),
        );
        message
    }

    /// A tool result Rust itself produced: one text block, with the optional `details` object.
    #[must_use]
    pub fn tool_result(
        tool_call_id: impl Into<String>,
        tool_name: impl Into<String>,
        text: impl Into<String>,
        is_error: bool,
        details: Option<Value>,
    ) -> Self {
        let mut message = Self::base(Role::ToolResult, vec![ContentBlock::text(text)], None);
        message.tool_call_id = Some(tool_call_id.into());
        message.tool_name = Some(tool_name.into());
        message.is_error = Some(is_error);
        if let Some(details) = details {
            message.extra.insert("details".to_owned(), details);
        }
        message
    }

    /// The result of a call that was never run because the run was cancelled.
    #[must_use]
    pub fn aborted_tool_result(
        tool_call_id: impl Into<String>,
        tool_name: impl Into<String>,
        text: impl Into<String>,
    ) -> Self {
        Self::tool_result(tool_call_id, tool_name, text, true, None)
    }

    #[must_use]
    pub fn with_timestamp(mut self, timestamp: u64) -> Self {
        self.extra
            .insert("timestamp".to_owned(), Value::from(timestamp));
        self
    }

    #[must_use]
    pub fn is_role(&self, role: &Role) -> bool {
        &self.role == role
    }

    #[must_use]
    pub fn blocks(&self) -> &[ContentBlock] {
        match &self.content {
            Some(MessageContent::Blocks(blocks)) => blocks,
            _ => &[],
        }
    }

    /// The message's text: a string content as is, otherwise the text blocks (joined with nothing for an assistant,
    /// a newline for any other role).
    #[must_use]
    pub fn text(&self) -> String {
        match &self.content {
            Some(MessageContent::Text(text)) => text.clone(),
            Some(MessageContent::Blocks(blocks)) => {
                let separator = if self.role == Role::Assistant {
                    ""
                } else {
                    "\n"
                };
                blocks
                    .iter()
                    .filter_map(|block| match block {
                        ContentBlock::Text(text) => Some(text.text.as_str()),
                        _ => None,
                    })
                    .collect::<Vec<_>>()
                    .join(separator)
            }
            _ => String::new(),
        }
    }

    /// The thinking text of an assistant message, `None` when it has none.
    #[must_use]
    pub fn thinking(&self) -> Option<String> {
        let parts: Vec<&str> = self
            .blocks()
            .iter()
            .filter_map(|block| match block {
                ContentBlock::Thinking(thought) => Some(thought.thinking.as_str()),
                _ => None,
            })
            .collect();
        (!parts.is_empty()).then(|| parts.join(""))
    }

    /// The tool calls of an assistant message, in order.
    #[must_use]
    pub fn tool_calls(&self) -> Vec<ToolCall> {
        self.blocks()
            .iter()
            .filter_map(|block| match block {
                ContentBlock::ToolCall(call) => Some(ToolCall {
                    id: call.id.clone(),
                    name: call.name.clone(),
                    arguments: call.arguments.clone(),
                }),
                _ => None,
            })
            .collect()
    }

    #[must_use]
    pub fn stop_reason(&self) -> Option<&str> {
        self.stop_reason.as_deref()
    }

    /// The token counters of a reply (zero when it has no usage).
    #[must_use]
    pub fn usage(&self) -> TokenUsage {
        let counter = |name: &str| {
            self.extra
                .get("usage")
                .and_then(|usage| usage.get(name))
                .and_then(Value::as_u64)
                .unwrap_or(0)
        };
        TokenUsage {
            input: counter("input"),
            output: counter("output"),
            cache_read: counter("cacheRead"),
            cache_write: counter("cacheWrite"),
            total_tokens: counter("totalTokens"),
        }
    }

    #[must_use]
    pub fn timestamp(&self) -> Option<u64> {
        self.extra.get("timestamp").and_then(Value::as_u64)
    }

    /// The tool result's `details` value.
    #[must_use]
    pub fn details(&self) -> Option<&Value> {
        self.extra.get("details")
    }
}
