import type { Model, TranscriptContext } from "../../types.ts";
import { applyCompletionsMarks } from "../openai-completions/cache-control.ts";
import { completionsWireFacts } from "../openai-completions/cache-plan.ts";
import { fileParserPlugin } from "../openai-completions/openrouter-files.ts";
import { autoRouterPlugin } from "../openai-completions/openrouter-router.ts";
import type { OpenAICompletionsOptions } from "../openai-completions/types.ts";
import { vercelGatewayOptions } from "../anthropic-messages/gateway-routing.ts";
import { augmentGrammarTools } from "./completions-grammar.ts";
import { planCompletionsRequest, type CompletionsRequestPlan } from "./completions-plan.ts";

/** Writes the plan's cache key, retention, store, limit field, priority, tool stream and thinking fields, in place. */
export function applyCompletionsFields(plan: CompletionsRequestPlan, body: Record<string, any>): void {
	if (plan.promptCacheKey !== undefined) body.prompt_cache_key = plan.promptCacheKey;
	if (plan.promptCacheRetention) body.prompt_cache_retention = plan.promptCacheRetention;
	if (plan.store) body.store = false;
	if (plan.dropStreamOptions) delete body.stream_options;
	if (plan.maxTokensField === "max_tokens" && body.max_completion_tokens !== undefined) {
		body.max_tokens = body.max_completion_tokens;
		delete body.max_completion_tokens;
	}
	if (plan.priority !== undefined) body.priority = plan.priority;
	if (plan.toolStream) body.tool_stream = true;
	if (plan.reasoning) {
		delete body.reasoning_effort;
		if (plan.reasoning.effort !== undefined) body.reasoning_effort = plan.reasoning.effort;
		Object.assign(body, plan.reasoning.set);
	}
}

/** The model and request sampling fields, written over the body. */
export function applyCompletionsSampling(plan: CompletionsRequestPlan, body: Record<string, unknown>): void {
	if (plan.sampling) Object.assign(body, plan.sampling);
}

/**
 * Fields not represented by openai-compatible's provider options are added to its serialized request. The plan decides
 * them (`planCompletionsRequest`); this function measures the wire, applies the plan and runs the mechanics between its
 * parts (grammar tools, routing, plugins, gateway). Returns whether every cache marker placed was a 1h marker.
 */
export function augmentCompletionsRequest(
	model: Model<"openai-completions">,
	options: OpenAICompletionsOptions,
	body: Record<string, unknown>,
	context?: TranscriptContext,
): boolean {
	if (context) augmentGrammarTools(model, context, body);
	if (options.toolChoice) body.tool_choice = options.toolChoice;
	if (Array.isArray(body.messages))
		for (const message of body.messages)
			if (message.role === "system" && message.tools && message.content === "") delete message.content;
	const messages = (Array.isArray(body.messages) ? body.messages : undefined) as
		| Parameters<typeof completionsWireFacts>[0]
		| undefined;
	const tools = body.tools as Parameters<typeof completionsWireFacts>[1];
	const plan = planCompletionsRequest(model, options, context, completionsWireFacts(messages ?? [], tools));
	const longCacheWrites =
		messages !== undefined && applyCompletionsMarks(plan.marks, messages as never, tools as never);
	applyCompletionsFields(plan, body);
	if (model.compat?.openRouterRouting) body.provider = model.compat.openRouterRouting;
	const autoRouter = autoRouterPlugin(model);
	if (autoRouter) body.plugins = [...(Array.isArray(body.plugins) ? body.plugins : []), autoRouter];
	const files = fileParserPlugin(model, body);
	if (files && !(Array.isArray(body.plugins) && body.plugins.some((plugin) => plugin?.id === "file-parser")))
		body.plugins = [...(Array.isArray(body.plugins) ? body.plugins : []), files];
	const gateway = vercelGatewayOptions(model, options);
	if (gateway) body.providerOptions = { ...(body.providerOptions as object | undefined), gateway };
	applyCompletionsSampling(plan, body);
	return longCacheWrites;
}
