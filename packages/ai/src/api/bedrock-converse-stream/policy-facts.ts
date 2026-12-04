/**
 * The facts the Bedrock Converse model policy decides from, as plain JSON. Each `*Facts` type is the whole input of one
 * policy decision (cache points, request fields, thinking plan): what the model entry, the options and the messages say,
 * with nothing the decision does not read. Which family a model belongs to is decided here from its id and name (the
 * catalog's naming rules); everything the family then means is decided by the planner registered with
 * `setModelPlanner` (Rust, in the app) and pinned by the fixtures under `crates/octocode-core-ai/fixtures/plans/bedrock/`.
 */
import type { Model, SimpleStreamOptions, ThinkingBudgets, TranscriptContext } from "../../types.ts";
import { bedrockRequestEffortLevels, isBedrockNova2 } from "../../utils/bedrock-models.ts";
import { resolveLayeredCacheRetention } from "../../utils/cache-policy.ts";
import { estimateContextTokens } from "../../utils/estimate.ts";
import { splitSystemMessageIntoBlocks, type InstructionBlocks } from "../../utils/instruction-split.ts";
import { getInitialSystemMessage } from "../../utils/transcript.ts";
import { getConfiguredBedrockRegion } from "./client-config.ts";
import {
	bedrockCacheProfile,
	bedrockSupportsLongCacheRetention,
	getModelMatchCandidates,
	isAnthropicClaudeModel,
	isApplicationInferenceProfile,
	supportsAdaptiveThinking,
	supportsPromptCaching,
} from "./model-match.ts";
import { supportsNativeXhighEffort, supportsThinkingBlockBinding } from "./model-support.ts";
import type { BedrockCacheFacts, BedrockRequestFacts, BedrockThinkingFacts } from "./plan-types.ts";
import type { BedrockOptions } from "./types.ts";

type BedrockModel = Model<"bedrock-converse-stream">;

/** What the cache decision reads of the SDK message list: its roles and the tool names. */
export interface BedrockMessageShape {
	/** Roles of the SDK messages before the prompt is cut, empty system messages already removed. */
	roles: string[];
	/** Tool names in request order; empty when the tools are synthetic placeholders. */
	toolNames: string[];
}

/** The budgets a caller named: a level set to `undefined` names none. */
const definedBudgets = (budgets: ThinkingBudgets | undefined): ThinkingBudgets | undefined =>
	budgets &&
	(Object.fromEntries(Object.entries(budgets).filter(([, value]) => value !== undefined)) as ThinkingBudgets);

export function bedrockCacheFacts(
	model: BedrockModel,
	context: TranscriptContext,
	options: BedrockOptions,
	shape: BedrockMessageShape,
): { facts: BedrockCacheFacts; split: InstructionBlocks | undefined } {
	const initial = getInitialSystemMessage(context.messages);
	const split = initial
		? splitSystemMessageIntoBlocks(
				initial,
				options.instructionCacheBoundary,
				options.instructionVolatileBoundary,
				options.instructionWorkspaceBoundary,
			)
		: undefined;
	const profile = bedrockCacheProfile(model, options.env).id;
	const facts: BedrockCacheFacts = {
		requested: resolveLayeredCacheRetention(options),
		profile: profile === "bedrock-claude" ? "claude" : profile === "bedrock-nova" ? "nova" : "other",
		supportsCaching: supportsPromptCaching(model, options.env),
		supportsLongTtl: bedrockSupportsLongCacheRetention(model),
		applicationProfile: isApplicationInferenceProfile(model),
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
		toolNames: shape.toolNames,
		roles: shape.roles as BedrockCacheFacts["roles"],
	};
	return { facts, split };
}

export function bedrockRequestFacts(model: BedrockModel, options: BedrockOptions): BedrockRequestFacts {
	const candidates = getModelMatchCandidates(model.id, model.name);
	const effortTable = bedrockRequestEffortLevels(model);
	const region = getConfiguredBedrockRegion(options);
	const budgets = definedBudgets(options.thinkingBudgets);
	return {
		model: {
			id: model.id,
			reasoning: model.reasoning,
			...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
			nova2: isBedrockNova2(model.id),
			claude: isAnthropicClaudeModel(model),
			adaptive: supportsAdaptiveThinking(model.id, model.name),
			blockBinding: supportsThinkingBlockBinding(model),
			nativeXhigh: supportsNativeXhighEffort(model),
			gptOss: candidates.some((s) => s.includes("gpt-oss")),
			gpt: candidates.some((s) => s.includes("gpt-")),
			...(effortTable ? { effortTable } : {}),
		},
		options: {
			...(options.reasoning ? { reasoning: options.reasoning } : {}),
			...(options.thinkingDisplay === undefined ? {} : { thinkingDisplay: options.thinkingDisplay }),
			...(budgets ? { thinkingBudgets: budgets } : {}),
			...(options.interleavedThinking === undefined ? {} : { interleavedThinking: options.interleavedThinking }),
		},
		...(region ? { region } : {}),
	};
}

export function bedrockThinkingFacts(
	model: BedrockModel,
	context: TranscriptContext,
	options: Pick<SimpleStreamOptions, "reasoning" | "thinkingBudgets"> | undefined,
	baseMaxTokens: number | undefined,
): BedrockThinkingFacts {
	const claude = isAnthropicClaudeModel(model);
	const adaptive = supportsAdaptiveThinking(model.id, model.name);
	const budgets = definedBudgets(options?.thinkingBudgets);
	return {
		model: {
			reasoning: model.reasoning,
			claude,
			adaptive,
			maxTokens: model.maxTokens,
			contextWindow: model.contextWindow,
			...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
		},
		...(options?.reasoning ? { reasoning: options.reasoning } : {}),
		...(budgets ? { thinkingBudgets: budgets } : {}),
		...(baseMaxTokens === undefined ? {} : { baseMaxTokens }),
		// Only the budget path clamps the output limit to the context; adaptive and non-Claude models do not.
		...(options?.reasoning && claude && !adaptive
			? { contextTokens: estimateContextTokens(context, model).tokens }
			: {}),
	};
}
