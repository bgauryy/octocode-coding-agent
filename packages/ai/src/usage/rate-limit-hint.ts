/**
 * What a response's headers say about the request-rate limit: the limit, how much is left, when it refills and how long
 * the server asked the caller to wait. Pure: the caller decides what to do with it. Anthropic sends
 * `anthropic-ratelimit-requests-*` (RFC 3339 reset), OpenAI-style APIs `x-ratelimit-*-requests` (duration reset). Header
 * names are lower-case, as `ProviderResponse.headers` has them. A missing or malformed header leaves its field out.
 */

import { afterDuration, headerNumber, rfc3339 } from "./quota-headers.ts";

export interface RateLimitHint {
	/** Requests per minute the key may send. */
	requestsLimit?: number;
	requestsRemaining?: number;
	/** When the request budget refills, ms since the epoch. */
	resetAt?: number;
	/** The server's `retry-after-ms` or `retry-after`, in ms from now. */
	retryAfterMs?: number;
}

function retryAfterMs(headers: Record<string, string>, now: number): number | undefined {
	const fromMs = headerNumber(headers, "retry-after-ms");
	if (fromMs !== undefined && fromMs >= 0) return fromMs;
	const raw = headers["retry-after"]?.trim();
	if (!raw) return undefined;
	if (/^\d+(?:\.\d+)?$/.test(raw)) return Number(raw) * 1_000;
	const date = Date.parse(raw);
	return Number.isNaN(date) ? undefined : Math.max(0, date - now);
}

export function parseRateLimitHint(headers: Record<string, string>, now: number = Date.now()): RateLimitHint {
	const anthropic = Object.keys(headers).some((name) => name.startsWith("anthropic-ratelimit-requests-"));
	const names = anthropic
		? [
				"anthropic-ratelimit-requests-limit",
				"anthropic-ratelimit-requests-remaining",
				"anthropic-ratelimit-requests-reset",
			]
		: ["x-ratelimit-limit-requests", "x-ratelimit-remaining-requests", "x-ratelimit-reset-requests"];
	const limit = headerNumber(headers, names[0]);
	const remaining = headerNumber(headers, names[1]);
	const resetAt = anthropic ? rfc3339(headers[names[2]]) : afterDuration(headers[names[2]], now);
	const retry = retryAfterMs(headers, now);
	return {
		...(limit !== undefined && limit > 0 ? { requestsLimit: limit } : {}),
		...(remaining !== undefined && remaining >= 0 ? { requestsRemaining: remaining } : {}),
		...(resetAt !== undefined ? { resetAt } : {}),
		...(retry !== undefined ? { retryAfterMs: retry } : {}),
	};
}
