import type { Api, AssistantMessage, Model } from "@octocodeai/octocode-ai";
import { getBuiltinModel } from "@octocodeai/octocode-ai/providers/all";
import { describe, expect, it } from "vitest";
import { cacheMissNoiseFloorTokens, collectCacheMisses } from "../src/core/cache-stats.ts";
import { warmingDecision } from "../src/core/cache-warmer/decision.ts";
import { price, priceWithCacheRewrite } from "../src/core/cache-warmer/economics.ts";
import { applyModelsJson } from "../src/core/provider-composer/models.ts";
import { SessionCodec } from "../src/core/session-manager/codec.ts";
import { catalogPrices } from "../src/octocode/compaction/clearing-cost.ts";
import { cacheLifetimeMs } from "../src/octocode/profiler/cache-lifetime.ts";
import { minCacheableTokens } from "../src/octocode/profiler/derive.ts";
import { parseTranscript, prepare } from "../src/octocode/profiler/entries.ts";
import { requestLayers } from "../src/octocode/profiler/layers.ts";

function makeAssistantEntry(
	id: string,
	parentId: string | null,
	provider: string,
	model: string,
	input: number,
	cacheRead: number,
	timestamp: number,
	api = "google-generative-ai",
) {
	const message: AssistantMessage = {
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api,
		provider,
		model,
		usage: {
			input,
			output: 20,
			cacheRead,
			cacheWrite: 0,
			totalTokens: input + cacheRead + 20,
			cost: { input: 0.01, output: 0.001, cacheRead: 0.002, cacheWrite: 0, total: 0.013 },
		},
		stopReason: "stop",
		timestamp,
	};
	return {
		type: "message" as const,
		id,
		parentId,
		timestamp: new Date(timestamp).toISOString(),
		message,
	};
}

const emptyModels = { find: () => undefined, getModel: () => undefined };

