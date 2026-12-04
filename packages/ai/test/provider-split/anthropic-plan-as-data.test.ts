/**
 * Anthropic Messages: the cache markers and the thinking parameters of a request decided as plain data by the caller,
 * then applied through the same AI SDK path, send the request the adapter sends today.
 *
 * "Apply" runs with caching off and no reasoning level in its options, so the adapter has nothing left to decide:
 * every marker comes from the plan and every thinking parameter from the plan's options. The only substitution is the
 * module that places the markers (`anthropicSdkCache`), which applies the plan instead of computing one.
 */
import { describe, expect, it, vi } from "vitest";
import type * as AnthropicCache from "../../src/api/ai-sdk/anthropic-cache.ts";
import type { AnthropicCachePlan } from "../../src/api/ai-sdk/anthropic-cache.ts";

const hook = vi.hoisted(() => ({ mode: "live" as "live" | "plan" | "apply", plan: undefined as unknown }));
vi.mock("../../src/api/ai-sdk/anthropic-cache.ts", async (original) => {
	const real = await original<typeof AnthropicCache>();
	return {
		...real,
		anthropicSdkCache: (...args: Parameters<typeof real.anthropicSdkCache>) => {
			const [model, context, options, messages, tools] = args;
			if (hook.mode === "live") return real.anthropicSdkCache(...args);
			if (hook.mode === "plan") {
				hook.plan = real.planAnthropicCache(model, context, options, messages, tools);
				return false;
			}
			const plan = hook.plan as AnthropicCachePlan;
			real.applyAnthropicCachePlan(plan, messages, tools);
			return plan.longOnly;
		},
	};
});

import { anthropicSdkInput } from "../../src/api/ai-sdk/anthropic-input.ts";
import { stream, streamSimple } from "../../src/api/anthropic-messages.ts";
import { getAnthropicCompat } from "../../src/api/anthropic-messages/compat.ts";
import {
	applyAnthropicThinkingPlan,
	planAnthropicThinking,
	type AnthropicThinkingPlan,
} from "../../src/api/anthropic-messages/plan.ts";
import type { AnthropicOptions } from "../../src/api/anthropic-messages/types.ts";
import { planAnthropicRequest, type AnthropicRequestPlan } from "../../src/api/ai-sdk/anthropic-thinking-plan.ts";
import { buildBaseOptions } from "../../src/api/simple-options.ts";
import { getBuiltinModel } from "../../src/providers/all.ts";
import type { Model, SimpleStreamOptions, ThinkingLevel, TranscriptContext } from "../../src/types.ts";
import { resolveTranscript } from "../../src/utils/transcript.ts";
import { canonical, capture, markers } from "./capture.ts";
import { BOUNDARIES, CACHE_CASES, conversation } from "./fixtures.ts";

/** Everything a request decides that changes its body, as JSON. */
interface AnthropicPlan {
	thinking: AnthropicThinkingPlan;
	request: AnthropicRequestPlan;
	cache: AnthropicCachePlan;
}

/** The production thinking plan for a simple call: the same base options `streamSimple` builds, then the plan. */
function thinkingPlan(
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	reasoning: ThinkingLevel | undefined,
	maxTokens?: number,
): AnthropicThinkingPlan {
	const base = buildBaseOptions(model, context, { reasoning, maxTokens });
	return planAnthropicThinking(model, context, { reasoning }, base.maxTokens);
}

/** The cache half: the existing planner, run on the messages and tools the SDK would receive, with no marker placed. */
function cachePlan(
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	options: AnthropicOptions,
): AnthropicCachePlan {
	hook.mode = "plan";
	try {
		anthropicSdkInput(
			model,
			resolveTranscript(context, getAnthropicCompat(model).supportsMidConvoSystemMessages),
			options,
		);
		return hook.plan as AnthropicCachePlan;
	} finally {
		hook.mode = "live";
	}
}

