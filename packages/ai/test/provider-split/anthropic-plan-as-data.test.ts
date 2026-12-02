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
import { fitClaudeThinkingBudget } from "../../src/api/anthropic-messages/thinking-budget.ts";
import type { AnthropicEffort, AnthropicOptions } from "../../src/api/anthropic-messages/types.ts";
import {
	adjustMaxTokensForThinking,
	buildBaseOptions,
	clampMaxTokensToContext,
	thinkingBudgetForLevel,
	thinkingBudgetReduction,
} from "../../src/api/simple-options.ts";
import { clampThinkingLevel, effortLevel, effortValue } from "../../src/models/model-helpers.ts";
import { getBuiltinModel } from "../../src/providers/all.ts";
import type { Model, SimpleStreamOptions, ThinkingLevel, TranscriptContext } from "../../src/types.ts";
import { resolveTranscript } from "../../src/utils/transcript.ts";
import { canonical, capture, markers } from "./capture.ts";
import { BOUNDARIES, CACHE_CASES, conversation } from "./fixtures.ts";

type Thinking = Pick<
	AnthropicOptions,
	"thinkingEnabled" | "effort" | "thinkingBudgetTokens" | "thinkingBudgetReduction"
>;

/** Everything a request decides that changes its body, as JSON. */
interface AnthropicPlan {
	maxTokens: number;
	thinking: Thinking;
	cache: AnthropicCachePlan;
}

/**
 * NOT a pure function today: this is `mapThinkingLevelToEffort` and the body of `streamSimple`
 * (api/anthropic-messages.ts), both private to the adapter. Rebuilt here from the exported helpers it calls.
 */
function thinkingPlan(
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	reasoning: ThinkingLevel | undefined,
	maxTokens?: number,
): { maxTokens: number; thinking: Thinking } {
	const base = buildBaseOptions(model, context, { reasoning, maxTokens });
	const effort = (level: ThinkingLevel | undefined): AnthropicEffort | undefined => {
		const effective = level ? effortLevel(model, level) : undefined;
		if (level && effective === undefined) return undefined;
		const mapped = level ? effortValue(model, level) : undefined;
		if (mapped !== undefined) return mapped as AnthropicEffort;
		return effective === "minimal" || effective === "low" ? "low" : effective === "medium" ? "medium" : "high";
	};
	if (!reasoning) {
		const lowest =
			model.reasoning && model.thinkingLevelMap?.off === null && model.compat?.offThinkingType !== "between_tools"
				? clampThinkingLevel(model, "minimal")
				: "off";
		const least = lowest === "off" ? undefined : effort(lowest);
		return { maxTokens: base.maxTokens!, thinking: { thinkingEnabled: false, ...(least ? { effort: least } : {}) } };
	}
	if (model.compat?.forceAdaptiveThinking === true)
		return {
			maxTokens: base.maxTokens!,
			thinking: { thinkingEnabled: true, ...(effort(reasoning) ? { effort: effort(reasoning) } : {}) },
		};
	const adjusted = adjustMaxTokensForThinking(base.maxTokens, model.maxTokens, reasoning);
	const limit = clampMaxTokensToContext(model, context, adjusted.maxTokens);
	const budget = fitClaudeThinkingBudget(adjusted.thinkingBudget, limit);
	const reduction = thinkingBudgetReduction(
		fitClaudeThinkingBudget(thinkingBudgetForLevel(reasoning), model.maxTokens),
		budget,
	);
	return {
		maxTokens: limit,
		thinking: {
			thinkingEnabled: budget !== 0,
			...(budget ? { thinkingBudgetTokens: budget } : {}),
			thinkingBudgetReduction: reduction,
		},
	};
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

			const planned = thinkingPlan(model, context, reasoning);
			const plan: AnthropicPlan = {
				...planned,
				cache: cachePlan(model, context, { ...BOUNDARIES, ...cache, ...planned.thinking }),
			};
			// The plan is data: nothing in it is a function, a class instance or a reference into the request.
			const wirePlan = JSON.parse(JSON.stringify(plan)) as AnthropicPlan;

			hook.mode = "apply";
			hook.plan = wirePlan.cache;
			let applied;
			try {
				applied = await capture((fetch) =>
					stream(model, context, {
						...common,
						cacheRetention: "none",
						maxTokens: wirePlan.maxTokens,
						...wirePlan.thinking,
						fetch,
					}),
				);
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
			const unplanned = await capture((fetch) =>
				stream(model, context, {
					...common,
					cacheRetention: "none",
					maxTokens: wirePlan.maxTokens,
					...wirePlan.thinking,
					fetch,
				}),
			);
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
			stream(model, context, {
				...common,
				cacheRetention: "none",
				maxTokens: planned.maxTokens,
				...planned.thinking,
				fetch,
			}),
		);
		expect(canonical(applied.body)).toBe(canonical(baseline.body));
		// The adapter already counted the budget in `planned.maxTokens`; the SDK adds it once more (`@ai-sdk/anthropic`,
		// `prepareRequest`: max_tokens = maxOutputTokens + budget_tokens) and clamps to its own catalog of model limits.
		expect(planned.maxTokens).toBe(8000 + planned.thinking.thinkingBudgetTokens!);
		expect(baseline.body.max_tokens).toBe(planned.maxTokens + planned.thinking.thinkingBudgetTokens!);
	});
});
