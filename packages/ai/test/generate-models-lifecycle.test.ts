import { describe, expect, it } from "vitest";
import { applyLifecycleMetadata } from "../scripts/generate-models/lifecycle.ts";
import { processGoogleModels } from "../scripts/generate-models/processors.ts";
import type { ModelsDevModel } from "../scripts/generate-models/types.ts";
import type { Api, Model } from "../src/types.ts";

const listing = (id: string, extra: Partial<ModelsDevModel> = {}): ModelsDevModel => ({
	id,
	name: id,
	tool_call: true,
	reasoning: true,
	limit: { context: 1_048_576, output: 65_536 },
	cost: { input: 1, output: 2 },
	...extra,
});

const chat = (provider: string, id: string): Model<Api> => ({
	id,
	name: id,
	api: "anthropic-messages",
	provider,
	baseUrl: "https://example.test",
	reasoning: true,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 1000,
	maxTokens: 100,
});

describe("Gemini -latest aliases", () => {
	it("take their own models.dev price instead of a hard-coded target's", () => {
		const models = processGoogleModels({
			google: {
				models: {
					"gemini-flash-latest": listing("gemini-flash-latest", { cost: { input: 0.75, output: 3.75 } }),
					"gemini-flash-lite-latest": listing("gemini-flash-lite-latest", { cost: { input: 0.3, output: 2.5 } }),
					"gemini-3.5-flash": listing("gemini-3.5-flash", { cost: { input: 1.5, output: 9 } }),
					"gemini-3.1-flash-lite": listing("gemini-3.1-flash-lite", { cost: { input: 0.25, output: 1.5 } }),
				},
			},
			"google-vertex": {
				models: {
					"gemini-flash-latest": listing("gemini-flash-latest", { cost: { input: 0.75, output: 3.75 } }),
					"gemini-3.5-flash": listing("gemini-3.5-flash", { cost: { input: 1.5, output: 9 } }),
				},
			},
		});
		const price = (provider: string, id: string) => {
			const model = models.find((m) => m.provider === provider && m.id === id);
			return [model?.cost.input, model?.cost.output];
		};
		expect(price("google", "gemini-flash-latest")).toEqual([0.75, 3.75]);
		expect(price("google", "gemini-flash-lite-latest")).toEqual([0.3, 2.5]);
		expect(price("google-vertex", "gemini-flash-latest")).toEqual([0.75, 3.75]);
	});
});

describe("applyLifecycleMetadata", () => {
	it("records a deprecated status from the models.dev listing", () => {
		const model = chat("anthropic", "claude-sonnet-4-5");
		applyLifecycleMetadata(model, listing(model.id, { status: "deprecated" }));
		expect(model.status).toBe("deprecated");
	});

	it("leaves beta and current models without a status", () => {
		const beta = chat("google", "x-preview");
		applyLifecycleMetadata(beta, listing("x-preview", { status: "beta" }));
		const current = chat("google", "y");
		applyLifecycleMetadata(current, listing("y"));
		expect(beta.status).toBeUndefined();
		expect(current.status).toBeUndefined();
	});

	it("marks models the vendor retired but models.dev still lists as current", () => {
		for (const [provider, id] of [
			["google", "gemini-2.5-pro"],
			["google", "gemini-2.5-flash"],
			["google-vertex", "gemini-2.5-pro"],
			["google-vertex", "gemini-2.5-flash"],
			["anthropic", "claude-opus-4-5"],
			["anthropic", "claude-opus-4-5-20251101"],
		] as const) {
			const model = chat(provider, id);
			applyLifecycleMetadata(model, listing(id));
			expect(model.status, `${provider}/${id}`).toBe("deprecated");
		}
		for (const [provider, id] of [
			["google", "gemini-4-neon"],
			["google", "gemini-4-hydrogen"],
			["google-vertex", "gemini-4-neon"],
			["google-vertex", "gemini-4-hydrogen"],
		] as const) {
			const model = chat(provider, id);
			applyLifecycleMetadata(model, listing(id));
			expect(model.status, `${provider}/${id}`).toBeUndefined();
		}
	});

	it("records PDF input from the listing's input modalities", () => {
		const pdf = chat("google", "a");
		applyLifecycleMetadata(pdf, listing("a", { modalities: { input: ["text", "image", "pdf"], output: ["text"] } }));
		const text = chat("google", "b");
		applyLifecycleMetadata(text, listing("b", { modalities: { input: ["text", "image"], output: ["text"] } }));
		expect(pdf.pdfInput).toBe(true);
		expect(text.pdfInput).toBeUndefined();
	});
});
