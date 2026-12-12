import { planModel } from "../../model-planner.ts";
import type { SamplingParams, TranscriptContext } from "../../types.ts";
import type { OpenAIResponsesOptions } from "../openai-responses/types.ts";
import type {
	ResponsesInstructionDecision,
	ResponsesLimitsDecision,
	ResponsesRequestDecision,
} from "../openai-plan-types.ts";
import { responsesLimitsFacts, responsesRequestFacts } from "./responses-facts.ts";
import type { ResponsesModel } from "./responses-model.ts";

/** The `providerOptions.openai` object of one request: reasoning, include and cache fields, as the SDK takes them. */
type ResponsesProviderPlan = ResponsesRequestDecision["provider"];

/**
 * The leading prompt as explicit cache breakpoints. `blocks` are the prompt cut into blocks (absent when it stays one
 * block); every cached block carries a breakpoint with `ttl`, or with no `ttl` when `ttlOnBreakpoint` is false (Azure,
 * whose request-level TTL is the only lifetime).
 */
export interface ResponsesInstructionPlan extends Omit<ResponsesInstructionDecision, "blocks"> {
	blocks?: { cached: string[]; volatile?: string; workspace?: true };
}

/** What the adapter changes in the serialized request after the SDK built it. Absent fields change nothing. */
export interface ResponsesBodyPlan extends Omit<ResponsesRequestDecision["body"], "instructions" | "sampling"> {
	instructions?: ResponsesInstructionPlan;
	/** Model and request sampling fields written over the body. */
	sampling?: SamplingParams;
}

/** Every reasoning, cache, output-limit and sampling decision of one Responses request as plain data. */
export interface ResponsesRequestPlan {
	provider: ResponsesProviderPlan;
	/** The effort sent as a configuration update item and recorded as the reply's level; absent when none. */
	effortUpdate?: string;
	body: ResponsesBodyPlan;
}

/** The caller's limits as the adapter hands them to the SDK: a field the model does not accept is dropped. */
export type ResponsesLimitsPlan = ResponsesLimitsDecision;

/** Decides which of `maxTokens` and `temperature` the model accepts. The output floor lives in `planOutputLimit`. */
export function planResponsesLimits(
	model: ResponsesModel,
	options: Pick<OpenAIResponsesOptions, "maxTokens" | "temperature"> | undefined,
): ResponsesLimitsPlan {
	return planModel("responses-limits", responsesLimitsFacts(model, options));
}

/**
 * The request plan of one Responses call: reasoning effort, summary and `include`, the prompt cache key, retention and
 * options, explicit instruction breakpoints with their TTL, the effort update and sampling. The planner decides from
 * the facts `responsesRequestFacts` extracts; the instruction block texts stay here, so the prompt never crosses to it.
 * `context` is absent for callers that build no body rewrite.
 */
export function planResponsesRequest(
	model: ResponsesModel,
	options: OpenAIResponsesOptions,
	context?: TranscriptContext,
): ResponsesRequestPlan {
	const { facts, split } = responsesRequestFacts(model, options, context);
	const { provider, effortUpdate, body } = planModel("responses-request", facts);
	const { instructions, ...rest } = body;
	return {
		provider,
		...(effortUpdate === undefined ? {} : { effortUpdate }),
		body: {
			...rest,
			...(instructions
				? {
						instructions: {
							ttl: instructions.ttl,
							ttlOnBreakpoint: instructions.ttlOnBreakpoint,
							...(instructions.blocks && split
								? {
										blocks: {
											cached: [...split.cached],
											...(instructions.blocks.workspace ? { workspace: true as const } : {}),
											...(split.volatile === undefined ? {} : { volatile: split.volatile }),
										},
									}
								: {}),
						},
					}
				: {}),
		},
	};
}
