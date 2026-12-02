/**
 * OpenAI Chat Completions: the cache controls, the instruction split, the prompt-cache key and retention, the
 * reasoning fields, the output-limit field and the cache-affinity header decided as plain data by the caller, then
 * applied through the same AI SDK path, send the request the adapter sends today.
 *
 * Here the SDK (`@ai-sdk/openai-compatible`) knows none of it: cache markers, the key and every thinking field other than
 * `reasoning_effort` are added to the serialized body by the adapter's `augmentRequest` hook. "Apply" runs with caching
 * off and no reasoning level in its options and gives that hook the plan instead.
 */
import { describe, expect, it } from "vitest";
import { completionsFetch } from "../../src/api/ai-sdk/completions-fetch.ts";
import { completionsMapping } from "../../src/api/ai-sdk/completions-map.ts";
import { streamSdk } from "../../src/api/ai-sdk/stream.ts";
import { streamSimple } from "../../src/api/openai-completions.ts";
import { applyAnthropicCacheControl, getCompatCacheControl } from "../../src/api/openai-completions/cache-control.ts";
import { getCompat } from "../../src/api/openai-completions/compat.ts";
import type { OpenAICompatCacheControl, OpenAICompletionsOptions } from "../../src/api/openai-completions/types.ts";
import { clampOpenAIPromptCacheKey } from "../../src/api/openai-prompt-cache.ts";
import {
	buildBaseOptions,
	clampThinkingBudgetToAnswerRoom,
	requestedReasoningEffort,
	resolveSamplingParams,
	thinkingBudgetForLevel,
} from "../../src/api/simple-options.ts";
import { effortLevel, effortValue } from "../../src/models/model-helpers.ts";
import { getBuiltinModel } from "../../src/providers/all.ts";
import type { Model, SimpleStreamOptions, ThinkingLevel, TranscriptContext } from "../../src/types.ts";
import { bedrockRequestEffort } from "../../src/utils/bedrock-models.ts";
import { completionsCacheProfile } from "../../src/utils/cache-profile-resolve.ts";
import {
	resolveCacheAffinityId,
	resolveLayeredCacheRetention,
	resolvePromptCacheKey,
} from "../../src/utils/cache-policy.ts";
import { splitSystemMessageIntoBlocks, type InstructionBlocks } from "../../src/utils/instruction-split.ts";
import { profileCacheFacts, profileQuirks } from "../../src/utils/provider-profile.ts";
import { getInitialSystemMessage, resolveTranscript } from "../../src/utils/transcript.ts";
import { canonical, capture, markers } from "./capture.ts";
import { BOUNDARIES, CACHE_CASES, conversation } from "./fixtures.ts";

interface CompletionsPlan {
	/** The level the caller chose, clamped to the model: the SDK writes it as `reasoning_effort`. */
	reasoningEffort?: string;
	maxTokens: number;
	/** The body field the limit is sent under (the SDK writes `max_completion_tokens`; some hosts take `max_tokens`). */
	maxTokensField: "max_tokens" | "max_completion_tokens";
	cache: {
		history?: OpenAICompatCacheControl;
		instructions?: OpenAICompatCacheControl;
		split?: InstructionBlocks;
		toolCacheBoundary?: string;
		promptCacheKey?: string;
		promptCacheRetention?: string;
	};
	/** Body fields the adapter sets or removes for the thinking level. */
	thinking: { set: Record<string, unknown>; unset: string[] };
	sampling?: Record<string, unknown>;
	affinityId?: string;
}

/**
 * NOT a pure function today: every line here is inline in `augmentCompletionsRequest`
 * (api/ai-sdk/completions-map.ts), which mutates the serialized body. The thinking switch has fourteen formats; this
 * rebuild covers the two the proof's models use (`openai`, `openrouter`) and refuses the rest.
 */
