import { expect, it } from "vitest";
import type { ProviderConfig } from "../src/core/features/types/provider.ts";
import { applyFeature } from "../src/core/provider-composer/models.ts";

it("keeps per-level sampling on registered chat models and uses each non-chat API", () => {
	const shared = {
		input: ["text"] as ("text" | "image")[],
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	};
	const provider: ProviderConfig = {
		api: "openai-completions",
		baseUrl: "https://example.test",
		models: [
			{
				...shared,
				id: "chat",
				name: "Chat",
				reasoning: true,
				contextWindow: 4096,
				maxTokens: 1024,
				samplingParamsByThinkingLevel: { high: { temperature: 0.3 } },
			},
			{ ...shared, type: "image", id: "image", name: "Image", api: "custom-image", output: ["image"] },
			{ ...shared, type: "classifier", id: "score", name: "Score", api: "custom-classifier", contextWindow: 512 },
		],
	};
	const models = applyFeature("custom", [], provider);
	expect(models.map((model) => model.api)).toEqual(["openai-completions", "custom-image", "custom-classifier"]);
	expect(models[0]).toMatchObject({ samplingParamsByThinkingLevel: { high: { temperature: 0.3 } } });
	expect(models.every((model) => model.provider === "custom" && model.baseUrl === provider.baseUrl)).toBe(true);
});
