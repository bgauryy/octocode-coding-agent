/**
 * The plain data of the Gemini model policy: the facts each decision reads and the plan it returns. Both are
 * JSON-serializable and mirrored by `crates/octocode-core-ai/src/policy/google.rs`. A leaf module: the planner seam and
 * the adapters import it, it imports neither.
 */
import type { ThinkingBudgets, ThinkingLevel } from "../../types.ts";

/** Thinking level for Gemini 3 models. Mirrors Google's ThinkingLevel enum values. */
export type GoogleApiThinkingLevel = "THINKING_LEVEL_UNSPECIFIED" | "MINIMAL" | "LOW" | "MEDIUM" | "HIGH" | "XHIGH";
export type ResolvedGoogleThinkingLevel = Exclude<ThinkingLevel, "max">;

/** What the thinking decisions read of a Gemini model. */
interface GoogleModelFacts {
	provider: string;
	id: string;
	reasoning: boolean;
	thinkingLevelMap?: Record<string, string | null>;
	/** The model takes a discrete `thinkingLevel` instead of a `thinkingBudget`. */
	usesThinkingLevel: boolean;
}

/** The thinking options a simple reasoning level resolves to: a level for a level model, a token budget otherwise. */
export interface GoogleThinkingDecision {
	enabled: boolean;
	budgetTokens?: number;
	/** The API's level name, e.g. `HIGH`. */
	level?: GoogleApiThinkingLevel;
}

export interface GoogleThinkingFacts {
	model: GoogleModelFacts & {
		/** The default budget of each level for the model's Gemini 2.5 family; absent for any other model. */
		familyBudgets?: Required<ThinkingBudgets>;
	};
	reasoning?: string;
	thinkingBudgets?: ThinkingBudgets;
}

/** The `thinkingConfig` of one request: absent for a model without reasoning or a request that sets no thinking. */
type GoogleThinkingConfigPlan = {
	includeThoughts?: boolean;
	thinkingLevel?: string;
	thinkingBudget?: number;
};

export interface GoogleRequestFacts {
	model: GoogleModelFacts;
	thinking?: GoogleThinkingDecision;
}

/** Every Google request decision as plain data. The output limit is decided only in `planOutputLimit`. */
export interface GoogleRequestDecision {
	thinkingConfig?: GoogleThinkingConfigPlan;
}
