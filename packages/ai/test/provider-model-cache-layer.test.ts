import { getBuiltinModel } from "../src/providers/all.ts";
import { resolveModelCapabilities, replaysWithReasoningUnchanged } from "../src/models/capabilities.ts";
import type { Api, Model } from "../src/types.ts";
import { resolveCacheProfile } from "../src/utils/cache-profiles.ts";
import { inspectPayloadLayers } from "../src/utils/payload-layers.ts";
import { resolveProviderProfile } from "../src/utils/provider-profile.ts";
import { describe, expect, it } from "vitest";

function makeModel<TApi extends Api>(api: TApi, overrides: Partial<Model<TApi>> = {}): Model<TApi> {
	return {
		id: "test-model",
		name: "Test Model",
		api,
		provider: "custom",
		baseUrl: "https://example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1.25 },
		contextWindow: 128_000,
		maxTokens: 16_384,
		...overrides,
	};
}

describe("provider and model caching capability matrix", () => {
	it.each([
		["ollama", "http://localhost:11434/v1", "openai-completions"],
		["lmstudio", "http://localhost:1234/v1", "openai-completions"],
		["llama-cpp", "http://127.0.0.1:8080/v1", "openai-completions"],
		["freellama", "http://localhost:11434/v1", "openai-completions"],
		["jan", "http://127.0.0.1:1337/v1", "openai-completions"],
		["localai", "http://localhost:8080/v1", "openai-completions"],
		["ollama-responses", "http://localhost:11434/v1", "openresponses"],
	] as const)("reports mechanism 'none' and empty lifetimes for local runner %s", (provider, baseUrl, api) => {
		const m = makeModel(api, { provider, baseUrl });
		// A profile is named by its id (`provider-profile.test.ts` pins the string API).
		expect(resolveProviderProfile(m)).toBe("local");
		expect(resolveCacheProfile(m).mechanism).toBe("none");
		expect(resolveModelCapabilities(m).cache).toEqual({
			mechanism: "none",
			lifetimes: {},
		});
	});

	it("lets any model opt out of prompt caching via promptCache: false across every API", () => {
		const claude = { ...getBuiltinModel("anthropic", "claude-sonnet-5-5"), promptCache: false as const };
		const gpt = { ...getBuiltinModel("openai", "gpt-6.1-sol"), promptCache: false as const };
		const gemini = { ...getBuiltinModel("google", "gemini-4-carbon"), promptCache: false as const };
		const bedrock = makeModel("bedrock-converse-stream", {
			id: "us.anthropic.claude-sonnet-5-5",
			provider: "amazon-bedrock",
			promptCache: false,
		});
		const mistral = makeModel("mistral-conversations", { provider: "mistral", promptCache: false });

		for (const m of [claude, gpt, gemini, bedrock, mistral]) {
			expect(resolveCacheProfile(m).mechanism, `${m.provider}/${m.id}`).toBe("none");
			expect(resolveModelCapabilities(m).cache, `${m.provider}/${m.id}`).toEqual({
				mechanism: "none",
				lifetimes: {},
			});
			const layers = inspectPayloadLayers(
				m,
				{
					systemPrompt: "You are helpful.",
					messages: [{ role: "user", content: "Hello", timestamp: 1 }],
					tools: [
						{
							name: "bash",
							description: "Run shell",
							parameters: { type: "object", properties: {} },
						},
					],
				},
				{ sessionId: "sess-1" },
			);
			expect(layers.cache.mechanism, `${m.provider}/${m.id}`).toBe("none");
			expect(layers.cache.keySent, `${m.provider}/${m.id}`).toBe(false);
			expect(
				layers.layers.every((l) => l.cached === undefined),
				`${m.provider}/${m.id}`,
			).toBe(true);
		}
	});

	it("reports 'implicit' instead of 'key' on openai-completions providers that never send prompt_cache_key", () => {
		// Generic custom OpenAI-completions endpoint does not send prompt_cache_key unless opted in.
		const generic = makeModel("openai-completions", {
			provider: "amd-token-lab",
			baseUrl: "https://token-lab.example/v1",
			id: "DeepSeek-V4-Flash",
		});
		expect(resolveModelCapabilities(generic).cache.mechanism).toBe("implicit");

		// Explicit supportsPromptCacheKey: true opts into key mechanism.
		const optedIn = makeModel("openai-completions", {
			provider: "custom-openai",
			baseUrl: "https://gateway.example/v1",
			compat: { supportsPromptCacheKey: true },
		});
		expect(resolveModelCapabilities(optedIn).cache.mechanism).toBe("key");

		// Official OpenAI Chat Completions sends prompt_cache_key.
		const openai = makeModel("openai-completions", {
			provider: "openai",
			baseUrl: "https://api.openai.com/v1",
			id: "gpt-4.1",
		});
		expect(resolveModelCapabilities(openai).cache.mechanism).toBe("key");

		// Providers with session-affinity headers (e.g. xai, opencode) keep "key".
		const xai = makeModel("openai-completions", {
			provider: "xai",
			baseUrl: "https://api.x.ai/v1",
			id: "grok-4",
		});
		expect(resolveModelCapabilities(xai).cache.mechanism).toBe("key");
	});

	it("handles openresponses in resolveCacheProfile, resolveModelCapabilities, and replaysWithReasoningUnchanged", () => {
		const open = makeModel("openresponses", {
			provider: "custom-openresponses",
			baseUrl: "https://responses.example/v1",
			reasoning: true,
		});
		expect(resolveCacheProfile(open).mechanism).toBe("key");
		expect(resolveModelCapabilities(open).cache).toEqual({
			mechanism: "key",
			lifetimes: {},
		});
		expect(replaysWithReasoningUnchanged(open)).toBe(true);

		const declaredShort = makeModel("openresponses", {
			provider: "custom-openresponses",
			baseUrl: "https://responses.example/v1",
			promptCache: { short: 300, long: 3600 },
		});
		// openresponses never sends long retention fields, so only declared short survives.
		expect(resolveModelCapabilities(declaredShort).cache.lifetimes).toEqual({ short: 300 });
	});
});
