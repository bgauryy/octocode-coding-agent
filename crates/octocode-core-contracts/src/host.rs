//! The host port channel: the one callback channel from the Rust runtime to the TypeScript host. Mirrors
//! `packages/contracts/src/host-ports.ts`, which owns the contract; the fixtures in `fixtures/host/` are written by
//! `packages/contracts/test/host-ports.test.ts`. Rust sends [`HostCall`] (and [`HostCancel`]); the host answers with any
//! number of [`HostChunk`] and exactly one [`HostReply`]. A port's request says what to do and its reply says what
//! happened. Parts the runtime does not decide on are `serde_json::Value` and travel untouched.

use crate::messages::ToolDeclaration;
use serde::de::Error as _;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::{Map, Value};

/// A port's wire name.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
pub enum HostPort {
    #[serde(rename = "echo")]
    Echo,
    #[serde(rename = "tool.execute")]
    ToolExecute,
    #[serde(rename = "gate.ask")]
    GateAsk,
    #[serde(rename = "model.stream")]
    ModelStream,
    #[serde(rename = "session.mirror")]
    SessionMirror,
}

impl HostPort {
    pub const ALL: [Self; 5] = [
        Self::Echo,
        Self::ToolExecute,
        Self::GateAsk,
        Self::ModelStream,
        Self::SessionMirror,
    ];

    #[must_use]
    pub const fn wire_name(self) -> &'static str {
        match self {
            Self::Echo => "echo",
            Self::ToolExecute => "tool.execute",
            Self::GateAsk => "gate.ask",
            Self::ModelStream => "model.stream",
            Self::SessionMirror => "session.mirror",
        }
    }

    /// Whether the port streams `host_chunk` frames.
    #[must_use]
    pub const fn streams(self) -> bool {
        matches!(self, Self::Echo | Self::ToolExecute | Self::ModelStream)
    }
}

// ---------------------------------------------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------------------------------------------

/// Rust to host: run `port` with `payload` on behalf of `run_id`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostCall {
    pub call_id: String,
    pub run_id: String,
    pub port: HostPort,
    pub payload: Value,
}

/// Rust to host: the run was cancelled or the call timed out.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostCancel {
    pub call_id: String,
}

/// Host to Rust: a stream delta or tool progress.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostChunk {
    pub call_id: String,
    pub payload: Value,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct HostError {
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
struct HostReplyWire {
    call_id: String,
    ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    payload: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    error: Option<HostError>,
}

/// Host to Rust: the end of a call. Wire form `{ callId, ok: true, payload }` or `{ callId, ok: false, error }`.
#[derive(Clone, Debug, PartialEq)]
pub struct HostReply {
    pub call_id: String,
    pub result: Result<Value, HostError>,
}

impl Serialize for HostReply {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let wire = match &self.result {
            Ok(payload) => HostReplyWire {
                call_id: self.call_id.clone(),
                ok: true,
                payload: Some(payload.clone()),
                error: None,
            },
            Err(error) => HostReplyWire {
                call_id: self.call_id.clone(),
                ok: false,
                payload: None,
                error: Some(error.clone()),
            },
        };
        wire.serialize(serializer)
    }
}

impl<'de> Deserialize<'de> for HostReply {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let wire = HostReplyWire::deserialize(deserializer)?;
        let result = if wire.ok {
            // A success reply states its payload, even when the payload is JSON null.
            Ok(wire.payload.unwrap_or(Value::Null))
        } else {
            Err(wire
                .error
                .ok_or_else(|| D::Error::custom("a failed host_reply needs an error"))?)
        };
        Ok(Self {
            call_id: wire.call_id,
            result,
        })
    }
}

/// A frame Rust sends, tagged by `type`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum RuntimeFrame {
    #[serde(rename = "host_call")]
    Call(HostCall),
    #[serde(rename = "host_cancel")]
    Cancel(HostCancel),
}

/// A frame the host sends, tagged by `type`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type")]
pub enum HostFrame {
    #[serde(rename = "host_chunk")]
    Chunk(HostChunk),
    #[serde(rename = "host_reply")]
    Reply(HostReply),
}

