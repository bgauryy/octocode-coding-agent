import type { AssistantMessage } from "@octocodeai/octocode-ai";
import type { AgentToolCall } from "../types.ts";

/** What the model is told about a tool call of a message cut by the output limit. */
export function describeTruncatedToolCall(toolCall: AgentToolCall, assistantMessage: AssistantMessage): string {
	const limit = assistantMessage.usage.output > 0 ? ` (${assistantMessage.usage.output} tokens)` : "";
	if (toolCall.argumentsError === undefined) {
		return `Tool call "${toolCall.name}" was not executed: the response reached the model's output limit${limit} before it ended, so this call cannot be confirmed complete. Send it again, and keep the whole response well under the limit by splitting long content across several calls.`;
	}
	const cutAfter = toolCall.rawArguments === undefined ? "" : ` after ${toolCall.rawArguments.length} characters`;
	return `Tool call "${toolCall.name}" was not executed: the response reached the model's output limit${limit} in the middle of this call, so its arguments were cut off${cutAfter}. Sending the same call again reaches the same limit. Send it again in smaller pieces: split long content across several calls, each well under the limit, or shorten it.`;
}
