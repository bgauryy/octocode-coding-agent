/**
 * The facts the Anthropic model policy decides from, as plain JSON. Each `*Facts` type is the whole input of one policy
 * decision (cache marker plan, thinking plan, request plan, output limit): what the model entry, the options and the
 * messages say, with nothing the decision does not read. The functions here only extract; the decision itself is made by
 * the planner registered with `setModelPlanner` (Rust, in the app) and is pinned by the fixtures under
 * `crates/octocode-core-ai/fixtures/plans/anthropic/`.
 */
import type { ModelMessage, ToolSet } from "ai";
import type { Api, Model, SimpleStreamOptions, TranscriptContext } from "../../types.ts";
import { resolveLayeredCacheRetention } from "../../utils/cache-policy.ts";
import { splitSystemMessageIntoBlocks, type InstructionBlocks } from "../../utils/instruction-split.ts";
import { estimateContextTokens } from "../../utils/estimate.ts";
import { isBedrockKimi31 } from "../../utils/bedrock-models.ts";
import { servesNonAnthropicUpstream } from "../../utils/provider-profile.ts";
import { getInitialSystemMessage } from "../../utils/transcript.ts";
import { getAnthropicCompat } from "./compat.ts";
import type {
	AnthropicCacheFacts,
	AnthropicRequestFacts,
	AnthropicThinkingFacts,
	OutputLimitFacts,
} from "./plan-types.ts";
import type { AnthropicOptions } from "./types.ts";

function canMarkTail(message: ModelMessage | undefined): boolean {
	if (!message || message.role === "assistant") return false;
	if (typeof message.content === "string") return message.content.trim() !== "";
	const part = message.content.at(-1);
	return !!part && part.type !== "tool-approval-response" && !(part.type === "text" && !part.text.trim());
}

export function anthropicCacheFacts(
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	options: AnthropicOptions,
	messages: readonly ModelMessage[],
	tools: ToolSet,
): { facts: AnthropicCacheFacts; split: InstructionBlocks | undefined } {
	const compat = getAnthropicCompat(model);
	const initial = getInitialSystemMessage(context.messages);
	const split = initial
		? splitSystemMessageIntoBlocks(
				initial,
				options.instructionCacheBoundary,
				options.instructionVolatileBoundary,
				options.instructionWorkspaceBoundary,
			)
		: undefined;
	const facts: AnthropicCacheFacts = {
		requested: resolveLayeredCacheRetention(options),
		nonAnthropicUpstream: servesNonAnthropicUpstream(model),
		supportsLongRetention: compat.supportsLongCacheRetention,
		supportsToolCacheControl: compat.supportsCacheControlOnTools,
		hasInitialSystem: initial !== undefined,
		...(split
			? {
					split: {
						cached: split.cached.length,
						volatile: split.volatile !== undefined,
						workspace: split.workspace === true,
					},
				}
			: {}),
		...(options.toolCacheBoundary ? { toolBoundary: options.toolCacheBoundary } : {}),
		toolNames: Object.keys(tools),
		messages: messages.map((message) => ({
			role: message.role,
			empty: message.role === "system" && message.content === "",
			markable: canMarkTail(message),
		})),
	};
	return { facts, split };
}

export function anthropicThinkingFacts(
	model: Model<"anthropic-messages">,
	context: TranscriptContext,
	options: Pick<SimpleStreamOptions, "reasoning" | "thinkingBudgets"> | undefined,
	baseMaxTokens: number | undefined,
): AnthropicThinkingFacts {
	const budgets = Object.fromEntries(Object.entries(options?.thinkingBudgets ?? {}).filter(([, v]) => v !== undefined));
	return {
		model: {
			reasoning: model.reasoning,
			maxTokens: model.maxTokens,
			contextWindow: model.contextWindow,
			...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
			...(model.compat?.offThinkingType ? { offThinkingType: model.compat.offThinkingType } : {}),
			...(model.compat?.forceAdaptiveThinking === undefined
				? {}
				: { forceAdaptiveThinking: model.compat.forceAdaptiveThinking }),
		},
		...(options?.reasoning ? { reasoning: options.reasoning } : {}),
		...(Object.keys(budgets).length ? { thinkingBudgets: budgets } : {}),
		...(baseMaxTokens === undefined ? {} : { baseMaxTokens }),
		// Only the budget path clamps the output limit to the context; adaptive models and no-reasoning requests do not.
		...(options?.reasoning && model.compat?.forceAdaptiveThinking !== true
			? { contextTokens: estimateContextTokens(context, model).tokens }
			: {}),
	};
}

export function anthropicRequestFacts(
	model: Model<"anthropic-messages">,
	options: AnthropicOptions,
): AnthropicRequestFacts {
	const versionHeaders: (string | null)[] = [];
	for (const headers of [model.headers, options.headers])
		for (const [name, value] of Object.entries(headers ?? {}))
			if (name.toLowerCase() === "anthropic-version" && value !== undefined) versionHeaders.push(value);
	return {
		model: {
			reasoning: model.reasoning,
			...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
			...(model.compat?.offThinkingType ? { offThinkingType: model.compat.offThinkingType } : {}),
			...(model.compat?.forceAdaptiveThinking === undefined
				? {}
				: { forceAdaptiveThinking: model.compat.forceAdaptiveThinking }),
			...(model.compat?.supportsMidConvoEffort === undefined
				? {}
				: { supportsMidConvoEffort: model.compat.supportsMidConvoEffort }),
			...(model.defaultEffort ? { defaultEffort: model.defaultEffort } : {}),
			supportsTemperature: getAnthropicCompat(model).supportsTemperature,
		},
		options: {
			...(options.thinkingEnabled === undefined ? {} : { thinkingEnabled: options.thinkingEnabled }),
			...(options.thinkingDisplay ? { thinkingDisplay: options.thinkingDisplay } : {}),
			...(options.thinkingBudgetTokens === undefined ? {} : { thinkingBudgetTokens: options.thinkingBudgetTokens }),
			...(options.effort ? { effort: options.effort } : {}),
			...(options.temperature === undefined ? {} : { temperature: options.temperature }),
		},
		versionHeaders,
	};
}

export function outputLimitFacts(
	model: Pick<Model<Api>, "api" | "id" | "baseUrl" | "maxTokens">,
	requested?: number,
): OutputLimitFacts {
	return {
		api: model.api,
		maxTokens: model.maxTokens,
		...(requested === undefined ? {} : { requested }),
		bedrockKimi31: isBedrockKimi31(model as Model<Api>),
	};
}
