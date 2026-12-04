/**
 * Bedrock Converse: the cache points (system blocks, tools, history), the thinking fields, the output limit and the
 * sampling rule for high reasoning decided as plain data by the caller, then applied through the same AI SDK path, send
 * the request the adapter sends today.
 *
 * "Apply" runs with caching off, no instruction boundaries and no reasoning level in its options. The leading prompt
 * arrives as one message and the plan cuts it, marks it and the history, and inserts the tool cache point.
 */
import { describe, expect, it } from "vitest";
import { bedrockSdkMapping } from "../../src/api/ai-sdk/bedrock-map.ts";
import {
	applyBedrockCachePlan,
	applyBedrockSampling,
	applyBedrockToolPoint,
	planBedrockRequest,
	type BedrockRequestPlan,
} from "../../src/api/ai-sdk/bedrock-plan.ts";
import { streamSdk } from "../../src/api/ai-sdk/stream.ts";
import { streamSimple } from "../../src/api/bedrock-converse-stream.ts";
import {
	applyBedrockThinkingPlan,
	planBedrockThinking,
	type BedrockThinkingPlan,
} from "../../src/api/bedrock-converse-stream/thinking-plan.ts";
import type { BedrockOptions } from "../../src/api/bedrock-converse-stream/types.ts";
import { capCacheBreakpoints } from "../../src/api/anthropic-messages/cache-breakpoints.ts";
import { buildBaseOptions } from "../../src/api/simple-options.ts";
import { getBuiltinModel } from "../../src/providers/all.ts";
import type { Model, SimpleStreamOptions, ThinkingLevel, TranscriptContext } from "../../src/types.ts";
import { collapseSystemMessages } from "../../src/utils/transcript.ts";
import { canonical, capture, markers } from "./capture.ts";
import { BOUNDARIES, CACHE_CASES, conversation } from "./fixtures.ts";

interface BedrockPlan {
	/** The options the Converse request is built from: the level, budgets and output limit, as the caller chose them. */
	thinking: BedrockThinkingPlan;
	request: BedrockRequestPlan;
}

/**
 * The production plan functions. Cache facts (roles and tool names of the SDK messages) come from the adapter's own
 * mapping with caching off, before any point is placed.
 */
function plan(
	model: Model<"bedrock-converse-stream">,
	context: TranscriptContext,
	user: SimpleStreamOptions & { apiKey: string },
): BedrockPlan {
	const base = buildBaseOptions(model, context, user, undefined);
	const thinking = planBedrockThinking(model, context, user, base.maxTokens);
	const options = applyBedrockThinkingPlan(base, thinking);
	// No boundaries: the prompt stays one message, the list the plan's indices are counted from.
	const before = bedrockSdkMapping(model, context, {
		...options,
		cacheRetention: "none",
		reasoning: undefined,
		instructionCacheBoundary: undefined,
		instructionVolatileBoundary: undefined,
		instructionWorkspaceBoundary: undefined,
	});
	const request = planBedrockRequest(model, collapseSystemMessages(context), options, {
		roles: before.messages!.map((message) => message.role),
		toolNames: Object.keys(before.tools!),
	});
	return { thinking, request };
}

const MODELS: [string, () => Model<"bedrock-converse-stream">][] = [
	["Claude Opus 4.8 (adaptive thinking)", () => getBuiltinModel("amazon-bedrock", "us.anthropic.claude-opus-4-8")],
	[
		"Claude Haiku 4.5 (budget thinking)",
		() => getBuiltinModel("amazon-bedrock", "global.anthropic.claude-haiku-4-5-20251001-v1:0"),
	],
	[
		"Nova 2 Lite (explicit cache, reasoningConfig)",
		() => getBuiltinModel("amazon-bedrock", "global.amazon.nova-2-lite-v1:0"),
	],
];
const REASONING: (ThinkingLevel | undefined)[] = ["high", "low", undefined];
const common = { apiKey: "test-token", env: {}, region: "us-east-1", maxRetries: 0, temperature: 0.7 } as const;

describe.each(MODELS)("bedrock-converse-stream plan as data: %s", (_label, getModel) => {
	describe.each(CACHE_CASES)("$label", ({ options: cache }) => {
		it.each(REASONING)("thinking %s: the plan applied through the SDK sends today's body", async (reasoning) => {
			const model = getModel();
			const context = conversation(model);
			const user = { ...common, ...BOUNDARIES, ...cache, reasoning };

			const baseline = await capture((fetch) => streamSimple(model, context, { ...user, fetch }));

			const planned = plan(model, context, user);
			// The plan is data: nothing in it is a function, a class instance or a reference into the request.
			const wirePlan = JSON.parse(JSON.stringify(planned)) as BedrockPlan;
			expect(wirePlan).toEqual(planned);
			const send = (usePlan: boolean) =>
				capture((fetch) => {
					const options: BedrockOptions = {
						...common,
						cacheRetention: "none",
						maxTokens: wirePlan.thinking.maxTokens ?? buildBaseOptions(model, context, user, undefined).maxTokens,
						fetch,
					};
					const mapping = bedrockSdkMapping(model, context, options);
					if (!usePlan) return streamSdk(model, context, options, mapping);
					// Cut the prompt and place the points from the plan alone.
					applyBedrockCachePlan(wirePlan.request.cache, mapping.messages!);
					const augment = mapping.augmentRequest!;
					return streamSdk(model, context, options, {
						...mapping,
						providerOptions: {
							bedrock: { additionalModelRequestFields: wirePlan.request.additionalModelRequestFields },
						} as never,
						augmentRequest: (body) => {
							augment(body);
							applyBedrockSampling(wirePlan.request, body);
							applyBedrockToolPoint(wirePlan.request.cache, body);
							if (wirePlan.request.cache.maxMarkers > 0) capCacheBreakpoints(body, wirePlan.request.cache.maxMarkers);
						},
					});
				});
			const applied = await send(true);

			expect(canonical(applied.body)).toBe(canonical(baseline.body));
			expect(Object.fromEntries(applied.headers)).toEqual(Object.fromEntries(baseline.headers));
			// Not vacuous: with caching on, the unplanned call (caching off, no boundaries) differs from the baseline.
			const cacheOn = cache.cacheRetention !== "none";
			expect(markers(baseline.body).length > 0).toBe(cacheOn);
			if (cacheOn) expect(canonical((await send(false)).body)).not.toBe(canonical(baseline.body));
		});
	});
});
