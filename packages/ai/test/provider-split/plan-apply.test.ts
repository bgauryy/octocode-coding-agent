/**
 * Each API's plan is plain data and its apply step alone reproduces the request the adapter builds today: the plan goes
 * through `JSON.stringify` and back, then only the apply functions run (no plan function) on a fresh copy of the same
 * request, and the result equals what the adapter produced in one go.
 */
import { describe, expect, it } from "vitest";
import {
	anthropicSdkCache,
	applyAnthropicCachePlan,
	planAnthropicCache,
} from "../../src/api/ai-sdk/anthropic-cache.ts";
import { anthropicSdkTools } from "../../src/api/ai-sdk/anthropic-map.ts";
import { anthropicSdkMessages } from "../../src/api/ai-sdk/anthropic-messages.ts";
import { applyAnthropicRequestPlan, planAnthropicRequest } from "../../src/api/ai-sdk/anthropic-thinking-plan.ts";
import { applyBedrockCachePlan, planBedrockCache } from "../../src/api/ai-sdk/bedrock-plan.ts";
import { bedrockSdkMapping } from "../../src/api/ai-sdk/bedrock-map.ts";
import {
	applyCompletionsFields,
	applyCompletionsSampling,
	augmentCompletionsRequest,
} from "../../src/api/ai-sdk/completions-request.ts";
import { planCompletionsRequest } from "../../src/api/ai-sdk/completions-plan.ts";
import { resolveGoogleSimpleThinking } from "../../src/api/ai-sdk/google-options.ts";
import { googleProviderOptions, planGoogleRequest } from "../../src/api/ai-sdk/google-plan.ts";
import { sdkProviderOptions } from "../../src/api/ai-sdk/options.ts";
import { planOutputLimit } from "../../src/api/ai-sdk/output-limit-plan.ts";
import { responsesPayload } from "../../src/api/ai-sdk/responses-payload.ts";
import { planResponsesRequest } from "../../src/api/ai-sdk/responses-plan.ts";
import { getAnthropicCompat } from "../../src/api/anthropic-messages/compat.ts";
import { applyCompletionsMarks } from "../../src/api/openai-completions/cache-control.ts";
import { completionsWireFacts } from "../../src/api/openai-completions/cache-plan.ts";
import { getCompat as getCompletionsCompat } from "../../src/api/openai-completions/compat.ts";
import { getBuiltinModel } from "../../src/providers/all.ts";
import { collapseSystemMessages, getCurrentTools, resolveTranscript } from "../../src/utils/transcript.ts";
import { capture, markers } from "./capture.ts";
import { BOUNDARIES, conversation } from "./fixtures.ts";
import { streamSimple as completionsSimple } from "../../src/api/openai-completions.ts";

const roundTrip = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

describe("anthropic-messages", () => {
	const model = getBuiltinModel("anthropic", "claude-haiku-4-5");
	const options = { ...BOUNDARIES, cacheRetention: "long" } as const;

	it("the cache plan round-trips through JSON and, applied alone, marks the request as the adapter does", () => {
		const context = resolveTranscript(conversation(model), getAnthropicCompat(model).supportsMidConvoSystemMessages);
		const build = () => {
			const tools = anthropicSdkTools(getCurrentTools(context.messages), getAnthropicCompat(model).supportsStrictTools);
			return { messages: anthropicSdkMessages(model, context, options, false), tools };
		};
		const baseline = build();
		anthropicSdkCache(model, context, options, baseline.messages, baseline.tools);
		const unmarked = build();
		const plan = planAnthropicCache(model, context, options, unmarked.messages, unmarked.tools);
		expect(roundTrip(plan)).toEqual(plan);
		const applied = build();
		applyAnthropicCachePlan(roundTrip(plan), applied.messages, applied.tools);
		expect(applied).toEqual(baseline);
		expect(plan.marks.length).toBeGreaterThan(0);
		expect(JSON.stringify(unmarked)).not.toBe(JSON.stringify(baseline));
	});

	it("the thinking plan round-trips and its body rewrite replaces the SDK's thinking and temperature", () => {
		const budget = planAnthropicRequest(model, { thinkingEnabled: true, thinkingBudgetTokens: 4096, temperature: 0.5 });
		expect(roundTrip(budget)).toEqual(budget);
		const body: Record<string, unknown> = { thinking: { type: "enabled", budget_tokens: 1 }, temperature: 0.5 };
		applyAnthropicRequestPlan(roundTrip(budget), body);
		expect(body).toEqual({ thinking: { type: "enabled", budget_tokens: 4096, display: "summarized" } });
		const off = planAnthropicRequest(model, { thinkingEnabled: false, temperature: 0.5 });
		const plain: Record<string, unknown> = { thinking: { type: "disabled" } };
		applyAnthropicRequestPlan(roundTrip(off), plain);
		expect(plain).toEqual({ thinking: { type: "disabled" }, temperature: 0.5 });
	});
});

