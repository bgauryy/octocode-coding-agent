import { providers } from "@opencode-ai/models/snapshot";
import { describe, expect, it } from "vitest";
import { buildProviderCatalog } from "../scripts/generate-models/provider-catalog.ts";

const catalog = buildProviderCatalog(providers);
const PLACEHOLDER = /\$\{[^}]*\}|\$[A-Z_]+/;

describe("the provider classifier on the installed models.dev snapshot", () => {
	it("classifies every provider the snapshot lists, once", () => {
		const ids = catalog.map((entry) => entry.id);
		expect(new Set(ids).size).toBe(ids.length);
		expect(ids.sort()).toEqual(Object.keys(providers).sort());
	});

	it("never offers a base URL with an unresolved placeholder", () => {
		for (const entry of catalog) {
			if (entry.api) expect(entry.baseUrl ?? "", entry.id).not.toMatch(PLACEHOLDER);
		}
	});

	it("gives every unsupported provider a reason and no API, and every supported one an API and no reason", () => {
		for (const entry of catalog) {
			if (entry.unsupported) {
				expect(entry.unsupported.length, entry.id).toBeGreaterThan(0);
				expect(entry.api, entry.id).toBeUndefined();
			} else {
				expect(entry.api, entry.id).toBeTruthy();
			}
		}
	});

	it("names the variables of each placeholder URL it refuses", () => {
		for (const [id, provider] of Object.entries(providers)) {
			const variables = [...(provider.api ?? "").matchAll(/\$\{([A-Za-z0-9_]+)\}/g)].map((match) => match[1]);
			const entry = catalog.find((candidate) => candidate.id === id)!;
			if (variables.length === 0 || entry.builtin) continue;
			expect(entry.unsupported, id).toBe(`base URL needs ${variables.join(", ")}`);
		}
	});

	it("keeps most of the snapshot selectable or built in", () => {
		const usable = catalog.filter((entry) => !entry.unsupported).length;
		expect(usable / catalog.length).toBeGreaterThan(0.8);
	});
});

describe("alias resolution", () => {
	// models.dev's `canonical_model_id` links a listing to its model's identity ("google/gemini-3.1-pro-preview" for
	// gemini-pro-latest) but only some aliases carry it, and the Flash -latest aliases are priced apart from the model
	// a link would suggest. The generator therefore prices every alias from its own listing; that behavior is covered by
	// test/generate-models-lifecycle.test.ts ("Gemini -latest aliases" > "take their own models.dev price instead of a
	// hard-coded target's"). This checks the snapshot's own links agree with it.
	const google = providers.google?.models ?? {};
	const aliases = Object.keys(google).filter((id) => id.endsWith("-latest"));

	it("lists each Gemini -latest alias with its own price", () => {
		expect(aliases.length).toBeGreaterThan(0);
		for (const id of aliases) expect(google[id]?.cost?.input, id).toBeGreaterThan(0);
	});

	it("links an alias that has a canonical id to a model the same provider lists, at the same price", () => {
		for (const id of aliases) {
			const canonical = google[id]?.canonical_model_id;
			if (!canonical) continue;
			const target = google[canonical.replace(/^google\//, "")];
			expect(target, `${id} -> ${canonical}`).toBeDefined();
			expect(google[id]?.cost?.input, id).toBe(target?.cost?.input);
			expect(google[id]?.cost?.output, id).toBe(target?.cost?.output);
		}
	});
});
