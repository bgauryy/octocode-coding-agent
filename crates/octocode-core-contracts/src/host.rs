//! The host port channel: the one callback channel from the Rust runtime to the TypeScript host. Mirrors
//! `packages/contracts/src/host-ports.ts`, which owns the contract; the fixtures in `fixtures/host/` are written by
//! `packages/contracts/test/host-ports.test.ts`. Rust sends [`HostCall`] (and [`HostCancel`]); the host answers with any
//! number of [`HostChunk`] and exactly one [`HostReply`]. A port's request says what to do and its reply says what
//! happened. Parts the runtime does not decide on are `serde_json::Value` and travel untouched.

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
    #[serde(rename = "model.stream")]
    ModelStream,
    #[serde(rename = "event")]
    Event,
    #[serde(rename = "turn.prepare")]
    TurnPrepare,
    #[serde(rename = "turn.begin")]
    TurnBegin,
    #[serde(rename = "turn.finish")]
    TurnFinish,
    #[serde(rename = "turn.poll")]
    TurnPoll,
    #[serde(rename = "tool.prepare")]
    ToolPrepare,
}

impl HostPort {
    pub const ALL: [Self; 9] = [
        Self::Echo,
        Self::ToolExecute,
        Self::ModelStream,
        Self::Event,
        Self::TurnPrepare,
        Self::TurnBegin,
        Self::TurnFinish,
        Self::TurnPoll,
        Self::ToolPrepare,
    ];

    #[must_use]
    pub const fn wire_name(self) -> &'static str {
        match self {
            Self::Echo => "echo",
            Self::ToolExecute => "tool.execute",
            Self::ModelStream => "model.stream",
            Self::Event => "event",
            Self::TurnPrepare => "turn.prepare",
            Self::TurnBegin => "turn.begin",
            Self::TurnFinish => "turn.finish",
            Self::TurnPoll => "turn.poll",
            Self::ToolPrepare => "tool.prepare",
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
    /// Timing the host measured (preparation, finalization); the recorded result message merges the runtime's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub phases: Option<ToolPhases>,
}

/// Where the time of one tool call went, in whole milliseconds (`ToolCallPhases`).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolPhases {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prepare_ms: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queued_ms: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub finalize_ms: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub held_ms: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub early: Option<bool>,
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

/// The host builds the provider request. Bound outstanding partial snapshots independently of the provider.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct ModelStreamRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_pending_updates: Option<std::num::NonZeroU32>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ModelStreamChunk {
    /// An `AssistantMessageEvent`, passed through.
    pub event: Value,
    /// On the `start` chunk of a message: its text and thinking deltas go through the run's delta lane.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub lane: Option<bool>,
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
    pub error_message: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ModelStreamReply {
    /// The final assistant message, opaque: thinking signatures, images and provider metadata inside travel untouched.
    pub message: Value,
    pub normalized: NormalizedMessage,
    /// Arguments isolated from the assistant stream, for this reply only.
    #[serde(
        default,
        rename = "nextStepsRaw",
        skip_serializing_if = "Option::is_none"
    )]
    pub next_steps_raw: Option<String>,
}

// ---------------------------------------------------------------------------------------------------------------
// Host-backed runs: the host keeps the canonical messages, the runtime sequences the run
// ---------------------------------------------------------------------------------------------------------------

/// Which queue a batch of input came from.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub enum InputKind {
    #[default]
    #[serde(rename = "initial")]
    Initial,
    #[serde(rename = "steer")]
    Steer,
    #[serde(rename = "followUp")]
    FollowUp,
}

/// How the calls of one assistant message run.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolExecutionMode {
    #[default]
    Parallel,
    Sequential,
}

/// How a host-backed run is driven (`StartRunRequest.host_turns`). Mirrors `HostTurnsSchema`.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostTurns {
    /// The prompt messages the run starts with (host-shaped); empty when the run continues its context.
    pub input: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input_kind: Option<InputKind>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continue_from_context: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_execution: Option<ToolExecutionMode>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub early_start: Option<bool>,
    /// A delta lane the host registered: messages that ask for it have their text deltas applied there.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delta_lane: Option<String>,
}

/// An agent event, host-shaped. With `ack` the runtime waits for the reply before it goes on.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EventRequest {
    pub event: Value,
    pub ack: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct EventReply {}

/// Before a later turn's `turn_start`: the host prepares the next turn and picks up steering queued meanwhile.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnPrepareRequest {
    pub turn: u32,
    /// What the runtime already holds for the turn: boundary messages, then the input it drained.
    pub pending_input: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<InputKind>,
    /// The run was cancelled: no next turn is prepared.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aborted: Option<bool>,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct TurnPrepareReply {
    /// Steering the host picked up while it prepared.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub messages: Option<Vec<Value>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnBeginRequest {
    pub turn: u32,
    pub first: bool,
    pub pending_input: Vec<Value>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<InputKind>,
    /// On the first turn: how many leading `pending_input` messages are the run's prompt; the rest is steering polled
    /// at the start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub prompt_count: Option<u32>,
    /// The run was cancelled: the host does not prepare a next turn.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub aborted: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TurnStop {
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct TurnBeginReply {
    pub proceed: bool,
    /// The batch to commit, replacing `pending_input`; absent keeps it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub messages: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stop: Option<TurnStop>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnFinishRequest {
    pub turn: u32,
    /// The turn's tool calls, in order: the host holds the assistant message and the results the runtime announced.
    pub tool_call_ids: Vec<String>,
    /// Validated optional drafts, separate from the messages and agent events.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_steps: Option<Box<[crate::next_steps::NextStep; 3]>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnFinishReply {
    #[serde(rename = "continue")]
    pub proceed: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steering: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub follow_ups: Option<Vec<Value>>,
    /// Messages a turn boundary adds to the next request's input.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub messages: Option<Vec<Value>>,
    /// One context-only turn once nothing else is queued.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub explicit: Option<bool>,
}

