import { describe, expect, it } from "vitest";
import type { Model, Api } from "@octocodeai/octocode-ai";
import { doneGain } from "../../src/octocode/compaction/done-gain.ts";

const model = { cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 } } as Model<Api>;
const input = { model, tokens: 50_000, fixedTokens: 10_000, keepTokens: 10_000, cached: true, expectedRequests: 15 };

describe("net compaction economics", () => {
	it("rejects a checkpoint whose gross saving hides the summary it adds back", () => {
		const gain = doneGain(input);
		expect(gain.freed).toBe(26_000);
		expect(gain.estSaving).toBeCloseTo(2600);
		expect(gain.pays).toBe(false);
	});

	it("charges restored content and preserves known zero cached-read prices", () => {
		expect(doneGain({ ...input, restoredTokens: 10_000 }).freed).toBe(16_000);
		const freeReads = { ...model, cost: { ...model.cost, cacheRead: 0 } };
		expect(doneGain({ ...input, model: freeReads }).estSaving).toBe(0);
	});

	it("prices both complete requests across context tiers", () => {
		const tiered = {
			...model,
			cost: {
				...model.cost,
				tiers: [{ inputTokensAbove: 30_000, input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }],
			},
		};
		expect(doneGain({ ...input, model: tiered }).estSaving).toBeCloseTo(7600);
	});
});
