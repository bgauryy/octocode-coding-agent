/**
 * The facts the OpenAI Responses policy decides from, as plain JSON (`ResponsesRequestFacts`, `ResponsesLimitsFacts`).
 * The functions here only extract what the model entry, the options and the context say; the decision is made by the
 * planner registered with `setModelPlanner` and is pinned by the fixtures under
 * `crates/octocode-core-ai/fixtures/plans/openai/`.
 */
import type { TranscriptContext } from "../../types.ts";
import { bedrockRequestEffortLevels } from "../../utils/bedrock-models.ts";
import {
	resolveCacheRetention,
	resolveInstructionCacheRetention,
	resolvePromptCacheKey,
} from "../../utils/cache-policy.ts";
import { splitSystemMessageIntoBlocks, type InstructionBlocks } from "../../utils/instruction-split.ts";
import { getProviderCapabilities } from "../../utils/provider-capabilities.ts";
import { getCompat, isChatGPTSignIn } from "../openai-responses/compat.ts";
import type { OpenAIResponsesOptions } from "../openai-responses/types.ts";
import type { ResponsesLimitsFacts, ResponsesRequestFacts, SamplingFacts } from "../openai-plan-types.ts";
import type { ResponsesModel } from "./responses-model.ts";

/** The sampling inputs of a request at `level`, with the keys the model and the request do not set left out. */
export function samplingFacts(
	model: Pick<ResponsesModel, "samplingParams" | "samplingParamsByThinkingLevel">,
	level: SamplingFacts["level"],
	request: OpenAIResponsesOptions["samplingParams"],
): SamplingFacts {
	return {
		level,
		...(model.samplingParams ? { model: model.samplingParams } : {}),
		...(model.samplingParamsByThinkingLevel ? { byLevel: model.samplingParamsByThinkingLevel } : {}),
		...(request ? { request } : {}),
	};
}

export function responsesLimitsFacts(
	model: ResponsesModel,
	options: Pick<OpenAIResponsesOptions, "maxTokens" | "temperature"> | undefined,
): ResponsesLimitsFacts {
	const compat = getCompat(model);
	return {
		supportsMaxOutputTokens: compat.supportsMaxOutputTokens,
		supportsTemperature: compat.supportsTemperature,
		...(options?.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
		...(options?.temperature === undefined ? {} : { temperature: options.temperature }),
	};
}

export function responsesRequestFacts(
	model: ResponsesModel,
	options: OpenAIResponsesOptions,
	context?: TranscriptContext,
): { facts: ResponsesRequestFacts; split: InstructionBlocks | undefined } {
	const compat = getCompat(model);
	const capabilities = getProviderCapabilities(model.provider);
	const initial = context?.messages[0];
	const split =
		context && initial?.role === "system"
			? splitSystemMessageIntoBlocks(
					initial,
					options.instructionCacheBoundary,
					options.instructionVolatileBoundary,
					options.instructionWorkspaceBoundary,
				)
			: undefined;
	const instructionRetention = resolveInstructionCacheRetention(options);
	const promptCacheKey = resolvePromptCacheKey(options);
	const bedrockEffortLevels = bedrockRequestEffortLevels(model);
	const level = options.reasoningEffort ?? (options.reasoningSummary ? "medium" : "off");
	const facts: ResponsesRequestFacts = {
		levels: {
			reasoning: model.reasoning,
			...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
		},
		model: {
			azure: model.api === "azure-openai-responses",
			...(model.reasoning === undefined ? {} : { reasoning: model.reasoning }),
			acceptsReasoningOff: capabilities.acceptsReasoningOff,
			alwaysIncludeEncryptedReasoning: capabilities.alwaysIncludeEncryptedReasoning,
			...(bedrockEffortLevels ? { bedrockEffortLevels } : {}),
			supportsDeveloperRole: compat.supportsDeveloperRole,
			supportsStrictMode: compat.supportsStrictMode,
			supportsTemperature: compat.supportsTemperature,
			supportsMidConvoEffort: compat.supportsMidConvoEffort,
			supportsExplicitPromptCacheMode: compat.supportsExplicitPromptCacheMode,
			supportsInstructionBreakpoints: compat.supportsInstructionBreakpoints,
			supportsLongCacheRetention: compat.supportsLongCacheRetention,
		},
		options: {
			signIn: isChatGPTSignIn(model, options.apiKey),
			...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
			...(options.reasoningSummary ? { reasoningSummary: options.reasoningSummary } : {}),
			...(options.serviceTier === undefined ? {} : { serviceTier: options.serviceTier }),
			...(options.temperature === undefined ? {} : { temperature: options.temperature }),
			historyRetention: resolveCacheRetention(options.cacheRetention, options.env),
			...(instructionRetention === undefined ? {} : { instructionRetention }),
			...(promptCacheKey === undefined ? {} : { promptCacheKey }),
		},
		sampling: samplingFacts(model, level, options.samplingParams),
		...(context
			? {
					body: {
						initialSystem: initial?.role === "system",
						...(split
							? {
									split: {
										cached: split.cached.length,
										volatile: split.volatile !== undefined,
										...(split.workspace && split.cached.length > 1 ? { workspace: true as const } : {}),
									},
								}
							: {}),
					},
				}
			: {}),
	};
	return { facts, split };
}
