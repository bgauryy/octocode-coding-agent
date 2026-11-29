import { providers } from "@opencode-ai/models/snapshot";
import { describe, expect, it } from "vitest";
import { diffOverrides } from "../scripts/generate-models/override-diff.ts";
import { processGoogleModels } from "../scripts/generate-models/processors.ts";
import { buildProviderCatalog } from "../scripts/generate-models/provider-catalog.ts";
import type { ModelsDevCatalog } from "../scripts/generate-models/types.ts";
import { applyUpstreamCorrections } from "../scripts/generate-models/upstream-corrections.ts";

const snapshot = providers as unknown as ModelsDevCatalog;

/** The installed snapshot through the generator's Google processor and correction step (the network-free part). */
describe("hand-curated overrides through the generator path", () => {
	it("win over the models.dev value and appear in the diff", () => {
		const models = processGoogleModels(snapshot);
		const before = structuredClone(models);
		const listed = snapshot.google?.models?.["gemini-3.1-flash-lite-image"]?.cost;
		const loaded = models.find((m) => m.provider === "google" && m.id === "gemini-3.1-flash-lite-image");
		// models.dev lists no cached-input price for the model; the correction supplies the documented one.
		expect(listed?.cache_read).toBeUndefined();
		expect(loaded?.cost.cacheRead).toBe(0);

		applyUpstreamCorrections(models);

		const corrected = models.find((m) => m.provider === "google" && m.id === "gemini-3.1-flash-lite-image");
		expect(corrected?.cost.cacheRead).toBe(0.025);
		expect(corrected?.cost.input).toBe(loaded?.cost.input);
		expect(diffOverrides(before, models)).toContain("google/gemini-3.1-flash-lite-image: cost.cacheRead: 0 -> 0.025");
	});
});

describe("named unsupported providers", () => {
	const reason = (id: string) => buildProviderCatalog(snapshot).find((entry) => entry.id === id)?.unsupported;

	it("gives cohere the SDK that no adapter speaks", () => {
		expect(reason("cohere")).toBe("It needs the @ai-sdk/cohere SDK, which no Octocode adapter speaks.");
	});

	it("gives databricks the variable its base URL needs", () => {
		expect(reason("databricks")).toBe("base URL needs DATABRICKS_HOST");
	});
});
