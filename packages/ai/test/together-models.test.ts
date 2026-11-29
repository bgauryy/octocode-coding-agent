import { afterEach, describe, expect, it } from "vitest";
import { getTogetherCompat, getTogetherThinkingLevelMap } from "../scripts/generate-models/thinking-levels.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import { providerModel } from "./provider-models.ts";
import { findEnvKeys, getEnvApiKey } from "../src/env-api-keys.ts";

const originalTogetherApiKey = process.env.TOGETHER_API_KEY;

afterEach(() => {
	if (originalTogetherApiKey === undefined) {
		delete process.env.TOGETHER_API_KEY;
	} else {
		process.env.TOGETHER_API_KEY = originalTogetherApiKey;
	}
});

describe("Together models", () => {
	it("registers the default Kimi K3 model via OpenAI-compatible Chat Completions API", () => {
		const model = getBuiltinModel("together", "moonshotai/Kimi-K3");

		expect(model).toBeDefined();
		expect(model.api).toBe("openai-completions");
		expect(model.provider).toBe("together");
		expect(model.baseUrl).toBe("https://api.together.ai/v1");
		expect(model.reasoning).toBe(true);
		expect(model.thinkingLevelMap).toEqual({ minimal: null, low: null, medium: null });
		expect(model.input).toEqual(["text", "image"]);
		// Window, output limit and prices come from the hydrated catalog, which a refresh rewrites: check they are
		// usable, not their current values.
		expect(model.contextWindow).toBeGreaterThan(0);
		expect(model.maxTokens).toBeGreaterThan(0);
		expect(model.maxTokens).toBeLessThanOrEqual(model.contextWindow);
		expect(model.cost.input).toBeGreaterThan(0);
		expect(model.cost.output).toBeGreaterThan(0);
		expect(model.compat).toEqual({
			supportsStore: false,
			supportsDeveloperRole: false,
			supportsReasoningEffort: false,
			maxTokensField: "max_tokens",
			thinkingFormat: "together",
			supportsStrictMode: false,
			supportsLongCacheRetention: false,
		});
	});

	it("models Together reasoning controls from the Together API surface", () => {
		// Effort and toggle-with-effort models are named in the generator's Together tables; test its rules directly.
		// Effort models block off and minimal; models.dev's effort values fill in the levels they take.
		expect(getTogetherThinkingLevelMap("openai/gpt-oss-120b", true)).toEqual({ off: null, minimal: null });
		expect(getTogetherCompat("openai/gpt-oss-120b", true)).toMatchObject({
			supportsReasoningEffort: true,
			thinkingFormat: "openai",
		});

		expect(getTogetherThinkingLevelMap("deepseek-ai/DeepSeek-V4-Pro-0813", true)).toEqual({
			minimal: null,
			low: null,
			medium: null,
			high: "high",
			xhigh: null,
		});
		expect(getTogetherCompat("deepseek-ai/DeepSeek-V4-Pro-0813", true)).toMatchObject({
			supportsReasoningEffort: true,
			thinkingFormat: "together",
		});

		// Any other reasoning model toggles thinking without an effort.
		const minimax = providerModel("together", { api: "openai-completions", family: "minimax", reasoning: true });
		expect(minimax.thinkingLevelMap).toEqual({ minimal: null, low: null, medium: null });
		expect(minimax.compat?.thinkingFormat).toBe("together");
		expect(minimax.compat?.supportsReasoningEffort).toBe(false);
	});

	it("resolves TOGETHER_API_KEY from the environment", () => {
		process.env.TOGETHER_API_KEY = "test-together-key";

		expect(findEnvKeys("together")).toEqual(["TOGETHER_API_KEY"]);
		expect(getEnvApiKey("together")).toBe("test-together-key");
	});
});