/// The queue polls of a host that owns the queues, after `turn_end` was acknowledged.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnPollRequest {
    pub turn: u32,
    /// The run goes on anyway: only steering is read.
    pub has_more: bool,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TurnPollReply {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub steering: Option<Vec<Value>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub follow_ups: Option<Vec<Value>>,
}

/// How a prepared call runs.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ToolRun {
    Shared,
    Exclusive,
    Blocked,
    Undeclared,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolPrepareRequest {
    pub tool_call_id: String,
    pub name: String,
    pub input: Value,
    pub early: bool,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ToolPrepareReply {
    pub run: ToolRun,
    /// The result to record when the call is blocked.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub result: Option<HostToolResult>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub may_start_early: Option<bool>,
    /// The arguments a hook rewrote; absent when unchanged.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub input: Option<Value>,
    /// Ends the batch after this call.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub halt: Option<bool>,
    /// How long the tool may run on after a cancel before it is abandoned.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub abort_grace_ms: Option<u64>,
    /// The call starts a program: it holds a shell permit from after its barrier until `tool.execute` replies.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launches_process: Option<bool>,
}

// ---------------------------------------------------------------------------------------------------------------
// Typed payloads by port
// ---------------------------------------------------------------------------------------------------------------

/// A call's payload decoded as its port's request.
#[derive(Clone, Debug, PartialEq)]
pub enum HostRequest {
    Echo(Value),
    ToolExecute(ToolExecuteRequest),
    ModelStream(Box<ModelStreamRequest>),
    Event(EventRequest),
    TurnPrepare(TurnPrepareRequest),
    TurnBegin(TurnBeginRequest),
    TurnFinish(TurnFinishRequest),
    TurnPoll(TurnPollRequest),
    ToolPrepare(ToolPrepareRequest),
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
    ModelStream(Box<ModelStreamReply>),
    Event(EventReply),
    TurnPrepare(TurnPrepareReply),
    TurnBegin(TurnBeginReply),
    TurnFinish(TurnFinishReply),
    TurnPoll(TurnPollReply),
    ToolPrepare(Box<ToolPrepareReply>),
}

fn to_value<T: Serialize>(value: &T) -> Result<Value, serde_json::Error> {
    serde_json::to_value(value)
}

impl HostRequest {
    pub fn decode(port: HostPort, payload: Value) -> Result<Self, serde_json::Error> {
        Ok(match port {
            HostPort::Echo => Self::Echo(payload),
            HostPort::ToolExecute => Self::ToolExecute(serde_json::from_value(payload)?),
            HostPort::ModelStream => Self::ModelStream(Box::new(serde_json::from_value(payload)?)),
            HostPort::Event => Self::Event(serde_json::from_value(payload)?),
            HostPort::TurnPrepare => Self::TurnPrepare(serde_json::from_value(payload)?),
            HostPort::TurnBegin => Self::TurnBegin(serde_json::from_value(payload)?),
            HostPort::TurnFinish => Self::TurnFinish(serde_json::from_value(payload)?),
            HostPort::TurnPoll => Self::TurnPoll(serde_json::from_value(payload)?),
            HostPort::ToolPrepare => Self::ToolPrepare(serde_json::from_value(payload)?),
        })
    }

    pub fn encode(&self) -> Result<Value, serde_json::Error> {
        match self {
            Self::Echo(value) => Ok(value.clone()),
            Self::ToolExecute(request) => to_value(request),
            Self::ModelStream(request) => to_value(request),
            Self::Event(request) => to_value(request),
            Self::TurnPrepare(request) => to_value(request),
            Self::TurnBegin(request) => to_value(request),
            Self::TurnFinish(request) => to_value(request),
            Self::TurnPoll(request) => to_value(request),
            Self::ToolPrepare(request) => to_value(request),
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
            HostPort::Event
            | HostPort::TurnPrepare
            | HostPort::TurnBegin
            | HostPort::TurnFinish
            | HostPort::TurnPoll
            | HostPort::ToolPrepare => Err(serde_json::Error::custom(format!(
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
            HostPort::ModelStream => Self::ModelStream(Box::new(serde_json::from_value(payload)?)),
            HostPort::Event => Self::Event(serde_json::from_value(payload)?),
            HostPort::TurnPrepare => Self::TurnPrepare(serde_json::from_value(payload)?),
            HostPort::TurnBegin => Self::TurnBegin(serde_json::from_value(payload)?),
            HostPort::TurnFinish => Self::TurnFinish(serde_json::from_value(payload)?),
            HostPort::TurnPoll => Self::TurnPoll(serde_json::from_value(payload)?),
            HostPort::ToolPrepare => Self::ToolPrepare(Box::new(serde_json::from_value(payload)?)),
        })
    }

    pub fn encode(&self) -> Result<Value, serde_json::Error> {
        match self {
            Self::Echo(value) => Ok(value.clone()),
            Self::ToolExecute(reply) => to_value(reply),
            Self::ModelStream(reply) => to_value(reply),
            Self::Event(reply) => to_value(reply),
            Self::TurnPrepare(reply) => to_value(reply),
            Self::TurnBegin(reply) => to_value(reply),
            Self::TurnFinish(reply) => to_value(reply),
            Self::TurnPoll(reply) => to_value(reply),
            Self::ToolPrepare(reply) => to_value(reply),
        }
    }
}

#[cfg(test)]
mod fixtures;
