/**
 * Thinking and request-level plans are plain data and their apply steps alone reproduce what the adapter builds: Anthropic
 * and Bedrock thinking, Bedrock sampling and tool point, and every Chat Completions thinking format (including the ones no
 * builtin model uses, through synthetic models).
 */
import { describe, expect, it } from "vitest";
import { bedrockSdkMapping } from "../../src/api/ai-sdk/bedrock-map.ts";
import {
	applyBedrockSampling,
	applyBedrockToolPoint,
	planBedrockCache,
	planBedrockRequest,
} from "../../src/api/ai-sdk/bedrock-plan.ts";
import { planCompletionsReasoning } from "../../src/api/ai-sdk/completions-plan.ts";
import { stream as anthropicStream, streamSimple as anthropicSimple } from "../../src/api/anthropic-messages.ts";
import { applyAnthropicThinkingPlan, planAnthropicThinking } from "../../src/api/anthropic-messages/plan.ts";
import { stream as bedrockStream, streamSimple as bedrockSimple } from "../../src/api/bedrock-converse-stream.ts";
import { applyBedrockThinkingPlan, planBedrockThinking } from "../../src/api/bedrock-converse-stream/thinking-plan.ts";
import { buildBaseOptions } from "../../src/api/simple-options.ts";
import { getBuiltinModel } from "../../src/providers/all.ts";
import type { Model, ThinkingLevel } from "../../src/types.ts";
import { collapseSystemMessages } from "../../src/utils/transcript.ts";
import { canonical, capture } from "./capture.ts";
import { BOUNDARIES, conversation } from "./fixtures.ts";

const roundTrip = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
const LEVELS: (ThinkingLevel | undefined)[] = ["high", "low", undefined];

describe("anthropic-messages thinking plan", () => {
	const models = [
		getBuiltinModel("anthropic", "claude-haiku-4-5"),
		getBuiltinModel("anthropic", "claude-opus-4-8"),
	] as Model<"anthropic-messages">[];
	for (const model of models)
		it.each(LEVELS)(
			`${model.id} at %s: the round-tripped plan applied alone sends the adapter's request`,
			async (reasoning) => {
				const context = conversation(model);
				const user = { apiKey: "k", maxRetries: 0, cacheRetention: "none", reasoning } as const;
				const baseline = await capture((fetch) => anthropicSimple(model, context, { ...user, fetch }));
				const base = buildBaseOptions(model, context, user, user.apiKey);
				const plan = planAnthropicThinking(model, context, user, base.maxTokens);
				expect(roundTrip(plan)).toEqual(plan);
				const applied = await capture((fetch) =>
					anthropicStream(model, context, applyAnthropicThinkingPlan({ ...base, fetch }, roundTrip(plan))),
				);
				expect(canonical(applied.body)).toBe(canonical(baseline.body));
				// Not vacuous: without the plan the request carries no thinking decision.
				const bare = await capture((fetch) => anthropicStream(model, context, { ...base, fetch }));
				if (reasoning) expect(canonical(bare.body)).not.toBe(canonical(baseline.body));
			},
		);
});

