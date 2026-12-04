import { planModel, type RetryFacts, type RetryPlan } from "../model-planner.ts";
import type { AssistantMessage } from "../types.ts";
import { createAbortError, sleepUnlessAborted } from "./abort.ts";
import { isMachineOffline } from "./connectivity.ts";
import { clearsWithWaiting, isNetworkFailureText, isOfflineText, isRetryableAssistantError } from "./retry-classes.ts";

export {
	isNetworkFailureText,
	isNoFundsError,
	isOfflineText,
	isRateLimitedText,
	isRetryableAssistantError,
	isRetryableErrorText,
	isTerminalProviderLimitError,
	isUsageLimitError,
} from "./retry-classes.ts";
export { isCredentialError, isModelAccessError } from "./credential-errors.ts";
export { isMachineOffline } from "./connectivity.ts";

/** Whether the error is a request, header or stream-idle timeout (as the transport words them). */
function isTimeoutText(errorText: string): boolean {
	return /timed out/i.test(errorText);
}

/**
 * Retry settings (`settings.retry` in coding-agent). The decision they feed is Rust's (`retry` plan kind,
 * `crates/octocode-core-ai/src/policy/retry.rs`): bounded attempts with exponential backoff
 * (`baseDelayMs * 2^(attempt-1)`), `maxAgentDelayMs` capping each delay and being the longest provider-requested wait a
 * retry waits out (a longer one ends the series); it defaults to 60 seconds. This side classifies the failure, asks the
 * network, keeps the series' clock and sleeps.
 */
export interface RetryPolicy {
	enabled: boolean;
	/** Max retry attempts (0 = no retries). The initial call never counts as a retry. */
	maxRetries: number;
	/** Base delay in ms. Per-attempt delay is `baseDelayMs * 2^(attempt-1)` before jitter. */
	baseDelayMs: number;
	/** Cap for agent-level retry delays in ms, and the longest provider `retry-after` waited out. Defaults to 60 seconds. */
	maxAgentDelayMs?: number;
	/** Wait between retries while the machine is offline. Defaults to {@link DEFAULT_OFFLINE_INTERVAL_MS}. */
	offlineIntervalMs?: number;
	/** How long an outage may last before the request fails; 0 or unset waits until the network returns. */
	offlineMaxMs?: number;
}

/** Wait between retries while the machine is offline: a returning connection is noticed within it. */
export const DEFAULT_OFFLINE_INTERVAL_MS = 60_000;

/** Whether `errorText` is a failure a lost network explains and the machine is offline now: asks the network. */
export async function offlineFailure(errorText: string): Promise<boolean> {
	return isNetworkFailureText(errorText) && (await isMachineOffline());
}

/** Longest retry delay any layer waits: the agent backoff cap and the longest `Retry-After` a provider request accepts. */
export const DEFAULT_MAX_RETRY_DELAY_MS = 60_000;

function parseNonNegativeNumber(value: string | null | undefined): number | undefined {
	if (value === null || value === undefined || value.trim() === "") return undefined;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? Math.max(0, parsed) : undefined;
}

/**
 * The delay a provider asked for, in milliseconds, or `undefined` when the headers carry none: `retry-after-ms`, else
 * `retry-after` as decimal seconds or an HTTP date. Values are clamped to at least zero (a past date means retry now).
 * Anything else, including a suffixed value such as "5s" or an empty header, is ignored so the caller backs off on its own.
 */
export function parseRetryAfterMs(headers: Headers | undefined): number | undefined {
	const fromMs = parseNonNegativeNumber(headers?.get("retry-after-ms"));
	if (fromMs !== undefined) return fromMs;

	const retryAfter = headers?.get("retry-after")?.trim();
	if (!retryAfter) return undefined;
	const seconds = parseNonNegativeNumber(retryAfter);
	if (seconds !== undefined) return seconds * 1000;
	const date = Date.parse(retryAfter);
	return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}

/**
 * A provider asked for a retry delay above the limit; the request fails instead of waiting. It keeps the response's
 * status and headers, so the session retry above it can still read how long the provider asked it to wait.
 */
export class RetryDelayExceededError extends Error {
	readonly status: number | undefined;
	readonly headers: Headers | undefined;

	constructor(message: string, response?: { status?: number; headers?: Headers }) {
		super(message);
		this.status = response?.status;
		this.headers = response?.headers;
	}
}

