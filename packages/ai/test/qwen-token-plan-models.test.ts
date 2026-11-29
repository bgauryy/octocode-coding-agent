import { completionsResponse, mockCompletionsFetch } from "./completions-fetch-fixture.ts";
import { describe, expect, it } from "vitest";
import { streamSimple } from "../src/compat.ts";
import { getBuiltinModels } from "../src/providers/all.ts";
import { findEnvKeys } from "../src/env-api-keys.ts";
import { deepseekVersion, glmVersion } from "../src/utils/model-family.ts";

mockCompletionsFetch((_params: unknown) => {
	const stream = {
		async *[Symbol.asyncIterator]() {
			yield {
				choices: [{ delta: {}, finish_reason: "stop" }],
				usage: {
					prompt_tokens: 1,
					completion_tokens: 1,
					prompt_tokens_details: { cached_tokens: 0 },
					completion_tokens_details: { reasoning_tokens: 0 },
				},
			};
		},
	};
	return completionsResponse(stream);
});

const INDIVIDUAL_TEXT_MODELS = [
	"deepseek-v4-flash-0731",
	"deepseek-v4-pro",
	"deepseek-v4-pro-0813",
	"glm-5.2",
	"qwen3.6-flash",
	"qwen3.7-max",
	"qwen3.7-plus",
	"qwen3.8-flash",
	"qwen3.8-max",
];

const IMAGE_MODELS = ["qwen-image-2.0", "qwen-image-2.0-pro", "wan2.7-image", "wan2.7-image-pro"];

type QwenTokenPlanProvider = "qwen-token-plan" | "qwen-token-plan-cn" | "qwen-token-plan-individual";
type QwenTokenPlanModelCase = { provider: QwenTokenPlanProvider; modelId: string };

const PLANS = ["qwen-token-plan", "qwen-token-plan-cn", "qwen-token-plan-individual"] as const;

/** Every plan model the predicate picks, so cases follow the catalog instead of a list of ids. */
function planCases(pick: (modelId: string) => boolean): QwenTokenPlanModelCase[] {
	return PLANS.flatMap((provider) =>
		getBuiltinModels(provider)
			.filter((model) => pick(model.id))
			.map((model) => ({ provider, modelId: model.id })),
	);
}

// Qwen and the families the plan relays (DeepSeek, GLM, Kimi) take Qwen's thinking fields.
const QWEN_THINKING_MODEL_CASES = planCases((id) => /^(deepseek|glm|kimi)-|^qwen3/.test(id));

// DeepSeek V4.0 and GLM 5.0-5.2 take Qwen reasoning_effort with only high and max; later generations follow models.dev.
const isEffortGeneration = (id: string): boolean => {
	const deepseek = deepseekVersion(id);
	const glm = glmVersion(id);
	return (deepseek?.major === 4 && deepseek.minor === 0) || (glm?.major === 5 && glm.minor <= 2);
};
const QWEN_REASONING_EFFORT_MODEL_CASES = planCases(isEffortGeneration);
const QWEN38_MODELS = ["qwen3.8-flash", "qwen3.8-max"] as const;

const QWEN38_MODEL_CASES: QwenTokenPlanModelCase[] = (
	["qwen-token-plan", "qwen-token-plan-cn", "qwen-token-plan-individual"] as const
).flatMap((provider) => QWEN38_MODELS.map((modelId) => ({ provider, modelId })));

