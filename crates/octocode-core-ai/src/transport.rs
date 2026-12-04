//! The model call behind one trait: a host transport (in the loop crate, which owns the host port channel) asks the
//! TypeScript host to stream the model. Policy (retry,
//! cooldown, stagger, budgets) sits above this trait and exists once, in the loop.

use crate::cancellation::Cancellation;
use crate::stream::{CompletedAssistantTurn, ProviderError};
use octocode_core_contracts::events::AssistantDelta;
use octocode_core_contracts::host::ToolChoice;
use octocode_core_contracts::messages::{AgentMessage, ToolCall, ToolDeclaration};
use std::future::Future;
use std::pin::Pin;

/// What one model request is made of: the run's prompt, its history as it is, and the tools the model sees.
#[derive(Clone, Copy)]
pub struct TurnRequest<'a> {
    pub system_prompt: &'a str,
    pub messages: &'a [AgentMessage],
    pub tools: &'a [ToolDeclaration],
    /// `Some(ToolChoice::None)` asks for a request the model answers without tools (the host's final request). A transport that
    /// cannot ask the provider for it ignores it: only the host transport carries it.
    pub tool_choice: Option<ToolChoice>,
}

/// A finished model turn.
#[derive(Clone, Debug)]
pub struct TransportTurn {
    /// What the loop decides on: text, tool calls, stop reason and usage.
    pub turn: CompletedAssistantTurn,
    /// The assistant message exactly as the transport produced it, for a transport that owns the message shape (the
    /// host's, with thinking signatures and provider metadata). `None`: the loop builds the message from `turn`.
    pub message: Option<AgentMessage>,
    /// The cost of the request in dollars, when the transport reports one.
    pub cost: Option<f64>,
}

pub type TurnFuture<'a> =
    Pin<Box<dyn Future<Output = Result<TransportTurn, ProviderError>> + Send + 'a>>;

/// Streams one model turn. `on_delta` sees every delta in order, the first one when response bytes arrive;
/// `on_early_call` fires for a tool call whose block closed before the message ended (a transport that cannot know
/// never calls it).
pub trait ModelTransport: Send + Sync {
    fn stream_turn<'a>(
        &'a self,
        request: TurnRequest<'a>,
        cancel: &'a Cancellation,
        on_delta: &'a mut (dyn FnMut(AssistantDelta) + Send),
        on_early_call: &'a mut (dyn FnMut(ToolCall) + Send),
    ) -> TurnFuture<'a>;
}
