/**
 * The plain data of the Anthropic model policy: the facts each decision reads and the plan it returns. Both are
 * JSON-serializable and mirrored by `crates/octocode-core-ai/src/policy/`. A leaf module: the planner seam and the
 * adapters import it, it imports neither.
 */
import type { CacheRetention, ThinkingBudgetReduction, ThinkingBudgets } from "../../types.ts";
import type { AnthropicEffort } from "./types.ts";

export type Control = { type: "ephemeral"; ttl?: "1h" | "5m" };

/** Where a cache marker goes, in the request as the SDK receives it: system blocks and messages by index, a tool by name. */
export type AnthropicCacheTarget =
	| { kind: "system"; index: number }
	| { kind: "tool"; name: string }
	| { kind: "message"; index: number };

/**
 * What the planner decides about the cache of one request: the marks, and `system` as block counts. The block texts stay
 * here (`planAnthropicCache` joins them), so a plan crosses to the planner and back without the prompt.
 */
export interface AnthropicCacheDecision {
	system?: { cached: number; volatile: boolean };
	marks: { at: AnthropicCacheTarget; control: Control }[];
	downgraded: boolean;
	longOnly: boolean;
}

/**
 * The thinking decision of one `streamSimple` call as plain data: what the simple reasoning level becomes in the
 * adapter's own options (`thinkingEnabled`, `effort`, budget) and the output limit that goes with it. Only fields the
 * decision sets are present, so the plan survives a JSON round trip unchanged.
 */
export interface AnthropicThinkingPlan {
	/** Set when the plan changes the caller's output limit (budget models); absent keeps the base limit. */
	maxTokens?: number;
	thinkingEnabled: boolean;
	effort?: AnthropicEffort;
	thinkingBudgetTokens?: number;
	thinkingBudgetReduction?: ThinkingBudgetReduction;
}

/** What the SDK's `providerOptions.anthropic.thinking` carries. */
type AnthropicProviderThinking =
	| { type: "disabled" }
	| { type: "adaptive"; display?: string; blockBinding?: { prefixMismatchBehavior: "drop_block" } }
	| { type: "enabled"; budgetTokens: number };

/** What the request body's `thinking` becomes after the SDK built it: a value, "keep" the SDK's, or "delete". */
type AnthropicBodyThinking =
	| { type: "enabled"; budget_tokens: number; display: string }
	| { type: "disabled" }
	| { type: "between_tools" }
	| "keep"
	| "delete";

/** Every thinking and sampling decision of one Anthropic request as plain data. */
export interface AnthropicRequestPlan {
	providerThinking?: AnthropicProviderThinking;
	effort?: AnthropicEffort;
	bodyThinking: AnthropicBodyThinking;
	/** Mid-conversation effort: the model manages thinking and each reply is followed by an effort update. */
	managed: boolean;
	/** The `temperature` to send; absent means the field is removed. */
	temperature?: number;
}

/** The output limit of one request as plain data: `maxOutputTokens` is what the SDK is asked for, absent for none. */
export interface OutputLimitPlan {
	maxOutputTokens?: number;
}

/** One message of the request as the SDK receives it: what a cache marker decision can read of it. */
interface CacheMessageFact {
	role: "system" | "user" | "assistant" | "tool";
	/** A system message with no content: an effort update, never a turn a marker can sit on. */
	empty: boolean;
	/** Whether its last part can carry a marker. */
	markable: boolean;
}

/** The leading system prompt cut into cache blocks: how many cached blocks, whether a volatile block follows. */
interface CacheSplitFact {
	cached: number;
	volatile: boolean;
	workspace: boolean;
}

export interface AnthropicCacheFacts {
	/** The retention each layer asked for, after the options and the environment were resolved. */
	requested: { history: CacheRetention; instructions: CacheRetention };
	/** The model is served by a host that is not Anthropic's: nothing is cached. */
	nonAnthropicUpstream: boolean;
	supportsLongRetention: boolean;
	supportsToolCacheControl: boolean;
	/** The transcript starts with a system message. */
	hasInitialSystem: boolean;
	/** The initial system message cut into blocks; absent when it stays one block. */
	split?: CacheSplitFact;
	/** Name of the last tool the shared (role-independent) tool prefix ends with. */
	toolBoundary?: string;
	toolNames: string[];
	messages: CacheMessageFact[];
}

export interface AnthropicThinkingFacts {
	model: {
		reasoning: boolean;
		maxTokens: number;
		contextWindow: number;
		thinkingLevelMap?: Record<string, string | null>;
		offThinkingType?: string;
		forceAdaptiveThinking?: boolean;
	};
	reasoning?: string;
	thinkingBudgets?: ThinkingBudgets;
	baseMaxTokens?: number;
	/** The estimated context size; present only when the budget path needs it. */
	contextTokens?: number;
}

export interface AnthropicRequestFacts {
	model: {
		reasoning: boolean;
		thinkingLevelMap?: Record<string, string | null>;
		offThinkingType?: string;
		forceAdaptiveThinking?: boolean;
		supportsMidConvoEffort?: boolean;
		defaultEffort?: string;
		supportsTemperature: boolean;
	};
	options: {
		thinkingEnabled?: boolean;
		thinkingDisplay?: string;
		thinkingBudgetTokens?: number;
		effort?: string;
		temperature?: number;
	};
	/** Every `anthropic-version` header value the model and the options set, in the order they apply; null removes it. */
	versionHeaders: (string | null)[];
}

export interface OutputLimitFacts {
	api: string;
	maxTokens: number;
	requested?: number;
	/** Bedrock's Kimi K3.1, whose reply budget is capped. */
	bedrockKimi31: boolean;
}
