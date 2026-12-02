import type { AssistantMessage } from "@octocodeai/octocode-ai";
import { describe, expect, it } from "vitest";
import { collectCacheMisses, type ModelPriceSource } from "../../src/core/cache-stats.ts";
import type { SessionEntry } from "../../src/core/session-manager.ts";
import { prepare, type Entry } from "../../src/octocode/profiler/index.ts";

const models: ModelPriceSource = {
	getModel: () => ({ cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } }),
};

function reply(id: string, parentId: string | null, timestamp: number, usage: Record<string, number>, model = "m") {
	const cost = {
		input: ((usage.input ?? 0) * 3) / 1e6,
		output: 0,
		cacheRead: ((usage.cacheRead ?? 0) * 0.3) / 1e6,
		cacheWrite: ((usage.cacheWrite ?? 0) * 3.75) / 1e6,
		total: 0,
	};
	const message = {
		role: "assistant",
		content: [],
		api: "anthropic-messages",
		provider: "p",
		model,
		usage: { input: 0, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 0, ...usage, cost },
		stopReason: "stop",
		timestamp,
	} as AssistantMessage;
	return { type: "message", id, parentId, timestamp: new Date(timestamp).toISOString(), message };
}

const T0 = Date.parse("2026-11-08T10:00:00Z");

/** A warm reply, a partial miss, a full miss, a model switch, a system update and a compaction in one chain. */
function transcript(): SessionEntry[] {
	return [
		reply("a", null, T0, { cacheWrite: 20_000 }),
		reply("b", "a", T0 + 1000, { cacheRead: 20_000, input: 5_000 }),
		reply("c", "b", T0 + 2000, { input: 25_000 }),
		reply("d", "c", T0 + 3000, { cacheRead: 5_000, input: 20_000 }, "other"),
		{ type: "message", id: "s", parentId: "d", timestamp: "", message: { role: "system", content: "x" } },
		reply("e", "s", T0 + 4000, { input: 25_000 }),
		{ type: "compaction", id: "k", parentId: "e", timestamp: "" },
		reply("f", "k", T0 + 5000, { input: 100 }),
	] as unknown as SessionEntry[];
}

describe("profiler and session cache-miss scans agree", () => {
	it("give the same misses and costs for the same entries, a full miss priced at the model's read rate", () => {
		const entries = transcript();
		const session = collectCacheMisses(entries, models);
		const prepared = prepare(JSON.parse(JSON.stringify(entries)) as Entry[], models);
		const profiler = [...prepared.misses.entries()].map(([position, miss]) => ({
			id: prepared.entries[position].id,
			miss,
		}));
		const expected = [...session.entries()].map(([message, miss]) => ({
			id: entries.find((e) => e.type === "message" && e.message === message)?.id,
			miss,
		}));
		expect(profiler).toEqual(expected);
		const full = expected.find((e) => e.id === "c");
		expect(full?.miss.fullMiss).toBe(true);
		// 25k missed tokens: paid 3/M against the 0.3/M read rate, not against 0.
		expect(full?.miss.missedCost).toBeCloseTo((25_000 * (3 - 0.3)) / 1e6, 9);
		expect(expected.length).toBeGreaterThanOrEqual(3);
	});

	it("without a price source the profiler prices a full miss against a zero read rate", () => {
		const prepared = prepare(JSON.parse(JSON.stringify(transcript())) as Entry[]);
		const full = [...prepared.misses.entries()].find(([position]) => prepared.entries[position].id === "c")?.[1];
		expect(full?.missedCost).toBeCloseTo((25_000 * 3) / 1e6, 9);
	});
});