// ---------------------------------------------------------------------------------------------------------------
// Shared pieces
// ---------------------------------------------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TextBlock {
    pub text: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub text_signature: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub annotations: Option<Value>,
    /// Fields this contract does not name, carried untouched.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageBlock {
    /// Base64 image data.
    pub data: String,
    pub mime_type: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thought_signature: Option<String>,
    /// Fields this contract does not name, carried untouched.
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

#[derive(Serialize)]
#[serde(tag = "type")]
enum BlockOut<'a> {
    #[serde(rename = "text")]
    Text(&'a TextBlock),
    #[serde(rename = "image")]
    Image(&'a ImageBlock),
}

#[derive(Deserialize)]
#[serde(tag = "type")]
enum BlockIn {
    #[serde(rename = "text")]
    Text(TextBlock),
    #[serde(rename = "image")]
    Image(ImageBlock),
}

/// A content block: text and image are typed, any other block is carried as it is.
#[derive(Clone, Debug, PartialEq)]
pub enum ContentBlock {
    Text(TextBlock),
    Image(ImageBlock),
    Other(Value),
}

impl Serialize for ContentBlock {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        match self {
            Self::Text(block) => BlockOut::Text(block).serialize(serializer),
            Self::Image(block) => BlockOut::Image(block).serialize(serializer),
            Self::Other(value) => value.serialize(serializer),
        }
    }
}

impl<'de> Deserialize<'de> for ContentBlock {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let value = Value::deserialize(deserializer)?;
        match value.get("type").and_then(Value::as_str) {
            Some("text" | "image") => match serde_json::from_value::<BlockIn>(value) {
                Ok(BlockIn::Text(block)) => Ok(Self::Text(block)),
                Ok(BlockIn::Image(block)) => Ok(Self::Image(block)),
                Err(error) => Err(D::Error::custom(error)),
            },
            Some(_) => Ok(Self::Other(value)),
            None => Err(D::Error::custom("a content block needs a string type")),
        }
    }
}

/// Token counts a tool or a model reports; `cost` and other provider fields ride along unread.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostUsage {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub total_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<Value>,
    #[serde(flatten)]
    pub extra: Map<String, Value>,
}

/// What the agent loop consumes from a tool. `details: null` reads as absent.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostToolResult {
    pub content: Vec<ContentBlock>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub details: Option<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub structured_content: Option<Value>,
    pub is_error: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub terminate: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage: Option<HostUsage>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub progress: Option<Value>,
}

