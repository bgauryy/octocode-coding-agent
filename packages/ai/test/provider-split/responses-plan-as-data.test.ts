/**
 * OpenAI Responses: the prompt-cache fields, the instruction breakpoints, the reasoning parameters, the output limit and
 * the cache-affinity header decided as plain data by the caller, then applied through the same AI SDK path, send the
 * request the adapter sends today.
 *
 * "Apply" runs with caching off in its options, so the adapter's own cache policy has nothing to decide. It still gets
 * the reasoning level (`reasoningEffort`), because that option also shapes the message list (the effort update item
 * of mid-conversation effort models).
 */
import { describe, expect, it } from "vitest";
import { responsesMapping } from "../../src/api/ai-sdk/responses-map.ts";
import { streamSdk } from "../../src/api/ai-sdk/stream.ts";
import { streamSimple } from "../../src/api/openai-responses.ts";
import { resolveOpenAIResponsesCacheFields } from "../../src/api/openai-prompt-cache.ts";
import { getCompat, getConfigurationUpdateEffort, isChatGPTSignIn } from "../../src/api/openai-responses/compat.ts";
import { createRequestHeaders } from "../../src/api/openai-responses/request.ts";
import type { OpenAIResponsesOptions } from "../../src/api/openai-responses/types.ts";
import { buildBaseOptions, requestedReasoningEffort } from "../../src/api/simple-options.ts";
import { effortLevel, effortValue } from "../../src/models/model-helpers.ts";
import { getBuiltinModel } from "../../src/providers/all.ts";
import type { Model, SimpleStreamOptions, ThinkingLevel, TranscriptContext } from "../../src/types.ts";
import { bedrockRequestEffort } from "../../src/utils/bedrock-models.ts";
import { resolveCacheAffinityId } from "../../src/utils/cache-policy.ts";
import { splitSystemMessageIntoBlocks } from "../../src/utils/instruction-split.ts";
import { getProviderCapabilities } from "../../src/utils/provider-capabilities.ts";
import { getInitialSystemMessage, resolveTranscript } from "../../src/utils/transcript.ts";
import { canonical, capture, markers } from "./capture.ts";
import { BOUNDARIES, CACHE_CASES, conversation } from "./fixtures.ts";

interface ResponsesPlan {
	/** The level the caller chose, already clamped to the model (`requestedReasoningEffort`). */
	reasoningEffort?: string;
	/** `providerOptions.openai` as the SDK takes it: reasoning, prompt cache key, retention and options. */
	openai: Record<string, unknown>;
	/** Explicit breakpoints on the leading instruction item: one TTL, and the blocks it is cut into (absent: one block). */
	instructionBreakpoints?: { ttl: string; cached?: string[]; volatile?: string };
	/** `max_output_tokens`, or absent when the request sends none. */
	maxOutputTokens?: number;
	/** The id of the cache-affinity headers (`x-client-request-id` and friends), absent when caching is off. */
	affinityId?: string;
}

/**
 * NOT a pure function today: the `openai` object is assembled inline in `responsesMapping`
 * (api/ai-sdk/responses-map.ts), the breakpoints inline in `responsesPayload` (api/ai-sdk/responses-payload.ts), the
 * output limit inline in `streamSdk` (api/ai-sdk/stream.ts) and `stream` (api/openai-responses.ts). Rebuilt here from
 * the helpers they call, which are pure.
 */
function plan(
	model: Model<"openai-responses">,
	context: TranscriptContext,
	user: SimpleStreamOptions & { apiKey: string },
): ResponsesPlan {
	const compat = getCompat(model);
	const base = buildBaseOptions(model, context, user, user.apiKey);
	const options: OpenAIResponsesOptions = { ...base, reasoningEffort: requestedReasoningEffort(model, user) };
	const signIn = isChatGPTSignIn(model, options.apiKey);
	const cache = resolveOpenAIResponsesCacheFields(compat, options, signIn, true);
	const requested = options.reasoningEffort ?? (options.reasoningSummary ? "medium" : undefined);
	const update = getConfigurationUpdateEffort(model, options, compat);
	const mapped = requested ? (effortValue(model, requested) ?? effortLevel(model, requested)) : undefined;
	const bedrockEffort = bedrockRequestEffort(model, requested);
	const reasoning =
		bedrockEffort !== undefined
			? { reasoningEffort: bedrockEffort }
			: model.reasoning
				? mapped
					? {
							reasoningEffort: update === undefined ? mapped : "medium",
							reasoningSummary: options.reasoningSummary || "auto",
						}
					: getProviderCapabilities(model.provider).acceptsReasoningOff && model.thinkingLevelMap?.off !== null
						? { reasoningEffort: model.thinkingLevelMap?.off ?? "none" }
						: {}
				: {};
	const openai = {
		store: false,
		forceReasoning: model.reasoning,
		systemMessageMode: model.reasoning && compat.supportsDeveloperRole ? "developer" : "system",
		strictJsonSchema: compat.supportsStrictMode,
		...reasoning,
		...(cache.prompt_cache_key === undefined ? {} : { promptCacheKey: cache.prompt_cache_key }),
		...(cache.prompt_cache_retention === undefined ? {} : { promptCacheRetention: cache.prompt_cache_retention }),
		...(cache.prompt_cache_options === undefined ? {} : { promptCacheOptions: cache.prompt_cache_options }),
		...(model.reasoning && (requested || getProviderCapabilities(model.provider).alwaysIncludeEncryptedReasoning)
			? { include: ["reasoning.encrypted_content"] }
			: {}),
	};
	const normalized = resolveTranscript(context, compat.supportsMidConvoSystemMessages);
	const initial = getInitialSystemMessage(normalized.messages);
	const ttl = cache.instructionCacheTtl;
	const blocks =
		ttl && initial
			? splitSystemMessageIntoBlocks(initial, options.instructionCacheBoundary, options.instructionVolatileBoundary)
			: undefined;
	const sent = compat.supportsMaxOutputTokens ? options.maxTokens : undefined;
	return {
		reasoningEffort: options.reasoningEffort,
		openai,
		instructionBreakpoints:
			ttl && initial
				? {
						ttl,
						...(blocks
							? { cached: [...blocks.cached], ...(blocks.volatile === undefined ? {} : { volatile: blocks.volatile }) }
							: {}),
					}
				: undefined,
		maxOutputTokens: sent && !signIn ? Math.max(16, sent) : undefined,
		affinityId: resolveCacheAffinityId(options),
	};
}

