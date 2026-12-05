import type { AssistantMessage } from "@octocodeai/octocode-ai";
import { describe, expect, it } from "vitest";
import { detectCacheMiss, minCacheableTokens, type ModelPriceSource } from "../src/core/cache-stats.ts";
import type { SessionEntry } from "../src/core/session-manager.ts";

const cost = { input: 1, output: 1, cacheRead: 0.1, cacheWrite: 0 };
const zero = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };

const catalog = (promptCache?: { minTokens?: number } | false): ModelPriceSource => ({
	getModel: () => ({ cost, ...(promptCache !== undefined ? { promptCache } : {}) }),
});

function turn(usage: { input: number; cacheRead: number }, timestamp: number): AssistantMessage {
	return {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "p",
		model: "m",
		usage: { ...usage, output: 10, cacheWrite: 0, totalTokens: 0, cost: zero },
		stopReason: "stop",
		timestamp,
	};
}

const first = turn({ input: 0, cacheRead: 20_000 }, 0);
const entries: SessionEntry[] = [{ type: "message", id: "e1", parentId: null, timestamp: "", message: first }];
/** Re-bills `missed` tokens of the previous 20,000-token prompt. */
const missing = (missed: number) => turn({ input: missed + 500, cacheRead: 20_000 - missed }, 1000);

describe("the cache-miss noise floor follows the model's catalog minimum", () => {
	it("is the model's promptCache.minTokens", () => {
		expect(minCacheableTokens(catalog({ minTokens: 3000 }), "p", "m")).toBe(3000);
	});

	it("is 1024 for a model that lists none, and when no catalog is given", () => {
		expect(minCacheableTokens(catalog({}), "p", "m")).toBe(1024);
		expect(minCacheableTokens(catalog(false), "p", "m")).toBe(1024);
		expect(minCacheableTokens(catalog(), "p", "m")).toBe(1024);
		expect(minCacheableTokens({ getModel: () => undefined }, "p", "m")).toBe(1024);
		expect(minCacheableTokens(undefined, "p", "m")).toBe(1024);
	});

	it("ignores a 2,500-token miss under a 3,000 minimum, and counts it under the default", () => {
		expect(detectCacheMiss(entries, missing(2500), catalog({ minTokens: 3000 }))).toBeUndefined();
		expect(detectCacheMiss(entries, missing(2500), catalog())?.missedTokens).toBe(2500);
	});

	it("counts a miss above the minimum", () => {
		expect(detectCacheMiss(entries, missing(3500), catalog({ minTokens: 3000 }))?.missedTokens).toBe(3500);
	});
});