function plan(
	model: Model<"openai-completions">,
	context: TranscriptContext,
	user: SimpleStreamOptions & { apiKey: string },
): CompletionsPlan {
	const compat = getCompat(model);
	const base = buildBaseOptions(model, context, user, user.apiKey);
	const options: OpenAICompletionsOptions = { ...base, reasoningEffort: requestedReasoningEffort(model, user) };
	const { history, instructions } = resolveLayeredCacheRetention(options);
	const profile = completionsCacheProfile(model);
	const initial = getInitialSystemMessage(context.messages);
	const key =
		history !== "none" && (profile.key === "cached" || (profile.key === "long" && history === "long"))
			? clampOpenAIPromptCacheKey(resolvePromptCacheKey(options))
			: undefined;
	const longRetention =
		history === "long" &&
		compat.supportsLongCacheRetention &&
		profile.extendedRetention !== undefined &&
		!model.compat?.supportsExplicitPromptCacheMode &&
		(profileCacheFacts(model).keyWhenCached || model.compat?.supportsLongCacheRetention);
	const enabled = !!options.reasoningEffort;
	const effort =
		bedrockRequestEffort(model, options.reasoningEffort) ??
		(enabled
			? (effortValue(model, options.reasoningEffort!) ?? effortLevel(model, options.reasoningEffort!))
			: model.thinkingLevelMap?.off === null
				? undefined
				: (model.thinkingLevelMap?.off ?? profileQuirks(model, "host").reasoningOffEffort));
	const thinking: CompletionsPlan["thinking"] = { set: {}, unset: [] };
	if (model.reasoning) {
		if (compat.supportsReasoningEffort && typeof effort === "string") thinking.set.reasoning_effort = effort;
		else thinking.unset.push("reasoning_effort");
		if (compat.thinkingFormat === "openrouter") {
			if (enabled || model.thinkingLevelMap?.off !== null) thinking.set.reasoning = { effort: effort ?? "none" };
			thinking.set = Object.fromEntries(Object.entries(thinking.set).filter(([name]) => name !== "reasoning_effort"));
			thinking.unset = ["reasoning_effort"];
		} else if (compat.thinkingFormat !== "openai")
			throw new Error(`thinking format ${compat.thinkingFormat} not covered`);
		const budget = enabled
			? clampThinkingBudgetToAnswerRoom(
					thinkingBudgetForLevel(options.reasoningEffort!, options.thinkingBudgets),
					options.maxTokens ?? model.maxTokens,
				)
			: undefined;
		if (compat.thinkingTokenBudgetField && budget !== undefined && budget > 0)
			thinking.set[compat.thinkingTokenBudgetField] = budget;
	}
	return {
		reasoningEffort: options.reasoningEffort,
		maxTokens: options.maxTokens!,
		maxTokensField: compat.maxTokensField,
		cache: {
			history: getCompatCacheControl(compat, instructions === "short" && history === "long" ? "short" : history),
			instructions: getCompatCacheControl(compat, instructions),
			split:
				initial &&
				splitSystemMessageIntoBlocks(
					initial,
					options.instructionCacheBoundary,
					options.instructionVolatileBoundary,
					options.instructionWorkspaceBoundary,
				),
			toolCacheBoundary: options.toolCacheBoundary,
			promptCacheKey: key,
			promptCacheRetention: longRetention ? profile.extendedRetention : undefined,
		},
		thinking,
		sampling: resolveSamplingParams(model, options.reasoningEffort ?? "off", options.samplingParams),
		affinityId: resolveCacheAffinityId(options),
	};
}

const MODELS: [string, () => Model<"openai-completions">][] = [
	[
		"OpenRouter Claude (cache_control markers, key on long retention)",
		() => getBuiltinModel("openrouter", "anthropic/claude-fable-5.1:batch"),
	],
	["OpenRouter Gemini (no markers)", () => getBuiltinModel("openrouter", "google/gemini-3.8-flash")],
	[
		"Baseten DeepSeek (reasoning_effort, max_tokens field)",
		() => getBuiltinModel("baseten", "deepseek-ai/DeepSeek-V4-Flash-0731"),
	],
];
const REASONING: (ThinkingLevel | undefined)[] = ["high", "low", undefined];
const common = { apiKey: "test-key", maxRetries: 0, sessionId: "plan-session" } as const;

describe.each(MODELS)("openai-completions plan as data: %s", (_label, getModel) => {
	describe.each(CACHE_CASES)("$label", ({ options: cache }) => {
		it.each(REASONING)("thinking %s: the plan applied through the SDK sends today's body", async (reasoning) => {
			const model = getModel();
			const context = conversation(model);
			const user = { ...common, ...BOUNDARIES, ...cache, reasoning };

			const baseline = await capture((fetch) => streamSimple(model, context, { ...user, fetch }));

			const wirePlan = JSON.parse(JSON.stringify(plan(model, context, user))) as CompletionsPlan;
			const normalized = resolveTranscript(context, getCompat(model).supportsMidConvoSystemMessages);
			const send = (planned: boolean) =>
				capture((fetch) => {
					const options: OpenAICompletionsOptions = {
						...common,
						cacheRetention: "none",
						maxTokens: wirePlan.maxTokens,
						fetch,
					};
					const mapping = completionsMapping(model, normalized, options);
					const header = completionsFetch(
						model,
						normalized,
						{
							fetch,
							sessionId: wirePlan.affinityId,
							cacheRetention: wirePlan.affinityId ? "short" : "none",
						},
						common.apiKey,
					);
					const sdkOptions = { ...options, fetch: header };
					if (!planned) return streamSdk(model, normalized, sdkOptions, mapping);
					const augment = mapping.augmentRequest;
					return streamSdk(model, normalized, sdkOptions, {
						...mapping,
						providerOptions: { octocode: { reasoningEffort: wirePlan.reasoningEffort } },
						augmentRequest: (body) => {
							augment(body);
							const { cache: planned } = wirePlan;
							applyAnthropicCacheControl(
								body.messages as never,
								body.tools as never,
								planned.history,
								planned.instructions,
								planned.split,
								planned.toolCacheBoundary,
							);
							if (planned.promptCacheKey !== undefined) body.prompt_cache_key = planned.promptCacheKey;
							if (planned.promptCacheRetention !== undefined)
								body.prompt_cache_retention = planned.promptCacheRetention;
							for (const name of wirePlan.thinking.unset) delete body[name];
							Object.assign(body, wirePlan.thinking.set, wirePlan.sampling);
							if (wirePlan.maxTokensField === "max_tokens" && body.max_completion_tokens !== undefined) {
								body.max_tokens = body.max_completion_tokens;
								delete body.max_completion_tokens;
							}
						},
					});
				});
			const applied = await send(true);

			expect(canonical(applied.body)).toBe(canonical(baseline.body));
			expect(Object.fromEntries(applied.headers)).toEqual(Object.fromEntries(baseline.headers));
			// Not vacuous: with caching on, the unplanned call (caching off in its options) differs from the baseline.
			const cacheOn = cache.cacheRetention !== "none";
			const claude = markers(baseline.body).length > 0;
			expect(claude).toBe(cacheOn && model.id.includes("claude"));
			if (claude) expect(canonical((await send(false)).body)).not.toBe(canonical(baseline.body));
		});
	});
});
