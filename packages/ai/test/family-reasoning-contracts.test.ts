import { describe, expect, it } from "vitest";
import { resolveGoogleThinkingLevel, toGoogleThinkingLevel } from "../src/api/ai-sdk/google-thinking.ts";
import { getSupportedThinkingLevels } from "../src/models/thinking.ts";
import { getBuiltinModels } from "../src/providers/all.ts";
import type { Api, Model } from "../src/types.ts";

/** Vendor reasoning contracts, checked over every catalog model of the family so new releases are covered. */
const models = (provider: string, family: RegExp): Model<Api>[] =>
	(getBuiltinModels(provider as never) as Model<Api>[]).filter((model) => family.test(model.id));

describe("family reasoning contracts", () => {
	it("OpenAI: GPT-6 Astra and GPT-6.1+ Sol never send reasoning.effort none; Sol 6.0, Luna and Terra do", () => {
		const rejecting = models("openai", /^gpt-6(\.\d+)?-astra|^gpt-6\.[1-9]\d*-sol/);
		const accepting = models("openai", /^gpt-6-sol$|^gpt-6(\.\d+)?-(luna|terra)$/);
		expect(rejecting.length).toBeGreaterThan(0);
		expect(accepting.length).toBeGreaterThan(0);
		for (const model of rejecting) expect(model.thinkingLevelMap?.off, model.id).toBeNull();
		for (const model of accepting) expect(model.thinkingLevelMap?.off, model.id).toBe("none");
	});

	it("Google: every level a Gemini model offers resolves to a Google thinking level", () => {
		const gemini = models("google", /^gemini-(3|4)/);
		expect(gemini.some((model) => getSupportedThinkingLevels(model).includes("xhigh"))).toBe(true);
		for (const model of gemini) {
			for (const level of getSupportedThinkingLevels(model)) {
				if (level === "off") continue;
				expect(
					() => toGoogleThinkingLevel(resolveGoogleThinkingLevel(model as Model<"google-generative-ai">, level)),
					`${model.id} ${level}`,
				).not.toThrow();
			}
		}
	});

	it("DeepSeek: every V4 model offers low, high and max (api-docs.deepseek.com thinking mode)", () => {
		const direct = models("deepseek", /deepseek/);
		expect(direct.length).toBeGreaterThan(0);
		for (const model of direct.filter((m) => m.reasoning)) {
			expect(getSupportedThinkingLevels(model), model.id).toEqual(expect.arrayContaining(["low", "high", "max"]));
		}
	});

	it("Cloudflare Workers AI: DeepSeek takes reasoning_effort none, low, high and max, never a thinking object", () => {
		for (const model of models("cloudflare-workers-ai", /deepseek/)) {
			const compat = model.compat as { thinkingFormat?: string } | undefined;
			expect(compat?.thinkingFormat ?? "openai", model.id).toBe("openai");
			expect(model.thinkingLevelMap?.off, model.id).toBe("none");
			expect(getSupportedThinkingLevels(model), model.id).toEqual(["off", "low", "high", "max"]);
		}
	});

	it("Moonshot: Kimi K2.7 Code is always-thinking on every provider that relays it", () => {
		const relays = ["opencode", "opencode-go", "qwen-token-plan", "vercel-ai-gateway", "moonshotai"];
		const code = relays.flatMap((provider) => models(provider, /kimi-k2\.7-code/));
		expect(code.length).toBeGreaterThan(0);
		for (const model of code)
			expect(getSupportedThinkingLevels(model), `${model.provider}/${model.id}`).not.toContain("off");
	});

	it("OpenCode: DeepSeek V4 offers low (the API accepts reasoning_effort low)", () => {
		for (const provider of ["opencode", "opencode-go"]) {
			const deepseek = models(provider, /deepseek-v4/);
			expect(deepseek.length, provider).toBeGreaterThan(0);
			for (const model of deepseek)
				expect(getSupportedThinkingLevels(model), `${provider}/${model.id}`).toContain("low");
		}
	});

	it("Baseten: GLM 5.2 passes reasoning_effort low through as sent", () => {
		for (const model of models("baseten", /GLM-5\.2/))
			expect(getSupportedThinkingLevels(model), model.id).toContain("low");
	});

	it("xAI: Grok 4.3 offers none, low and medium; Grok 4.5 stops at high", () => {
		const [grok43] = models("xai", /^grok-4\.3$/);
		const [grok45] = models("xai", /^grok-4\.5$/);
		expect(getSupportedThinkingLevels(grok43)).toEqual(["off", "low", "medium"]);
		expect(getSupportedThinkingLevels(grok45)).toEqual(["low", "medium", "high"]);
	});
});
