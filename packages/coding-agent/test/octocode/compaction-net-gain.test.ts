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

	it("charges restored content, and prices reads of a model that lists no cache-read rate as uncached input", () => {
		expect(doneGain({ ...input, restoredTokens: 10_000 }).freed).toBe(16_000);
		// The bill charges unlisted cache reads at the input rate (`calculateCost`), so the saving follows it.
		const unlistedReads = { ...model, cost: { ...model.cost, cacheRead: 0 } };
		expect(doneGain({ ...input, model: unlistedReads }).estSaving).toBeCloseTo(
			doneGain({ ...input, cached: false }).estSaving,
		);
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

	it("charges the checkpoint rewrite at the configured history write lifetime", () => {
		const short = doneGain({ ...input, expectedRequests: 18 });
		const long = doneGain({
			...input,
			expectedRequests: 18,
			historyWriteTier: "1h",
		});
		expect(short.pays).toBe(true);
		expect(long.estCost - short.estCost).toBeCloseTo(14_000 * (2 - 1.25));
		expect(long.pays).toBe(false);
	});

	it("uses the after-request tier to decide whether rewriting carries a separate charge", () => {
		const tiered = {
			...model,
			cost: {
				...model.cost,
				cacheWrite: 0,
				tiers: [{ inputTokensAbove: 20_000, input: 2, output: 10, cacheRead: 0.2, cacheWrite: 2.5 }],
			},
		};
		const gain = doneGain({ ...input, model: tiered });
		expect(gain.estCost).toBeCloseTo(50_000 * 0.2 + 4_000 * 10 + 14_000 * (2.5 - 0.2));
	});
});
