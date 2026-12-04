import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { anthropicSdkInput } from "../src/api/ai-sdk/anthropic-input.ts";
import { bedrockSdkMapping } from "../src/api/ai-sdk/bedrock-map.ts";
import { mistralSdkModel } from "../src/api/ai-sdk/mistral-provider.ts";
import { getAnthropicCompat } from "../src/api/anthropic-messages/compat.ts";
import { layeredCacheControl } from "./anthropic-layered-control.ts";
import { getCompat as getCompletionsCompat } from "../src/api/openai-completions/compat.ts";
import { parseChunkUsage } from "../src/api/openai-completions/usage.ts";
import { normalizeContext } from "../src/compat.ts";
import { replaysWithReasoningUnchanged, resolveModelCapabilities } from "../src/models/capabilities.ts";
import { activeRates, calculateCost } from "../src/models/model-helpers.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import { withOpenCodeSessionHeader } from "../src/providers/opencode-headers.ts";
import type { Model, ProviderStreams } from "../src/types.ts";
import { createPendingAssistantMessage } from "../src/utils/assistant-message.ts";
import { withCacheEndpoint } from "../src/utils/cache-capabilities.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { describePayloadLayers } from "../src/utils/payload-layers.ts";
import { profileCacheFacts } from "../src/utils/provider-profile.ts";
import {
	bodyAfterRejection,
	clearRejectedCapabilities,
	withoutRejectedCapabilities,
} from "../src/utils/rejected-capabilities.ts";

function countAnthropicProviderMarkers(value: unknown): number {
	if (Array.isArray(value)) return value.reduce<number>((sum, item) => sum + countAnthropicProviderMarkers(item), 0);
	if (!value || typeof value !== "object") return 0;
	const rec = value as Record<string, unknown>;
	let count = 0;
	if (rec.cacheControl && typeof rec.cacheControl === "object") count++;
	if (rec.cache_control && typeof rec.cache_control === "object") count++;
	for (const child of Object.values(rec)) count += countAnthropicProviderMarkers(child);
	return count;
}

