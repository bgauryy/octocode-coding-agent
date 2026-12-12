/**
 * The plain data of the OpenAI model policy (Responses and Chat Completions): the facts each decision reads and the
 * plan it returns. Both are JSON-serializable and mirrored by `crates/octocode-core-ai/src/policy/`. A leaf module: the
 * planner seam and the adapters import it, it imports neither.
 *
 * Facts state what the model entry, the options and the request say, resolved by the adapter (compat flags, retention
 * levels, the cache key candidate, which profile row applies); the planner makes every choice from them.
 */
import type {
	CacheRetention,
	ModelThinkingLevel,
	SamplingParams,
	SamplingParamsByThinkingLevel,
	ThinkingBudgetReduction,
	ThinkingBudgets,
	ThinkingLevel,
	ThinkingLevelMap,
} from "../types.ts";

/** What the thinking-level rules read of a model: `clampThinkingLevel` and the sampling table select by them. */
export interface ThinkingLevelFacts {
	reasoning: boolean;
	thinkingLevelMap?: ThinkingLevelMap;
	/** The model's thinking control is `none` (a Chat Completions format that takes no level) and it has no per-level sampling: no level is supported. */
	noLevels?: true;
}

/** The sampling fields of one request: the model's defaults, its per-level overrides, the request's own. */
export interface SamplingFacts {
	/** The level the sampling table is read at. */
	level: ModelThinkingLevel;
	model?: SamplingParams;
	byLevel?: SamplingParamsByThinkingLevel;
	request?: SamplingParams;
}

type CacheRequest = { history: CacheRetention; instructions: CacheRetention };

/** The instruction blocks the leading prompt is cut into: counts only, the texts stay with the adapter. */
export interface InstructionSplitFacts {
	cached: number;
	volatile: boolean;
	workspace: boolean;
}

// ---- Responses ----

export interface ResponsesRequestFacts {
	levels: ThinkingLevelFacts;
	model: {
		azure: boolean;
		reasoning?: boolean;
		/** The provider accepts an explicit "reasoning off" effort. */
		acceptsReasoningOff: boolean;
		/** The provider always asks for `reasoning.encrypted_content`. */
		alwaysIncludeEncryptedReasoning: boolean;
		/** The effort table of a Bedrock-hosted model that takes flat effort values (absent for every other model). */
		bedrockEffortLevels?: ThinkingLevelMap;
		supportsDeveloperRole: boolean;
		supportsStrictMode: boolean;
		supportsTemperature: boolean;
		supportsMidConvoEffort: boolean;
		supportsExplicitPromptCacheMode: boolean;
		supportsInstructionBreakpoints: boolean;
		supportsLongCacheRetention: boolean;
	};
	options: {
		/** Sign in with ChatGPT: the credential is not an API key sent to api.openai.com. */
		signIn: boolean;
		reasoningEffort?: ThinkingLevel;
		reasoningSummary?: string;
		serviceTier?: string | null;
		temperature?: number;
		/** History retention, and the instruction retention when one is stated (else it follows the history's). */
		historyRetention: CacheRetention;
		instructionRetention?: CacheRetention;
		/** The key the request names (explicit key, environment, session id), before the length limit. */
		promptCacheKey?: string;
	};
	sampling: SamplingFacts;
	/** Present when the caller rewrites the request body (a context is at hand). */
	body?: { initialSystem: boolean; split?: { cached: number; volatile: boolean; workspace?: true } };
}

type PromptCacheOptions = { mode?: "implicit" | "explicit"; ttl?: "30m" | "12h" };

export interface ResponsesInstructionDecision {
	ttl: "30m" | "12h";
	ttlOnBreakpoint: boolean;
	blocks?: { cached: number; volatile: boolean; workspace?: true };
}

export interface ResponsesRequestDecision {
	provider: {
		store: false;
		forceReasoning?: boolean;
		systemMessageMode: "developer" | "system";
		strictJsonSchema: boolean;
		reasoningEffort?: string;
		reasoningSummary?: string;
		promptCacheKey?: string;
		promptCacheRetention?: "24h";
		promptCacheOptions?: PromptCacheOptions;
		serviceTier?: string | null;
		include?: string[];
	};
	effortUpdate?: string;
	body: {
		temperature?: number;
		dropSamplingAndLimit: boolean;
		promptCacheOptions?: PromptCacheOptions;
		instructions?: ResponsesInstructionDecision;
		sampling?: SamplingParams;
	};
}

