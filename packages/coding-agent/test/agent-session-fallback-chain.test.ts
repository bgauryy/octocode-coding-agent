import { describe, expect, it } from "vitest";
import { fallbackSelectors } from "../src/core/agent-session/fallback-chain.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";

const plans = new Set(["openai-codex"]);
const billing = (provider: string) => (plans.has(provider) ? "plan" : "metered");

const settings = (retry: object, allow?: boolean) =>
	SettingsManager.inMemory({
		retry,
		...(allow === undefined ? {} : { runtime: { smartRouting: { allowPlanToMeteredEscalation: allow } } }),
	});

describe("fallbackSelectors after a plan-billed model", () => {
	const retry = { fallbackModels: ["openrouter/x", "openai-codex/y", "anthropic/z"] };

	it("drops metered selectors unless allowPlanToMeteredEscalation is on", () => {
		expect(fallbackSelectors(settings(retry), "openai-codex", "a", billing)).toEqual(["openai-codex/y"]);
		expect(fallbackSelectors(settings(retry, true), "openai-codex", "a", billing)).toEqual(retry.fallbackModels);
	});

	it("filters a chain the same way", () => {
		const chains = { fallbackChains: { "openai-codex/a": ["openrouter/x", "openai-codex/y"] } };
		expect(fallbackSelectors(settings(chains), "openai-codex", "a", billing)).toEqual(["openai-codex/y"]);
	});

	it("leaves a metered failing model's list alone", () => {
		expect(fallbackSelectors(settings(retry), "openrouter", "q", billing)).toEqual(retry.fallbackModels);
	});

	it("without billing facts nothing changes", () => {
		expect(fallbackSelectors(settings(retry), "openai-codex", "a")).toEqual(retry.fallbackModels);
	});
});
