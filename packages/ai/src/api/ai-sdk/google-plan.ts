import type { ProviderOptions } from "@ai-sdk/provider-utils";
import { planModel } from "../../model-planner.ts";
import type { Model } from "../../types.ts";
import { googleRequestFacts } from "./google-facts.ts";
import type { GoogleBaseOptions } from "./google-options.ts";
import type { GoogleRequestDecision } from "./google-plan-types.ts";

type GoogleModel = Model<"google-generative-ai" | "google-vertex">;

export type { GoogleRequestDecision as GoogleRequestPlan } from "./google-plan-types.ts";

/** Plans one request from the thinking options the adapter resolved: the facts go to the model planner. */
export function planGoogleRequest(model: GoogleModel, thinking: GoogleBaseOptions["thinking"]): GoogleRequestDecision {
	return planModel("google-request", googleRequestFacts(model, thinking));
}

/** The SDK provider options of a plan. Mutation-free apply: nothing is decided here. */
export function googleProviderOptions(plan: Pick<GoogleRequestDecision, "thinkingConfig">): ProviderOptions {
	return plan.thinkingConfig ? { google: { thinkingConfig: plan.thinkingConfig } } : {};
}
