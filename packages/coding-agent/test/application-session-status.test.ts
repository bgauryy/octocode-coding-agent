import type { ApplicationEvent } from "@octocodeai/octocode-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentSessionEvent } from "../src/core/agent-session/types.ts";
import { SessionStatusTracker } from "../src/core/application/service/lifecycle.ts";
import { acceptApplicationEvent, createApplicationState } from "../src/core/application/state.ts";

/** Feeds engine events through the tracker into a real store, as the application service does. */
function follow() {
	const store = createApplicationState("s");
	const tracker = new SessionStatusTracker();
	const published: ApplicationEvent[] = [];
	const feed = (...events: AgentSessionEvent[]) => {
		for (const event of events) {
			const status = tracker.next(event, store.getState());
			if (!status) continue;
			published.push(status);
			acceptApplicationEvent(store, status);
		}
		const { status, statusDetail, statusUntil, statusRetry } = store.getState();
		return {
			status,
			...(statusDetail ? { detail: statusDetail } : {}),
			...(statusUntil ? { until: statusUntil } : {}),
			...(statusRetry ? { retry: statusRetry } : {}),
		};
	};
	return { feed, published };
}

const quiet = (idleMs: number): AgentSessionEvent => ({ type: "model_wait", idleMs });
const retry = (delayMs: number): AgentSessionEvent => ({
	type: "auto_retry_start",
	attempt: 1,
	maxAttempts: 3,
	delayMs,
	errorMessage: "overloaded",
});