describe("Qwen Token Plan models", () => {
	// #9021
	it("exposes exactly the documented Individual text models", () => {
		const modelIds = getBuiltinModels("qwen-token-plan-individual")
			.map((model) => model.id)
			.sort();

		expect(modelIds).toEqual([...INDIVIDUAL_TEXT_MODELS].sort());
	});

	it("reuses the international Token Plan environment variable", () => {
		expect(findEnvKeys("qwen-token-plan-individual", { QWEN_TOKEN_PLAN_API_KEY: "test" })).toEqual([
			"QWEN_TOKEN_PLAN_API_KEY",
		]);
	});

	it.each(["qwen-token-plan", "qwen-token-plan-cn"] as const)("exposes every vendor family on %s", (provider) => {
		const modelIds = getBuiltinModels(provider).map((model) => model.id.toLowerCase());
		for (const family of ["minimax", "deepseek-v4", "glm-5", "kimi-k2", "qwen3"]) {
			expect(
				modelIds.some((id) => id.startsWith(family)),
				`${provider} should list a ${family} model`,
			).toBe(true);
		}
		expect(QWEN_THINKING_MODEL_CASES.length).toBeGreaterThan(0);
		expect(QWEN_REASONING_EFFORT_MODEL_CASES.length).toBeGreaterThan(0);
	});

	it.each(["qwen-token-plan", "qwen-token-plan-cn"] as const)("omits image models from %s", (provider) => {
		const modelIds = getBuiltinModels(provider).map((model) => model.id);
		for (const excluded of IMAGE_MODELS) {
			expect(modelIds, `${provider} should not include ${excluded}`).not.toContain(excluded);
		}
	});

	// docs: https://modelstudio.console.alibabacloud.com/ap-southeast-1?tab=api&commonbuy=1#/api/?type=model&url=3016807
	it.each(QWEN_THINKING_MODEL_CASES)(
		"sends Qwen thinking fields for $provider/$modelId",
		async ({ provider, modelId }) => {
			const model = getBuiltinModels(provider).find((candidate) => candidate.id === modelId);
			expect(model).toBeDefined();
			if (!model) throw new Error(`Missing model: ${provider}/${modelId}`);

			let payload: unknown;
			await streamSimple(
				model,
				{
					messages: [
						{
							role: "user",
							content: "Hi",
							timestamp: Date.now(),
						},
					],
				},
				{
					apiKey: "test",
					reasoning: "high",
					onPayload: (params) => {
						payload = params;
					},
				},
			).result();

			expect(payload).toHaveProperty("enable_thinking", true);
			expect(payload).not.toHaveProperty("thinking");
		},
	);

	it.each(QWEN_REASONING_EFFORT_MODEL_CASES)(
		"exposes Qwen reasoning_effort levels for $provider/$modelId",
		({ provider, modelId }) => {
			const model = getBuiltinModels(provider).find((candidate) => candidate.id === modelId);
			expect(model).toBeDefined();
			if (!model) throw new Error(`Missing model: ${provider}/${modelId}`);

			expect(model.thinkingLevelMap).toMatchObject({
				minimal: null,
				low: null,
				medium: null,
				high: "high",
				xhigh: null,
				max: "max",
			});
		},
	);

	it.each(QWEN38_MODEL_CASES)(
		"exposes qwen3.8 reasoning_effort levels for $provider/$modelId",
		({ provider, modelId }) => {
			const model = getBuiltinModels(provider).find((candidate) => candidate.id === modelId);
			expect(model).toBeDefined();
			if (!model) throw new Error(`Missing model: ${provider}/${modelId}`);

			expect(model.thinkingLevelMap).toMatchObject({
				minimal: null,
				low: "low",
				medium: "medium",
				high: null,
				xhigh: "xhigh",
				max: null,
			});
		},
	);

	it.each(["qwen-token-plan", "qwen-token-plan-cn", "qwen-token-plan-individual"] as const)(
		"omits retired qwen3.8-max-preview on %s",
		(provider) => {
			const modelIds = getBuiltinModels(provider).map((model) => model.id);
			expect(modelIds).not.toContain("qwen3.8-max-preview");
		},
	);

	it.each(QWEN_REASONING_EFFORT_MODEL_CASES)(
		"sends Qwen reasoning_effort for $provider/$modelId",
		async ({ provider, modelId }) => {
			const model = getBuiltinModels(provider).find((candidate) => candidate.id === modelId);
			expect(model).toBeDefined();
			if (!model) throw new Error(`Missing model: ${provider}/${modelId}`);

			let payload: unknown;
			await streamSimple(
				model,
				{
					messages: [
						{
							role: "user",
							content: "Hi",
							timestamp: Date.now(),
						},
					],
				},
				{
					apiKey: "test",
					reasoning: "high",
					onPayload: (params) => {
						payload = params;
					},
				},
			).result();

			expect(payload).toHaveProperty("reasoning_effort", "high");
		},
	);

	it.each(QWEN38_MODEL_CASES)(
		"sends qwen3.8 xhigh reasoning_effort for $provider/$modelId",
		async ({ provider, modelId }) => {
			const model = getBuiltinModels(provider).find((candidate) => candidate.id === modelId);
			expect(model).toBeDefined();
			if (!model) throw new Error(`Missing model: ${provider}/${modelId}`);

			let payload: unknown;
			await streamSimple(
				model,
				{
					messages: [
						{
							role: "user",
							content: "Hi",
							timestamp: Date.now(),
						},
					],
				},
				{
					apiKey: "test",
					reasoning: "xhigh",
					onPayload: (params) => {
						payload = params;
					},
				},
			).result();

			expect(payload).toHaveProperty("enable_thinking", true);
			expect(payload).toHaveProperty("reasoning_effort", "xhigh");
			expect(payload).not.toHaveProperty("thinking");
		},
	);
});
