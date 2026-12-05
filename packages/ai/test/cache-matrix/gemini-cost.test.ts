/**
 * Gemini (Google implicit caching) across turns: the request keeps its prefix as the conversation grows, and the usage
 * Google reports for the cached part is billed at the model's cache-read price, or at the input rate when the catalog
 * lists none. Nothing is sent: requests are captured by the matrix wire helper and usage is scripted metadata.
 */
import { describe, expect, it } from "vitest";
import { activeRates, calculateCost } from "../../src/models.ts";
import { normalizeGoogleUsage } from "../../src/api/ai-sdk/google-usage.ts";
import type { Model } from "../../src/types.ts";
import { expectAppend } from "./compare.ts";
import { assistant, transcript, user } from "./transcripts.ts";
import { WIRE_CASES, wireRequest } from "./wire.ts";

const NOW = Date.parse("2027-01-15T00:00:00Z");
const google = WIRE_CASES.find((entry) => entry.id === "google")!;
const model = google.model() as Model<"google-generative-ai">;

/** What Google reports per turn: the prompt grows, and the part shared with the last turn is the cached count. */
const TURNS = [
	{ promptTokenCount: 10_000, cachedContentTokenCount: 0, candidatesTokenCount: 200 },
	{ promptTokenCount: 10_400, cachedContentTokenCount: 10_000, candidatesTokenCount: 300 },
	{ promptTokenCount: 11_000, cachedContentTokenCount: 10_400, candidatesTokenCount: 100 },
];

describe("Gemini implicit caching", () => {
	it("keeps the prefix and sends no cache field over three turns", async () => {
		const turn1 = [user("one", 1)];
		const turn2 = [...turn1, assistant(model, 2, "ok"), user("two", 3)];
		const turn3 = [...turn2, assistant(model, 4, "ok"), user("three", 5)];
		const wires = [];
		for (const messages of [turn1, turn2, turn3]) wires.push(await wireRequest(google, transcript(messages)));
		expectAppend(google, wires[0], wires[1]);
		expectAppend(google, wires[1], wires[2]);
		for (const wire of wires) expect(wire.body).not.toMatch(/cache/i);
	});

	it("bills the cached tokens at the model's cache-read price", () => {
		const rates = activeRates(model.cost, NOW);
		expect(rates.cacheRead).toBeGreaterThan(0);
		expect(rates.cacheRead).toBeLessThan(rates.input);
		for (const metadata of TURNS) {
			const usage = normalizeGoogleUsage(metadata);
			const cost = calculateCost(model, usage, NOW);
			expect(usage.cacheRead).toBe(metadata.cachedContentTokenCount);
			expect(usage.input).toBe(metadata.promptTokenCount - metadata.cachedContentTokenCount);
			expect(cost.cacheRead).toBeCloseTo((rates.cacheRead * metadata.cachedContentTokenCount) / 1e6, 12);
			expect(cost.input).toBeCloseTo((rates.input * usage.input) / 1e6, 12);
		}
	});

	it("bills cached tokens at the input rate when the model lists no cache price", () => {
		const unpriced = { ...model, cost: { input: 2, output: 8, cacheRead: 0, cacheWrite: 0 } };
		const usage = normalizeGoogleUsage(TURNS[2]);
		const cost = calculateCost(unpriced, usage, NOW);
		expect(cost.cacheRead).toBeCloseTo((2 * 10_400) / 1e6, 12);
		expect(cost.total).toBeCloseTo(cost.input + cost.output + cost.cacheRead, 12);
	});
});
