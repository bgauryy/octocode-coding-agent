import type { Model } from "@octocodeai/octocode-ai";
import { describe, expect, it } from "vitest";
import { catalogListings, indexCatalog, listedCost } from "../src/core/model-catalog/index-shape.ts";
import { type BundledModelsDevSource, catalogUpdates } from "../src/core/model-catalog/merge.ts";

/**
 * Which fetched models.dev prices the catalog takes. A price is per million tokens and never negative; a newer listing
 * that zeroes or negates a rate the bundled data prices keeps the bundled price, so a bad listing never makes a paid
 * model look free (or pay back) to routing and the cost meter.
 */
const bundled: Model<"anthropic-messages"> = {
	id: "claude-opus-5-5",
	name: "Claude Opus 5.5",
	api: "anthropic-messages",
	provider: "anthropic",
	baseUrl: "https://api.anthropic.com",
	reasoning: true,
	input: ["text", "image"],
	cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
	contextWindow: 1_000_000,
	maxTokens: 128_000,
};

const source: BundledModelsDevSource = {
	generatedAt: Date.parse("2026-11-01"),
	sources: { anthropic: { listing: "anthropic", excluded: [] } },
};

/** A listing of the bundled model and one new sibling, both changed after the bundled data was taken. */
const api = (cost: Record<string, number>, newCost: Record<string, number> = cost) => ({
	anthropic: {
		models: Object.fromEntries(
			[
				["claude-opus-5-5", cost, "2026-09-01"],
				["claude-opus-6", newCost, "2026-11-20"],
			].map(([id, price, released]) => [
				id,
				{
					tool_call: true,
					reasoning: true,
					family: "claude-opus",
					modalities: { input: ["text", "image"], output: ["text"] },
					limit: { context: 1_000_000, output: 128_000 },
					cost: price,
					release_date: released,
					last_updated: "2026-11-20",
				},
			]),
		),
	},
});

const updatesFor = (json: unknown) =>
	catalogUpdates("anthropic", [bundled], catalogListings(indexCatalog(json, Date.now())), source);
/** The bundled model's price after the update: its replacement's when one was made. */
const priceAfter = (json: unknown) => (updatesFor(json).replaced.get(bundled.id) ?? bundled).cost;

describe("fetched model prices", () => {
	it("replace the bundled price when every rate is a real price", () => {
		expect(priceAfter(api({ input: 4, output: 20, cache_read: 0.4, cache_write: 5 }))).toEqual({
			input: 4,
			output: 20,
			cacheRead: 0.4,
			cacheWrite: 5,
		});
	});

	it.each([
		["output 0", { input: 4, output: 0 }],
		["input 0", { input: 0, output: 20 }],
		["a negative output", { input: 4, output: -20 }],
		["a negative input", { input: -4, output: 30 }],
		["a negative cache read", { input: 4, output: 20, cache_read: -0.4 }],
		["cache writes zeroed", { input: 4, output: 20, cache_read: 0.4, cache_write: 0 }],
	])("keep the bundled price when the newer listing has %s", (_case, cost) => {
		expect(priceAfter(api(cost))).toEqual(bundled.cost);
	});

	it.each([
		["a negative output", { input: 6, output: -30 }],
		["a negative cache read", { input: 6, output: 30, cache_read: -1 }],
		["output 0", { input: 6, output: 0 }],
	])("never add a new model whose listing has %s", (_case, cost) => {
		const added = updatesFor(api({ input: 5, output: 25 }, cost)).added.map((model) => model.id);
		expect(added).not.toContain("claude-opus-6");
	});

	it("never take a negative listed price into the index", () => {
		const index = indexCatalog(api({ input: 5, output: -25 }), Date.now());
		expect(listedCost(index, "anthropic", "claude-opus-5-5")).toBeUndefined();
	});
});
