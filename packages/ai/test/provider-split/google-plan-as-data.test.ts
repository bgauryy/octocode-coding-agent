/**
 * Google Generative AI: the thinking configuration and the output limit decided as plain data by the caller, then applied
 * through the same AI SDK path, send the request the adapter sends today. The API caches implicitly, so the request has no
 * cache decision at all: changing the retention changes no byte of it.
 *
 * Google's adapter refuses a custom `fetch`, so the request is captured from its payload hook, before encoding.
 */
import { describe, expect, it } from "vitest";
import { resolveGoogleSimpleThinking } from "../../src/api/ai-sdk/google-options.ts";
import { googleSdkMapping } from "../../src/api/ai-sdk/google-map.ts";
import { googleProviderOptions, planGoogleRequest, type GoogleRequestPlan } from "../../src/api/ai-sdk/google-plan.ts";
import { planOutputLimit } from "../../src/api/ai-sdk/output-limit-plan.ts";
import { streamSdk } from "../../src/api/ai-sdk/stream.ts";
import { streamSimple } from "../../src/api/google-generative-ai.ts";
import { buildBaseOptions } from "../../src/api/simple-options.ts";
import { getBuiltinModel } from "../../src/providers/all.ts";
import type { Model, StreamOptions, ThinkingLevel } from "../../src/types.ts";
import type { AssistantMessageEventStream } from "../../src/utils/event-stream.ts";
import { canonical, markers } from "./capture.ts";
import { conversation } from "./fixtures.ts";

async function payloadOf(start: (onPayload: NonNullable<StreamOptions["onPayload"]>) => AssistantMessageEventStream) {
	let payload: Record<string, any> | undefined;
	await start((value) => {
		payload = structuredClone(value) as Record<string, any>;
		throw new Error("captured");
	}).result();
	if (!payload) throw new Error("nothing captured");
	return payload;
}

const MODELS: [string, () => Model<"google-generative-ai">][] = [
	["gemini-2.5-pro (thinking budget)", () => getBuiltinModel("google", "gemini-2.5-pro")],
	["gemini-3.8-flash (thinking level)", () => getBuiltinModel("google", "gemini-3.8-flash")],
];
const common = { apiKey: "test-key", maxRetries: 0 } as const;

describe.each(MODELS)("google-generative-ai plan as data: %s", (_label, getModel) => {
	it.each<ThinkingLevel | undefined>(["high", "low", undefined])(
		"thinking %s: the plan applied through the SDK sends today's payload",
		async (reasoning) => {
			const model = getModel();
			const context = conversation(model);
			const baseline = await payloadOf((onPayload) =>
				streamSimple(model, context, { ...common, cacheRetention: "long", reasoning, onPayload }),
			);

			// The production plan: thinking choice, `thinkingConfig` and output limit, as one JSON document.
			const simple = { reasoning, maxTokens: buildBaseOptions(model, context, { reasoning }, common.apiKey).maxTokens };
			const planned = planGoogleRequest(model, resolveGoogleSimpleThinking(model, simple));
			const plan = JSON.parse(JSON.stringify(planned)) as GoogleRequestPlan;
			expect(plan).toEqual(planned);

			const options: StreamOptions = { ...common, maxTokens: planOutputLimit(model, simple.maxTokens).maxOutputTokens };
			const applied = await payloadOf((onPayload) =>
				streamSdk(
					model,
					context,
					{ ...options, onPayload },
					{ ...googleSdkMapping(model, context, options), providerOptions: googleProviderOptions(plan) },
				),
			);
			expect(canonical(applied)).toBe(canonical(baseline));
			expect(markers(baseline)).toEqual([]);
			// Retention decides nothing for this API.
			const uncached = await payloadOf((onPayload) =>
				streamSimple(model, context, { ...common, cacheRetention: "none", reasoning, onPayload }),
			);
			expect(canonical(uncached)).toBe(canonical(baseline));
			// Not vacuous: the request carries a thinking configuration, with thoughts returned only when asked for.
			const config = baseline.generationConfig?.thinkingConfig;
			expect(config).toBeDefined();
			expect(config.includeThoughts === true).toBe(reasoning !== undefined);
		},
	);
});