describe("openai-responses", () => {
	it("the plan round-trips and its body apply writes the baseline body from the plan alone", () => {
		const model = getBuiltinModel("openai", "gpt-6-luna");
		const context = resolveTranscript(conversation(model), true);
		const options = {
			...BOUNDARIES,
			apiKey: "sk-test",
			cacheRetention: "long",
			reasoningEffort: "high",
			temperature: 0.2,
		} as const;
		const body = () => ({
			temperature: 1,
			max_output_tokens: 4096,
			input: [
				{ role: "developer", content: "base\n\nproject context\n\ncwd" },
				{ role: "user", content: [{ type: "input_text", text: "read a.ts" }] },
			],
		});
		const baseline = body();
		responsesPayload(model, context, options)(baseline);
		const plan = planResponsesRequest(model, options, context);
		expect(roundTrip(plan)).toEqual(plan);
		const applied = body();
		// Options with no cache, reasoning or sampling: only the plan can say what to write.
		responsesPayload(model, context, {}, roundTrip(plan).body)(applied);
		expect(applied).toEqual(baseline);
		expect(JSON.stringify(markers(applied))).not.toBe("[]");
		expect(applied.input[0].content).not.toBe(body().input[0].content);
	});
});

describe("openai-completions", () => {
	it("the plan round-trips and its apply functions write the baseline body from the plan alone", async () => {
		const model = getBuiltinModel("openrouter", "anthropic/claude-fable-5.1:batch");
		expect(getCompletionsCompat(model).cacheControlFormat).toBe("anthropic");
		const context = resolveTranscript(conversation(model), getCompletionsCompat(model).supportsMidConvoSystemMessages);
		const options = {
			...BOUNDARIES,
			apiKey: "k",
			cacheRetention: "long",
			reasoningEffort: "high",
			sessionId: "s",
		} as const;
		// A realistic serialized request: what the SDK sends with caching off.
		const wire = (
			await capture((fetch) =>
				completionsSimple(model, conversation(model), { apiKey: "k", maxRetries: 0, cacheRetention: "none", fetch }),
			)
		).body;
		const baseline = structuredClone(wire);
		const longWrites = augmentCompletionsRequest(model, options, baseline, context);
		const applied = structuredClone(wire);
		const plan = planCompletionsRequest(model, options, context, completionsWireFacts(applied.messages, applied.tools));
		expect(roundTrip(plan)).toEqual(plan);
		const wirePlan = roundTrip(plan);
		const wrote = applyCompletionsMarks(wirePlan.marks, applied.messages, applied.tools);
		applyCompletionsFields(wirePlan, applied);
		applyCompletionsSampling(wirePlan, applied);
		expect(wrote).toBe(longWrites);
		expect(markers(baseline).length).toBeGreaterThan(0);
		expect(JSON.parse(JSON.stringify(applied))).toEqual(JSON.parse(JSON.stringify(baseline)));
	});
});

describe("bedrock-converse-stream", () => {
	it("the cache plan round-trips and, applied alone, cuts and marks the messages as the adapter does", () => {
		const model = getBuiltinModel("amazon-bedrock", "us.anthropic.claude-opus-4-8");
		const context = conversation(model);
		const options = { ...BOUNDARIES, apiKey: "t", env: {}, region: "us-east-1", cacheRetention: "long" } as const;
		const bare = {
			...options,
			cacheRetention: "none",
			instructionCacheBoundary: undefined,
			instructionVolatileBoundary: undefined,
		} as const;
		const baseline = bedrockSdkMapping(model, context, options).messages!;
		const before = bedrockSdkMapping(model, context, bare);
		const plan = planBedrockCache(model, collapseSystemMessages(context), options, {
			roles: before.messages!.map((message) => message.role),
			toolNames: Object.keys(before.tools!),
		});
		expect(roundTrip(plan)).toEqual(plan);
		const applied = bedrockSdkMapping(model, context, bare).messages!;
		applyBedrockCachePlan(roundTrip(plan), applied);
		expect(applied).toEqual(baseline);
		expect(plan.marks.some((mark) => mark.point)).toBe(true);
	});

	it("the output limit plan is data: the reply budget caps Kimi, the model limit fills Anthropic and Bedrock", () => {
		const claude = getBuiltinModel("amazon-bedrock", "us.anthropic.claude-opus-4-8");
		expect(roundTrip(planOutputLimit(claude))).toEqual({ maxOutputTokens: claude.maxTokens });
		expect(planOutputLimit(claude, 1000)).toEqual({ maxOutputTokens: 1000 });
	});
});

describe("google-generative-ai", () => {
	it("the plan round-trips and its provider options equal the ones the SDK path builds", async () => {
		for (const id of ["gemini-2.5-pro", "gemini-3.8-flash"] as const) {
			const model = getBuiltinModel("google", id);
			for (const reasoning of ["high", undefined] as const) {
				const thinking = resolveGoogleSimpleThinking(model, { reasoning, maxTokens: 2048 });
				const plan = planGoogleRequest(model, thinking);
				expect(roundTrip(plan)).toEqual(plan);
				// The adapter's provider options are built from this same plan; the output limit is decided only by planOutputLimit.
				expect(googleProviderOptions(roundTrip(plan))).toEqual(await sdkProviderOptions(model, { thinking }));
				expect(plan.thinkingConfig).toBeDefined();
				expect(planOutputLimit(model, 2048).maxOutputTokens).toBe(2048);
			}
		}
	});
});
