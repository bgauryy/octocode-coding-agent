import { providers } from "@opencode-ai/models/snapshot";
import { describe, expect, it } from "vitest";
import { getSupportedThinkingLevels } from "../src/models/thinking.ts";
import { getBuiltinModels, getBuiltinProviders } from "../src/providers/all.ts";
import type { Api, Model } from "../src/types.ts";
import { getEffortThinkingLevelMap } from "../src/utils/thinking-level-rules.ts";

/**
 * Every built-in reasoning model offers the effort levels models.dev verifies for it, unless a provider rule below
 * explains why the route cannot. Rules name a provider and a model family, never one model id, so a new release of the
 * family inherits its provider's contract.
 */
const EXCEPTIONS: { provider: string; family: RegExp; levels: string[]; why: string }[] = [
	...["xai", "openrouter"].map((provider) => ({
		provider,
		family: /grok-4\.[35]$/,
		levels: ["high", "xhigh"],
		why: "xAI documents Grok 4.3 as none/low/medium and Grok 4.5 as treating xhigh as high (docs.x.ai reasoning)",
	})),
	{
		provider: "amazon-bedrock",
		family: /xai\.grok|google\.gemma/,
		levels: ["low", "medium", "high", "xhigh"],
		why: "unverified: AWS documents no Converse request shape for Grok effort, and Gemma 4 runs only on bedrock-mantle; effort stays automatic",
	},
	{
		provider: "azure",
		family: /deepseek-v4/,
		levels: ["max"],
		why: "unverified: Azure's DeepSeek how-to lists no effort values, so max stays off until a live call confirms it",
	},
	{
		provider: "opencode",
		family: /^qwen/,
		levels: ["xhigh"],
		why: "OpenCode serves Qwen over Anthropic Messages and Octocode sends a thinking budget there, so xhigh would equal high; OpenCode accepts output_config.effort xhigh but returned no reasoning for it",
	},
	{
		provider: "opencode-go",
		family: /^qwen/,
		levels: ["xhigh"],
		why: "unverified: OpenCode Go serves Qwen over Anthropic Messages with a thinking budget; whether it forwards output_config.effort xhigh is undocumented",
	},
	{
		provider: "openrouter",
		family: /mistral-large/,
		levels: ["low", "medium"],
		why: "OpenRouter's /api/v1/models lists only high and none for Mistral Large",
	},
];

function droppedLevels(provider: string, model: Model<Api>): string[] {
	const listing = (providers as Record<string, { models?: Record<string, { reasoning_options?: unknown[] }> }>)[
		provider
	]?.models?.[model.id];
	const verified = listing?.reasoning_options
		? getEffortThinkingLevelMap(listing.reasoning_options as never)
		: undefined;
	if (!model.reasoning || !verified) return [];
	const offered = new Set(getSupportedThinkingLevels(model));
	const excused = EXCEPTIONS.filter((rule) => rule.provider === provider && rule.family.test(model.id)).flatMap(
		(rule) => rule.levels,
	);
	return getSupportedThinkingLevels({ ...model, thinkingLevelMap: verified }).filter(
		(level) => level !== "off" && !offered.has(level) && !excused.includes(level),
	);
}

describe("models.dev effort coverage", () => {
	it("offers every effort level models.dev verifies, or names the provider rule that cannot", () => {
		const missing: string[] = [];
		for (const provider of getBuiltinProviders()) {
			for (const model of getBuiltinModels(provider) as Model<Api>[]) {
				const dropped = droppedLevels(provider, model);
				if (dropped.length) missing.push(`${provider}/${model.id}: ${dropped.join(",")}`);
			}
		}
		expect(missing).toEqual([]);
	});
});
