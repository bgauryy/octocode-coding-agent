/**
 * Case matrix of the thinking-level decision (`thinking-level`): every catalog model with every level, and synthetic
 * models covering each `thinkingLevelMap` shape. `thinking-level-fixtures.test.ts` pins the plan Rust returns.
 */
import { MODELS } from "../src/models.generated.ts";
import type { Api, Model, ModelThinkingLevel } from "../src/types.ts";

export const LEVELS: ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

function synthetic(): Model<Api>[] {
	const base = {
		id: "synthetic",
		name: "synthetic",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "https://example.invalid",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 200_000,
		maxTokens: 32_000,
	} as unknown as Model<Api>;
	const maps: (Record<string, string | null> | undefined)[] = [
		undefined,
		{},
		{ xhigh: "xhigh" },
		{ max: "max", xhigh: "xhigh" },
		{ minimal: null },
		{ minimal: null, low: null },
		{ off: null },
		{ off: null, minimal: null, low: null, medium: null, high: null },
		{ off: null, minimal: null, low: null, medium: null, high: null, xhigh: null, max: null },
		{ high: "x", medium: null, max: "m" },
	];
	const models: Model<Api>[] = [];
	for (const reasoning of [false, true])
		for (const map of maps)
			models.push({ ...base, id: `synthetic-${models.length}`, reasoning, ...(map ? { thinkingLevelMap: map } : {}) });
	models.push({ ...base, id: "synthetic-none", api: "openai-completions", reasoning: true, compat: {} } as Model<Api>);
	return models;
}

export function thinkingLevelModels(): Model<Api>[] {
	const catalog = Object.values(MODELS).flatMap((byId) => Object.values(byId) as Model<Api>[]);
	return [...catalog, ...synthetic()];
}
