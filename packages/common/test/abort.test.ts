import { afterEach, describe, expect, it, vi } from "vitest";
import { createTimeoutSignal, withTimeoutSignal } from "../src/abort.ts";

afterEach(() => vi.useRealTimers());

describe("createTimeoutSignal", () => {
	it("aborts with a TimeoutError DOMException after ms", () => {
		vi.useFakeTimers();
		const { signal, clear } = createTimeoutSignal(1_000);
		expect(vi.getTimerCount()).toBe(1);
		vi.advanceTimersByTime(999);
		expect(signal.aborted).toBe(false);
		vi.advanceTimersByTime(1);
		expect(signal.aborted).toBe(true);
		expect(signal.reason).toBeInstanceOf(DOMException);
		expect((signal.reason as DOMException).name).toBe("TimeoutError");
		clear();
	});

	it("uses custom timeoutReason when provided", () => {
		vi.useFakeTimers();
		const custom = new Error("custom timeout");
		const { signal, clear } = createTimeoutSignal(500, undefined, () => custom);
		vi.advanceTimersByTime(500);
		expect(signal.aborted).toBe(true);
		expect(signal.reason).toBe(custom);
		clear();
	});

	it("propagates parent.reason immediately for a pre-aborted parent without scheduling a timer", () => {
		vi.useFakeTimers();
		const parent = new AbortController();
		const reason = new Error("already cancelled");
		parent.abort(reason);
		const { signal, clear } = createTimeoutSignal(10_000, parent.signal);
		expect(signal.aborted).toBe(true);
		expect(signal.reason).toBe(reason);
		expect(vi.getTimerCount()).toBe(0);
		clear();
	});

	it("propagates parent.reason and clears timer on mid-flight parent abort", () => {
		vi.useFakeTimers();
		const parent = new AbortController();
		const reason = new Error("user stopped");
		const { signal, clear } = createTimeoutSignal(10_000, parent.signal);
		expect(vi.getTimerCount()).toBe(1);
		parent.abort(reason);
		expect(signal.aborted).toBe(true);
		expect(signal.reason).toBe(reason);
		expect(vi.getTimerCount()).toBe(0);
		clear();
	});

	it("clears both timer and parent listener on clear()", () => {
		vi.useFakeTimers();
		const parent = new AbortController();
		const added = vi.spyOn(parent.signal, "addEventListener");
		const removed = vi.spyOn(parent.signal, "removeEventListener");
		const { signal, clear } = createTimeoutSignal(1_000, parent.signal);
		expect(vi.getTimerCount()).toBe(1);
		clear();
		expect(vi.getTimerCount()).toBe(0);
		expect(removed).toHaveBeenCalledWith("abort", added.mock.calls[0][1]);
		vi.advanceTimersByTime(5_000);
		expect(signal.aborted).toBe(false);
	});
});

describe("withTimeoutSignal", () => {
	it("clears the timer immediately on fast resolution", async () => {
		vi.useFakeTimers();
		const result = await withTimeoutSignal(30_000, undefined, async (signal) => {
			expect(signal.aborted).toBe(false);
			expect(vi.getTimerCount()).toBe(1);
			return "ok";
		});
		expect(result).toBe("ok");
		expect(vi.getTimerCount()).toBe(0);
	});

	it("clears the timer immediately when fn rejects", async () => {
		vi.useFakeTimers();
		await expect(
			withTimeoutSignal(30_000, undefined, async () => {
				expect(vi.getTimerCount()).toBe(1);
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(vi.getTimerCount()).toBe(0);
	});
});