/** Returns `delayMs`, or throws {@link RetryDelayExceededError} when it exceeds `maxRetryDelayMs` (default 60 s; zero or less disables the limit). */
export function validateRetryDelayMs(
	delayMs: number,
	maxRetryDelayMs?: number,
	detail?: string,
	response?: { status?: number; headers?: Headers },
): number {
	const maxDelayMs = maxRetryDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS;
	if (maxDelayMs > 0 && delayMs > maxDelayMs) {
		const message = `Server requested ${Math.ceil(delayMs / 1000)}s retry delay (max: ${Math.ceil(maxDelayMs / 1000)}s)`;
		throw new RetryDelayExceededError(detail ? `${message}. ${detail}` : message, response);
	}
	return delayMs;
}

/** Optional callbacks emitted by {@link retryAssistantCall} around each retry. */
export interface RetryCallbacks {
	/**
	 * Emitted before the backoff sleep of each retry attempt (1-indexed). While the machine is offline `maxAttempts` is 0
	 * (no cap) and `offlineSince` says when the outage began.
	 */
	onRetryScheduled?: (
		attempt: number,
		maxAttempts: number,
		delayMs: number,
		errorMessage: string,
		offlineSince?: number,
	) => void | Promise<void>;
	/** Emitted after the backoff sleep, immediately before the retried call starts. */
	onRetryAttemptStart?: () => void | Promise<void>;
	/** Emitted once when the loop ends: success if a later call completed normally. */
	onRetryFinished?: (success: boolean, attempt: number, finalError?: string) => void | Promise<void>;
}

/**
 * Run a single assistant-producing call with bounded retry on transient errors.
 *
 * Behavior:
 * - A successful response is returned immediately. Aborts are terminal and never
 *   retried, but reported as unsuccessful if they happen after a retry was scheduled.
 *   Aborts during the backoff sleep are normalized to an aborted `AssistantMessage`
 *   too, so callers do not need to care when cancellation happened.
 * - A non-retryable error (per {@link isRetryableAssistantError}, including quota/
 *   billing exhaustion) is returned immediately so deterministic errors fail fast, and so is one whose
 *   provider asked for a wait past `maxAgentDelayMs` (the decision's `beyond-cap` stop, its note on the error).
 * - Otherwise retries by the same decision as an agent turn ({@link decideRetry}), emitting
 *   `onRetryScheduled` before each sleep, `onRetryAttemptStart` after each sleep before
 *   the retried call starts, and `onRetryFinished` once at the end (whether the loop
 *   ends in success, exhausted retries, or an aborted backoff).
 *
 * When `policy` is undefined or disabled, the first response is returned unchanged
 * (equivalent to calling `produce()` directly).
 */
export async function retryAssistantCall(
	produce: () => Promise<AssistantMessage>,
	policy: RetryPolicy | undefined,
	signal: AbortSignal | undefined,
	callbacks?: RetryCallbacks,
): Promise<AssistantMessage> {
	const maxRetries = policy?.enabled ? policy.maxRetries : 0;

	let attempt = 0;
	const startedAt = Date.now();
	let firstFailureAt: number | undefined;
	/** When the machine went offline, while it still is. */
	let offlineSince: number | undefined;
	let lastRetry: { attempt: number; errorMessage: string } | undefined;
	for (;;) {
		const response = await produce();

		// Abort: terminal but not successful. Never retry an aborted message.
		if (response.stopReason === "aborted") {
			if (lastRetry) await callbacks?.onRetryFinished?.(false, lastRetry.attempt);
			return response;
		}

		// Success: non-error, non-abort responses return as-is.
		if (response.stopReason !== "error") {
			if (lastRetry) await callbacks?.onRetryFinished?.(true, lastRetry.attempt);
			return response;
		}

		// Non-retryable, or budget exhausted: return the final error message.
		const errorText = response.errorMessage ?? "";
		if (!(maxRetries > 0 && isRetryableAssistantError(response))) {
			if (lastRetry) await callbacks?.onRetryFinished?.(false, lastRetry.attempt, response.errorMessage);
			return response;
		}
		const offline = await offlineFailure(errorText);
		if (!offline && offlineSince !== undefined) {
			// The network is back and a different failure took over: it gets the ordinary budget from the start.
			offlineSince = undefined;
			attempt = 0;
			firstFailureAt = undefined;
		}
		const now = Date.now();
		const since = offlineSince ?? firstFailureAt ?? now;
		const plan = decideRetry(policy!, response, {
			attempt: attempt + 1,
			elapsedMs: firstFailureAt === undefined ? 0 : now - firstFailureAt,
			sinceRequestStartMs: now - startedAt,
			...(offline ? { offlineMs: Math.max(0, now - since) } : {}),
		});
		if (plan.action === "stop") {
			const final = plan.note ? { ...response, errorMessage: `${errorText}\n${plan.note}` } : response;
			if (lastRetry) await callbacks?.onRetryFinished?.(false, lastRetry.attempt, final.errorMessage);
			return final;
		}

		attempt++;
		firstFailureAt ??= Date.now();
		lastRetry = { attempt, errorMessage: response.errorMessage || "Unknown error" };
		if (plan.offline) offlineSince = since;
		const { delayMs, maxAttempts } = plan;
		await callbacks?.onRetryScheduled?.(attempt, maxAttempts, delayMs, lastRetry.errorMessage, offlineSince);

		// Normalize aborts during retry backoff to the same AssistantMessage shape as
		// provider stream aborts, so callers do not need to care when cancellation happened.
		try {
			await sleepUnlessAborted(delayMs, signal, createAbortError);
		} catch (error) {
			await callbacks?.onRetryFinished?.(false, attempt, lastRetry.errorMessage);
			if (error instanceof Error && error.name === "AbortError") {
				const { errorMessage: _errorMessage, ...rest } = response;
				return { ...rest, stopReason: "aborted" };
			}
			throw error;
		}
		await callbacks?.onRetryAttemptStart?.();
	}
}

