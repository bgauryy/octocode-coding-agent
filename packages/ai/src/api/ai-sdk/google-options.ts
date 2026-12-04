import { planModel } from "../../model-planner.ts";
import type { Model, SimpleStreamOptions, StreamOptions } from "../../types.ts";
import { googleThinkingFacts } from "./google-facts.ts";
import type { GoogleThinkingDecision } from "./google-plan-types.ts";
import type { GoogleApiType } from "./google-thinking-format.ts";

export { getGemini25Family } from "./google-facts.ts";

export interface GoogleBaseOptions extends StreamOptions {
	toolChoice?: "auto" | "none" | "any";
	thinking?: GoogleThinkingDecision;
}

/**
 * The thinking options a simple reasoning level resolves to: the facts go to the model planner. Throws, as the
 * decision does, for a level the model's mapping gives no Google level.
 */
export function resolveGoogleSimpleThinking<T extends GoogleApiType>(
	model: Model<T>,
	options?: SimpleStreamOptions,
): GoogleThinkingDecision {
	return planModel("google-thinking", googleThinkingFacts(model as never, options));
}