/** The body patch `responsesPayload` makes for explicit breakpoints, driven by the plan alone. */
function breakpoints(body: Record<string, any>, planned: ResponsesPlan["instructionBreakpoints"]): void {
	if (!planned || !Array.isArray(body.input)) return;
	const item = body.input.find(
		(value: any) => value && value.content !== undefined && ["system", "developer"].includes(value.role),
	);
	if (!item) return;
	const cached = (text: string) => ({
		type: "input_text",
		text,
		prompt_cache_breakpoint: { mode: "explicit", ttl: planned.ttl },
	});
	const whole =
		typeof item.content === "string"
			? item.content
			: item.content.map((part: { text?: string }) => part.text ?? "").join("");
	item.content = planned.cached
		? [
				...planned.cached.map(cached),
				...(planned.volatile === undefined ? [] : [{ type: "input_text", text: planned.volatile }]),
			]
		: [cached(whole)];
}

const MODELS: [string, () => Model<"openai-responses">][] = [
	["gpt-6-luna (explicit breakpoints, 12h tier)", () => getBuiltinModel("openai", "gpt-6-luna")],
	["gpt-5 (request-level 24h retention)", () => getBuiltinModel("openai", "gpt-5")],
	["grok-4.3 (key only, conversation header)", () => getBuiltinModel("xai", "grok-4.3")],
];
const REASONING: (ThinkingLevel | undefined)[] = ["high", "low", undefined];
const common = { apiKey: "sk-test", maxRetries: 0, sessionId: "plan-session" } as const;

describe.each(MODELS)("openai-responses plan as data: %s", (_label, getModel) => {
	describe.each(CACHE_CASES)("$label", ({ options: cache }) => {
		it.each(REASONING)("thinking %s: the plan applied through the SDK sends today's body", async (reasoning) => {
			const model = getModel();
			const context = conversation(model);
			const user = { ...common, ...BOUNDARIES, ...cache, reasoning };

			const baseline = await capture((fetch) => streamSimple(model, context, { ...user, fetch }));

			const wirePlan = JSON.parse(JSON.stringify(plan(model, context, user))) as ResponsesPlan;
			const normalized = resolveTranscript(context, getCompat(model).supportsMidConvoSystemMessages);
			const send = (planned: boolean) =>
				capture((fetch) => {
					const options: OpenAIResponsesOptions = {
						...common,
						cacheRetention: "none",
						reasoningEffort: wirePlan.reasoningEffort as OpenAIResponsesOptions["reasoningEffort"],
						maxTokens: wirePlan.maxOutputTokens,
						headers: createRequestHeaders(model, normalized, common.apiKey, undefined, wirePlan.affinityId),
						fetch,
					};
					const mapping = responsesMapping(model, options, normalized);
					if (!planned) return streamSdk(model, normalized, options, mapping);
					const augment = mapping.augmentRequest;
					return streamSdk(model, normalized, options, {
						...mapping,
						// What the adapter would decide is replaced by what the plan says.
						providerOptions: { openai: wirePlan.openai } as never,
						augmentRequest: (body) => {
							augment?.(body);
							breakpoints(body, wirePlan.instructionBreakpoints);
						},
					});
				});
			const applied = await send(true);

			expect(canonical(applied.body)).toBe(canonical(baseline.body));
			expect(Object.fromEntries(applied.headers)).toEqual(Object.fromEntries(baseline.headers));
			// Not vacuous: the plan carries the cache decisions, so the same call without them differs when caching is on.
			const cacheOn = cache.cacheRetention !== "none";
			expect(baseline.body.prompt_cache_key !== undefined).toBe(cacheOn);
			if (cacheOn && wirePlan.instructionBreakpoints) expect(markers(baseline.body).length).toBeGreaterThan(0);
			if (cacheOn) expect(canonical((await send(false)).body)).not.toBe(canonical(baseline.body));
		});
	});
});