describe("Gemini & smart-caching audit fixes (coding-agent)", () => {
	describe("Gemini 4 2,050-token trailing window & OpenCode Gemini 4k block noise floor", () => {
		it("does not flag normal Gemini 4 <=2,050-token trailing window recomputation as a History cache miss", () => {
			expect(cacheMissNoiseFloorTokens("google", "gemini-4-carbon")).toBe(2050);
			expect(cacheMissNoiseFloorTokens("gemini-custom", "gemini-4-neon")).toBe(2050);
			expect(cacheMissNoiseFloorTokens("opencode", "gemini-3.1-pro")).toBe(4096);
			expect(cacheMissNoiseFloorTokens("anthropic", "claude-sonnet-5-5")).toBe(1024);

			const entries = [
				makeAssistantEntry("e1", null, "gemini-custom", "gemini-4-carbon", 24_000, 0, 1_000),
				makeAssistantEntry("e2", "e1", "gemini-custom", "gemini-4-carbon", 3_100, 22_000, 10_000),
			];
			const misses = collectCacheMisses(entries, emptyModels);
			expect(misses.size).toBe(0);

			const jsonl = entries.map((e) => JSON.stringify(e)).join("\n");
			const prepared = prepare(parseTranscript(jsonl));
			expect(prepared.misses.size).toBe(0);
		});

		it("still flags real Gemini 4 cache misses above the 2,050-token trailing window", () => {
			const entries = [
				makeAssistantEntry("e1", null, "gemini-custom", "gemini-4-carbon", 24_000, 0, 1_000),
				makeAssistantEntry("e2", "e1", "gemini-custom", "gemini-4-carbon", 12_000, 15_000, 10_000),
			];
			const misses = collectCacheMisses(entries, emptyModels);
			expect(misses.size).toBe(1);
			expect([...misses.values()][0]?.missedTokens).toBe(9_000);
		});
	});

	describe("minCacheableTokens floors per Google & Anthropic docs", () => {
		it("uses 4,096 for Gemini 3 & 4, 2,048 for Gemini 2.5, 512 for Claude 5.5, and 1,024 for Claude Sonnet 5", () => {
			expect(minCacheableTokens("gemini-4-carbon")).toBe(4096);
			expect(minCacheableTokens("gemini-4-neon")).toBe(4096);
			expect(minCacheableTokens("gemini-4-hydrogen")).toBe(4096);
			expect(minCacheableTokens("gemini-4-argon")).toBe(4096);
			expect(minCacheableTokens("gemini-3.8-flash")).toBe(4096);
			expect(minCacheableTokens("gemini-3.1-pro-preview")).toBe(4096);
			expect(minCacheableTokens("gemini-2.5-pro")).toBe(2048);
			expect(minCacheableTokens("gemini-2.5-flash")).toBe(2048);
			expect(minCacheableTokens("claude-sonnet-5-5")).toBe(512);
			expect(minCacheableTokens("claude-haiku-5-5")).toBe(512);
			expect(minCacheableTokens("claude-sonnet-5")).toBe(1024);
			expect(minCacheableTokens("gpt-6-sol")).toBe(1024);
		});
	});

	describe("CacheWarmer unpriced cacheRead guard", () => {
		it("refuses auto warming when cost.input > 0 but cost.cacheRead === 0", () => {
			const unpricedCacheReadModel: Model<Api> = {
				id: "custom-claude",
				name: "Custom Claude",
				api: "anthropic-messages",
				provider: "custom",
				baseUrl: "https://api.anthropic.com",
				reasoning: false,
				input: ["text"],
				cost: { input: 3, output: 15, cacheRead: 0, cacheWrite: 0 },
				contextWindow: 200_000,
				maxTokens: 8192,
			};
			const decision = warmingDecision(
				{
					model: unpricedCacheReadModel,
					phase: "idle",
					historyWriteTier: undefined,
					instructionTokens: 0,
				},
				{ cached: 50_000, input: 500 },
				1,
				0.9,
			);
			expect(decision.economicsAvailable).toBe(false);
		});
	});

	describe("OpenRouter sub-input cacheWrite rewrite economics", () => {
		it("prices cache rewrites at input rate when catalog cacheWrite is a sub-input storage fee", () => {
			const openRouterGemini: Model<Api> = {
				id: "google/gemini-4-carbon",
				name: "Gemini 4 Carbon",
				api: "openai-completions",
				provider: "openrouter",
				baseUrl: "https://openrouter.ai/api/v1",
				reasoning: true,
				input: ["text"],
				cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 0.1875 },
				contextWindow: 1_048_576,
				maxTokens: 65_536,
			};
			expect(priceWithCacheRewrite(openRouterGemini, {}, 1_000_000)).toBeCloseTo(
				price(openRouterGemini, { input: 1_000_000 }),
				5,
			);
			expect(catalogPrices(openRouterGemini, 300_000)?.write).toBeCloseTo(2, 5);
		});
	});

	describe("Profiler Google wire role matching, codec trace entryKey & Vercel cacheLifetimeMs", () => {
		it("preserves entryKey differences in SessionCodec trace deduplication", () => {
			const encodeCodec = new SessionCodec();
			const first = encodeCodec.line({
				type: "message",
				id: "m1",
				parentId: null,
				timestamp: "2026-12-01T00:00:00Z",
				message: {
					role: "assistant",
					requestTrace: {
						cacheMode: "implicit",
						layers: [{ kind: "message", role: "user", index: 0, chars: 10, sha256: "abc", entryKey: "u1" }],
					},
				},
			} as never);
			encodeCodec.observe(JSON.parse(first));
			const second = encodeCodec.line({
				type: "message",
				id: "m2",
				parentId: "m1",
				timestamp: "2026-12-01T00:00:01Z",
				message: {
					role: "assistant",
					requestTrace: {
						cacheMode: "implicit",
						layers: [{ kind: "message", role: "user", index: 0, chars: 10, sha256: "abc", entryKey: "u2" }],
					},
				},
			} as never);
			const decodeCodec = new SessionCodec();
			decodeCodec.decode(JSON.parse(first));
			const decodedSecond = decodeCodec.decode(JSON.parse(second));
			const trace = ((decodedSecond as Record<string, unknown>).message as Record<string, unknown>).requestTrace as {
				layers: Array<{ entryKey?: string }>;
			};
			expect(trace.layers[0]?.entryKey).toBe("u2");
		});

		it("links Google wire roles ('model' assistant and 'user' toolResult) in requestLayers", () => {
			const lines = [
				JSON.stringify({
					type: "message",
					id: "u1",
					parentId: null,
					message: { role: "user", content: "run ls" },
				}),
				JSON.stringify({
					type: "message",
					id: "a1",
					parentId: "u1",
					message: {
						role: "assistant",
						api: "google-generative-ai",
						provider: "google",
						model: "gemini-4-carbon",
						content: [{ type: "toolCall", id: "c1", name: "bash", arguments: {} }],
						usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
					},
				}),
				JSON.stringify({
					type: "message",
					id: "t1",
					parentId: "a1",
					message: { role: "toolResult", toolCallId: "c1", toolName: "bash", content: [{ type: "text", text: "ok" }] },
				}),
				JSON.stringify({
					type: "message",
					id: "a2",
					parentId: "t1",
					message: {
						role: "assistant",
						api: "google-generative-ai",
						provider: "google",
						model: "gemini-4-carbon",
						content: [{ type: "text", text: "done" }],
						usage: { input: 20, output: 10, cacheRead: 100, cacheWrite: 0 },
						requestTrace: {
							cacheMode: "implicit",
							layers: [
								{ kind: "system", index: 0, chars: 40, sha256: "s0" },
								{ kind: "message", role: "user", index: 0, chars: 20, sha256: "m0" },
								{ kind: "message", role: "model", index: 1, chars: 30, sha256: "m1" },
								{ kind: "message", role: "user", index: 2, chars: 15, sha256: "m2" },
							],
						},
					},
				}),
			].join("\n");
			const prepared = prepare(parseTranscript(lines));
			const built = requestLayers(prepared, prepared.requests[1]);
			expect(built.estimated).toBe(false);
			expect(built.drafts.filter((d) => d.link === "inferred")).toHaveLength(3);
		});

		it("does not assign Anthropic 5m default lifetime to non-Anthropic Vercel AI Gateway models", () => {
			const vercelLines = JSON.stringify({
				type: "message",
				id: "v1",
				parentId: null,
				message: {
					role: "assistant",
					provider: "vercel-ai-gateway",
					api: "anthropic-messages",
					model: "google/gemini-4-carbon",
					usage: { input: 100, output: 10, cacheRead: 1000, cacheWrite: 0 },
				},
			});
			const vercelPrepared = prepare(parseTranscript(vercelLines));
			expect(cacheLifetimeMs(vercelPrepared, 0)).toBeUndefined();

			const orLines = JSON.stringify({
				type: "message",
				id: "o1",
				parentId: null,
				message: {
					role: "assistant",
					provider: "openrouter",
					api: "openai-completions",
					model: "anthropic/claude-sonnet-5",
					usage: { input: 100, output: 10, cacheRead: 1000, cacheWrite: 1000 },
				},
			});
			const orPrepared = prepare(parseTranscript(orLines));
			expect(cacheLifetimeMs(orPrepared, 0)).toBe(5 * 60_000);
		});

		it("preserves 1h long cache retention when models.json declares profile: 'anthropic' on a custom baseUrl", () => {
			const claude = getBuiltinModel("anthropic", "claude-sonnet-5-5");
			const built = applyModelsJson(
				"anthropic-mirror",
				[],
				{
					baseUrl: "https://anthropic-mirror.internal/v1",
					api: "anthropic-messages",
					profile: "anthropic",
					models: [{ id: "claude-sonnet-5-5" }],
				},
				(_api, id) => (id === "claude-sonnet-5-5" ? claude : undefined),
			);
			const custom = built.find((m) => m.provider === "anthropic-mirror" && m.id === "claude-sonnet-5-5");
			expect(custom).toBeDefined();
			expect(custom && "compat" in custom ? custom.compat : undefined).not.toMatchObject({
				supportsLongCacheRetention: false,
			});
		});

		it("enables 1h cache retention and inherits defaultEffort when models.json explicitly declares promptCache.long >= 3600 on anthropic-custom", () => {
			const opus = getBuiltinModel("anthropic", "claude-opus-5-5");
			const built = applyModelsJson(
				"anthropic-custom",
				[],
				{
					baseUrl: "https://www.wixapis.com/anthropic/v1",
					api: "anthropic-messages",
					models: [
						{
							id: "claude-opus-5-5",
							promptCache: { short: 300, long: 3600 },
							compat: { forceAdaptiveThinking: true, supportsTemperature: false },
						},
					],
				},
				(_api, id) => (id === "claude-opus-5-5" ? opus : undefined),
			);
			const custom = built.find((m) => m.provider === "anthropic-custom" && m.id === "claude-opus-5-5");
			expect(custom).toBeDefined();
			expect(custom && "compat" in custom ? custom.compat : undefined).toMatchObject({
				supportsLongCacheRetention: true,
			});
			expect(custom && "defaultEffort" in custom ? custom.defaultEffort : undefined).toBe("medium");
		});
	});
});
