import { CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS, cacheReadPrice, price, priceWithCacheRewrite } from "./economics.ts";
import type { ActiveRun, CacheWarmingDecision } from "./types.ts";

/** The latest real request's size, `lastPromptTokens`: its cached prefix and its uncached tail. */
export interface PromptSize {
	cached: number;
	input: number;
}

/**
 * Prices one refresh against the miss it prevents. Each price is a whole request's, never a slice's, so a context-size
 * price tier (`calculateCost`) is picked by the full prompt: the next real request carries at least the replayed one.
 *
 *     hit  = read(cached) + tail                 the next request after a refresh
 *     miss = read(instructions) + rewrite(expiring history) + tail
 *     warm = hit + the one-token reply           missCost = miss − hit
 *
 * With layered lifetimes the instruction prefix is still read from its own longer entry, so only the history expires. A
 * miss rewrites the history at the tier the request wrote it at (`getPromptCacheLifetime`), at the input price where the
 * model lists no write rate. The uncached tail goes out the same way in each request, so it changes only the tier.
 */
export function warmingDecision(
	run: Pick<ActiveRun, "model" | "phase" | "historyWriteTier" | "instructionTokens">,
	prompt: PromptSize,
	outputTokens: number,
	continuationProbability: number,
): CacheWarmingDecision {
	const { model } = run;
	const expiring = Math.max(0, prompt.cached - run.instructionTokens);
	const billedInput = { cacheRead: prompt.cached, input: prompt.input };
	const billedWrite = { cacheRead: prompt.cached, cacheWrite: prompt.input };
	const inputCost = price(model, billedInput);
	// Retain the more expensive tail estimate at the tier of the actual request.
	const writeCost = price(model, billedWrite);
	const hit = writeCost > inputCost ? billedWrite : billedInput;
	const hitCost = Math.max(inputCost, writeCost);
	const missCost = Math.max(
		0,
		priceWithCacheRewrite(model, { ...hit, cacheRead: prompt.cached - expiring }, expiring, run.historyWriteTier) -
			hitCost,
	);
	const warmCost = price(model, { ...hit, output: outputTokens });
	// Pricing is known only when the cached prefix has a non-zero cache-read rate at the full request's tier.
	const economicsAvailable =
		prompt.cached > 0 &&
		cacheReadPrice(model, hit) > 0 &&
		(hitCost > 0 || priceWithCacheRewrite(model, { input: prompt.input }, prompt.cached, run.historyWriteTier) > 0);
	const expectedSavings = continuationProbability * missCost - warmCost;
	return {
		phase: run.phase,
		warmCost,
		missCost,
		continuationProbability,
		expectedSavings,
		economicsAvailable,
		action: economicsAvailable && expectedSavings >= CACHE_WARMING_MINIMUM_EXPECTED_SAVINGS ? "warm" : "stop",
	};
}
