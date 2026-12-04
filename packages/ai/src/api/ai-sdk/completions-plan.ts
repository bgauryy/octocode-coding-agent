import { planModel } from "../../model-planner.ts";
import type { Model, SamplingParams, ThinkingBudgetReduction, TranscriptContext } from "../../types.ts";
import {
	completionsMarkPlan,
	type CompletionsMarkPlan,
	type CompletionsWireFacts,
} from "../openai-completions/cache-plan.ts";
import type { OpenAICompletionsOptions } from "../openai-completions/types.ts";
import { completionsReasoningFacts, completionsRequestFacts } from "./completions-facts.ts";

/** Reasoning fields of one request: the net `reasoning_effort` and the other fields the thinking format writes. */
export interface CompletionsReasoningPlan {
	/** Sent as `reasoning_effort` after the SDK's own value is removed; absent leaves the field out. */
	effort?: string;
	/** Fields written onto the body in order (`thinking`, `reasoning`, `enable_thinking`, a budget, chat template args). */
	set: Record<string, unknown>;
	/** The budget the request carries and how it differs from the level's budget, for the reply's record. */
	budgetReduction?: ThinkingBudgetReduction;
}

/** Every cache, limit, thinking and sampling decision of one Chat Completions request as plain data. */
export interface CompletionsRequestPlan {
	marks: CompletionsMarkPlan;
	promptCacheKey?: string;
	promptCacheRetention?: "24h";
	store: boolean;
	dropStreamOptions: boolean;
	maxTokensField: "max_tokens" | "max_completion_tokens";
	priority?: number;
	toolStream: boolean;
	reasoning?: CompletionsReasoningPlan;
	sampling?: SamplingParams;
}

/**
 * The request plan of one Chat Completions call: the markers (control, blocks, tool, conversation breakpoints), the
 * prompt cache key and retention, the thinking fields per format with the budget, which max-tokens field is sent and
 * the sampling fields. The model planner decides from the facts `completionsRequestFacts` extracts, which include the
 * wire counts the marker layout reads; the instruction block texts stay here, so the prompt never crosses to it.
 */
export function planCompletionsRequest(
	model: Model<"openai-completions">,
	options: OpenAICompletionsOptions,
	context: TranscriptContext | undefined,
	wire: CompletionsWireFacts,
): CompletionsRequestPlan {
	const { facts, split } = completionsRequestFacts(model, options, context, wire);
	const { marks, ...rest } = planModel("completions-request", facts);
	return { ...rest, marks: completionsMarkPlan(marks, split) };
}

/** The thinking-format switch: which fields a reasoning request carries, for the model's `thinkingFormat`. */
export function planCompletionsReasoning(
	model: Model<"openai-completions">,
	options: OpenAICompletionsOptions,
): CompletionsReasoningPlan {
	return planModel("completions-reasoning", completionsReasoningFacts(model, options));
}
