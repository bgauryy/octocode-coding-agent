import { planModel } from "../../model-planner.ts";
import type { Model, SimpleStreamOptions, TranscriptContext } from "../../types.ts";
import type { BedrockThinkingPlan } from "./plan-types.ts";
import { bedrockThinkingFacts } from "./policy-facts.ts";
import type { BedrockOptions } from "./types.ts";

export type { BedrockThinkingPlan } from "./plan-types.ts";

/**
 * Decides the reasoning level, budgets and output limit of a simple request: the facts go to the model planner.
 * `baseMaxTokens` is the output limit the caller's options resolve to before thinking.
 */
export function planBedrockThinking(
	model: Model<"bedrock-converse-stream">,
	context: TranscriptContext,
	options: Pick<SimpleStreamOptions, "reasoning" | "thinkingBudgets"> | undefined,
	baseMaxTokens: number | undefined,
): BedrockThinkingPlan {
	return planModel("bedrock-thinking", bedrockThinkingFacts(model, context, options, baseMaxTokens));
}

/** Puts the plan's fields on the adapter options. Mutation only: no decision is made here. */
export function applyBedrockThinkingPlan(base: BedrockOptions, plan: BedrockThinkingPlan): BedrockOptions {
	return { ...base, ...plan, reasoning: plan.reasoning };
}
