/**
 * The retry rules as the tests state them, each answered by the Rust decision (`decideRetry`, the `retry` plan kind):
 * whether a retry runs, its budget, its delay, the beyond-cap note and the offline plan. The constants are the rule's
 * windows and floors, stated here as the behavior the tests pin.
 */
import { decideRetry, offlineFailure, type RetryPlan, type RetryPolicy, type RetrySeries } from "../src/utils/retry.ts";
import type { AssistantMessage } from "../src/types.ts";

export const RATE_LIMIT_MIN_RETRIES = 6;
export const RATE_LIMIT_WINDOW_MS = 180_000;
export const OFFLINE_WINDOW_MS = 600_000;
export const OFFLINE_MAX_GAP_MS = 30_000;
export const TIMEOUT_RETRY_WINDOW_MS = 600_000;

type Policy = Partial<Parameters<typeof decideRetry>[0]>;
type Failure = Pick<AssistantMessage, "errorMessage" | "retryAfterMs">;

function decide(policy: Policy, failure: Failure, series: RetrySeries, random?: () => number): RetryPlan {
	return decideRetry({ maxRetries: 3, baseDelayMs: 2000, ...policy }, failure, series, random);
}

export function mayRetry(
	attempt: number,
	maxRetries: number,
	errorText: string,
	elapsedMs: number,
	sinceRequestStartMs: number = elapsedMs,
): boolean {
	return (
		decide({ maxRetries }, { errorMessage: errorText }, { attempt, elapsedMs, sinceRequestStartMs }).action === "retry"
	);
}

export function retryBudget(maxRetries: number, errorText: string): number {
	const plan = decide(
		{ maxRetries },
		{ errorMessage: errorText },
		{ attempt: 1, elapsedMs: 0, sinceRequestStartMs: 0 },
	);
	if (plan.action !== "retry") throw new Error(`no retry for ${errorText}: ${plan.reason}`);
	return plan.maxAttempts;
}

/** The delay of retry `attempt`; throws when the decision does not retry at all. */
export function retryDelayFor(
	policy: Policy,
	attempt: number,
	failure: Failure,
	elapsedMs: number,
	random?: () => number,
): number {
	const plan = decide(policy, failure, { attempt, elapsedMs, sinceRequestStartMs: elapsedMs }, random);
	if (plan.action !== "retry") throw new Error(`no retry: ${plan.reason}`);
	return plan.delayMs;
}

/** The backoff of retry `attempt` alone: a failure that neither clears by waiting nor names a wait, with no jitter. */
export function retryDelayMs(policy: Pick<RetryPolicy, "baseDelayMs" | "maxAgentDelayMs">, attempt: number): number {
	return retryDelayFor(
		{ ...policy, maxRetries: attempt },
		attempt,
		{ errorMessage: "500 Internal Server Error" },
		0,
		() => 0,
	);
}

export function retryAfterBeyondCap(
	policy: Policy,
	failure: Pick<AssistantMessage, "retryAfterMs">,
): string | undefined {
	const plan = decide(policy, failure, { attempt: 1, elapsedMs: 0, sinceRequestStartMs: 0 });
	return plan.action === "stop" && plan.reason === "beyond-cap" ? plan.note : undefined;
}

export function mayRetryOffline(policy: Policy, offlineMs: number): boolean {
	return decide(policy, {}, { attempt: 1, elapsedMs: 0, sinceRequestStartMs: 0, offlineMs }).action === "retry";
}

export type OfflineRetryPlan =
	| { kind: "online" }
	| { kind: "wait"; since: number; delayMs: number }
	| { kind: "stop"; since: number };

/** The offline part of the decision: asks the network (`offlineFailure`), then the decision for the outage so far. */
export async function planOfflineRetry(
	policy: Policy,
	errorText: string,
	since: number,
	now: number = Date.now(),
): Promise<OfflineRetryPlan> {
	if (!(await offlineFailure(errorText))) return { kind: "online" };
	const offlineMs = Math.max(0, now - since);
	const plan = decide(
		policy,
		{ errorMessage: errorText },
		{ attempt: 1, elapsedMs: 0, sinceRequestStartMs: 0, offlineMs },
	);
	return plan.action === "retry" ? { kind: "wait", since, delayMs: plan.delayMs } : { kind: "stop", since };
}