export interface ResponsesLimitsFacts {
	supportsMaxOutputTokens: boolean;
	supportsTemperature: boolean;
	maxTokens?: number;
	temperature?: number;
}

export interface ResponsesLimitsDecision {
	maxTokens?: number;
	temperature?: number;
}

// ---- Chat Completions ----

export type CompletionsControl = { type: "ephemeral"; ttl?: string };

/**
 * What the marker decision reads of the request as the SDK serialized it, measured on the wire list. `systemText` is
 * the leading prompt when it is a plain string; the planner never sees it.
 */
export interface CompletionsWireFacts {
	systemText?: string;
	systemPresent: boolean;
	/** Messages after the leading system ones that are not the assistant's. */
	historyTurns: number;
	toolNames: string[];
}

/** What the marker decision reads of the request as the SDK serialized it (counts measured on the wire list). */
interface CompletionsWireCounts {
	systemPresent: boolean;
	historyTurns: number;
	toolNames: string[];
}

export interface CompletionsMarksFacts {
	wire: CompletionsWireCounts;
	controls: { history?: CompletionsControl; instructions?: CompletionsControl };
	/** Present only when the wire prompt is exactly the split blocks joined. */
	split?: InstructionSplitFacts;
	toolBoundary?: string;
}

export interface CompletionsMarksDecision {
	system?: {
		control: CompletionsControl;
		split?: { cached: number; volatile: boolean };
		marked: boolean[];
	};
	tool?: { name: string };
	history?: { control: CompletionsControl; marks: 1 | 2 };
}

export interface CompletionsReasoningFacts {
	levels: ThinkingLevelFacts;
	model: {
		maxTokens: number;
		/** The off effort the model's host profile names, when the model's own map names none. */
		hostReasoningOffEffort?: string;
		bedrockEffortLevels?: ThinkingLevelMap;
	};
	compat: {
		supportsReasoningEffort: boolean;
		thinkingFormat: string;
		thinkingTokenBudgetField?: string;
		/** The template of the `baseten` and `chat-template` formats; absent for every other. */
		chatTemplate?: Record<string, unknown>;
	};
	options: { reasoningEffort?: ThinkingLevel; maxTokens?: number; thinkingBudgets?: ThinkingBudgets };
}

export interface CompletionsReasoningDecision {
	effort?: string;
	set: Record<string, unknown>;
	budgetReduction?: ThinkingBudgetReduction;
}

export interface CompletionsRequestFacts {
	levels: ThinkingLevelFacts;
	cache: {
		requested: CacheRequest;
		anthropicMarkers: boolean;
		supportsLongRetention: boolean;
		/** When the request carries `prompt_cache_key`: the model's profile rule. */
		keyRule: "cached" | "long" | "never";
		extendedRetention?: "24h";
		explicitPromptCacheMode: boolean;
		keyWhenCached: boolean;
		/** The model's own compat declares long retention (not the detected value). */
		modelDeclaresLongRetention: boolean;
		promptCacheKey?: string;
	};
	wire: CompletionsWireCounts;
	split?: InstructionSplitFacts;
	toolBoundary?: string;
	compat: {
		supportsStore: boolean;
		supportsUsageInStreaming: boolean;
		maxTokensField: string;
		vllmPriority?: number;
		zaiToolStream: boolean;
	};
	sampling: SamplingFacts;
	/** Present when the model reasons; its thinking levels are `levels` above. */
	reasoning?: Omit<CompletionsReasoningFacts, "levels">;
}

export interface CompletionsRequestDecision {
	marks: CompletionsMarksDecision;
	promptCacheKey?: string;
	promptCacheRetention?: "24h";
	store: boolean;
	dropStreamOptions: boolean;
	maxTokensField: "max_tokens" | "max_completion_tokens";
	priority?: number;
	toolStream: boolean;
	reasoning?: CompletionsReasoningDecision;
	sampling?: SamplingParams;
}
