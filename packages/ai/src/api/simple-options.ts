import { isBedrockKimi31 } from "../utils/bedrock-models.ts";
import { planOutputLimit } from "./ai-sdk/output-limit-plan.ts";
import { cachesNothing } from "../utils/cache-profile-resolve.ts";
import { clampThinkingLevel } from "../models/model-helpers.ts";
import type {
	Api,
	Model,
	ModelThinkingLevel,
	SamplingParams,
	SimpleStreamOptions,
	StreamOptions,
	ThinkingBudgets,
	ThinkingLevel,
	TranscriptContext,
} from "../types.ts";
import { estimateContextTokens } from "../utils/estimate.ts";

export const CONTEXT_SAFETY_TOKENS = 4096;
const MIN_MAX_TOKENS = 1;

/**
 * `maxTokens`, lowered so the context, estimated at `model`'s family ratio (as the compaction trigger estimates it), and
 * a safety margin still fit the window.
 */
export function clampMaxTokensToContext(model: Model<Api>, context: TranscriptContext, maxTokens: number): number {
	const outputLimit = Math.max(MIN_MAX_TOKENS, Math.min(maxTokens, model.maxTokens));
	if (model.contextWindow <= 0) return outputLimit;
	const available = model.contextWindow - estimateContextTokens(context, model).tokens - CONTEXT_SAFETY_TOKENS;
	return Math.min(outputLimit, Math.max(MIN_MAX_TOKENS, available));
}

function resolveSamplingParams(
	model: Model<Api>,
	thinkingLevel: ModelThinkingLevel,
	requestParams?: SamplingParams,
): SamplingParams | undefined {
	const effectiveThinkingLevel = clampThinkingLevel(model, thinkingLevel);
	const thinkingLevelParams = model.samplingParamsByThinkingLevel?.[effectiveThinkingLevel];
	return model.samplingParams || thinkingLevelParams || requestParams
		? { ...model.samplingParams, ...thinkingLevelParams, ...requestParams }
		: undefined;
}

/** The reasoning effort to send: the requested level clamped to what the model supports, or undefined for none or "off". */
export function requestedReasoningEffort(
	model: Model<Api>,
	options: SimpleStreamOptions | undefined,
): Exclude<ModelThinkingLevel, "off"> | undefined {
	const clamped = options?.reasoning ? clampThinkingLevel(model, options.reasoning) : undefined;
	return clamped === "off" ? undefined : clamped;
}

export function buildBaseOptions(
	model: Model<Api>,
	context: TranscriptContext,
	options?: SimpleStreamOptions,
	apiKey?: string,
): StreamOptions {
	const samplingParams = resolveSamplingParams(model, options?.reasoning ?? "off", options?.samplingParams);
	// A model that caches nothing (a local runner, `promptCache: false`) gets no cache field on any API.
	const uncached = cachesNothing(model);
	return {
		temperature: options?.temperature,
		samplingParams,
		maxTokens: clampMaxTokensToContext(
			model,
			context,
			// Kimi on Bedrock burns quota on output: the planner sets its reply budget.
			(isBedrockKimi31(model) ? planOutputLimit(model, options?.maxTokens).maxOutputTokens : undefined) ??
				options?.maxTokens ??
				model.maxTokens,
		),
		signal: options?.signal,
		telemetry: options?.telemetry,
		apiKey: apiKey || options?.apiKey,
		fetch: options?.fetch,
		transport: options?.transport,
		cacheRetention: uncached ? "none" : options?.cacheRetention,
		instructionCacheRetention: uncached ? "none" : options?.instructionCacheRetention,
		keepInstructionCache: uncached ? undefined : options?.keepInstructionCache,
		instructionCacheBoundary: options?.instructionCacheBoundary,
		instructionVolatileBoundary: options?.instructionVolatileBoundary,
		instructionWorkspaceBoundary: options?.instructionWorkspaceBoundary,
		toolCacheBoundary: options?.toolCacheBoundary,
		sessionId: options?.sessionId,
		promptCacheKey: options?.promptCacheKey,
		headers: options?.headers,
		onPayload: options?.onPayload,
		onTransportRetry: options?.onTransportRetry,
		onRetryWait: options?.onRetryWait,
		onRateLimit: options?.onRateLimit,
		onResponse: options?.onResponse,
		onProviderStreamEvent: options?.onProviderStreamEvent,
		streamDelivery: options?.streamDelivery,
		timeoutMs: options?.timeoutMs,
		streamIdleTimeoutMs: options?.streamIdleTimeoutMs,
		maxRetries: options?.maxRetries,
		maxRetryDelayMs: options?.maxRetryDelayMs,
		metadata: options?.metadata,
		env: options?.env,
	};
}

/** Tokens always left for the answer when a thinking budget shares the response ceiling. */
const MIN_ANSWER_TOKENS = 1024;

const DEFAULT_THINKING_BUDGETS: ThinkingBudgets = {
	minimal: 1024,
	low: 2048,
	medium: 8192,
	high: 16384,
};

function clampReasoning(effort: ThinkingLevel | undefined): Exclude<ThinkingLevel, "xhigh" | "max"> | undefined {
	return effort === "xhigh" || effort === "max" ? "high" : effort;
}

export function thinkingBudgetForLevel(reasoningLevel: ThinkingLevel, customBudgets?: ThinkingBudgets): number {
	const budgets = { ...DEFAULT_THINKING_BUDGETS, ...customBudgets };
	const level = clampReasoning(reasoningLevel)!;
	return budgets[level]!;
}

/** Cap a thinking budget so at least MIN_ANSWER_TOKENS remain under a shared response ceiling. */
export function clampThinkingBudgetToAnswerRoom(thinkingBudget: number, ceiling: number): number {
	return Math.min(thinkingBudget, Math.max(0, ceiling - MIN_ANSWER_TOKENS));
}
