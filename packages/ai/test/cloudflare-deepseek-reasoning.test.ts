import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { streamSimple } from "../src/compat.ts";
import { completionsResponse, mockCompletionsFetch } from "./completions-fetch-fixture.ts";
import { providerModel } from "./provider-models.ts";

// Workers AI documents DeepSeek reasoning as top-level reasoning_effort (none, low, high, max) with no thinking object.

const mockState = vi.hoisted(() => ({ lastParams: undefined as Record<string, unknown> | undefined }));

mockCompletionsFetch((params: unknown) => {
	mockState.lastParams = params as Record<string, unknown>;
	return completionsResponse({
		async *[Symbol.asyncIterator]() {
			yield { choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } };
		},
	});
});

describe("Cloudflare Workers AI DeepSeek reasoning", () => {
	beforeEach(() => {
		mockState.lastParams = undefined;
		vi.stubEnv("CLOUDFLARE_API_KEY", "cf-token");
		vi.stubEnv("CLOUDFLARE_ACCOUNT_ID", "account-id");
	});
	afterEach(() => vi.unstubAllEnvs());

	it.each([
		["low", "low"],
		["high", "high"],
		["max", "max"],
	] as const)("sends reasoning_effort %s as %s without a thinking object", async (level, effort) => {
		const model = providerModel("cloudflare-workers-ai", { api: "openai-completions", family: "deepseek" });
		await streamSimple(
			model,
			{ messages: [{ role: "user", content: "hi", timestamp: Date.now() }] },
			{ reasoning: level },
		).result();
		expect(mockState.lastParams?.reasoning_effort).toBe(effort);
		expect(mockState.lastParams).not.toHaveProperty("thinking");
	});

	it("turns thinking off with reasoning_effort none", async () => {
		const model = providerModel("cloudflare-workers-ai", { api: "openai-completions", family: "deepseek" });
		await streamSimple(model, { messages: [{ role: "user", content: "hi", timestamp: Date.now() }] }).result();
		expect(mockState.lastParams?.reasoning_effort).toBe("none");
		expect(mockState.lastParams).not.toHaveProperty("thinking");
	});
});
