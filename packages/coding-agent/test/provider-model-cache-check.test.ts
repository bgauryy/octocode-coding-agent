import type { Api, AssistantMessageEventStream, Model } from "@octocodeai/octocode-ai";
import { normalizeContext } from "@octocodeai/octocode-ai";
import { getBuiltinModel } from "@octocodeai/octocode-ai/providers/all";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AuthStorage } from "../src/core/auth-storage.ts";
import { describeCachePolicy, resolveConfiguredCache } from "../src/core/cache-configuration.ts";
import {
	CacheWarmer,
	getCacheWarmingDelayMs,
	getPromptCacheLifetime,
	isCacheWarmingRefreshable,
} from "../src/core/cache-warmer.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { createModelRegistry } from "./model-runtime-test-utils.ts";

function makeWarmer(options: { branch?: unknown[]; onCall?: (model: Model<Api>) => void } = {}) {
	const usageManager = SessionManager.inMemory();
	const appendUsage = vi.fn(usageManager.appendUsage.bind(usageManager));
	return new CacheWarmer(
		{
			streamSimple: (model) => {
				options.onCall?.(model);
				return {
					result: async () => ({
						role: "assistant" as const,
						content: [],
						api: model.api,
						provider: model.provider,
						model: model.id,
						usage: {
							input: 0,
							output: 1,
							cacheRead: 200_000,
							cacheWrite: 0,
							totalTokens: 200_001,
							cost: { input: 0, output: 0, cacheRead: 0.04, cacheWrite: 0, total: 0.04 },
						},
						stopReason: "length" as const,
						timestamp: Date.now(),
					}),
				} as unknown as AssistantMessageEventStream;
			},
			getProviderBilling: () => "metered",
		},
		{
			captureUsageWriter: () => appendUsage,
			getSessionId: () => usageManager.getSessionId(),
			getBranch: () => (options.branch ?? []) as never,
		},
		() => "streaming",
		async (event) => event.action,
	);
}

