/**
 * The plain data of the Bedrock Converse model policy: the facts each decision reads and the plan it returns. Both are
 * JSON-serializable and mirrored by `crates/octocode-core-ai/src/policy/bedrock*.rs`. A leaf module: the planner seam and
 * the adapter import it, it imports neither.
 */
import type { CacheRetention, ThinkingBudgetReduction, ThinkingBudgets, ThinkingLevel } from "../../types.ts";

/** A Bedrock cache point: the default type, with a `ttl` only for one-hour points. */
export type BedrockCachePoint = {
	type: "default";
	ttl?: string;
};

/** Where a cache point goes in the message list the SDK receives after the leading prompt is cut into blocks. */
export type BedrockCacheTarget = { kind: "system"; index: number } | { kind: "message"; index: number };

/**
 * What the planner decides about the cache of one request: the marks, and `system` as block counts. The block texts stay
 * with the adapter (`planBedrockCache` joins them), so a plan crosses to the planner and back without the prompt.
 */
export interface BedrockCacheDecision {
	system?: { index: number; split: { cached: number; volatile: boolean } };
	marks: { at: BedrockCacheTarget; point?: BedrockCachePoint }[];
	tool?: { point: BedrockCachePoint; after?: string };
	maxMarkers: number;
	/** The estimated prefix size past which markers are removed; absent where the provider has no limit. */
	maxCachedTokens?: number;
	downgraded: boolean;
	/** An application inference profile that names no cacheable model, with caching requested: it runs uncached. */
	unrecognizedProfile: boolean;
}

export interface BedrockCacheFacts {
	/** The retention each layer asked for, after the options and the environment were resolved. */
	requested: { history: CacheRetention; instructions: CacheRetention };
	/** Claude takes points on tools, instructions and history; Nova on the last two; every other model none. */
	profile: "claude" | "nova" | "other";
	/** The model takes cache points at all. */
	supportsCaching: boolean;
	/** The model takes 1-hour cache points. */
	supportsLongTtl: boolean;
	/** The model id is an application inference profile, which names no model. */
	applicationProfile: boolean;
	/** The initial system message cut into blocks; absent when it stays one block or there is none. */
	split?: { cached: number; volatile: boolean; workspace: boolean };
	/** The last tool the shared (role-independent) tool prefix ends at. */
	toolBoundary?: string;
	/** Tool names in request order; empty when the tools are synthetic placeholders. */
	toolNames: string[];
	/** Roles of the SDK messages before the prompt is cut, empty system messages already removed. */
	roles: ("system" | "user" | "assistant" | "tool")[];
}

export interface BedrockRequestFacts {
	model: {
		id: string;
		reasoning: boolean;
		thinkingLevelMap?: Record<string, string | null>;
		/** Nova 2: reasoning is a `reasoningConfig`, and high reasoning takes no sampling fields. */
		nova2: boolean;
		claude: boolean;
		/** A Claude model that thinks adaptively, with an effort instead of a budget. */
		adaptive: boolean;
		/** The model accepts `thinking.block_binding`. */
		blockBinding: boolean;
		/** The model takes `xhigh` effort natively. */
		nativeXhigh: boolean;
		gptOss: boolean;
		gpt: boolean;
		/** The flat effort of a model that always sends `reasoning_effort` (Kimi, GLM), one value per level. */
		effortTable?: Record<string, string | null>;
	};
	options: {
		reasoning?: ThinkingLevel;
		thinkingDisplay?: string;
		thinkingBudgets?: ThinkingBudgets;
		interleavedThinking?: boolean;
	};
	/** The region the request is configured for, when one is. */
	region?: string;
}

/** The request-level decisions of one Bedrock call as plain data: the reasoning fields and the sampling rule. */
export interface BedrockRequestDecision {
	additionalModelRequestFields?: Record<string, unknown>;
	/** Nova 2 at high reasoning takes no temperature or top_p: they are removed. */
	dropSampling: boolean;
}

export interface BedrockThinkingFacts {
	model: {
		reasoning: boolean;
		claude: boolean;
		adaptive: boolean;
		maxTokens: number;
		contextWindow: number;
		thinkingLevelMap?: Record<string, string | null>;
	};
	reasoning?: ThinkingLevel;
	thinkingBudgets?: ThinkingBudgets;
	baseMaxTokens?: number;
	/** The estimated context size; present only when the budget path needs it. */
	contextTokens?: number;
}

/**
 * The thinking decision of one `streamSimple` call as plain data: the level the request carries (absent for none), the
 * output limit and budgets that go with it. `maxTokens`, `thinkingBudgets` and `thinkingBudgetReduction` are present
 * only when the decision sets them.
 */
export interface BedrockThinkingPlan {
	reasoning?: ThinkingLevel;
	maxTokens?: number;
	thinkingBudgets?: ThinkingBudgets;
	thinkingBudgetReduction?: ThinkingBudgetReduction;
}
