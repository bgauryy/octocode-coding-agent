import { Value } from "typebox/value";
import { describe, expect, it } from "vitest";
import { applyPromptCacheMetadata, promptCacheMinTokens } from "../scripts/generate-models/metadata.ts";
import { ModelPromptCacheSchema } from "../src/providers/model-schema.ts";
import type { Api, Model } from "../src/types.ts";

const model = (provider: string, api: Api, id: string): Model<Api> =>
	({
		id,
		name: id,
		provider,
		api,
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 1 },
		contextWindow: 100_000,
		maxTokens: 1000,
	}) as Model<Api>;

describe("prompt cache minimum in the catalog", () => {
	it("accepts a positive minTokens next to the lifetimes and rejects zero", () => {
		expect(Value.Check(ModelPromptCacheSchema, { short: 300, long: 3600, minTokens: 2048 })).toBe(true);
		expect(Value.Check(ModelPromptCacheSchema, { minTokens: 0 })).toBe(false);
		expect(Value.Check(ModelPromptCacheSchema, { minTokens: 1.5 })).toBe(false);
	});

	// Anthropic and Google document these per model; any other model lists none and readers apply their default.
	it.each([
		["claude-opus-5", 512],
		["claude-sonnet-5-5", 512],
		["claude-haiku-5-5", 512],
		["anthropic.claude-fable-5-1", 512],
		["claude-mythos-5-1", 512],
		["anthropic/claude-opus-5.5", 512],
		["claude-mythos-preview", 2048],
		["anthropic/claude-opus-4.7", 2048],
		["claude-3-5-haiku-20241022", 2048],
		["anthropic/claude-opus-4.5", 4096],
		["claude-opus-4-6", 4096],
		["claude-haiku-4.5", 4096],
		["gemini-4-carbon", 4096],
		["google/gemini-3.8-flash", 4096],
		["gemini-3.1-pro-preview", 4096],
		["gemini-2.5-pro", 2048],
		["gemini-2.5-flash", 2048],
		["us.anthropic.claude-haiku-4-5-20251001-v1:0", 4096],
		["claude-opus-4-1", undefined],
		["claude-opus-4.8", undefined],
		["claude-sonnet-5", undefined],
		["gpt-6-sol", undefined],
	])("%s documents a minimum of %s tokens", (id, tokens) => {
		expect(promptCacheMinTokens(id)).toBe(tokens);
	});

	it("adds the minimum to models that document one, keeping declared lifetimes", () => {
		const gemini = model("google", "google-generative-ai", "gemini-2.5-pro");
		applyPromptCacheMetadata(gemini);
		expect(gemini.promptCache).toEqual({ minTokens: 2048 });

		const haiku = model("anthropic", "anthropic-messages", "claude-haiku-4-5");
		applyPromptCacheMetadata(haiku);
		expect(haiku.promptCache).toEqual({ short: 300, long: 3600, minTokens: 4096 });
	});

	it("leaves a model that documents none without a promptCache", () => {
		const other = model("openai", "openai-responses", "gpt-6-sol");
		applyPromptCacheMetadata(other);
		expect(other.promptCache).toBeUndefined();
	});
});
