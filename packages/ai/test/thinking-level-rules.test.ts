import { describe, expect, it } from "vitest";
import { applyThinkingLevelRules, inferThinkingLevelMap } from "../src/utils/thinking-level-rules.ts";

const base = { provider: "p", api: "openai-responses", reasoning: true } as const;

describe("thinking level rules", () => {
	it("infers the map the generator would apply", () => {
		const model = { ...base, id: "gpt-5.5-pro", thinkingLevelMap: undefined } as never;
		const inferred = inferThinkingLevelMap(model);
		const applied = { ...(model as object) } as { thinkingLevelMap?: unknown };
		applyThinkingLevelRules(applied as never);
		expect(inferred).toEqual(applied.thinkingLevelMap);
		expect(inferred).toMatchObject({ off: null, minimal: null, low: null, xhigh: "xhigh" });
	});

	it("returns nothing for a non-reasoning model or one that has a map", () => {
		expect(inferThinkingLevelMap({ ...base, id: "gpt-5.5", reasoning: false })).toBeUndefined();
		expect(inferThinkingLevelMap({ ...base, id: "gpt-5.5", thinkingLevelMap: {} })).toBeUndefined();
	});
});

const mapOf = (model: { id: string; provider?: string; api?: string }) => {
	const target = { ...base, ...model } as { thinkingLevelMap?: Record<string, string | null> };
	applyThinkingLevelRules(target as never);
	return target.thinkingLevelMap;
};

describe("thinking rules follow the model family, not an id substring", () => {
	const claudeAliases = (name: string) => [
		name,
		`anthropic/${name}`,
		`global.anthropic.${name}-v1:0`,
		`${name}@20260101`,
		`${name}-20260101`,
		`vertex_ai/${name}`,
	];

	it("gives Opus 4.7 and later, Sonnet 5 and later and Haiku 5 and later xhigh and max, behind any gateway prefix", () => {
		for (const name of [
			"claude-opus-4-7",
			"claude-opus-4.8",
			"claude-opus-4-10",
			"claude-opus-5-5",
			"claude-opus-6",
			"claude-sonnet-5",
			"claude-sonnet-6",
			"claude-haiku-5-5",
		]) {
			for (const id of claudeAliases(name)) {
				expect(mapOf({ id, api: "anthropic-messages" }), id).toMatchObject({ xhigh: "xhigh", max: "max" });
			}
		}
	});

	it("gives Opus and Sonnet 4.6 max only, and no Claude 4.5 or older any", () => {
		for (const id of [...claudeAliases("claude-opus-4-6"), ...claudeAliases("claude-sonnet-4.6")]) {
			const map = mapOf({ id, api: "anthropic-messages" });
			expect(map, id).toMatchObject({ max: "max" });
			expect(map?.xhigh, id).toBeUndefined();
		}
		for (const id of [
			"claude-opus-4-5",
			"claude-opus-4-5-20251101",
			"claude-opus-4-20250514",
			"claude-sonnet-4-5",
			"claude-3-7-sonnet-20250219",
			"claude-3-5-haiku-20241022",
		]) {
			expect(mapOf({ id, api: "anthropic-messages" }), id).toBeUndefined();
		}
	});

	it("gives GPT 5.2 and later xhigh, GPT 5.6 and later max on OpenAI APIs, and nothing to older or other models", () => {
		for (const id of ["gpt-5.2", "openai/gpt-5.4-mini", "azure/gpt-5.5", "gpt-5.7", "gpt-6-sol", "gpt-7"]) {
			expect(mapOf({ id })?.xhigh, id).toBe("xhigh");
		}
		for (const id of ["gpt-5.6-sol", "openai/gpt-5.7", "gpt-6-luna", "gpt-7"]) {
			expect(mapOf({ id })?.max, id).toBe("max");
		}
		for (const id of ["gpt-5.5", "gpt-5.2-codex"]) expect(mapOf({ id })?.max, id).toBeUndefined();
		for (const id of ["gpt-5.1", "gpt-5", "gpt-4.1", "gpt-oss-120b"]) {
			expect(mapOf({ id })?.xhigh, id).toBeUndefined();
		}
	});
});
