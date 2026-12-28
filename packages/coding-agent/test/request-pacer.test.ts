import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { memoryPacingStore, paceOf, RequestPacer } from "../src/core/model-runtime/request-pacer.ts";

const START = 1_000_000;
beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(START);
});
afterEach(() => vi.useRealTimers());

const advance = (ms: number) => vi.advanceTimersByTimeAsync(ms);
const elapsed = () => Date.now() - START;
/** A pacer on its own in-memory store; `random` 0.5 makes the release spread 500 ms. */
const newPacer = (store = memoryPacingStore()) =>
	new RequestPacer(
		() => store,
		Date.now,
		() => 0.5,
	);
const at = (pacer: RequestPacer, key: string, rpm: number, extra = {}) =>
	pacer.take(key, rpm, { provider: "p", ...extra }).then(() => elapsed());

describe("the pace of a limit", () => {
	it("spaces 60000/RPM ms with a burst of max(1, min(ceil(RPM/10), 5))", () => {
		expect(paceOf(20)).toEqual({ intervalMs: 3_000, burst: 2 });
		expect(paceOf(60)).toEqual({ intervalMs: 1_000, burst: 5 });
		expect(paceOf(600)).toEqual({ intervalMs: 100, burst: 5 });
		expect(paceOf(5)).toEqual({ intervalMs: 12_000, burst: 1 });
		expect(paceOf(20, 0.5)).toEqual({ intervalMs: 6_000, burst: 2 });
	});
});

describe("pacing one key", () => {
	it("adds no delay under the limit", async () => {
		const pacer = newPacer();
		const waits: unknown[] = [];
		const slot = await pacer.take("k", 20, { provider: "p", onCooldownWait: (w) => waits.push(w) });
		expect(slot.waitedMs).toBe(0);
		expect(waits).toEqual([]);
		await advance(3_000);
		expect((await pacer.take("k", 20, { provider: "p" })).waitedMs).toBe(0);
	});

	it("lets a burst pass at once, then spaces sends evenly", async () => {
		const pacer = newPacer();
		const times = [0, 1, 2, 3, 4].map(() => at(pacer, "k", 20));
		await advance(0);
		await advance(12_000);
		expect(await Promise.all(times)).toEqual([0, 0, 3_000, 6_000, 9_000]);
	});

	it("refills after idle time only up to the burst", async () => {
		const pacer = newPacer();
		await pacer.take("k", 20, { provider: "p" });
		await advance(600_000);
		const times = [0, 1, 2].map(() => at(pacer, "k", 20));
		await advance(10_000);
		expect(await Promise.all(times)).toEqual([600_000, 600_000, 603_000]);
	});

	it("serves many concurrent waiters in order with exact spacing", async () => {
		const pacer = newPacer();
		const order: number[] = [];
		const all = Array.from({ length: 8 }, (_, i) =>
			at(pacer, "k", 20).then((t) => {
				order.push(i);
				return t;
			}),
		);
		await advance(30_000);
		expect(await Promise.all(all)).toEqual([0, 0, 3_000, 6_000, 9_000, 12_000, 15_000, 18_000]);
		expect(order).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
	});

	it("keeps keys independent", async () => {
		const pacer = newPacer();
		for (let i = 0; i < 2; i++) await pacer.take("p/a/1", 20, { provider: "p" });
		expect((await pacer.take("p/b/1", 20, { provider: "p" })).waitedMs).toBe(0);
		expect((await pacer.take("p/a/2", 20, { provider: "p" })).waitedMs).toBe(0);
	});

	it("is off for a limit of 0", async () => {
		const pacer = newPacer();
		for (let i = 0; i < 50; i++) expect((await pacer.take("k", 0, { provider: "p" })).waitedMs).toBe(0);
	});

	it("gives a slot back when its send never went out", async () => {
		const pacer = newPacer();
		await pacer.take("k", 20, { provider: "p" });
		const slot = await pacer.take("k", 20, { provider: "p" });
		slot.release();
		slot.release();
		expect((await pacer.take("k", 20, { provider: "p" })).waitedMs).toBe(0);
	});

	it("releasing an earlier slot after a later claim does not let an extra send past the burst", async () => {
		const pacer = newPacer();
		const first = await pacer.take("k", 20, { provider: "p" });
		await pacer.take("k", 20, { provider: "p" });
		first.release();
		const third = at(pacer, "k", 20);
		await advance(3_000);
		expect(await third).toBe(3_000);
	});

	it("sheds a background send that would take the last slot, never a foreground one", async () => {
		const pacer = newPacer();
		const background = { provider: "p", requestPriority: "background" as const };
		await pacer.take("k", 20, background);
		await expect(pacer.take("k", 20, background)).rejects.toMatchObject({ name: "ThroughputShedError" });
		expect((await pacer.take("k", 20, { provider: "p" })).waitedMs).toBe(0);
		await expect(pacer.take("one", 5, background)).rejects.toMatchObject({ name: "ThroughputShedError" });
	});
});