describe("provider/model cache check layer & warmup guards", () => {
	afterEach(() => {
		vi.useRealTimers();
		vi.unstubAllEnvs();
	});

	it("never schedules warmup for local models or models with promptCache: false", () => {
		const ollama: Model<"openai-completions"> = {
			id: "qwen3-coder:30b",
			name: "Qwen 3 Coder 30B",
			api: "openai-completions",
			provider: "ollama",
			baseUrl: "http://localhost:11434/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
		};
		expect(getPromptCacheLifetime(ollama, undefined)).toBeUndefined();

		const optedOut: Model<"anthropic-messages"> = {
			...getBuiltinModel("anthropic", "claude-sonnet-5-5"),
			promptCache: false,
		};
		expect(getPromptCacheLifetime(optedOut, { cacheRetention: "short" })).toBeUndefined();
		expect(getPromptCacheLifetime(optedOut, { cacheRetention: "long" })).toBeUndefined();

		const calls: unknown[] = [];
		const warmer = makeWarmer({ onCall: (m) => calls.push(m) });

		warmer.start({ model: ollama, context: normalizeContext({ messages: [] }), options: {} }, "s1");
		expect(warmer.status).toMatchObject({ state: "inactive", reason: "model does not cache prompts" });

		warmer.start({ model: optedOut, context: normalizeContext({ messages: [] }), options: {} }, "s1");
		expect(warmer.status).toMatchObject({ state: "inactive", reason: "model does not cache prompts" });
		expect(calls).toHaveLength(0);
	});

	it("reports accurate /status policy for local/no-cache models, openresponses, and non-key completions", () => {
		const ollama: Model<"openai-completions"> = {
			id: "llama3.3",
			name: "Llama 3.3",
			api: "openai-completions",
			provider: "ollama",
			baseUrl: "http://localhost:11434/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 8192,
		};
		const ollamaText = describeCachePolicy(ollama, resolveConfiguredCache(ollama, undefined));
		expect(ollamaText).toContain("does not use prompt caching");
		expect(ollamaText).not.toContain("routing key is sent");

		const nonKeyCompletions: Model<"openai-completions"> = {
			id: "DeepSeek-V4-Flash",
			name: "DeepSeek V4 Flash",
			api: "openai-completions",
			provider: "amd-token-lab",
			baseUrl: "https://token-lab.example/v1",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 128_000,
			maxTokens: 16_384,
		};
		const nonKeyText = describeCachePolicy(nonKeyCompletions, resolveConfiguredCache(nonKeyCompletions, undefined));
		expect(nonKeyText).not.toContain("A session routing key is sent");

		const openResp: Model<"openresponses"> = {
			id: "resp-model",
			name: "Resp Model",
			api: "openresponses",
			provider: "custom-resp",
			baseUrl: "https://resp.example/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 1, output: 2, cacheRead: 0.1, cacheWrite: 1 },
			contextWindow: 128_000,
			maxTokens: 16_384,
		};
		const openRespText = describeCachePolicy(openResp, resolveConfiguredCache(openResp, undefined));
		expect(openRespText).toContain("routing key is sent");
	});

	it("marks 12h OpenAI/Azure explicit entries as non-refreshable by 1-token reads", () => {
		const azureExplicit: Model<"azure-openai-responses"> = {
			id: "gpt-6.1-sol",
			name: "GPT-6.1 Sol",
			api: "azure-openai-responses",
			provider: "azure",
			baseUrl: "https://resource.openai.azure.com/openai/v1",
			reasoning: true,
			input: ["text"],
			cost: { input: 2.5, output: 15, cacheRead: 0.125, cacheWrite: 3.125 },
			contextWindow: 400_000,
			maxTokens: 128_000,
			compat: { supportsExplicitPromptCacheMode: true },
		};
		const lifetimeLong = getPromptCacheLifetime(azureExplicit, {
			cacheRetention: "long",
			instructionCacheRetention: "long",
		});
		// History still expires after 12h (so context clearing / compaction knows its lifetime),
		// but a 1-token read only extends by 30m and cannot restart the 12h clock.
		expect(lifetimeLong).toMatchObject({ ttlMs: 43_200_000, writeTier: "12h" });
		expect(isCacheWarmingRefreshable(lifetimeLong)).toBe(false);

		// Explicit mode sends one request TTL and its breakpoints take none: long instructions put the whole request,
		// history included, on the 12h tier (`cache-edge-openai.test.ts` pins the wire, `cache-configuration.test.ts`
		// the /status line), so a short history is planned with the lifetime it is actually written with.
		const lifetimeShort = getPromptCacheLifetime(azureExplicit, {
			cacheRetention: "short",
			instructionCacheRetention: "long",
		});
		expect(lifetimeShort).toMatchObject({ ttlMs: 43_200_000, writeTier: "12h" });
		expect(isCacheWarmingRefreshable(lifetimeShort)).toBe(false);

		const calls: unknown[] = [];
		const warmer = makeWarmer({ onCall: (m) => calls.push(m) });
		warmer.start(
			{
				model: azureExplicit,
				context: normalizeContext({ messages: [] }),
				options: { cacheRetention: "long", instructionCacheRetention: "long" },
			},
			"s1",
		);
		expect(warmer.status).toMatchObject({
			state: "inactive",
			reason: "12-hour cache tier is not refreshed by reads",
		});
		expect(calls).toHaveLength(0);
	});

	it("allows streaming warmup to span multiple refreshes for a 1-hour cache entry", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(0);
		const claude = getBuiltinModel("anthropic", "claude-opus-5-5");
		const branch = [
			{
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: new Date(0).toISOString(),
				message: {
					role: "assistant",
					content: [{ type: "text", text: "ok" }],
					api: claude.api,
					provider: claude.provider,
					model: claude.id,
					usage: {
						input: 0,
						output: 10,
						cacheRead: 200_000,
						cacheWrite: 0,
						totalTokens: 200_010,
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
					},
					stopReason: "toolUse",
					timestamp: 0,
				},
			},
		];
		let calls = 0;
		const warmer = makeWarmer({
			branch,
			onCall: () => {
				calls += 1;
			},
		});

		const delay = getCacheWarmingDelayMs(3_600_000)!;
		warmer.start(
			{
				model: claude,
				context: normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] }),
				options: { cacheRetention: "long", instructionCacheRetention: "long" },
			},
			warmer["sessionManager"].getSessionId(),
		);
		// First refresh near 1h (59m50s or 54m)
		await vi.advanceTimersByTimeAsync(delay);
		expect(calls).toBe(1);
		// Streaming run continues into hour 2: a second refresh must not be cut off by a 60m hard ceiling!
		expect(warmer.status.state).toBe("scheduled");
		await vi.advanceTimersByTimeAsync(delay);
		expect(calls).toBe(2);
		warmer.cancel();
	});

	it("infers supportsLongCacheRetention when models.json declares promptCache.long >= 3600 on an anthropic-messages endpoint", async () => {
		const dir = mkdtempSync(join(tmpdir(), "models-cache-long-"));
		try {
			const modelsPath = join(dir, "models.json");
			writeFileSync(
				modelsPath,
				JSON.stringify({
					providers: {
						"anthropic-custom": {
							baseUrl: "https://gateway.example/anthropic",
							api: "anthropic-messages",
							apiKey: "test-key",
							models: [
								{
									id: "claude-sonnet-5-5",
									promptCache: { short: 300, long: 3600 },
								},
								{
									id: "claude-opus-5-5",
									promptCache: { short: 300, long: 3600 },
									compat: { supportsLongCacheRetention: false },
								},
							],
						},
					},
				}),
			);
			const auth = AuthStorage.inMemory();
			const registry = await createModelRegistry(auth, modelsPath);
			const sonnet = registry.find("anthropic-custom", "claude-sonnet-5-5")!;
			expect(sonnet.compat).toMatchObject({ supportsLongCacheRetention: true });
			const policy = registry.getCachePolicy(sonnet);
			expect(policy.options).toEqual({
				cacheRetention: "short",
				instructionCacheRetention: "long",
			});

			// Explicit compat.supportsLongCacheRetention: false still wins.
			const opus = registry.find("anthropic-custom", "claude-opus-5-5")!;
			expect(opus.compat).toMatchObject({ supportsLongCacheRetention: false });
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});
