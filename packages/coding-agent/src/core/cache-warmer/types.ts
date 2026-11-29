import type { Api, Context, Model, ModelsSimpleStreamOptions } from "@octocodeai/octocode-ai";
import type { CacheWriteTier } from "./economics.ts";

export type CacheWarmingAction = "warm" | "stop";

/** Inputs and outcome of one warm-or-stop decision, as shown by `/session`. */
export interface CacheWarmingDecision {
	/** "streaming" while the agent run that sent the request is still active. */
	phase: "streaming" | "idle";
	/** Price of this refresh: a cache read of the prompt plus the output the adapter bills for the capped request. */
	warmCost: number;
	/** Extra price of the next real request if the cache entry is lost (only the history, with layered lifetimes). */
	missCost: number;
	/** Estimated chance that a real request arrives before the entry expires. */
	continuationProbability: number;
	/** `continuationProbability * missCost - warmCost`. */
	expectedSavings: number;
	/** False when the prompt size or the model's prices are unknown. */
	economicsAvailable: boolean;
	/** Octocode's decision: "warm" when `expectedSavings` is at least $0.05. */
	action: CacheWarmingAction;
}

/**
 * Fired before each refresh with Octocode's decision filled in. Everything else an
 * feature might want (model, idle state, context size) is on the context.
 */
export interface CacheWarmingDecisionEvent extends Pick<
	CacheWarmingDecision,
	"warmCost" | "missCost" | "continuationProbability" | "action"
> {
	type: "cache_warming_decision";
}

export interface CacheWarmingDecisionEventResult {
	/** Override whether this refresh is sent. "stop" ends warming until the next real request. */
	action?: CacheWarmingAction;
}

export interface CacheWarmingStatus {
	/** "scheduled": a refresh timer is armed; "refreshing": a warm request is in flight. */
	state: "inactive" | "scheduled" | "refreshing";
	/** Why nothing is scheduled. */
	reason?: string;
	nextWarmAt?: number;
	/** The pending decision, or the decision that stopped warming. */
	decision?: CacheWarmingDecision;
	/** True when a feature changed `decision.action`. */
	featureOverride?: boolean;
}

/** The request whose prompt cache entry should be kept warm, exactly as it was sent. */
export interface CacheWarmRequest {
	model: Model<Api>;
	context: Context;
	options: ModelsSimpleStreamOptions;
}

export interface ActiveRun extends CacheWarmRequest {
	/** False once the session's model or messages no longer match the request. */
	isCurrent: () => boolean;
	/** Lifetime of the history entry, which expires first. */
	ttlMs: number;
	/** The adapter's long write tier, independent of the configured warming schedule. */
	historyWriteTier?: CacheWriteTier;
	/** Estimated instruction-prefix tokens that outlive the history entry; 0 for a single lifetime. */
	instructionTokens: number;
	delayMs: number;
	/** Output tokens a refresh can bill, once the credential is resolved (see `effectiveOutputTokens`). */
	warmOutputTokens?: number;
	/** Latest safe time to send this refresh, leaving half the original expiry margin. */
	refreshDeadlineAt: number;
	startedAt: number;
	controller: AbortController;
	phase: "streaming" | "idle";
	nextWarmAt: number;
	/** Set while a refresh that a feature forced is in flight. */
	featureOverride: boolean;
	timer?: ReturnType<typeof setTimeout>;
}
