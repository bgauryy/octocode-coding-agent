/**
 * The facts the OpenAI Chat Completions policy decides from, as plain JSON (`CompletionsMarksFacts`,
 * `CompletionsReasoningFacts`, `CompletionsRequestFacts`). The functions here only extract; the decision is made by the
 * planner registered with `setModelPlanner` and is pinned by the fixtures under
 * `crates/octocode-core-ai/fixtures/plans/openai/`.
 */
import type { Model, TranscriptContext } from "../../types.ts";
import { thinkingControl } from "../../models/thinking.ts";
import { bedrockRequestEffortLevels } from "../../utils/bedrock-models.ts";
import { resolveLayeredCacheRetention, resolvePromptCacheKey } from "../../utils/cache-policy.ts";
import { completionsCacheProfile } from "../../utils/cache-profile-resolve.ts";
import {
	instructionBlockTexts,
	splitSystemMessageIntoBlocks,
	type InstructionBlocks,
} from "../../utils/instruction-split.ts";
import { profileCacheFacts, profileQuirks } from "../../utils/provider-profile.ts";
import { getInitialSystemMessage } from "../../utils/transcript.ts";
import { getCompat } from "../openai-completions/compat.ts";
import type { OpenAICompletionsOptions } from "../openai-completions/types.ts";
import type {
	CompletionsControl,
	CompletionsMarksFacts,
	CompletionsReasoningFacts,
	CompletionsRequestFacts,
	CompletionsWireFacts,
	InstructionSplitFacts,
	ThinkingLevelFacts,
} from "../openai-plan-types.ts";
import { samplingFacts } from "./responses-facts.ts";

/** The leading prompt's split blocks as facts, only when the wire prompt is exactly those blocks joined. */
function appliedSplit(
	wire: CompletionsWireFacts,
	split: InstructionBlocks | undefined,
): InstructionSplitFacts | undefined {
	if (!split || !wire.systemPresent || wire.systemText !== instructionBlockTexts(split).join("")) return undefined;
	return { cached: split.cached.length, volatile: split.volatile !== undefined, workspace: split.workspace === true };
}

function wireCounts(wire: CompletionsWireFacts) {
	return { systemPresent: wire.systemPresent, historyTurns: wire.historyTurns, toolNames: wire.toolNames };
}

export function completionsMarksFacts(
	wire: CompletionsWireFacts,
	controls: { history?: CompletionsControl; instructions?: CompletionsControl },
	split: InstructionBlocks | undefined,
	toolBoundary: string | undefined,
): CompletionsMarksFacts {
	const applied = appliedSplit(wire, split);
	return {
		wire: wireCounts(wire),
		controls: {
			...(controls.history ? { history: controls.history } : {}),
			...(controls.instructions ? { instructions: controls.instructions } : {}),
		},
		...(applied ? { split: applied } : {}),
		...(toolBoundary ? { toolBoundary } : {}),
	};
}

function thinkingLevelFacts(model: Model<"openai-completions">): ThinkingLevelFacts {
	const noLevels = thinkingControl(model) === "none" && !Object.keys(model.samplingParamsByThinkingLevel ?? {}).length;
	return {
		reasoning: model.reasoning,
		...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
		...(noLevels && model.reasoning ? { noLevels: true as const } : {}),
	};
}

export function completionsReasoningFacts(
	model: Model<"openai-completions">,
	options: OpenAICompletionsOptions,
): CompletionsReasoningFacts {
	const compat = getCompat(model);
	const hostOff = profileQuirks(model, "host").reasoningOffEffort;
	const bedrockEffortLevels = bedrockRequestEffortLevels(model);
	const budgets = Object.fromEntries(Object.entries(options.thinkingBudgets ?? {}).filter(([, v]) => v !== undefined));
	const template =
		compat.thinkingFormat === "baseten"
			? compat.chatTemplateArgs
			: compat.thinkingFormat === "chat-template"
				? compat.chatTemplateKwargs
				: undefined;
	return {
		levels: thinkingLevelFacts(model),
		model: {
			maxTokens: model.maxTokens,
			...(hostOff === undefined ? {} : { hostReasoningOffEffort: hostOff }),
			...(bedrockEffortLevels ? { bedrockEffortLevels } : {}),
		},
		compat: {
			supportsReasoningEffort: compat.supportsReasoningEffort,
			thinkingFormat: compat.thinkingFormat,
			...(compat.thinkingTokenBudgetField ? { thinkingTokenBudgetField: compat.thinkingTokenBudgetField } : {}),
			...(template ? { chatTemplate: template } : {}),
		},
		options: {
			...(options.reasoningEffort ? { reasoningEffort: options.reasoningEffort } : {}),
			...(options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens }),
			...(Object.keys(budgets).length ? { thinkingBudgets: budgets } : {}),
		},
	};
}

function withoutLevels({
	levels: _levels,
	...rest
}: CompletionsReasoningFacts): Omit<CompletionsReasoningFacts, "levels"> {
	return rest;
}

export function completionsRequestFacts(
	model: Model<"openai-completions">,
	options: OpenAICompletionsOptions,
	context: TranscriptContext | undefined,
	wire: CompletionsWireFacts,
): { facts: CompletionsRequestFacts; split: InstructionBlocks | undefined } {
	const compat = getCompat(model);
	const initial = context && getInitialSystemMessage(context.messages);
	const split = initial
		? splitSystemMessageIntoBlocks(
				initial,
				options.instructionCacheBoundary,
				options.instructionVolatileBoundary,
				options.instructionWorkspaceBoundary,
			)
		: undefined;
	const applied = appliedSplit(wire, split);
	const profile = completionsCacheProfile(model);
	const promptCacheKey = resolvePromptCacheKey(options);
	const facts: CompletionsRequestFacts = {
		levels: thinkingLevelFacts(model),
		cache: {
			requested: resolveLayeredCacheRetention(options),
			anthropicMarkers: compat.cacheControlFormat === "anthropic",
			supportsLongRetention: compat.supportsLongCacheRetention,
			keyRule: profile.key,
			...(profile.extendedRetention ? { extendedRetention: profile.extendedRetention } : {}),
			explicitPromptCacheMode: !!model.compat?.supportsExplicitPromptCacheMode,
			keyWhenCached: !!profileCacheFacts(model).keyWhenCached,
			modelDeclaresLongRetention: !!model.compat?.supportsLongCacheRetention,
			...(promptCacheKey === undefined ? {} : { promptCacheKey }),
		},
		wire: wireCounts(wire),
		...(applied ? { split: applied } : {}),
		...(options.toolCacheBoundary ? { toolBoundary: options.toolCacheBoundary } : {}),
		compat: {
			supportsStore: compat.supportsStore,
			supportsUsageInStreaming: compat.supportsUsageInStreaming,
			maxTokensField: compat.maxTokensField,
			...(compat.vllmPriority === undefined ? {} : { vllmPriority: compat.vllmPriority }),
			zaiToolStream: compat.zaiToolStream,
		},
		sampling: samplingFacts(model, options.reasoningEffort ?? "off", options.samplingParams),
		...(model.reasoning ? { reasoning: withoutLevels(completionsReasoningFacts(model, options)) } : {}),
	};
	return { facts, split };
}
