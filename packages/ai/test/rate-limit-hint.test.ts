import { describe, expect, it } from "vitest";
import { parseRateLimitHint } from "../src/usage/rate-limit-hint.ts";

const NOW = Date.parse("2026-11-29T10:00:00Z");

describe("parseRateLimitHint", () => {
	it("reads Anthropic request limits with an RFC 3339 reset", () => {
		expect(
			parseRateLimitHint(
				{
					"anthropic-ratelimit-requests-limit": "50",
					"anthropic-ratelimit-requests-remaining": "0",
					"anthropic-ratelimit-requests-reset": "2026-11-29T10:00:30Z",
				},
				NOW,
			),
		).toEqual({ requestsLimit: 50, requestsRemaining: 0, resetAt: NOW + 30_000 });
	});

	it("reads Anthropic remaining and reset when the limit header is absent", () => {
		expect(
			parseRateLimitHint(
				{
					"anthropic-ratelimit-requests-remaining": "0",
					"anthropic-ratelimit-requests-reset": "2026-11-29T10:00:30Z",
				},
				NOW,
			),
		).toEqual({ requestsRemaining: 0, resetAt: NOW + 30_000 });
	});

	it("reads OpenAI-style request limits with a duration reset", () => {
		expect(
			parseRateLimitHint(
				{
					"x-ratelimit-limit-requests": "500",
					"x-ratelimit-remaining-requests": "3",
					"x-ratelimit-reset-requests": "6m0s",
				},
				NOW,
			),
		).toEqual({ requestsLimit: 500, requestsRemaining: 3, resetAt: NOW + 360_000 });
		expect(parseRateLimitHint({ "x-ratelimit-reset-requests": "1s" }, NOW).resetAt).toBe(NOW + 1_000);
	});

	it("reads retry-after-ms before retry-after seconds or an HTTP date", () => {
		expect(parseRateLimitHint({ "retry-after-ms": "1500", "retry-after": "9" }, NOW).retryAfterMs).toBe(1_500);
		expect(parseRateLimitHint({ "retry-after": "7" }, NOW).retryAfterMs).toBe(7_000);
		expect(parseRateLimitHint({ "retry-after": "Sun, 29 Nov 2026 10:00:20 GMT" }, NOW).retryAfterMs).toBe(20_000);
	});

	it("is empty when there are no rate-limit headers, and ignores malformed values", () => {
		expect(parseRateLimitHint({ "content-type": "text/plain" }, NOW)).toEqual({});
		expect(
			parseRateLimitHint(
				{
					"x-ratelimit-limit-requests": "lots",
					"x-ratelimit-remaining-requests": "-",
					"x-ratelimit-reset-requests": "soon",
					"retry-after": "5s",
				},
				NOW,
			),
		).toEqual({});
	});
});
