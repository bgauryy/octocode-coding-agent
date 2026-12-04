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
import { planCompletionsRequest, type CompletionsRequestPlan } from "../../src/api/ai-sdk/completions-plan.ts";
import { applyCompletionsFields, applyCompletionsSampling } from "../../src/api/ai-sdk/completions-request.ts";
import { streamSdk } from "../../src/api/ai-sdk/stream.ts";
import { streamSimple } from "../../src/api/openai-completions.ts";
import { applyCompletionsMarks } from "../../src/api/openai-completions/cache-control.ts";
import { completionsWireFacts, type CompletionsWireFacts } from "../../src/api/openai-completions/cache-plan.ts";
import { getCompat } from "../../src/api/openai-completions/compat.ts";
import type { OpenAICompletionsOptions } from "../../src/api/openai-completions/types.ts";
import { buildBaseOptions, requestedReasoningEffort } from "../../src/api/simple-options.ts";
import { getBuiltinModel } from "../../src/providers/all.ts";
import type { Model, SimpleStreamOptions, ThinkingLevel, TranscriptContext } from "../../src/types.ts";
import { resolveCacheAffinityId } from "../../src/utils/cache-policy.ts";
import { resolveTranscript } from "../../src/utils/transcript.ts";
import { canonical, capture, markers } from "./capture.ts";
import { BOUNDARIES, CACHE_CASES, conversation } from "./fixtures.ts";

interface CompletionsPlan {
	/** The level the caller chose, clamped to the model: the SDK writes it as `reasoning_effort`. */
	reasoningEffort?: string;
	maxTokens: number;
	request: CompletionsRequestPlan;
	affinityId?: string;
}

/**
 * The production plan function, run on the options the adapter would build from `user` and on the wire facts of the
 * request before any marker (the same request with caching off).
 */
function plan(
	model: Model<"openai-completions">,
	context: TranscriptContext,
	user: SimpleStreamOptions & { apiKey: string },
	facts: CompletionsWireFacts,
): CompletionsPlan {
	const base = buildBaseOptions(model, context, user, user.apiKey);
	const options: OpenAICompletionsOptions = { ...base, reasoningEffort: requestedReasoningEffort(model, user) };
	const normalized = resolveTranscript(context, getCompat(model).supportsMidConvoSystemMessages);
	return {
		reasoningEffort: options.reasoningEffort,
		maxTokens: options.maxTokens!,
		request: planCompletionsRequest(model, options, normalized, facts),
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

			const normalized = resolveTranscript(context, getCompat(model).supportsMidConvoSystemMessages);
			const send = (wirePlan?: CompletionsPlan) =>
				capture((fetch) => {
					const options: OpenAICompletionsOptions = {
						...common,
						cacheRetention: "none",
						maxTokens: wirePlan?.maxTokens ?? 8192,
						fetch,
					};
					const mapping = completionsMapping(model, normalized, options);
					const header = completionsFetch(
						model,
						normalized,
						{
							fetch,
							sessionId: wirePlan?.affinityId,
							cacheRetention: wirePlan?.affinityId ? "short" : "none",
						},
						common.apiKey,
					);
					const sdkOptions = { ...options, fetch: header };
					if (!wirePlan) return streamSdk(model, normalized, sdkOptions, mapping);
					const augment = mapping.augmentRequest;
					return streamSdk(model, normalized, sdkOptions, {
						...mapping,
						providerOptions: { octocode: { reasoningEffort: wirePlan.reasoningEffort } },
						augmentRequest: (body) => {
							augment(body);
							// Only the plan's apply functions run from here: no plan function is called.
							applyCompletionsMarks(wirePlan.request.marks, body.messages as never, body.tools as never);
							applyCompletionsFields(wirePlan.request, body);
							applyCompletionsSampling(wirePlan.request, body);
						},
					});
				});
			// The wire facts are measured on the request before any marker: the same call with caching off.
			const unmarked = await send();
			const facts = completionsWireFacts(unmarked.body.messages, unmarked.body.tools);
			const planned = plan(model, context, user, facts);
			// The plan is data: nothing in it is a function, a class instance or a reference into the request.
			const wirePlan = JSON.parse(JSON.stringify(planned)) as CompletionsPlan;
			expect(wirePlan).toEqual(planned);
			const applied = await send(wirePlan);

			expect(canonical(applied.body)).toBe(canonical(baseline.body));
			expect(Object.fromEntries(applied.headers)).toEqual(Object.fromEntries(baseline.headers));
			// Not vacuous: with caching on, the unplanned call (caching off in its options) differs from the baseline.
			const cacheOn = cache.cacheRetention !== "none";
			const claude = markers(baseline.body).length > 0;
			expect(claude).toBe(cacheOn && model.id.includes("claude"));
			if (claude) expect(canonical(unmarked.body)).not.toBe(canonical(baseline.body));
		});
	});
});
