import type { Model } from "../../types.ts";
import { planModel } from "../../model-planner.ts";
import { anthropicRequestFacts } from "../anthropic-messages/policy-facts.ts";
import type { AnthropicRequestPlan } from "../anthropic-messages/plan-types.ts";
import type { AnthropicOptions } from "../anthropic-messages/types.ts";

export type { AnthropicRequestPlan } from "../anthropic-messages/plan-types.ts";

/**
 * Decides the thinking parameters (SDK provider options and the body rewrite) and whether `temperature` is sent: the
 * facts go to the model planner.
 */
export function planAnthropicRequest(
	model: Model<"anthropic-messages">,
	options: AnthropicOptions,
): AnthropicRequestPlan {
	return planModel("anthropic-request", anthropicRequestFacts(model, options));
}

/** Applies the plan's body rewrite and temperature to a serialized request, in place. */
export function applyAnthropicRequestPlan(plan: AnthropicRequestPlan, body: Record<string, unknown>): void {
	if (plan.bodyThinking === "delete") delete body.thinking;
	else if (plan.bodyThinking !== "keep") body.thinking = plan.bodyThinking;
	if (plan.temperature !== undefined) body.temperature = plan.temperature;
	else delete body.temperature;
}
