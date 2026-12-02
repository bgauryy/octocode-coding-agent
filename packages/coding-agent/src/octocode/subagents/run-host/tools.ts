import { type AgentToolCall, runToolCall } from "@octocodeai/octocode-agent-core";
import type { AssistantMessage, JsonObject } from "@octocodeai/octocode-ai";
import type { AgentSession } from "../../../core/agent-session.ts";
import type { HostPortHandler } from "../../../core/rust-core/host-ports.ts";
import { toHostToolResult } from "./convert.ts";

/** The message the call came from: the hooks read it as the assistant message that issued the call. */
function issuedBy(session: AgentSession, call: AgentToolCall): AssistantMessage {
	const model = session.model;
	return {
		role: "assistant",
		content: [call],
		api: model?.api ?? "anthropic-messages",
		provider: model?.provider ?? "unknown",
		model: model?.id ?? "unknown",
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason: "toolUse",
		timestamp: Date.now(),
	} as AssistantMessage;
}

/**
 * `tool.execute`: one call through the session's whole pipeline, the one a model-issued call of a process child takes:
 * argument preparation and validation, `beforeToolCall` (the permission judge, PreToolUse and other `tool_call`
 * hooks, a dialog the parent answers), the tool, then `afterToolCall` (`tool_result` hooks, PostToolUse, image
 * normalization). The port's signal aborts the tool; its updates stream back as chunks. A refusal or a failure is a
 * result with `isError`, never a rejection.
 */
export function toolExecute(session: AgentSession): HostPortHandler<"tool.execute"> {
	return async (request, ctx) => {
		const { agent } = session;
		const call: AgentToolCall = {
			type: "toolCall",
			id: request.toolCallId,
			name: request.name,
			arguments: request.input as JsonObject,
		};
		const outcome = await runToolCall(call, {
			tools: agent.state.tools,
			assistantMessage: issuedBy(session, call),
			context: { messages: agent.state.messages, tools: agent.state.tools },
			beforeToolCall: agent.beforeToolCall,
			afterToolCall: agent.afterToolCall,
			unknownToolMessage: agent.unknownToolMessage,
			resolveUndeclaredTool: agent.resolveUndeclaredTool,
			onListenerError: agent.onListenerError,
			signal: ctx.signal,
			onUpdate: (partial) => ctx.chunk({ partial: toHostToolResult(partial, false) }),
		});
		return toHostToolResult(outcome.result, outcome.isError);
	};
}
