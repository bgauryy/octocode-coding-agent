import type { Api, Model, OpenAIResponsesCompat } from "../types.ts";
import { getCompat as getCompletionsCompat } from "../api/openai-completions/compat.ts";
import type { ResolvedOpenAICompletionsCompat } from "../api/openai-completions/types.ts";
import { getProviderCapabilities } from "./provider-capabilities.ts";
import { profileCacheFacts, type ProfiledModel } from "./provider-profile.ts";
import { CACHE_PROFILES, type CacheProfile, type PromptCacheKeyRule } from "./cache-profile-data.ts";

/**
 * Whether a model caches nothing a request can ask for: it opts out with `promptCache: false`, or its provider is a
 * local runner (the `local` profile), which bills no cache and has no lifetime to plan with.
 */
export function cachesNothing(model: ProfiledModel & Pick<Model<Api>, "promptCache">): boolean {
	return model.promptCache === false || profileCacheFacts(model, "any").noPromptCache === true;
}

/** Whether a Chat Completions request names the session in a header the host routes its cache by. */
function routesBySessionHeader(model: Model<"openai-completions">, compat: ResolvedOpenAICompletionsCompat): boolean {
	const capabilities = getProviderCapabilities(model.provider);
	return compat.sendSessionAffinityHeaders || capabilities.grokConversationHeader || capabilities.opencodeSessionHeader;
}

/**
 * The cache profile of an OpenAI Chat Completions model. Anthropic-format hosts take markers; others cache by prefix.
 * The key rule: a host or model whose compat takes `prompt_cache_key` (`api.openai.com`, `supportsPromptCacheKey`) gets
 * it whenever caching is on, one whose compat allows long retention gets it with long retention, any other none. The
 * mechanism is `key` only where the host is known to route by the session: it takes the key whenever caching is on,
 * declares the long tier, is Bedrock's OpenAI-model endpoint, or reads a session routing header (OpenRouter, xAI,
 * OpenCode). Every other host caches only what it does by itself (`implicit`).
 */
export function completionsCacheProfile(model: Model<"openai-completions">): CacheProfile {
	if (cachesNothing(model)) return CACHE_PROFILES.none;
	// Bedrock's OpenAI-compatible endpoints (runtime `/openai/v1`, mantle): AWS documents `prompt_cache_key` and explicit
	// caching for OpenAI models only; every other model (Qwen, Kimi, GLM, ...) is cached, if at all, by the host with no
	// request field, so none is sent.
	const facts = profileCacheFacts(model);
	if (facts.explicitCacheModelPrefix !== undefined && !model.id.startsWith(facts.explicitCacheModelPrefix))
		return CACHE_PROFILES.implicit;
	const compat = getCompletionsCompat(model);
	const key: PromptCacheKeyRule =
		compat.supportsPromptCacheKey !== undefined
			? compat.supportsPromptCacheKey
				? "cached"
				: "never"
			: compat.supportsLongCacheRetention
				? "long"
				: "never";
	if (compat.cacheControlFormat === "anthropic") return { ...CACHE_PROFILES.completionsMarkers, key };
	const keyed =
		key === "cached" ||
		(key === "long" &&
			(model.compat?.supportsLongCacheRetention === true || facts.explicitCacheModelPrefix !== undefined));
	return {
		...(keyed || routesBySessionHeader(model, compat) ? CACHE_PROFILES.openaiKey : CACHE_PROFILES.implicit),
		key,
	};
}

/**
 * The cache profile of an OpenAI Responses request: explicit breakpoints where the compat opts into explicit mode, 30m
 * instruction breakpoints where it only supports those (Azure GPT-6 Astra), else key routing.
 */
export function responsesCacheProfile(
	compat: Pick<OpenAIResponsesCompat, "supportsExplicitPromptCacheMode"> &
		Partial<Pick<OpenAIResponsesCompat, "supportsInstructionBreakpoints">>,
): CacheProfile {
	if (compat.supportsExplicitPromptCacheMode) return CACHE_PROFILES.openaiExplicit;
	return compat.supportsInstructionBreakpoints ? CACHE_PROFILES.azureInstructionBreakpoints : CACHE_PROFILES.openaiKey;
}