describe("opt-in background pacing", () => {
	const background = {
		provider: "p",
		requestPriority: "background" as const,
		backgroundWaitMs: 6_500,
		maxRetryDelayMs: 1,
	};
	it("waits for a spare slot and lets foreground work overtake it", async () => {
		const pacer = newPacer();
		await at(pacer, "k", 20);
		const pending = pacer.take("k", 20, background);
		await advance(1_000);
		expect(await at(pacer, "k", 20)).toBe(1_000);
		await advance(5_000);
		expect((await pending).waitedMs).toBe(6_000);
		expect(await at(pacer, "k", 20)).toBe(6_000);
	});
	it("applies one budget across repeated claims instead of resetting it", async () => {
		const pacer = newPacer();
		await at(pacer, "k", 20);
		await at(pacer, "k", 20);
		const pending = expect(pacer.take("k", 20, background)).rejects.toMatchObject({ name: "ThroughputShedError" });
		await advance(3_000);
		expect(await at(pacer, "k", 20)).toBe(3_000);
		await advance(3_000);
		await pending;
		expect(vi.getTimerCount()).toBe(0);
	});
	it("never waits on a server block or for a slot that cannot be spared", async () => {
		const pacer = newPacer();
		pacer.throttle("blocked", 2000);
		await expect(pacer.take("blocked", 20, background)).rejects.toMatchObject({ name: "ThroughputShedError" });
		await expect(pacer.take("single", 10, background)).rejects.toMatchObject({ name: "ThroughputShedError" });
		expect(vi.getTimerCount()).toBe(0);
	});
	it("aborts a pending claim without consuming any capacity", async () => {
		const pacer = newPacer();
		await at(pacer, "k", 20);
		const controller = new AbortController();
		const pending = expect(pacer.take("k", 20, { ...background, signal: controller.signal })).rejects.toMatchObject({
			name: "AbortError",
		});
		await advance(500);
		controller.abort();
		await pending;
		expect(await at(pacer, "k", 20)).toBe(500);
		expect(vi.getTimerCount()).toBe(0);
	});
});

describe("waiting", () => {
	it("reports the wait through onCooldownWait and ends it", async () => {
		const pacer = newPacer();
		for (let i = 0; i < 2; i++) await pacer.take("k", 20, { provider: "p" });
		const waits: unknown[] = [];
		const held = pacer.take("k", 20, { provider: "p", onCooldownWait: (w) => waits.push(w) });
		await advance(3_000);
		expect((await held).waitedMs).toBe(3_000);
		expect(waits).toEqual([{ provider: "p", until: START + 3_000 }, undefined]);
	});

	it("ends with the abort error and leaves no slot taken", async () => {
		const pacer = newPacer();
		for (let i = 0; i < 2; i++) await pacer.take("k", 20, { provider: "p" });
		const controller = new AbortController();
		const waits: unknown[] = [];
		const held = pacer.take("k", 20, {
			provider: "p",
			signal: controller.signal,
			onCooldownWait: (w) => waits.push(w),
		});
		const outcome = expect(held).rejects.toMatchObject({ name: "AbortError" });
		await advance(1_000);
		controller.abort();
		await outcome;
		expect(waits.at(-1)).toBeUndefined();
		const next = pacer.take("k", 20, { provider: "p" });
		await advance(2_000);
		expect((await next).waitedMs).toBe(2_000);
	});

	it("rejects at once when already aborted, taking nothing", async () => {
		const pacer = newPacer();
		const controller = new AbortController();
		controller.abort();
		await expect(pacer.take("k", 20, { provider: "p", signal: controller.signal })).rejects.toMatchObject({
			name: "AbortError",
		});
		for (let i = 0; i < 2; i++) expect((await pacer.take("k", 20, { provider: "p" })).waitedMs).toBe(0);
	});
});

