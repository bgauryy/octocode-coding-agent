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
import { responsesPayload } from "../../src/api/ai-sdk/responses-payload.ts";
import {
	planResponsesLimits,
	planResponsesRequest,
	type ResponsesLimitsPlan,
	type ResponsesRequestPlan,
} from "../../src/api/ai-sdk/responses-plan.ts";
import { streamSdk } from "../../src/api/ai-sdk/stream.ts";
import { streamSimple } from "../../src/api/openai-responses.ts";
import { getCompat } from "../../src/api/openai-responses/compat.ts";
import { createRequestHeaders } from "../../src/api/openai-responses/request.ts";
import type { OpenAIResponsesOptions } from "../../src/api/openai-responses/types.ts";
import { buildBaseOptions, requestedReasoningEffort } from "../../src/api/simple-options.ts";
import { getBuiltinModel } from "../../src/providers/all.ts";
import type { Model, SimpleStreamOptions, ThinkingLevel, TranscriptContext } from "../../src/types.ts";
import { resolveCacheAffinityId } from "../../src/utils/cache-policy.ts";
import { resolveTranscript } from "../../src/utils/transcript.ts";
import { canonical, capture, markers } from "./capture.ts";
import { BOUNDARIES, CACHE_CASES, conversation } from "./fixtures.ts";

interface ResponsesPlan {
	/** The level the caller chose, already clamped to the model (`requestedReasoningEffort`). */
	reasoningEffort?: string;
	limits: ResponsesLimitsPlan;
	request: ResponsesRequestPlan;
	/** The id of the cache-affinity headers (`x-client-request-id` and friends), absent when caching is off. */
	affinityId?: string;
}

/** The production plan functions, run on the options the adapter would build from `user`. */
function plan(
	model: Model<"openai-responses">,
	context: TranscriptContext,
	user: SimpleStreamOptions & { apiKey: string },
): ResponsesPlan {
	const base = buildBaseOptions(model, context, user, user.apiKey);
	const options: OpenAIResponsesOptions = { ...base, reasoningEffort: requestedReasoningEffort(model, user) };
	const limits = planResponsesLimits(model, options);
	const normalized = resolveTranscript(context, getCompat(model).supportsMidConvoSystemMessages);
	return {
		reasoningEffort: options.reasoningEffort,
		limits,
		request: planResponsesRequest(model, { ...options, ...limits }, normalized),
		affinityId: resolveCacheAffinityId(options),
	};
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

			const planned = plan(model, context, user);
			// The plan is data: nothing in it is a function, a class instance or a reference into the request.
			const wirePlan = JSON.parse(JSON.stringify(planned)) as ResponsesPlan;
			expect(wirePlan).toEqual(planned);
			const normalized = resolveTranscript(context, getCompat(model).supportsMidConvoSystemMessages);
			const send = (usePlan: boolean) =>
				capture((fetch) => {
					const options: OpenAIResponsesOptions = {
						...common,
						cacheRetention: "none",
						reasoningEffort: wirePlan.reasoningEffort as OpenAIResponsesOptions["reasoningEffort"],
						...wirePlan.limits,
						headers: createRequestHeaders(model, normalized, common.apiKey, undefined, wirePlan.affinityId),
						fetch,
					};
					const mapping = responsesMapping(model, options, normalized);
					if (!usePlan) return streamSdk(model, normalized, options, mapping);
					return streamSdk(model, normalized, options, {
						...mapping,
						// What the adapter would decide is replaced by what the plan says: provider options and body rewrite.
						providerOptions: { openai: wirePlan.request.provider },
						augmentRequest: responsesPayload(model, normalized, options, wirePlan.request.body),
					});
				});
			const applied = await send(true);

			expect(canonical(applied.body)).toBe(canonical(baseline.body));
			expect(Object.fromEntries(applied.headers)).toEqual(Object.fromEntries(baseline.headers));
			// Not vacuous: the plan carries the cache decisions, so the same call without them differs when caching is on.
			const cacheOn = cache.cacheRetention !== "none";
			expect(baseline.body.prompt_cache_key !== undefined).toBe(cacheOn);
			if (cacheOn && wirePlan.request.body.instructions) expect(markers(baseline.body).length).toBeGreaterThan(0);
			if (cacheOn) expect(canonical((await send(false)).body)).not.toBe(canonical(baseline.body));
		});
	});
});