// ---------------------------------------------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------------------------------------------

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolExecuteRequest {
    pub tool_call_id: String,
    pub name: String,
    pub input: Value,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub early: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ToolExecuteChunk {
    pub partial: HostToolResult,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum GateKind {
    Dialog,
    Hook,
    Judge,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct GateAskRequest {
    pub tool_call_id: String,
    pub name: String,
    pub input: Value,
    pub kind: GateKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct GateAskReply {
    pub allowed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    /// The arguments a hook rewrote; `None` when unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ModelRef {
    pub provider: String,
    pub id: String,
    pub api: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolChoice {
    Auto,
    None,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelStreamOptions {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub thinking: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_cache_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cache_retention: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_choice: Option<ToolChoice>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelStreamRequest {
    pub model: ModelRef,
    pub system_prompt: String,
    /// Host messages, opaque to the runtime.
    pub messages: Vec<Value>,
    pub tools: Vec<ToolDeclaration>,
    pub options: ModelStreamOptions,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ModelStreamChunk {
    /// An `AssistantMessageEvent`, passed through.
    pub event: Value,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedUsage {
    pub input: u64,
    pub output: u64,
    pub cache_read: u64,
    pub cache_write: u64,
    pub total_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<f64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct NormalizedToolCall {
    pub id: String,
    pub name: String,
    pub arguments: Value,
}

/// The part of the final assistant message the runtime decides on.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NormalizedMessage {
    pub text: String,
    pub tool_calls: Vec<NormalizedToolCall>,
    pub stop_reason: String,
    pub usage: NormalizedUsage,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error_message: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_ms: Option<u64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ModelStreamReply {
    /// The final assistant message, opaque: thinking signatures, images and provider metadata inside travel untouched.
    pub message: Value,
    pub normalized: NormalizedMessage,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionMirrorRequest {
    pub session_file: String,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct SessionMirrorReply {}

// ---------------------------------------------------------------------------------------------------------------
// Typed payloads by port
// ---------------------------------------------------------------------------------------------------------------

/// A call's payload decoded as its port's request.
#[derive(Clone, Debug, PartialEq)]
pub enum HostRequest {
    Echo(Value),
    ToolExecute(ToolExecuteRequest),
    GateAsk(GateAskRequest),
    ModelStream(Box<ModelStreamRequest>),
    SessionMirror(SessionMirrorRequest),
}

/// A chunk's payload decoded for its port.
#[derive(Clone, Debug, PartialEq)]
pub enum HostChunkBody {
    Echo(Value),
    ToolExecute(Box<ToolExecuteChunk>),
    ModelStream(ModelStreamChunk),
}

/// A success reply's payload decoded for its port.
#[derive(Clone, Debug, PartialEq)]
pub enum HostReplyBody {
    Echo(Value),
    ToolExecute(Box<HostToolResult>),
    GateAsk(GateAskReply),
    ModelStream(Box<ModelStreamReply>),
    SessionMirror(SessionMirrorReply),
}

fn to_value<T: Serialize>(value: &T) -> Result<Value, serde_json::Error> {
    serde_json::to_value(value)
}

impl HostRequest {
    pub fn decode(port: HostPort, payload: Value) -> Result<Self, serde_json::Error> {
        Ok(match port {
            HostPort::Echo => Self::Echo(payload),
            HostPort::ToolExecute => Self::ToolExecute(serde_json::from_value(payload)?),
            HostPort::GateAsk => Self::GateAsk(serde_json::from_value(payload)?),
            HostPort::ModelStream => Self::ModelStream(Box::new(serde_json::from_value(payload)?)),
            HostPort::SessionMirror => Self::SessionMirror(serde_json::from_value(payload)?),
        })
    }

    pub fn encode(&self) -> Result<Value, serde_json::Error> {
        match self {
            Self::Echo(value) => Ok(value.clone()),
            Self::ToolExecute(request) => to_value(request),
            Self::GateAsk(request) => to_value(request),
            Self::ModelStream(request) => to_value(request),
            Self::SessionMirror(request) => to_value(request),
        }
    }
}

impl HostChunkBody {
    /// A port that streams nothing refuses every chunk.
    pub fn decode(port: HostPort, payload: Value) -> Result<Self, serde_json::Error> {
        match port {
            HostPort::Echo => Ok(Self::Echo(payload)),
            HostPort::ToolExecute => Ok(Self::ToolExecute(Box::new(serde_json::from_value(
                payload,
            )?))),
            HostPort::ModelStream => Ok(Self::ModelStream(serde_json::from_value(payload)?)),
            HostPort::GateAsk | HostPort::SessionMirror => Err(serde_json::Error::custom(format!(
                "{} streams no chunks",
                port.wire_name()
            ))),
        }
    }

    pub fn encode(&self) -> Result<Value, serde_json::Error> {
        match self {
            Self::Echo(value) => Ok(value.clone()),
            Self::ToolExecute(chunk) => to_value(chunk),
            Self::ModelStream(chunk) => to_value(chunk),
        }
    }
}

impl HostReplyBody {
    pub fn decode(port: HostPort, payload: Value) -> Result<Self, serde_json::Error> {
        Ok(match port {
            HostPort::Echo => Self::Echo(payload),
            HostPort::ToolExecute => Self::ToolExecute(Box::new(serde_json::from_value(payload)?)),
            HostPort::GateAsk => Self::GateAsk(serde_json::from_value(payload)?),
            HostPort::ModelStream => Self::ModelStream(Box::new(serde_json::from_value(payload)?)),
            HostPort::SessionMirror => Self::SessionMirror(serde_json::from_value(payload)?),
        })
    }

    pub fn encode(&self) -> Result<Value, serde_json::Error> {
        match self {
            Self::Echo(value) => Ok(value.clone()),
            Self::ToolExecute(reply) => to_value(reply),
            Self::GateAsk(reply) => to_value(reply),
            Self::ModelStream(reply) => to_value(reply),
            Self::SessionMirror(reply) => to_value(reply),
        }
    }
}

#[cfg(test)]
mod fixtures;