/**
 * Adds how long a retried request series ran and how many attempts it made, so a long stall explains itself. The note
 * goes on the error's first line: lines after it (a fix to apply) stay last.
 */
export function describeRetryOutcome(errorMessage: string, attempts: number, elapsedMs: number): string {
	const seconds = Math.round(elapsedMs / 1000);
	const note = ` (${attempts} attempt${attempts === 1 ? "" : "s"} over ${seconds}s)`;
	const lineEnd = errorMessage.indexOf("\n");
	return lineEnd === -1
		? `${errorMessage}${note}`
		: `${errorMessage.slice(0, lineEnd)}${note}${errorMessage.slice(lineEnd)}`;
}

/** What a series of retries has spent when its next retry is considered. */
export interface RetrySeries {
	/** The retry being considered, 1-indexed; the first request is not a retry. */
	attempt: number;
	/** Wall-clock time since the series' first failure (0 before it). */
	elapsedMs: number;
	/** Wall-clock time since the series' first request began. */
	sinceRequestStartMs: number;
	/** How long the machine has been offline, while it is and the failure is one a lost network explains. */
	offlineMs?: number;
}

export type { RetryFacts, RetryPlan } from "../model-planner.ts";

/** Decides retry `series.attempt` of `failure`: the Rust `retry` plan for {@link retryFacts}. */
export function decideRetry(
	policy: Parameters<typeof retryFacts>[0],
	failure: Pick<AssistantMessage, "errorMessage" | "retryAfterMs">,
	series: RetrySeries,
	random: () => number = Math.random,
): RetryPlan {
	return planModel("retry", retryFacts(policy, failure, series, random));
}

/** The decision's facts: the policy with its defaults, the failure as its text classifies, and the series so far. */
export function retryFacts(
	policy: Pick<RetryPolicy, "maxRetries" | "baseDelayMs" | "maxAgentDelayMs" | "offlineIntervalMs" | "offlineMaxMs">,
	failure: Pick<AssistantMessage, "errorMessage" | "retryAfterMs">,
	series: RetrySeries,
	random: () => number = Math.random,
): RetryFacts {
	const text = failure.errorMessage ?? "";
	const first = random();
	return {
		attempt: series.attempt,
		maxRetries: policy.maxRetries,
		baseDelayMs: policy.baseDelayMs,
		maxAgentDelayMs: policy.maxAgentDelayMs ?? DEFAULT_MAX_RETRY_DELAY_MS,
		offlineIntervalMs: policy.offlineIntervalMs ?? DEFAULT_OFFLINE_INTERVAL_MS,
		offlineMaxMs: policy.offlineMaxMs ?? 0,
		failure: {
			offlineText: isOfflineText(text),
			clearsWithWaiting: clearsWithWaiting(text),
			timeout: isTimeoutText(text),
			...(failure.retryAfterMs === undefined ? {} : { retryAfterMs: failure.retryAfterMs }),
		},
		elapsedMs: series.elapsedMs,
		sinceRequestStartMs: series.sinceRequestStartMs,
		...(series.offlineMs === undefined ? {} : { offlineMs: series.offlineMs }),
		random: [first, random()],
	};
}
