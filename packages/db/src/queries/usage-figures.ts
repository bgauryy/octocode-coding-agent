/** The figures a usage row adds up; `unpriced` counts requests to a model without pricing (their tokens cost $0 here). */
export interface UsageFigures {
	requests: number;
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cost: number;
	unpriced: number;
}

/** Daily and per-item totals book these columns in the same order. */
export const USAGE_COLUMNS = "requests, input, output, cache_read, cache_write, cost, unpriced";
export const ADD_USAGE = `requests = requests + excluded.requests, input = input + excluded.input, output = output + excluded.output,
 cache_read = cache_read + excluded.cache_read, cache_write = cache_write + excluded.cache_write,
 cost = cost + excluded.cost, unpriced = unpriced + excluded.unpriced`;
export const SUM_USAGE = `SUM(requests) AS requests, SUM(input) AS input, SUM(output) AS output, SUM(cache_read) AS cacheRead,
 SUM(cache_write) AS cacheWrite, SUM(cost) AS cost, SUM(unpriced) AS unpriced`;

export function usageValues(row: UsageFigures) {
	return [row.requests, row.input, row.output, row.cacheRead, row.cacheWrite, row.cost, row.unpriced] as const;
}
