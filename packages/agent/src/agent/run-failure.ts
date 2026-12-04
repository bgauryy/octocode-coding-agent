import type { AssistantMessage } from "@octocodeai/octocode-ai";
import { createEmptyUsage } from "@octocodeai/octocode-ai/utils/assistant-message";
import type { AgentLoopConfig } from "../types.ts";

/** The assistant message that ends a run whose loop threw: empty text, the error, no usage. */
export function runFailureMessage(
	model: Pick<AgentLoopConfig["model"], "api" | "provider" | "id">,
	error: unknown,
	aborted: boolean,
): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text: "" }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: createEmptyUsage(),
		stopReason: aborted ? "aborted" : "error",
		errorMessage: error instanceof Error ? error.message : String(error),
		timestamp: Date.now(),
	};
}
