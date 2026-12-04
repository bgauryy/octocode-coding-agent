import { describe, expect, it } from "vitest";
import { isAnthropicTemperatureUnsupportedModel } from "../scripts/generate-models/anthropic.ts";
import { stream, streamSimple } from "../src/api/anthropic-messages.ts";
import { getAnthropicCompat } from "../src/api/anthropic-messages/compat.ts";
import { layeredCacheControl } from "./anthropic-layered-control.ts";
import { supportsAdaptiveThinking, supportsPromptCaching } from "../src/api/bedrock-converse-stream/model-match.ts";
import { normalizeContext } from "../src/compat.ts";
import { resolveModelCapabilities } from "../src/models/capabilities.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { Model } from "../src/types.ts";
import { withClaudeThinkingCapabilities } from "../src/utils/claude-thinking.ts";
import { claudeModel } from "../src/utils/model-family.ts";
import { applyThinkingLevelRules } from "../src/utils/thinking-level-rules.ts";

describe("Anthropic models audit fixes", () => {
	describe("1. Host-bound vs explicit 1h cache retention", () => {
		it("honors explicit supportsLongCacheRetention: true on custom hosts while keeping unverified spreads at 5m", () => {
			const wixClaude: Model<"anthropic-messages"> = {
				id: "claude-sonnet-5-5",
				name: "Claude Sonnet 5.5 (Wix)",
				api: "anthropic-messages",
				provider: "anthropic-custom",
				baseUrl: "https://www.wixapis.com/anthropic/v1",
				reasoning: true,
				input: ["text", "image"],
				cost: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
				contextWindow: 1_000_000,
				maxTokens: 128_000,
				promptCache: { short: 300, long: 3600 },
				compat: { supportsLongCacheRetention: true },
			};

			expect(getAnthropicCompat(wixClaude).supportsLongCacheRetention).toBe(true);
			expect(layeredCacheControl(wixClaude, { instructions: "long", history: "long" })).toEqual({
				instructions: { type: "ephemeral", ttl: "1h" },
				history: { type: "ephemeral", ttl: "1h" },
			});
			expect(resolveModelCapabilities(wixClaude).cache.lifetimes).toEqual({
				short: 300,
				long: 3600,
			});

			const unverifiedSpread: Model<"anthropic-messages"> = {
				...wixClaude,
				compat: undefined,
			};
			expect(getAnthropicCompat(unverifiedSpread).supportsLongCacheRetention).toBe(false);
			expect(layeredCacheControl(unverifiedSpread, { instructions: "long", history: "long" })).toEqual({
				instructions: { type: "ephemeral" },
				history: { type: "ephemeral" },
			});
		});
	});

	describe("2. Temperature rejection across all Claude 4.7+ models and Mythos Preview", () => {
		it.each([
			"claude-opus-4-7",
			"claude-opus-4.7",
			"claude-opus-4-8",
			"claude-opus-5",
			"claude-opus-5-5",
			"claude-sonnet-5",
			"claude-sonnet-5-5",
			"claude-sonnet-5.5",
			"claude-haiku-5-5",
			"claude-haiku-5.5",
			"claude-fable-5",
			"claude-fable-5-1",
			"claude-fable-5-2",
			"anthropic/claude-fable-5.2",
			"claude-mythos-5",
			"claude-mythos-5-1",
			"claude-mythos-5-2",
			"claude-mythos-preview",
		])("marks %s as rejecting temperature in both generator and runtime compat", async (id) => {
			expect(isAnthropicTemperatureUnsupportedModel(id)).toBe(true);

			const custom: Model<"anthropic-messages"> = {
				id,
				name: id,
				api: "anthropic-messages",
				provider: "anthropic-custom",
				baseUrl: "http://127.0.0.1:9",
				reasoning: true,
				input: ["text"],
				cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
				contextWindow: 200_000,
				maxTokens: 32_000,
			};
			expect(getAnthropicCompat(custom).supportsTemperature).toBe(false);

			let captured: { temperature?: number } | undefined;
			await streamSimple(custom, normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 1 }] }), {
				apiKey: "test",
				temperature: 0.2,
				onPayload: (payload) => {
					captured = payload as { temperature?: number };
					throw new Error("captured");
				},
			}).result();
			expect(captured?.temperature).toBeUndefined();
		});

		it.each(["claude-opus-4-6", "claude-sonnet-4-6", "claude-haiku-4-5", "claude-sonnet-4-5"])(
			"keeps temperature enabled on pre-4.7 model %s",
			(id) => {
				expect(isAnthropicTemperatureUnsupportedModel(id)).toBe(false);
			},
		);
	});

	describe("3. Managed mid-conversation effort honors model.defaultEffort and between_tools", () => {
		it("defaults omitted effort to medium on Opus 5.5 and Haiku 5.5 while keeping high on Sonnet 5.5", async () => {
			for (const [id, expectedEffort] of [
				["claude-opus-5-5", "medium"],
				["claude-haiku-5-5", "medium"],
				["claude-sonnet-5-5", "high"],
			] as const) {
				const model = { ...getBuiltinModel("anthropic", id), baseUrl: "http://127.0.0.1:9" };
				let captured:
					| {
							output_config?: { effort?: string };
							messages?: Array<{ role: string; output_config?: { effort?: string } }>;
					  }
					| undefined;
				const msg = await stream(
					model,
					normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] }),
					{
						apiKey: "test",
						cacheRetention: "none",
						thinkingEnabled: true,
						onPayload: (payload) => {
							captured = payload as typeof captured;
							throw new Error("captured");
						},
					},
				).result();

				expect(captured?.output_config).toEqual({ effort: expectedEffort });
				expect(captured?.messages?.at(-1)).toMatchObject({
					role: "system",
					output_config: { effort: expectedEffort },
				});
				expect(msg.providerThinkingLevel).toBe(expectedEffort);
			}
		});

		it("does not emit managed effort system markers when between_tools thinking is active", async () => {
			const sonnet = { ...getBuiltinModel("anthropic", "claude-sonnet-5-5"), baseUrl: "http://127.0.0.1:9" };
			let captured:
				| { thinking?: { type: string }; messages?: Array<{ role: string; output_config?: unknown }> }
				| undefined;
			const msg = await streamSimple(
				sonnet,
				normalizeContext({ messages: [{ role: "user", content: "hello", timestamp: 1 }] }),
				{
					apiKey: "test",
					cacheRetention: "none",
					onPayload: (payload) => {
						captured = payload as typeof captured;
						throw new Error("captured");
					},
				},
			).result();

			expect(captured?.thinking).toEqual({ type: "between_tools" });
			const effortMarkers = (captured?.messages ?? []).filter(
				(m) => m.role === "system" && m.output_config !== undefined,
			);
			expect(effortMarkers).toEqual([]);
			expect(msg.providerThinkingLevel).toBeUndefined();
		});
	});

	describe("4 & 5. Claude Mythos & Fable family recognition, Bedrock matching, and hydrated thinking caps", () => {
		it("parses claude-mythos-5.x in claudeModel, applyThinkingLevelRules, and Bedrock model-match", () => {
			expect(claudeModel("claude-mythos-5-2")).toEqual({ tier: "mythos", major: 5, minor: 2 });
			expect(claudeModel("anthropic/claude-mythos-5.1")).toEqual({ tier: "mythos", major: 5, minor: 1 });

			const mythos: Model<"anthropic-messages"> = {
				id: "claude-mythos-5-2",
				name: "Claude Mythos 5.2",
				api: "anthropic-messages",
				provider: "anthropic-custom",
				baseUrl: "https://example.test/v1",
				reasoning: true,
				input: ["text"],
				cost: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
				contextWindow: 1_000_000,
				maxTokens: 128_000,
			};
			applyThinkingLevelRules(mythos);
			expect(mythos.thinkingLevelMap).toMatchObject({ off: null, xhigh: "xhigh", max: "max" });

			const bedrockMythos: Model<"bedrock-converse-stream"> = {
				id: "us.anthropic.claude-mythos-5-2-v1:0",
				name: "Claude Mythos 5.2",
				api: "bedrock-converse-stream",
				provider: "amazon-bedrock",
				baseUrl: "https://bedrock-runtime.us-east-1.amazonaws.com",
				reasoning: true,
				input: ["text"],
				cost: { input: 8.8, output: 44, cacheRead: 0.22, cacheWrite: 11 },
				contextWindow: 1_000_000,
				maxTokens: 128_000,
			};
			expect(supportsAdaptiveThinking(bedrockMythos.id, bedrockMythos.name)).toBe(true);
			expect(supportsPromptCaching(bedrockMythos)).toBe(true);
		});

		it("applies Fable/Mythos off:null and Opus/Haiku 5.5 defaultEffort in withClaudeThinkingCapabilities", () => {
			const copilotFable = withClaudeThinkingCapabilities<Model<"anthropic-messages">>({
				id: "claude-fable-5.2",
				name: "Claude Fable 5.2",
				api: "anthropic-messages" as const,
				provider: "github-copilot",
				baseUrl: "https://api.individual.githubcopilot.com",
				reasoning: true,
				input: ["text"] as ("text" | "image")[],
				cost: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 },
				contextWindow: 1_000_000,
				maxTokens: 128_000,
			});
			expect(copilotFable.thinkingLevelMap?.off).toBeNull();
			expect(copilotFable.thinkingLevelMap?.max).toBe("max");

			const opencodeOpus = withClaudeThinkingCapabilities<Model<"anthropic-messages">>({
				id: "claude-opus-5-5",
				name: "Claude Opus 5.5",
				api: "anthropic-messages" as const,
				provider: "opencode",
				baseUrl: "https://opencode.ai/zen/v1",
				reasoning: true,
				input: ["text"] as ("text" | "image")[],
				cost: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 },
				contextWindow: 1_000_000,
				maxTokens: 128_000,
			});
			expect(opencodeOpus.defaultEffort).toBe("medium");
		});
	});
});