describe("bedrock-converse-stream thinking, sampling and tool point", () => {
	const claude = getBuiltinModel("amazon-bedrock", "global.anthropic.claude-haiku-4-5-20251001-v1:0");
	const nova = getBuiltinModel("amazon-bedrock", "global.amazon.nova-2-lite-v1:0");
	const common = { apiKey: "t", env: {}, region: "us-east-1", maxRetries: 0, cacheRetention: "none" } as const;

	it.each(LEVELS)("thinking plan at %s round-trips and applied alone sends the adapter's body", async (reasoning) => {
		for (const model of [claude, nova]) {
			const context = conversation(model);
			const user = { ...common, reasoning };
			const baseline = await capture((fetch) => bedrockSimple(model, context, { ...user, fetch }));
			const base = buildBaseOptions(model, context, user, undefined);
			const plan = planBedrockThinking(model, context, user, base.maxTokens);
			expect(roundTrip(plan)).toEqual(plan);
			const applied = await capture((fetch) =>
				bedrockStream(model, context, applyBedrockThinkingPlan({ ...base, fetch }, roundTrip(plan))),
			);
			expect(canonical(applied.body)).toBe(canonical(baseline.body));
		}
	});

	it.each([
		["Nova 2 drops sampling at high reasoning", nova, true, false],
		["Claude gets a tool cache point and keeps sampling", claude, false, true],
	] as const)("%s: applied alone, the plan matches the adapter's request edit", (_label, model, drop, point) => {
		const context = conversation(model);
		const options = {
			...common,
			...BOUNDARIES,
			cacheRetention: "long",
			reasoning: "high",
			temperature: 0.7,
			topP: 0.9,
		} as const;
		const bare = {
			...options,
			cacheRetention: "none",
			instructionCacheBoundary: undefined,
			instructionVolatileBoundary: undefined,
		} as const;
		const before = bedrockSdkMapping(model, context, bare);
		const toolNames = Object.keys(before.tools!);
		const facts = { roles: before.messages!.map((message) => message.role), toolNames };
		const plan = planBedrockRequest(model, collapseSystemMessages(context), options, facts);
		expect(roundTrip(plan)).toEqual(plan);
		expect(plan.dropSampling).toBe(drop);
		expect(plan.cache.tool !== undefined).toBe(point);
		const wireBody = () => ({
			messages: [],
			inferenceConfig: { maxTokens: 100, temperature: 0.7, topP: 0.9 },
			toolConfig: { tools: toolNames.map((name) => ({ toolSpec: { name } })) },
		});
		const baseline = wireBody();
		bedrockSdkMapping(model, context, options).augmentRequest?.(baseline);
		const applied = wireBody();
		applyBedrockSampling(roundTrip(plan), applied);
		applyBedrockToolPoint(roundTrip(plan).cache, applied);
		expect(applied.inferenceConfig.temperature === undefined).toBe(drop);
		expect(JSON.stringify(applied.toolConfig).includes("cachePoint")).toBe(point);
		expect(applied).toEqual(baseline);
		// Without the planner's inputs the decision is the other one.
		const low = planBedrockRequest(model, collapseSystemMessages(context), { ...options, reasoning: "low" }, facts);
		expect(low.dropSampling).toBe(false);
		expect(
			planBedrockCache(model, collapseSystemMessages(context), options, { roles: [], toolNames: [] }).tool,
		).toBeUndefined();
	});
});

describe("openai-completions thinking formats", () => {
	const base = getBuiltinModel("openrouter", "anthropic/claude-fable-5.1:batch");
	const FORMATS = [
		"zai",
		"deepseek",
		"qwen",
		"qwen-chat-template",
		"openrouter",
		"ant-ling",
		"together",
		"string-thinking",
		"baseten",
		"chat-template",
		"openai",
	] as const;
	const synthetic = (thinkingFormat: string): Model<"openai-completions"> => ({
		...base,
		reasoning: true,
		compat: {
			...base.compat,
			thinkingFormat,
			supportsReasoningEffort: true,
			thinkingTokenBudgetField: "thinking_budget",
			chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" }, budget: { $var: "thinking.budget" } },
			chatTemplateArgs: { thinking: { $var: "thinking.enabled" } },
		} as never,
	});
	it.each(FORMATS)("%s: the reasoning plan is data and is a pure function of its inputs", (format) => {
		const model = synthetic(format);
		for (const reasoningEffort of ["high", "low", undefined] as const) {
			const options = { apiKey: "k", reasoningEffort, maxTokens: 4096 };
			const plan = planCompletionsReasoning(model, options);
			expect(roundTrip(plan)).toEqual(plan);
			expect(planCompletionsReasoning(roundTrip(model), roundTrip(options))).toEqual(plan);
		}
		const enabled = planCompletionsReasoning(model, { apiKey: "k", reasoningEffort: "high", maxTokens: 4096 });
		// Each format writes a thinking decision of its own, and the budget field when the model has one.
		expect(Object.keys(enabled.set).length + (enabled.effort ? 1 : 0)).toBeGreaterThan(0);
	});
});
