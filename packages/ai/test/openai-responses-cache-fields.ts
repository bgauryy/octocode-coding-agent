/**
 * The cache fields one Responses request carries, read from its request plan: the prompt cache key, the request-level
 * retention and options, and the lifetime of the explicit instruction breakpoints. The model planner decides them;
 * this helper builds a request for a model with the given compat and reports the plan's fields.
 */
import { planResponsesRequest } from "../src/api/ai-sdk/responses-plan.ts";
import type { OpenAIResponsesOptions } from "../src/api/openai-responses/types.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { Model, TranscriptContext } from "../src/types.ts";

interface CacheFields {
	prompt_cache_key?: string;
	prompt_cache_retention?: "24h";
	prompt_cache_options?: { mode?: "implicit" | "explicit"; ttl?: "30m" | "12h" };
	instructionCacheTtl?: "30m" | "12h";
}

const context = {
	messages: [{ role: "system", content: "Base prompt", timestamp: 0 }],
} as unknown as TranscriptContext;

/**
 * `signIn` is a Sign in with ChatGPT credential (only the key is sent); `azure` is a deployment whose explicit
 * breakpoints take no `ttl` of their own.
 */
export function responsesCacheFields(
	compat: Record<string, unknown>,
	options: Pick<
		OpenAIResponsesOptions,
		"cacheRetention" | "instructionCacheRetention" | "keepInstructionCache" | "sessionId" | "promptCacheKey" | "env"
	>,
	signIn: boolean,
	azure = false,
): CacheFields {
	const base = getBuiltinModel("openai", "gpt-6-luna");
	const model = { ...base, api: azure ? "azure-openai-responses" : base.api, compat } as Model<"openai-responses">;
	const plan = planResponsesRequest(
		model,
		{ ...options, apiKey: signIn ? "chatgpt-access-token" : "sk-test" },
		context,
	);
	return {
		prompt_cache_key: plan.provider.promptCacheKey,
		...(plan.provider.promptCacheRetention ? { prompt_cache_retention: plan.provider.promptCacheRetention } : {}),
		...(plan.provider.promptCacheOptions ? { prompt_cache_options: plan.provider.promptCacheOptions } : {}),
		...(plan.body.instructions ? { instructionCacheTtl: plan.body.instructions.ttl } : {}),
	};
}
