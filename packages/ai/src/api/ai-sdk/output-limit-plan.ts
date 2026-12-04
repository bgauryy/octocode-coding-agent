import type { Api, Model } from "../../types.ts";
import { planModel } from "../../model-planner.ts";
import type { OutputLimitPlan } from "../anthropic-messages/plan-types.ts";
import { outputLimitFacts } from "../anthropic-messages/policy-facts.ts";

export type { OutputLimitPlan } from "../anthropic-messages/plan-types.ts";

/**
 * Decides the output limit the SDK receives for `requested` (the caller's `maxTokens`, already shaped by the adapter):
 * the facts go to the model planner, whatever the protocol. The planner applies Bedrock's reply budget for models that
 * burn quota on output, the model's own limit for Anthropic and Bedrock when none is requested, the Responses APIs' floor
 * of 16 (a Sign in with ChatGPT request names no limit at all, which the Responses request plan enforces on the body),
 * and the request unchanged otherwise.
 */
export function planOutputLimit(
	model: Pick<Model<Api>, "api" | "id" | "baseUrl" | "maxTokens">,
	requested?: number,
): OutputLimitPlan {
	return planModel("output-limit", outputLimitFacts(model, requested));
}
