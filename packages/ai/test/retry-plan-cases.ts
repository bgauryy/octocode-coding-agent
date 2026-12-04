/**
 * The retry decision's case matrix: failures of every class the decision tells apart, policies at and around their
 * defaults, and series at the edges of each window. `retry-plan-fixtures.test.ts` turns each case into facts
 * (`retryFacts`) and pins the plan the Rust decision returns for them.
 */
import type { AssistantMessage } from "../src/types.ts";
import type { RetryPolicy, RetrySeries } from "../src/utils/retry.ts";

export interface RetryCase {
	name: string;
	policy: Pick<RetryPolicy, "maxRetries" | "baseDelayMs" | "maxAgentDelayMs" | "offlineIntervalMs" | "offlineMaxMs">;
	failure: Pick<AssistantMessage, "errorMessage" | "retryAfterMs">;
	series: RetrySeries;
	random: [number, number];
}

const ERRORS: Record<string, string> = {
	rateLimit: "429 Too Many Requests: rate limit exceeded",
	overloaded: "529 overloaded_error: Overloaded",
	server: "500 Internal Server Error",
	timeout: "Request timed out after 120s",
	noRoute: "connect ENETUNREACH 10.0.0.1:443",
	unresolved: "getaddrinfo ENOTFOUND api.example.com",
	dropped: "fetch failed",
	empty: "",
};

const POLICIES: Record<string, RetryCase["policy"]> = {
	defaults: { maxRetries: 3, baseDelayMs: 2000 },
	off: { maxRetries: 0, baseDelayMs: 2000 },
	capped: { maxRetries: 8, baseDelayMs: 1500, maxAgentDelayMs: 10_000 },
	zeroCap: { maxRetries: 2, baseDelayMs: 500, maxAgentDelayMs: 0 },
	fractional: { maxRetries: 4, baseDelayMs: 333.3, maxAgentDelayMs: 90_000 },
	offline: { maxRetries: 3, baseDelayMs: 2000, offlineIntervalMs: 15_000, offlineMaxMs: 120_000 },
};

const ATTEMPTS = [1, 3, 4, 7, 41];
const ELAPSED = [0, 179_999, 180_000, 599_999, 600_000];
const RETRY_AFTER: (number | undefined)[] = [undefined, 0, 5_000, 59_999, 61_000];
const RANDOM: [number, number][] = [
	[0, 0],
	[0.5, 0.25],
	[0.999, 0.999],
];

export function retryCases(): RetryCase[] {
	const cases: RetryCase[] = [];
	for (const [errorName, errorMessage] of Object.entries(ERRORS))
		for (const [policyName, policy] of Object.entries(POLICIES))
			for (const attempt of ATTEMPTS)
				for (const elapsedMs of ELAPSED)
					for (const retryAfterMs of RETRY_AFTER) {
						const random = RANDOM[(attempt + elapsedMs) % RANDOM.length]!;
						cases.push({
							name: `${errorName} ${policyName} attempt=${attempt} elapsed=${elapsedMs} retryAfter=${retryAfterMs}`,
							policy,
							failure: { errorMessage, ...(retryAfterMs === undefined ? {} : { retryAfterMs }) },
							series: { attempt, elapsedMs, sinceRequestStartMs: elapsedMs * 2 },
							random,
						});
					}
	for (const [policyName, policy] of Object.entries(POLICIES))
		for (const offlineMs of [0, 60_000, 119_999, 120_000, 3_600_000])
			for (const errorName of ["noRoute", "dropped"]) {
				cases.push({
					name: `offline ${errorName} ${policyName} offlineMs=${offlineMs}`,
					policy,
					failure: { errorMessage: ERRORS[errorName], retryAfterMs: 90_000 },
					series: { attempt: 50, elapsedMs: offlineMs, sinceRequestStartMs: offlineMs, offlineMs },
					random: [0.5, 0.5],
				});
			}
	return cases;
}
