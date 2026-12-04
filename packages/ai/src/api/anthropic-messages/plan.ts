import type { Model, SimpleStreamOptions, TranscriptContext } from "../../types.ts";
import { planModel } from "../../model-planner.ts";
import { anthropicThinkingFacts } from "./policy-facts.ts";
import type { AnthropicThinkingPlan } from "./plan-types.ts";
import type { AnthropicOptions } from "./types.ts";

export type { AnthropicThinkingPlan } from "./plan-types.ts";

/**
 * Decides thinking enabled, effort, budget and output limit for a simple request: the facts go to the model planner.
 * `baseMaxTokens` is the output limit the caller's options resolve to before thinking.
 */
export function planAnthropicThinking(
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	options: Pick<SimpleStreamOptions, "reasoning" | "thinkingBudgets"> | undefined,
	baseMaxTokens: number | undefined,
): AnthropicThinkingPlan {
	return planModel("anthropic-thinking", anthropicThinkingFacts(model, context, options, baseMaxTokens));
}

/** Puts the plan's thinking fields on the adapter options. Mutation only: no decision is made here. */
export function applyAnthropicThinkingPlan(base: AnthropicOptions, plan: AnthropicThinkingPlan): AnthropicOptions {
	const { maxTokens, ...thinking } = plan;
	return { ...base, ...(maxTokens === undefined ? {} : { maxTokens }), ...thinking };
}
