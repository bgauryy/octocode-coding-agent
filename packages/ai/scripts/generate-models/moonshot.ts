import type { OpenAICompletionsCompat } from "../../src/types.ts";
import { kimiVersion } from "../../src/utils/model-family.ts";
import { KIMI_K3_OPENAI_COMPAT, KIMI_OPENAI_COMPAT } from "./constants.ts";

/**
 * Moonshot's Kimi reasoning contract, by generation rather than by listed id, so every provider that relays Kimi and
 * every new Kimi release gets the same wiring. Kimi K2 takes an Anthropic-style `thinking` object and rejects
 * `reasoning_effort`; Kimi K3 and later take `reasoning_effort` and need earlier reasoning sent back.
 */

/** Whether the id names a Kimi K3-or-later model, which takes `reasoning_effort`. */
export function isKimiEffortGeneration(modelId: string): boolean {
	return (kimiVersion(modelId)?.major ?? 0) >= 3;
}

/** Moonshot's full Chat Completions settings for a Kimi model. */
export function moonshotKimiCompat(modelId: string): OpenAICompletionsCompat {
	return { ...(isKimiEffortGeneration(modelId) ? KIMI_K3_OPENAI_COMPAT : KIMI_OPENAI_COMPAT) };
}

/** Only the reasoning fields of Moonshot's settings, for a gateway that keeps its own transport settings; undefined for non-Kimi ids. */
export function moonshotKimiReasoningCompat(modelId: string): OpenAICompletionsCompat | undefined {
	if (kimiVersion(modelId) === undefined) return undefined;
	const { thinkingFormat, supportsReasoningEffort, requiresReasoningContentOnAssistantMessages } =
		moonshotKimiCompat(modelId);
	return {
		thinkingFormat,
		supportsReasoningEffort,
		...(requiresReasoningContentOnAssistantMessages !== undefined && { requiresReasoningContentOnAssistantMessages }),
	};
}
