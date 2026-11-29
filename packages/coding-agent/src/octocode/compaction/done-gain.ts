import { activeRates, type Api, type Model } from "@octocodeai/octocode-ai";
import { type CacheWriteTier, price, priceWithCacheRewrite } from "../../core/cache-warmer/economics.ts";

/**
 * Whether compacting at a finished backlog item pays. A compaction frees the history beyond what it keeps; every later
 * request then reads fewer tokens. It costs one summary request and the incremental rewrite of the retained history, summary and recovery.
 * Whole-request pricing preserves context tiers and time-limited rates. Unknown input prices use token equivalents.
 */

/** Cached reads, cache writes and output relative to the input price, for models that state none. */
const FALLBACK_RATIO = { cacheRead: 0.1, cacheWrite: 1.25, output: 5 } as const;
/** The most requests a compaction is credited with saving: later ones are less certain to still need the history. */
const MAX_EXPECTED_REQUESTS = 50;
/** The largest summary the estimate assumes, in tokens; a short history gets a tenth of itself. */
const SUMMARY_TOKENS_MAX = 4_000;

/** Missing catalog prices use token equivalents; known zero rates remain zero. */
function pricedModel(model: Model<Api>): Model<Api> {
	const rates = model.cost && activeRates(model.cost);
	if (rates && rates.input > 0) return model;
	return {
		...model,
		cost: {
			input: 1,
			cacheRead: FALLBACK_RATIO.cacheRead,
			cacheWrite: FALLBACK_RATIO.cacheWrite,
			output: FALLBACK_RATIO.output,
		},
	};
}

export interface DoneGainInput {
	/** The context the next request sends. */
	tokens: number;
	/** The system prompt and tool declarations in it: no compaction frees them. */
	fixedTokens: number;
	/** What a compaction keeps of the recent history. */
	keepTokens: number;
	/** Whether the provider reads this session's prefix from a cache. */
	cached: boolean;
	/** The effective history lifetime determines the price of rewriting the suffix. */
	historyWriteTier?: CacheWriteTier;
	model: Model<Api>;
	/** Estimated recovery content appended after the summary. */
	restoredTokens?: number;
	/** Requests the session is expected to make while the freed history would have been read. */
	expectedRequests: number;
}

export interface DoneGain {
	historyTokens: number;
	freed: number;
	/** In price units (USD per million tokens when the model states them). */
	estCost: number;
	/** What one later request saves. */
	estSaving: number;
	pays: boolean;
}

export function doneGain(input: DoneGainInput): DoneGain {
	const historyTokens = Math.max(0, input.tokens - input.fixedTokens);
	const kept = Math.min(input.keepTokens, historyTokens);
	const summary = Math.min(SUMMARY_TOKENS_MAX, Math.floor(historyTokens / 10));
	const recovered = Math.max(0, input.restoredTokens ?? 0);
	const after = input.fixedTokens + kept + summary + recovered;
	const freed = Math.max(0, input.tokens - after);
	const model = pricedModel(input.model);
	const read = (tokens: number) => price(model, input.cached ? { cacheRead: tokens } : { input: tokens });
	// Price complete requests: a shorter context can cross a catalog pricing tier.
	const estSaving = Math.max(0, read(input.tokens) - read(after)) * 1e6;
	const summaryCost = price(model, {
		...(input.cached ? { cacheRead: input.tokens } : { input: input.tokens }),
		output: summary,
	});
	const rewrite = kept + summary + recovered;
	const rewriteCost = input.cached
		? priceWithCacheRewrite(model, { cacheRead: input.fixedTokens }, rewrite, input.historyWriteTier) - read(after)
		: 0;
	const estCost = (summaryCost + Math.max(0, rewriteCost)) * 1e6;
	return { historyTokens, freed, estCost, estSaving, pays: estSaving * input.expectedRequests > estCost };
}

/** Requests until the session's own open items are done: its average per finished item times the items left, bounded. */
export function expectedRequests(averagePerItem: number, remaining: number): number {
	if (remaining <= 0) return 0;
	return Math.min(MAX_EXPECTED_REQUESTS, Math.max(1, Math.ceil(averagePerItem * remaining)));
}

/** Finished items needed before the session's own average is trusted over `DEFAULT_REQUESTS_PER_ITEM`. */
export const MIN_ITEM_SAMPLE = 3;
/** Requests per item assumed until enough items are measured: a conservative figure, below what a long first item shows. */
export const DEFAULT_REQUESTS_PER_ITEM = 3;

/** Requests per finished item from the turns each took; the default while fewer than `MIN_ITEM_SAMPLE` are known. */
export function averageRequestsPerItem(perItem: readonly number[]): number {
	if (perItem.length < MIN_ITEM_SAMPLE) return DEFAULT_REQUESTS_PER_ITEM;
	return perItem.reduce((sum, count) => sum + count, 0) / perItem.length;
}