describe("session status precedence", () => {
	afterEach(() => vi.useRealTimers());

	it("keeps compacting while the model is quiet, and returns to the quiet status when the compaction ends", () => {
		const { feed } = follow();
		expect(feed({ type: "compaction_start", reason: "threshold" })).toEqual({ status: "compacting" });
		expect(feed(quiet(25_000))).toEqual({ status: "compacting" });
		expect(
			feed({ type: "compaction_end", reason: "threshold", result: undefined, aborted: false, willRetry: false }),
		).toEqual({
			status: "stalled",
			detail: "Model not answering for 25s",
		});
		expect(feed(quiet(0))).toEqual({ status: "idle" });
	});

	it("keeps a retry that waits out its delay, and lets a quiet attempt show once the attempt is out", () => {
		vi.useFakeTimers({ now: 1_000_000 });
		const { feed } = follow();
		expect(feed(retry(30_000))).toEqual({
			status: "retrying",
			detail: "Retry 1 of 3",
			until: 1_030_000,
			retry: { kind: "attempt", attempt: 1, max: 3, label: "Retrying (1/3)" },
		});
		expect(feed(quiet(20_000))).toEqual({
			status: "retrying",
			detail: "Retry 1 of 3",
			until: 1_030_000,
			retry: { kind: "attempt", attempt: 1, max: 3, label: "Retrying (1/3)" },
		});
		vi.setSystemTime(1_055_000);
		expect(feed(quiet(25_000))).toEqual({ status: "stalled", detail: "Model not answering for 25s" });
		// The quiet ends: the retry it covered is still open, so the status goes back to it, not to idle.
		expect(feed(quiet(0))).toEqual({
			status: "retrying",
			detail: "Retry 1 of 3",
			until: 1_030_000,
			retry: { kind: "attempt", attempt: 1, max: 3, label: "Retrying (1/3)" },
		});
		expect(feed({ type: "auto_retry_end", success: true, attempt: 1 })).toEqual({ status: "idle" });
	});

	it("says an outage is the offline retry, with the failures so far", () => {
		vi.useFakeTimers({ now: 1_000_000 });
		const { feed } = follow();
		expect(
			feed({
				type: "auto_retry_start",
				attempt: 3,
				maxAttempts: 3,
				delayMs: 42_000,
				errorMessage: "fetch failed",
				offlineSince: 900_000,
			}),
		).toMatchObject({
			status: "retrying",
			retry: { kind: "offline", attempt: 3, label: "Retry failed after 3 attempts: fetch failed" },
		});
	});

	it("names a request waiting out its provider's rate-limit cool-down until it goes out", () => {
		vi.useFakeTimers({ now: 1_000_000 });
		const { feed } = follow();
		const cooling: AgentSessionEvent = {
			type: "model_wait",
			idleMs: 0,
			cooldown: { provider: "anthropic", until: 1_012_000 },
		};
		expect(feed(cooling)).toEqual({
			status: "retrying",
			detail: "Waiting out anthropic rate limit",
			until: 1_012_000,
			retry: { kind: "cooldown", label: "Waiting out anthropic rate limit" },
		});
		// A compaction still wins; the cool-down shows again once it ends.
		expect(feed({ type: "compaction_start", reason: "threshold" })).toEqual({ status: "compacting" });
		expect(
			feed({ type: "compaction_end", reason: "threshold", result: undefined, aborted: false, willRetry: false }),
		).toEqual({
			status: "retrying",
			detail: "Waiting out anthropic rate limit",
			until: 1_012_000,
			retry: { kind: "cooldown", label: "Waiting out anthropic rate limit" },
		});
		// The request went out: the wait is over, and a later silence reads as the model's.
		expect(feed(quiet(0))).toEqual({ status: "idle" });
		expect(feed(quiet(25_000))).toEqual({ status: "stalled", detail: "Model not answering for 25s" });
	});

	it("publishes only changes: a repeated end event says nothing", () => {
		const { feed, published } = follow();
		feed(
			{ type: "compaction_start", reason: "manual" },
			{ type: "compaction_end", reason: "manual", result: undefined, aborted: false, willRetry: false },
			{ type: "compaction_end", reason: "manual", result: undefined, aborted: false, willRetry: false },
			quiet(0),
		);
		expect(published).toEqual([
			{ type: "session.status", status: "compacting", compaction: { reason: "manual" } },
			{ type: "session.status", status: "idle" },
		]);
	});

	it("updates a compaction's progress in place and publishes nothing for a repeat", () => {
		const { feed, published } = follow();
		const progress = (elapsedMs: number, receivedChars: number): AgentSessionEvent => ({
			type: "compaction_progress",
			reason: "threshold",
			elapsedMs,
			receivedChars,
		});
		feed({ type: "compaction_start", reason: "threshold" }, progress(1000, 0), progress(1000, 0), progress(2000, 400));
		expect(published.map((event) => (event.type === "session.status" ? event.compaction : undefined))).toEqual([
			{ reason: "threshold" },
			{ reason: "threshold", elapsedMs: 1000, receivedChars: 0 },
			{ reason: "threshold", elapsedMs: 2000, receivedChars: 400 },
		]);
	});

	it("surfaces SDK transport retry waits and summarization retry backoffs as retrying", () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_000_000);
		try {
			const { feed } = follow();
			expect(
				feed({
					type: "model_wait",
					idleMs: 0,
					cooldown: {
						provider: "anthropic",
						until: 1_005_000,
						attempt: 1,
						maxAttempts: 2,
						delayMs: 5_000,
						reason: "503 Service Unavailable",
					},
				} as AgentSessionEvent),
			).toEqual({
				status: "retrying",
				detail: "Retry 1 of 2: 503 Service Unavailable",
				until: 1_005_000,
				retry: { kind: "attempt", attempt: 1, max: 2, label: "Retrying (1/2)" },
			});
			expect(feed(quiet(0))).toEqual({ status: "idle" });

			expect(
				feed({
					type: "summarization_retry_scheduled",
					attempt: 1,
					maxAttempts: 3,
					delayMs: 4_000,
					errorMessage: "429 rate_limit",
				}),
			).toEqual({
				status: "retrying",
				detail: "Retry 1 of 3",
				until: 1_004_000,
				retry: { kind: "attempt", attempt: 1, max: 3, label: "Retrying (1/3)" },
			});
			expect(feed({ type: "summarization_retry_finished" })).toEqual({ status: "idle" });
		} finally {
			vi.useRealTimers();
		}
	});
});
