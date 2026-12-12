import type { TranscriptContext } from "../../types.ts";
import type { ResponsesModel } from "./responses-model.ts";
import { getCompat } from "../openai-responses/compat.ts";
import type { OpenAIResponsesOptions } from "../openai-responses/types.ts";
import { restoreResponsesReplayEnvelope } from "./responses-envelope.ts";
import { planResponsesRequest, type ResponsesBodyPlan, type ResponsesInstructionPlan } from "./responses-plan.ts";
import { getResponsesToolSupport } from "../openai-responses-shared/tools.ts";

function cachedBlock(instructions: ResponsesInstructionPlan, text: string) {
	return {
		type: "input_text",
		text,
		prompt_cache_breakpoint: instructions.ttlOnBreakpoint
			? { mode: "explicit", ttl: instructions.ttl }
			: { mode: "explicit" },
	};
}

/** The plan's temperature and the sign-in removals. */
function applyResponsesLimits(plan: ResponsesBodyPlan, body: Record<string, any>): void {
	if (plan.temperature !== undefined) body.temperature = plan.temperature;
	if (plan.dropSamplingAndLimit) {
		delete body.temperature;
		delete body.max_output_tokens;
	}
}

/** The plan's request-level cache options and the explicit breakpoints on the leading prompt. */
function applyResponsesInstructions(plan: ResponsesBodyPlan, body: Record<string, any>): void {
	if (plan.promptCacheOptions) body.prompt_cache_options = plan.promptCacheOptions;
	const { instructions } = plan;
	if (!instructions || !Array.isArray(body.input)) return;
	const item = body.input.find(
		(value: any) => value && value.content !== undefined && ["system", "developer"].includes(value.role),
	);
	if (!item) return;
	const text =
		typeof item.content === "string"
			? item.content
			: item.content.map((part: { text?: string }) => part.text ?? "").join("");
	item.content = instructions.blocks
		? [
				...instructions.blocks.cached.map((block, index, cached) =>
					// The workspace block is the last cached block: it differs between workspaces, so it carries no breakpoint.
					instructions.blocks?.workspace && index === cached.length - 1
						? { type: "input_text", text: block }
						: cachedBlock(instructions, block),
				),
				...(instructions.blocks.volatile === undefined
					? []
					: [{ type: "input_text", text: instructions.blocks.volatile }]),
			]
		: [cachedBlock(instructions, text)];
}

/** The model and request sampling fields, written over the body. */
function applyResponsesSampling(plan: ResponsesBodyPlan, body: Record<string, any>): void {
	if (plan.sampling) Object.assign(body, plan.sampling);
}

/**
 * The request rewrite of one Responses call. The plan decides; the order of writes below is the order the wire has
 * always had: replay mechanics and plan fields interleave, so each plan part has its own apply function.
 */
export function responsesPayload(
	model: ResponsesModel,
	context: TranscriptContext,
	options: OpenAIResponsesOptions,
	plan: ResponsesBodyPlan = planResponsesRequest(model, options, context).body,
) {
	return (body: Record<string, any>): void => {
		// The SDK requires a registered search tool for replay, but loading past tools does not expose a new callable tool.
		if (getResponsesToolSupport(getCompat(model)) === "additions" && Array.isArray(body.tools))
			body.tools = body.tools.filter((tool: { type?: string }) => tool.type !== "tool_search");
		if (plan.temperature !== undefined) body.temperature = plan.temperature;
		if (options.toolChoice !== undefined) body.tool_choice = options.toolChoice;
		applyResponsesLimits({ dropSamplingAndLimit: plan.dropSamplingAndLimit }, body);
		if (model.api === "azure-openai-responses") {
			if (context.messages.length === 0) body.input = [];
			if (Array.isArray(body.tools)) for (const tool of body.tools) if (tool.strict === false) delete tool.strict;
		}
		applyResponsesInstructions(plan, body);
		restoreResponsesReplayEnvelope(body, model, context);
		applyResponsesSampling(plan, body);
	};
}
