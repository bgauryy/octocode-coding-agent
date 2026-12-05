import { describe, expect, it } from "vitest";
import type { ModelPriceSource } from "../../src/core/cache-stats.ts";
import { deriveRequests, prepare, type Entry } from "../../src/octocode/profiler/index.ts";

const catalog = (minTokens?: number): ModelPriceSource => ({
	getModel: () => ({
		cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 0 },
		...(minTokens ? { promptCache: { minTokens } } : {}),
	}),
});

/** One uncached request of `input` prompt tokens. */
function entries(input: number): Entry[] {
	const at = Date.parse("2026-12-05T10:00:00Z");
	const iso = (ms: number) => new Date(at + ms).toISOString();
	return [
		{ id: "e0", parentId: null, timestamp: iso(0), type: "session", cwd: "/x" },
		{
			id: "e1",
			parentId: "e0",
			timestamp: iso(1000),
			type: "message",
			message: { role: "system", content: "b".repeat(800), sections: { environment: "e" }, toolsAdded: [] },
		},
		{
			id: "e2",
			parentId: "e1",
			timestamp: iso(2000),
			type: "message",
			message: { role: "user", content: "hi" },
		},
		{
			id: "e3",
			parentId: "e2",
			timestamp: iso(3000),
			type: "message",
			message: {
				role: "assistant",
				content: "a".repeat(40),
				provider: "p",
				model: "m",
				timestamp: at + 3000,
				durationMs: 500,
				usage: { input, output: 10, cacheRead: 0, cacheWrite: 0 },
			},
		},
	] as Entry[];
}

const tooShort = (input: number, models: ModelPriceSource) =>
	deriveRequests(entries(input), { agentId: "a", models })[0].layers.every((layer) => layer.state === "too-short");

describe("a request is too short to cache under the model's catalog minimum", () => {
	it("follows promptCache.minTokens", () => {
		expect(tooShort(2500, catalog(3000))).toBe(true);
		expect(tooShort(3500, catalog(3000))).toBe(false);
	});

	it("uses 1024 for a model that lists none", () => {
		expect(tooShort(900, catalog())).toBe(true);
		expect(tooShort(1100, catalog())).toBe(false);
	});
});
