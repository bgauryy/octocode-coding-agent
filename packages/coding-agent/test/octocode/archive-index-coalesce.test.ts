import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createCoalescer } from "../../src/octocode/history/index/coalesce.ts";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("coalesced segment syncs", () => {
	it("a burst of writes starts one sync that carries every path", async () => {
		const run = vi.fn(async (_items: string[]) => undefined);
		const queue = createCoalescer(run, 200);
		for (let n = 0; n < 25; n++) queue.add(`seg-${n}`);
		expect(run).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(250);
		expect(run).toHaveBeenCalledTimes(1);
		expect(run.mock.calls[0][0]).toHaveLength(25);
	});

	it("never runs two syncs at once: paths added during a run form the next one, after it", async () => {
		let release: () => void = () => undefined;
		let active = 0;
		let overlap = 0;
		const runs: string[][] = [];
		const queue = createCoalescer(async (items: string[]) => {
			active++;
			overlap = Math.max(overlap, active);
			runs.push(items);
			await new Promise<void>((resolve) => (release = resolve));
			active--;
		}, 100);
		queue.add("a");
		await vi.advanceTimersByTimeAsync(150);
		queue.add("b");
		queue.add("c");
		await vi.advanceTimersByTimeAsync(500);
		expect(runs).toEqual([["a"]]);
		release();
		await vi.advanceTimersByTimeAsync(150);
		expect(runs).toEqual([["a"], ["b", "c"]]);
		release();
		await vi.advanceTimersByTimeAsync(10);
		expect(overlap).toBe(1);
	});

	it("flush runs what is queued now and waits for it; a failed run is dropped, not retried in a loop", async () => {
		const run = vi.fn(async (_items: string[]) => {
			throw new Error("index busy");
		});
		const queue = createCoalescer(run, 10_000);
		queue.add("x");
		await queue.flush();
		expect(run).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(run).toHaveBeenCalledTimes(1);
	});
});
