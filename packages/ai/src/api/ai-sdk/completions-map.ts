import { jsonSchema, tool, type ToolChoice, type ToolSet, type TextStreamPart } from "ai";
import { resolveToolLoadingMode } from "../../utils/tool-loading.ts";
import { resolveTranscriptTools, getDeclaredTools } from "../../utils/transcript.ts";
import {
	getJsonSchemaToolParameters,
	resolveJsonSchemaStrictSampling,
	createGrammarToolInputProperties,
} from "../constrained-sampling.ts";
import { sanitizeMoonshotToolParameters } from "../openai-completions/tool-schema-flavor.ts";
import type { AssistantMessageEventStream } from "../../utils/event-stream.ts";
import type { AssistantMessage, Model } from "../../types.ts";
import type { TranscriptContext } from "../../utils/transcript.ts";
import { takeUnmarkedClaudeNotice } from "../openai-completions/cache-control.ts";
import { appendAssistantMessageDiagnostic } from "../../utils/diagnostics.ts";
import { resolveCacheRetention } from "../../utils/cache-policy.ts";
import { getCompat } from "../openai-completions/compat.ts";
import type { OpenAICompletionsOptions } from "../openai-completions/types.ts";
import { NextStepsStream } from "./next-steps.ts";
import type { CompletionsState } from "./completions.ts";
import { completionsMessages } from "./completions-messages.ts";
import { augmentCompletionsRequest } from "./completions-request.ts";
import { planCompletionsReasoning } from "./completions-plan.ts";

export function completionsMapping(
	model: Model<"openai-completions">,
	context: TranscriptContext,
	options: OpenAICompletionsOptions = {},
) {
	const compat = getCompat(model);
	const messages = completionsMessages(model, context);
	const choice = options.toolChoice;
	const toolChoice: ToolChoice<ToolSet> | undefined =
		typeof choice === "string"
			? choice
			: choice?.type === "function"
				? { type: "tool", toolName: choice.function.name }
				: undefined;
	const tools: ToolSet = Object.fromEntries(
		resolveTranscriptTools(context.messages, resolveToolLoadingMode("openai-completions", compat)).requestTools.map(
			(definition) => {
				const strict = resolveJsonSchemaStrictSampling(definition, compat.supportsStrictMode);
				const schema = getJsonSchemaToolParameters(definition, strict);
				return [
					definition.name,
					tool({
						description: definition.description,
						inputSchema: jsonSchema(
							compat.toolSchemaFlavor === "moonshot" ? sanitizeMoonshotToolParameters(schema) : schema,
						),
						...(compat.supportsStrictMode ? { strict: strict ?? false } : {}),
					}),
				];
			},
		),
	);
	const declared = getDeclaredTools(context.messages);
	const completionsState: CompletionsState = {
		emptyToolInputs: new Set(),
		grammarToolInputProperties: createGrammarToolInputProperties(declared, compat.supportsOpenAIGrammarTools),
	};
	const onPart = (
		part: TextStreamPart<ToolSet>,
		output: AssistantMessage,
		stream: AssistantMessageEventStream,
	): boolean => {
		if (part.type === "start" && options.reasoningEffort && model.reasoning && compat.thinkingTokenBudgetField)
			output.thinkingBudget = planCompletionsReasoning(model, options).budgetReduction;
		if (part.type === "finish") {
			const notice = takeUnmarkedClaudeNotice(
				model,
				compat,
				resolveCacheRetention(options.cacheRetention, options.env),
			);
			if (notice) appendAssistantMessageDiagnostic(output, notice);
		}
		if (
			(part.type === "finish" || part.type === "text-start") &&
			completionsState.details?.length &&
			!output.content.some((block) => block.type === "thinking")
		) {
			const contentIndex = output.content.length;
			output.content.push({
				type: "thinking",
				thinking: "",
				thinkingSignature: JSON.stringify(completionsState.details),
			});
			stream.push({ type: "thinking_start", contentIndex, partial: output });
			stream.push({ type: "thinking_end", contentIndex, content: "", partial: output });
		}
		return false;
	};
	return {
		messages,
		completionsState,
		tools,
		toolChoice,
		onPart,
		// No raw chunks: `normalizeCompletionsResponse` already reads every SSE event (reasoning_details included), and a
		// raw part per chunk doubles the parts the SDK's stream pipeline carries.
		augmentRequest: (body: Record<string, unknown>) => {
			if (options.nextSteps) completionsState.nextSteps = NextStepsStream.attach(body, options, declared);
			completionsState.longCacheWrites = augmentCompletionsRequest(model, options, body, context);
		},
		providerOptions: { octocode: { reasoningEffort: options.reasoningEffort } },
	};
}