describe("a server-imposed block", () => {
	it("holds every waiter for Retry-After, never less, then spreads their release over at most 1 s", async () => {
		const pacer = newPacer();
		pacer.throttle("k", 10_000);
		const times = [0, 1, 2].map(() => at(pacer, "k", 600));
		await advance(9_999);
		await advance(0);
		let early = false;
		void Promise.race(times).then(() => (early = true));
		await advance(0);
		expect(early).toBe(false);
		await advance(1_001);
		const released = await Promise.all(times);
		for (const t of released) {
			expect(t).toBeGreaterThanOrEqual(10_000);
			expect(t).toBeLessThanOrEqual(11_000);
		}
	});

	it("blocks until the reset header's time when no requests remain, and not when some remain", async () => {
		const pacer = newPacer();
		pacer.learn("k", { requestsRemaining: 3, resetAt: START + 30_000 }, false);
		expect(await at(pacer, "k", 600)).toBe(0);
		pacer.learn("k", { requestsRemaining: 0, resetAt: START + 30_000 }, false);
		const held = at(pacer, "k", 600);
		await advance(29_999);
		let done = false;
		void held.then(() => (done = true));
		await advance(0);
		expect(done).toBe(false);
		await advance(1_001);
		expect(await held).toBeGreaterThanOrEqual(30_000);
	});

	it("spreads the remaining requests until the reset, never faster than the configured pace", async () => {
		const pacer = newPacer();
		pacer.learn("k", { requestsRemaining: 5, resetAt: START + 10_000 }, false);
		const times = [0, 1, 2].map(() => at(pacer, "k", 600));
		await advance(10_000);
		expect(await Promise.all(times)).toEqual([0, 2_000, 4_000]);
		// After the reset the configured pace applies again.
		const after = [0, 1, 2].map(() => at(pacer, "k", 600));
		await advance(1_000);
		expect((await Promise.all(after)).map((t) => t - 10_000)).toEqual([0, 0, 0]);
		// A reset that leaves a faster spread than the configured pace changes nothing.
		const fast = newPacer();
		fast.learn("k", { requestsRemaining: 1000, resetAt: Date.now() + 10_000 }, false);
		const quick = [0, 1].map(() => at(fast, "k", 20));
		await advance(3_000);
		expect((await Promise.all(quick)).map((t) => t - 11_000)).toEqual([0, 0]);
	});

	it("uses Retry-After as a floor for the reset header", async () => {
		const pacer = newPacer();
		pacer.learn("k", { requestsRemaining: 0, resetAt: START + 5_000, retryAfterMs: 20_000 }, false);
		const held = at(pacer, "k", 600);
		await advance(21_000);
		expect(await held).toBeGreaterThanOrEqual(20_000);
	});

	it("fails the request unsent when the block outlasts maxRetryDelayMs", async () => {
		const pacer = newPacer();
		pacer.throttle("k", 120_000);
		await expect(pacer.take("k", 600, { provider: "p", maxRetryDelayMs: 60_000 })).rejects.toThrow(
			/asks for 120000ms in total, longer than this request waits \(60000ms\)/,
		);
		// A block that lands during a pace wait: the message reports the total wait it compared, not what is left.
		const slow = newPacer();
		for (let i = 0; i < 2; i++) await slow.take("slow", 20, { provider: "p" });
		const held = slow.take("slow", 20, { provider: "p", maxRetryDelayMs: 60_000 });
		const outcome = expect(held).rejects.toThrow(
			/asks for 63000ms in total, longer than this request waits \(60000ms\)/,
		);
		await advance(1_000);
		slow.block("slow", 62_000);
		await advance(2_000);
		await outcome;
		const unlimited = pacer.take("k", 600, { provider: "p", maxRetryDelayMs: 0 });
		await advance(121_000);
		await unlimited;
	});
});

