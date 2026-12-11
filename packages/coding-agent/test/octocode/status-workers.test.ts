import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
	writers: [] as unknown[],
}));

vi.mock("../../../db/src/api.ts", () => ({ dbWriterStats: () => state.writers }));

import { workersLine } from "../../src/octocode/status-workers.ts";

const writer = (overrides: Record<string, unknown>) => ({
	role: "coordination",
	mode: "worker",
	pending: 0,
	restarts: 0,
	inlineRuns: 0,
	inlineMs: 0,
	inlineMaxMs: 0,
	inlineRefused: 0,
	...overrides,
});

describe("/status workers line", () => {
	beforeEach(() => {
		state.writers = [];
	});

	it("says when nothing started", () => {
		expect(workersLine()).toBe("Workers: none started");
	});

	it("names writers that serve from workers", () => {
		state.writers = [writer({ pending: 2 }), writer({ role: "mirror" })];
		expect(workersLine()).toBe("Workers: database writer in a worker (2 pending); transcript writer in a worker");
	});

	it("shows a writer that fell back to the main thread, with why and how long it ran", () => {
		state.writers = [
			writer({ role: "mirror", mode: "inline", fallback: "load-failed", inlineRuns: 4, inlineMs: 90, inlineMaxMs: 40 }),
		];
		expect(workersLine()).toBe(
			"Workers: transcript writer on the main thread (its worker did not load; 4 on this thread, 90 ms in all, longest 40 ms)",
		);
	});

	it("counts work refused as too large for the main thread", () => {
		state.writers = [writer({ role: "mirror", mode: "inline", fallback: "crashed", inlineRefused: 2 })];
		const line = workersLine();
		expect(line).toContain("refused 2 too large for this thread");
	});
});