const MODELS: [string, () => Model<"anthropic-messages">][] = [
	[
		"claude-opus-5-5 (adaptive thinking, mid-conversation effort)",
		() => getBuiltinModel("anthropic", "claude-opus-5-5"),
	],
	["claude-haiku-4-5 (budget thinking)", () => getBuiltinModel("anthropic", "claude-haiku-4-5")],
];
const REASONING: (ThinkingLevel | undefined)[] = ["high", "low", undefined];
const common = { apiKey: "sk-ant-api-test", maxRetries: 0, sessionId: "plan-session" } as const;

describe.each(MODELS)("anthropic-messages plan as data: %s", (_label, getModel) => {
	describe.each(CACHE_CASES)("$label", ({ options: cache }) => {
		it.each(REASONING)("thinking %s: the plan applied through the SDK sends today's body", async (reasoning) => {
			const model = getModel();
			const context = conversation(model);
			const user: SimpleStreamOptions = { ...common, ...BOUNDARIES, ...cache, reasoning };

			const baseline = await capture((fetch) => streamSimple(model, context, { ...user, fetch }));

			const thinking = thinkingPlan(model, context, reasoning);
			const { maxTokens, ...thinkingOptions } = thinking;
			const adapterOptions: AnthropicOptions = { ...BOUNDARIES, ...cache, ...thinkingOptions };
			const plan: AnthropicPlan = {
				thinking,
				request: planAnthropicRequest(model, adapterOptions),
				cache: cachePlan(model, context, adapterOptions),
			};
			// The plan is data: nothing in it is a function, a class instance or a reference into the request.
			const wirePlan = JSON.parse(JSON.stringify(plan)) as AnthropicPlan;
			expect(wirePlan).toEqual(plan);
			const applyOptions = (fetch: typeof globalThis.fetch): AnthropicOptions =>
				applyAnthropicThinkingPlan({ ...common, cacheRetention: "none", fetch }, wirePlan.thinking);

			hook.mode = "apply";
			hook.plan = wirePlan.cache;
			let applied;
			try {
				applied = await capture((fetch) => stream(model, context, applyOptions(fetch)));
			} finally {
				hook.mode = "live";
			}

			expect(canonical(applied.body)).toBe(canonical(baseline.body));
			expect(applied.text).toBe(baseline.text);
			expect(Object.fromEntries(applied.headers)).toEqual(Object.fromEntries(baseline.headers));
			// Not vacuous: caching puts markers on the wire, and without the plan the same options send none.
			expect(wirePlan.cache.marks).toHaveLength(markers(baseline.body).length);
			const expectMarked = cache.cacheRetention !== "none";
			expect(markers(baseline.body).length > 0).toBe(expectMarked);
			const unplanned = await capture((fetch) => stream(model, context, applyOptions(fetch)));
			expect(markers(unplanned.body)).toEqual([]);
		});
	});
});

describe("anthropic-messages: what the SDK decides after the plan", () => {
	it("a budget-thinking request's max_tokens is the plan's limit plus the thinking budget, not the plan's limit", async () => {
		const model = getBuiltinModel("anthropic", "claude-haiku-4-5");
		const context = conversation(model);
		const planned = thinkingPlan(model, context, "high", 8000);
		const baseline = await capture((fetch) =>
			streamSimple(model, context, { ...common, cacheRetention: "none", maxTokens: 8000, reasoning: "high", fetch }),
		);
		const applied = await capture((fetch) =>
			stream(
				model,
				context,
				applyAnthropicThinkingPlan({ ...common, cacheRetention: "none", fetch }, JSON.parse(JSON.stringify(planned))),
			),
		);
		expect(canonical(applied.body)).toBe(canonical(baseline.body));
		// The adapter already counted the budget in `planned.maxTokens`; the SDK adds it once more (`@ai-sdk/anthropic`,
		// `prepareRequest`: max_tokens = maxOutputTokens + budget_tokens) and clamps to its own catalog of model limits.
		expect(planned.maxTokens).toBe(8000 + planned.thinkingBudgetTokens!);
		expect(baseline.body.max_tokens).toBe(planned.maxTokens! + planned.thinkingBudgetTokens!);
	});
});
