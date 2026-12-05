import { inputRoomTokens } from "../../core/compaction/settings.ts";
import type { Api, Model } from "@octocodeai/octocode-ai";
import { charsToTokens } from "@octocodeai/octocode-ai/utils/estimate";
import { estimateTokens } from "../../core/compaction/index.ts";
import type { SetupPick, FeatureContext } from "../../core/features/index.ts";

/** The context's size as compaction measures it, and the compaction before a switch to a model it does not fit. */

/**
 * Whether switching from `previous` to `next` needs a compaction first: the context (`tokens`) does not fit the new
 * window less the room Octocode keeps for a reply (`reserveTokens`), and the previous model could still read all of it.
 */
export function needsDownshiftCompaction(
	previous: Pick<Model<Api>, "contextWindow" | "inputLimits"> | undefined,
	next: Pick<Model<Api>, "contextWindow" | "inputLimits">,
	tokens: number | null | undefined,
	reserveTokens: number,
): boolean {
	if (!previous || tokens === null || tokens === undefined || next.contextWindow <= 0) return false;
	const available = inputRoomTokens(next.contextWindow, reserveTokens, next.inputLimits?.maxInputTokens);
	return (
		available < inputRoomTokens(previous.contextWindow, reserveTokens, previous.inputLimits?.maxInputTokens) &&
		tokens > available
	);
}

/** The characters of the tool definitions declared to the model (name, description, parameters, guidelines of the active tools). */
export function toolDefinitionChars(api: SetupPick<"tools", "getActive" | "getAll">): number {
	try {
		const active = new Set(api.tools.getActive());
		return api.tools.getAll().reduce((sum, tool) => {
			if (!active.has(tool.name)) return sum;
			const { name, description, parameters, promptGuidelines } = tool;
			return sum + JSON.stringify({ name, description, parameters, promptGuidelines }).length;
		}, 0);
	} catch {
		// An unserializable definition only lowers the estimate, which paces compaction and blocks nothing.
		return 0;
	}
}

/**
 * The context's size in tokens: Octocode's count, else (Octocode has none after a compaction until the next reply) an estimate of
 * what the next request carries: every message in the context by core's per-message estimate, which already counts the
 * system message's prompt and declared tools. Only what the transcript does not hold is added: the system prompt when no
 * system message is there, and the active tool definitions (`toolChars`) when none are declared. The estimate is at the
 * session model's tokenizer ratio, as the compaction trigger counts.
 */
export function contextTokens(
	ctx: Pick<FeatureContext, "getContextUsage" | "getSystemPrompt" | "sessionManager" | "model">,
	toolChars = 0,
): number | undefined {
	const tokens = ctx.getContextUsage()?.tokens;
	if (typeof tokens === "number") return tokens;
	try {
		const messages = ctx.sessionManager.buildSessionProjection().entries.flatMap((entry) => entry.messages);
		const system = messages.find((message) => message.role === "system");
		const declaresTools = system?.role === "system" && (system.toolsAdded?.length ?? 0) > 0;
		const fixed = charsToTokens(
			(system ? 0 : ctx.getSystemPrompt().length) + (declaresTools ? 0 : toolChars),
			ctx.model,
		);
		return fixed + messages.reduce((sum, message) => sum + estimateTokens(message, ctx.model), 0);
	} catch {
		// Unknown size: `needsDownshiftCompaction` then starts no compaction, and the model switch goes on.
		return undefined;
	}
}

/** Whether the context (by `contextTokens`) is known to fit the session's context window, so the next request can be sent. */
export function fitsWindow(
	ctx: Pick<FeatureContext, "getContextUsage" | "getSystemPrompt" | "sessionManager" | "model">,
	toolChars = 0,
): boolean {
	const window = ctx.getContextUsage()?.contextWindow ?? 0;
	const tokens = contextTokens(ctx, toolChars);
	return window > 0 && tokens !== undefined && tokens <= window;
}