describe("provider caching & smart-caching audit fixes (ai)", () => {
	describe("Google payload layer tracing & capabilities", () => {
		it("describes google-generative-ai and google-vertex payloads in wire order (tools -> systemInstruction -> contents)", () => {
			const payload = {
				tools: [{ functionDeclarations: [{ name: "bash", description: "run" }] }],
				systemInstruction: {
					parts: [{ text: "Base instructions" }, { text: "Environment block" }],
				},
				contents: [
					{ role: "user", parts: [{ text: "hello" }] },
					{ role: "model", parts: [{ text: "hi" }] },
				],
				generationConfig: { thinkingConfig: { thinkingLevel: "LOW" } },
			};
			for (const api of ["google-generative-ai", "google-vertex"] as const) {
				const trace = describePayloadLayers(api, payload);
				expect(trace, api).toBeDefined();
				expect(trace?.cacheMode).toBe("implicit");
				expect(trace?.layers.map((l) => ({ kind: l.kind, role: l.role, index: l.index }))).toEqual([
					{ kind: "tools", role: undefined, index: undefined },
					{ kind: "system", role: undefined, index: 0 },
					{ kind: "system", role: undefined, index: 1 },
					{ kind: "message", role: "user", index: 0 },
					{ kind: "message", role: "model", index: 1 },
				]);
			}

			const explicitTrace = describePayloadLayers("google-generative-ai", {
				...payload,
				cachedContent: "cachedContents/abc123",
			});
			expect(explicitTrace?.cacheMode).toBe("cachedContent");
		});

		it("omits long retention lifetime on implicit Google adapters even when promptCache.long is set", () => {
			const gemini = { ...getBuiltinModel("google", "gemini-4-carbon"), promptCache: { long: 3600 } };
			const vertexGemini = { ...getBuiltinModel("google-vertex", "gemini-4-carbon"), promptCache: { long: 3600 } };
			expect(resolveModelCapabilities(gemini).cache.lifetimes.long).toBeUndefined();
			expect(resolveModelCapabilities(vertexGemini).cache.lifetimes.long).toBeUndefined();
		});
	});

	describe("Gemini 4 pricing windows & lifecycle status", () => {
		it("applies Dec 1, 2026 Standard Paid rates ($4/$20/$0.20) to gemini-4-carbon and gemini-4-argon", () => {
			for (const provider of ["google", "google-vertex"] as const) {
				for (const id of ["gemini-4-carbon", "gemini-4-argon"] as const) {
					const model = getBuiltinModel(provider, id);
					const novRates = activeRates(model.cost, new Date("2026-11-30T12:00:00Z").getTime());
					const decRates = activeRates(model.cost, new Date("2026-12-01T00:00:01Z").getTime());
					expect(novRates, `${provider}/${id} Nov 30`).toMatchObject({ input: 2, output: 10, cacheRead: 0.1 });
					expect(decRates, `${provider}/${id} Dec 1`).toMatchObject({ input: 4, output: 20, cacheRead: 0.2 });
				}
			}
		});

		it("keeps current Gemini 4 Neon & Hydrogen active while marking retired Gemini 2.5 Pro & Flash deprecated", () => {
			for (const provider of ["google", "google-vertex"] as const) {
				expect(getBuiltinModel(provider, "gemini-4-neon").status, `${provider}/gemini-4-neon`).toBeUndefined();
				expect(getBuiltinModel(provider, "gemini-4-hydrogen").status, `${provider}/gemini-4-hydrogen`).toBeUndefined();
				expect(getBuiltinModel(provider, "gemini-2.5-pro").status, `${provider}/gemini-2.5-pro`).toBe("deprecated");
				expect(getBuiltinModel(provider, "gemini-2.5-flash").status, `${provider}/gemini-2.5-flash`).toBe("deprecated");
			}
		});
	});

	describe("Vercel AI Gateway & Anthropic cache markers", () => {
		it("suppresses Anthropic cache_control markers and downgrade diagnostics on non-Anthropic Vercel models", () => {
			const geminiOnVercel = getBuiltinModel("vercel-ai-gateway", "google/gemini-4-carbon");
			expect(layeredCacheControl(geminiOnVercel, { history: "long", instructions: "long" })).toEqual({});

			const context = normalizeContext({
				systemPrompt: "Static instructions",
				messages: [{ role: "user", content: "hi", timestamp: 1 }],
				tools: [{ name: "ping", description: "ping", parameters: Type.Object({}) }],
			});
			const input = anthropicSdkInput(
				geminiOnVercel,
				context,
				{ apiKey: "test", cacheRetention: "long", instructionCacheRetention: "long" },
				false,
			);
			expect(countAnthropicProviderMarkers(input.messages)).toBe(0);
			expect(countAnthropicProviderMarkers(input.tools)).toBe(0);
		});

		it("never walks the 2nd Anthropic history marker back onto leading system blocks", () => {
			const claude = getBuiltinModel("anthropic", "claude-sonnet-5-5");
			const now = Date.now();
			const context = normalizeContext({
				messages: [
					{
						role: "system",
						content: "",
						sections: {
							preamble: "Base system prompt",
							project_context: "Session rules",
							environment: "cwd: /tmp",
						},
						timestamp: 0,
					},
					{ role: "user", content: "turn 1", timestamp: now },
					{
						role: "assistant",
						content: [{ type: "text", text: "reply 1" }],
						api: claude.api,
						provider: claude.provider,
						model: claude.id,
						usage: {
							input: 10,
							output: 10,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 20,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: now,
					},
					{ role: "user", content: "turn 2", timestamp: now },
				],
			});
			const input = anthropicSdkInput(
				claude,
				context,
				{
					apiKey: "test",
					cacheRetention: "short",
					instructionCacheRetention: "long",
					instructionCacheBoundary: "project_context",
					instructionVolatileBoundary: "environment",
				},
				false,
			);
			const systemBlocks = (input.messages ?? []).filter((m) => m.role === "system");
			expect(systemBlocks.length).toBeGreaterThanOrEqual(2);
			expect(systemBlocks[0].providerOptions?.anthropic?.cacheControl).toEqual({ type: "ephemeral", ttl: "1h" });
			const lastSystem = systemBlocks[systemBlocks.length - 1];
			expect(lastSystem.providerOptions?.anthropic?.cacheControl).toBeUndefined();
		});

		it("places no history cacheControl on system blocks when messages contain only system blocks", () => {
			const claude = getBuiltinModel("anthropic", "claude-sonnet-5-5");
			const onlySystemContext = normalizeContext({
				messages: [{ role: "system", content: "System-only instructions", timestamp: 0 }],
			});
			const input = anthropicSdkInput(
				claude,
				onlySystemContext,
				{ apiKey: "test", cacheRetention: "short", instructionCacheRetention: "none" },
				false,
			);
			expect(countAnthropicProviderMarkers(input.messages)).toBe(0);
		});
	});

	describe("Bedrock Converse caching, Nova images & adaptive replay", () => {
		it("caps total Bedrock cachePoints at 4 including toolConfig.tools and reports cache_markers_capped", () => {
			const claude = getBuiltinModel("amazon-bedrock", "au.anthropic.claude-sonnet-5-5");
			const now = Date.now();
			const context = normalizeContext({
				messages: [
					{
						role: "system",
						content: "",
						sections: {
							preamble: "Base system prompt",
							project_context: "Session rules",
							environment: "cwd: /tmp",
						},
						timestamp: 0,
					},
					{ role: "user", content: "u1", timestamp: now },
					{
						role: "assistant",
						content: [{ type: "text", text: "a1" }],
						api: claude.api,
						provider: claude.provider,
						model: claude.id,
						usage: {
							input: 1,
							output: 1,
							cacheRead: 0,
							cacheWrite: 0,
							totalTokens: 2,
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
						},
						stopReason: "stop",
						timestamp: now,
					},
					{ role: "user", content: "u2", timestamp: now },
				],
				tools: [{ name: "bash", description: "run", parameters: Type.Object({}) }],
			});
			const mapping = bedrockSdkMapping(claude, context, {
				cacheRetention: "short",
				instructionCacheRetention: "long",
			});
			const body: Record<string, unknown> = {
				system: [
					{ text: "sys1" },
					{ cachePoint: { type: "default", ttl: "1h" } },
					{ text: "sys2" },
					{ cachePoint: { type: "default", ttl: "1h" } },
				],
				messages: [
					{ role: "user", content: [{ text: "u1" }, { cachePoint: { type: "default" } }] },
					{ role: "assistant", content: [{ text: "a1" }] },
					{ role: "user", content: [{ text: "u2" }, { cachePoint: { type: "default" } }] },
				],
				toolConfig: {
					tools: [{ toolSpec: { name: "bash", inputSchema: { json: { type: "object" } } } }],
				},
			};
			mapping.augmentRequest?.(body);
			const countCachePoints = (val: unknown): number => {
				if (Array.isArray(val)) return val.reduce((s, item) => s + countCachePoints(item), 0);
				if (val && typeof val === "object") {
					const rec = val as Record<string, unknown>;
					if (rec.cachePoint && typeof rec.cachePoint === "object") return 1;
					return Object.values(rec).reduce<number>((s, v) => s + countCachePoints(v), 0);
				}
				return 0;
			};
			expect(countCachePoints(body)).toBe(4);
			const output = createPendingAssistantMessage(claude);
			mapping.onPart?.(
				{
					type: "finish",
					finishReason: "stop",
					rawFinishReason: "end_turn",
					totalUsage: {
						inputTokens: 1,
						outputTokens: 1,
						totalTokens: 2,
						inputTokenDetails: {
							noCacheTokens: undefined,
							cacheReadTokens: undefined,
							cacheWriteTokens: undefined,
						},
						outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
					},
				},
				output,
				new AssistantMessageEventStream(),
			);
			expect(output.diagnostics).toEqual([
				expect.objectContaining({
					type: "cache_markers_capped",
					details: { removed: 1, max: 4, model: claude.id },
				}),
			]);
		});

		it("keeps Nova history cachePoints when a message carries a base64 image under the 20k token cap", () => {
			const nova = getBuiltinModel("amazon-bedrock", "amazon.nova-pro-v1:0");
			const largeBase64 = "A".repeat(120_000);
			const context = normalizeContext({
				systemPrompt: "Nova system",
				messages: [
					{
						role: "user",
						content: [
							{ type: "text", text: "describe this screenshot" },
							{ type: "image", data: largeBase64, mimeType: "image/png" },
						],
						timestamp: Date.now(),
					},
				],
			});
			const mapping = bedrockSdkMapping(nova, context, { cacheRetention: "short" });
			const userMsg = (mapping.messages ?? []).find((m) => m.role === "user");
			expect(JSON.stringify(userMsg)).toContain("cachePoint");
		});

		it("keeps Bedrock system layer indices stable across cachePoint blocks in describePayloadLayers", () => {
			const trace = describePayloadLayers("bedrock-converse-stream", {
				system: [{ text: "base" }, { cachePoint: { type: "default" } }, { text: "session" }],
				messages: [{ role: "user", content: [{ text: "hi" }] }],
			});
			const systemLayers = trace?.layers.filter((l) => l.kind === "system");
			expect(systemLayers?.map((l) => l.index)).toEqual([0, 1]);
		});

		it("marks adaptive Bedrock Claude 4.6+/5+ replayable with reasoning unchanged", () => {
			const sonnet55 = getBuiltinModel("amazon-bedrock", "au.anthropic.claude-sonnet-5-5");
			const sonnet45 = getBuiltinModel("amazon-bedrock", "eu.anthropic.claude-sonnet-4-5-20250929-v1:0");
			expect(replaysWithReasoningUnchanged(sonnet55)).toBe(true);
			expect(replaysWithReasoningUnchanged(sonnet45)).toBe(false);
		});
	});

	describe("Granular cache_control.ttl rejection fallback", () => {
		it("strips only ttl inside cache_control / cachePoint on a ttl 400 so 5m caching survives", () => {
			clearRejectedCapabilities();
			const endpoint = { baseUrl: "https://5m-only-proxy.example/v1", id: "claude-proxy" };
			const rawBody = JSON.stringify({
				system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral", ttl: "1h" } }],
				messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }],
			});
			const retried = bodyAfterRejection(
				endpoint,
				rawBody,
				400,
				'{"error":{"message":"cache_control.ttl: Extra inputs are not permitted"}}',
			);
			expect(retried).toBeDefined();
			expect(JSON.parse(retried!)).toEqual({
				system: [{ type: "text", text: "sys", cache_control: { type: "ephemeral" } }],
				messages: [{ role: "user", content: [{ type: "text", text: "hi", cache_control: { type: "ephemeral" } }] }],
			});
			// Subsequent calls remember cache_control_ttl without stripping 5m cache_control
			const nextBody = JSON.parse(withoutRejectedCapabilities(endpoint, rawBody));
			expect(nextBody.system[0].cache_control).toEqual({ type: "ephemeral" });
			clearRejectedCapabilities();
		});
	});

	describe("Gateways, OpenAI/Mistral/OpenCode profiles, usage & cost", () => {
		it("restricts OpenRouter 1h cache_control retention to anthropic/* and ~anthropic/* (excluding 5m-only Alibaba/DeepSeek)", () => {
			const makeOrModel = (id: string, cacheControlFormat?: "anthropic"): Model<"openai-completions"> => ({
				id,
				name: id,
				api: "openai-completions",
				provider: "openrouter",
				baseUrl: "https://openrouter.ai/api/v1",
				reasoning: true,
				input: ["text"],
				cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
				contextWindow: 200_000,
				maxTokens: 16_384,
				...(cacheControlFormat ? { compat: { cacheControlFormat } } : {}),
			});
			expect(getCompletionsCompat(makeOrModel("anthropic/claude-sonnet-5")).supportsLongCacheRetention).toBe(true);
			expect(getCompletionsCompat(makeOrModel("~anthropic/claude-sonnet-5")).supportsLongCacheRetention).toBe(true);
			expect(getCompletionsCompat(makeOrModel("qwen/qwen3.6-plus", "anthropic")).supportsLongCacheRetention).toBe(
				false,
			);
		});

		it("does not apply Anthropic 2x long-write rate to sub-input storage cacheWrite on OpenRouter Gemini", () => {
			const orGemini = getBuiltinModel("openrouter", "google/gemini-4-carbon");
			const usage = {
				input: 1_000_000,
				output: 0,
				cacheRead: 0,
				cacheWrite: 1_000_000,
				cacheWrite1h: 1_000_000,
				totalTokens: 2_000_000,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};
			calculateCost(orGemini, usage);
			expect(usage.cost.cacheWrite).toBeCloseTo(orGemini.cost.cacheWrite, 5);
		});

		it("reads DeepSeek prompt_cache_hit_tokens even when prompt_tokens_details.cached_tokens is 0", () => {
			const orGemini = getBuiltinModel("openrouter", "google/gemini-4-carbon");
			const parsed = parseChunkUsage(
				{
					prompt_tokens: 1000,
					completion_tokens: 50,
					prompt_tokens_details: { cached_tokens: 0 },
					prompt_cache_hit_tokens: 800,
				},
				orGemini,
			);
			expect(parsed.cacheRead).toBe(800);
			expect(parsed.input).toBe(200);
		});

		it("sends x-affinity on Mistral and x-opencode-session on OpenCode when promptCacheKey is provided without sessionId", async () => {
			let capturedMistralAffinity: string | null = null;
			const mistral = getBuiltinModel("mistral", "mistral-medium-latest");
			const sdkModel = mistralSdkModel(
				mistral,
				{ apiKey: "test-key", promptCacheKey: "shared-key" },
				async (_input, init) => {
					capturedMistralAffinity = new Headers(init?.headers).get("x-affinity");
					return new Response("{}", { status: 200 });
				},
			);
			await (sdkModel as unknown as { config: { fetch: typeof fetch } }).config.fetch(
				"https://api.mistral.ai/v1/conversations",
				{},
			);
			expect(capturedMistralAffinity).toBe("shared-key");

			let capturedOpenCodeHeaders: Record<string, string> | undefined;
			const fakeStreams: ProviderStreams = {
				stream: (_m, _c, opts) => {
					capturedOpenCodeHeaders = opts?.headers as Record<string, string> | undefined;
					return undefined as never;
				},
				streamSimple: (_m, _c, opts) => {
					capturedOpenCodeHeaders = opts?.headers as Record<string, string> | undefined;
					return undefined as never;
				},
			};
			withOpenCodeSessionHeader(fakeStreams).stream(mistral, normalizeContext({ messages: [] }), {
				promptCacheKey: "shared-oc",
			});
			expect(capturedOpenCodeHeaders?.["x-opencode-session"]).toBe("shared-oc");
		});

		it("registers opencode-go, xai noLongRetention, and github-copilot in PROVIDER_PROFILES", () => {
			expect(
				profileCacheFacts({ provider: "opencode-go", baseUrl: "https://opencode.ai/zen/go/v1" }).longRetention,
			).toBe(true);
			expect(profileCacheFacts({ provider: "xai", baseUrl: "https://api.x.ai/v1" }).noLongRetention).toBe("always");
			expect(
				profileCacheFacts({ provider: "github-copilot", baseUrl: "https://api.individual.githubcopilot.com" })
					.noLongRetention,
			).toBe("always");
		});

		it("respects explicit provider profile in withCacheEndpoint for custom models.json hosts", () => {
			const knownClaude = getBuiltinModel("anthropic", "claude-sonnet-5-5");
			const modelWithProfile: Model<"anthropic-messages"> = { ...knownClaude, profile: "anthropic" };
			const customWithProfile = withCacheEndpoint(modelWithProfile, "https://internal-anthropic-mirror.corp/v1");
			expect(getAnthropicCompat(customWithProfile).supportsLongCacheRetention).toBe(true);
		});

		it("populates healthcare GPT-6 cacheWrite costs and GPT-6.2/healthcare mid-convo compat flags", () => {
			for (const id of ["gpt-6-astra-healthcare", "gpt-6.1-sol-healthcare"] as const) {
				const model = getBuiltinModel("openai", id);
				expect(model.cost.cacheWrite, `${id} cacheWrite`).toBeGreaterThan(0);
			}
			for (const id of ["gpt-6.2-astra", "gpt-6.2-sol", "gpt-6-astra-healthcare", "gpt-6.1-sol-healthcare"] as const) {
				const model = getBuiltinModel("openai", id);
				expect(model.compat, id).toMatchObject({
					supportsMidConvoSystemMessages: true,
					supportsAdditionalTools: true,
					supportsMidConvoEffort: true,
				});
			}
		});
	});
});