describe("learning and recovery", () => {
	it("halves the pace on a throttle down to a tenth, and adds a tenth per 5 successes up to full", () => {
		const pacer = newPacer();
		pacer.throttle("k");
		expect(pacer.scale("k")).toBe(0.5);
		for (let i = 0; i < 6; i++) pacer.throttle("k");
		expect(pacer.scale("k")).toBe(0.1);
		for (let i = 0; i < 4; i++) pacer.succeed("k");
		expect(pacer.scale("k")).toBe(0.1);
		pacer.succeed("k");
		expect(pacer.scale("k")).toBe(0.2);
		for (let i = 0; i < 100; i++) pacer.succeed("k");
		expect(pacer.scale("k")).toBe(1);
	});

	it("paces at the throttled scale", async () => {
		const pacer = newPacer();
		pacer.throttle("k");
		const times = [0, 1, 2].map(() => at(pacer, "k", 20));
		await advance(20_000);
		expect(await Promise.all(times)).toEqual([0, 0, 6_000]);
	});

	it("takes a limit header as the pace unless the user set one", async () => {
		const pacer = newPacer();
		pacer.learn("k", { requestsLimit: 6 }, false);
		const learned = [0, 1].map(() => at(pacer, "k", 20));
		await advance(20_000);
		expect(await Promise.all(learned)).toEqual([0, 10_000]);
	});

	it("never lets a higher limit header raise the pace above the configured rate", async () => {
		const pacer = newPacer();
		pacer.learn("k", { requestsLimit: 1_000 }, false);
		const times = [0, 1, 2].map(() => at(pacer, "k", 20));
		await advance(10_000);
		expect(await Promise.all(times)).toEqual([0, 0, 3_000]);
	});

	it("keeps the user's limit over a limit header", async () => {
		const explicit = newPacer();
		explicit.learn("k", { requestsLimit: 6 }, true);
		const times = [0, 1].map(() => at(explicit, "k", 20, { explicit: true }));
		await advance(5_000);
		expect(await Promise.all(times)).toEqual([0, 0]);
	});

	it("ignores multi-hour and daily reset horizons for per-request GCRA pacing", async () => {
		const pacer = newPacer();
		// Gateway sends 20h daily quota window (remaining = 2, limit = 50) on a 200 OK.
		pacer.learn("k", { requestsLimit: 50, requestsRemaining: 2, resetAt: START + 20 * 3_600_000 }, false);
		const times = [0, 1, 2].map(() => at(pacer, "k", 20));
		await advance(3_000);
		expect(await Promise.all(times)).toEqual([0, 0, 3_000]);
	});

	it("enforces maxRetryDelayMs on unblocked GCRA waits instead of sleeping past the cap", async () => {
		const pacer = newPacer();
		// 1 RPM throttled to 0.5 scale = 120,000 ms interval (burst 1), unblocked GCRA wait.
		pacer.throttle("k");
		await pacer.take("k", 1, { provider: "p" });
		await expect(pacer.take("k", 1, { provider: "p", maxRetryDelayMs: 60_000 })).rejects.toThrow(
			/Rate limited: p asks for 120000ms in total, longer than this request waits \(60000ms\)/,
		);
	});
});

describe("when the store fails", () => {
	it("falls back to in-memory pacing and warns once", async () => {
		const warn = vi.fn();
		const broken = () => {
			throw new Error("db locked");
		};
		const store = { ...memoryPacingStore(), claim: broken, state: broken };
		const pacer = new RequestPacer(
			() => store,
			Date.now,
			() => 0,
			warn,
		);
		for (let i = 0; i < 2; i++) expect((await pacer.take("k", 20, { provider: "p" })).waitedMs).toBe(0);
		const third = at(pacer, "k", 20);
		await advance(3_000);
		expect(await third).toBe(3_000);
		expect(warn).toHaveBeenCalledTimes(1);
	});

	it("retries a claim another process's lock keeps out on the shared store instead of pacing it in memory", async () => {
		const warn = vi.fn();
		const backing = memoryPacingStore();
		let busyOnce = true;
		const store = {
			...backing,
			claim(input: Parameters<typeof backing.claim>[0]) {
				if (busyOnce) {
					busyOnce = false;
					throw Object.assign(new Error("database is locked"), { errcode: 5 });
				}
				return backing.claim(input);
			},
		};
		const pacer = new RequestPacer(
			() => store,
			Date.now,
			() => 0,
			warn,
		);
		const taking = pacer.take("k", 20, { provider: "p" });
		await advance(10);
		await taking;
		// The busy claim never reached the memory fallback: the one slot is on the shared store.
		expect(backing.keys()).toEqual(["k"]);
		expect(warn).not.toHaveBeenCalled();
	});
});
