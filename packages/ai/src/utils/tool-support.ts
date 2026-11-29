import type { Model } from "../types.ts";
import { getCurrentTools, type TranscriptMessages } from "./transcript.ts";

/**
 * Refuses a request that declares tools to a model flagged `tools: false` (a custom or local model that has no tool
 * calling), with the fix, instead of letting the server answer with a bare 400.
 */
export function assertToolRequestContext(
	model: Pick<Model<never>, "id" | "provider" | "tools">,
	messages: TranscriptMessages,
): void {
	if (model.tools !== false || getCurrentTools(messages).length === 0) return;
	throw new Error(
		`${model.provider}/${model.id} does not support tools, and an agent turn needs them. Choose a model with tool calling, or, if this model does support tools, remove "tools": false from its models.json entry.`,
	);
}
