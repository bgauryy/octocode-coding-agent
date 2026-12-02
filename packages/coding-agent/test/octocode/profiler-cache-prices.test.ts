import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { collectCacheMisses, type ModelPriceSource } from "../../src/core/cache-stats.ts";
import type { SessionEntry } from "../../src/core/session-manager.ts";
import { createProfiler } from "../../src/octocode/profiler/index.ts";
import { messagesPorts } from "../../src/octocode/profiler/messages-source.ts";
import { TranscriptCache } from "../../src/octocode/profiler/transcript-cache.ts";

const T0 = Date.parse("2026-11-08T10:00:00Z");
const looked: string[] = [];
const models: ModelPriceSource = {
	getModel: (provider, id) => {
		looked.push(`${provider}/${id}`);
		return { cost: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 } };
	},
};

function reply(id: string, parentId: string | null, at: number, usage: Record<string, number>) {
	const cost = {
		input: ((usage.input ?? 0) * 3) / 1e6,
		output: 0,
		cacheRead: ((usage.cacheRead ?? 0) * 0.3) / 1e6,
		cacheWrite: ((usage.cacheWrite ?? 0) * 3.75) / 1e6,
		total: 0,
	};
	return {
		type: "message",
		id,
		parentId,
		timestamp: new Date(T0 + at).toISOString(),
		message: {
			role: "assistant",
			content: [],
			api: "anthropic-messages",
			provider: "p",
			model: "m",
			usage: { input: 0, output: 5, cacheRead: 0, cacheWrite: 0, totalTokens: 0, ...usage, cost },
			stopReason: "stop",
			timestamp: T0 + at,
		},
	};
}

const warm = reply("a", null, 0, { cacheWrite: 20_000 });
const fullMiss = reply("c", "a", 2000, { input: 25_000 });
const later = reply("d", "c", 3000, { input: 25_000 });
const header = { type: "session", version: 3, id: "s", timestamp: new Date(T0).toISOString(), cwd: "/" };
const jsonl = (...rows: unknown[]) => rows.map((row) => `${JSON.stringify(row)}\n`).join("");

let dir: string;
afterEach(() => {
	looked.length = 0;
	fs.rmSync(dir, { recursive: true, force: true });
});
const folder = () => (dir = fs.mkdtempSync(path.join(os.tmpdir(), "profiler-prices-")));

/** The session scan's own number for the same entries. */
function sessionMissedCost(rows: unknown[], id: string): number {
	const entries = rows as SessionEntry[];
	const found = [...collectCacheMisses(entries, models).entries()].find(
		([message]) => entries.find((e) => e.type === "message" && e.message === message)?.id === id,
	);
	return found![1].missedCost;
}

describe("profiler prices a full cache miss like the session scan", () => {
	it("a transcript cache given the price source, in one load and in an appended one", () => {
		const file = path.join(folder(), "t.jsonl");
		fs.writeFileSync(file, jsonl(header, warm, fullMiss));
		const cache = new TranscriptCache(undefined, models);
		const first = cache.load(file)!;
		const missOf = (prepared: typeof first, id: string) =>
			[...prepared.misses].find(([position]) => prepared.entries[position].id === id)?.[1];
		const expected = sessionMissedCost([warm, fullMiss], "c");
		expect(expected).toBeCloseTo((20_000 * (3 - 0.3)) / 1e6, 9);
		expect(missOf(first, "c")?.missedCost).toBeCloseTo(expected, 9);
		// The file grows: the appended parse keeps the price source.
		fs.appendFileSync(file, jsonl(later));
		const grown = cache.load(file)!;
		expect(missOf(grown, "c")?.missedCost).toBeCloseTo(expected, 9);
		expect(missOf(grown, "d")?.missedCost).toBeCloseTo(sessionMissedCost([warm, fullMiss, later], "d"), 9);
	});

	it("createProfiler reads transcripts with the source's prices", () => {
		const file = path.join(folder(), "main.jsonl");
		fs.writeFileSync(file, jsonl(header, warm, fullMiss));
		const profiler = createProfiler({
			sessionId: "s",
			self: () => ({ id: "main", role: "main", status: "idle" }),
			coordinatorFile: () => file,
			members: () => [],
			traffic: () => [],
			transcript: () => file,
			models,
		});
		try {
			profiler.agents();
			expect(looked).toContain("p/m");
		} finally {
			profiler.close();
		}
	});

	it("the messages page reads transcripts with the sources' prices", () => {
		const file = path.join(folder(), "m.jsonl");
		fs.writeFileSync(file, jsonl(header, warm, fullMiss));
		const ports = messagesPorts({
			db: {} as never,
			team: "t",
			members: () => [],
			ownId: "me",
			ownFile: () => file,
			models,
		});
		ports.transcript({ agentId: "me", entry: 0 });
		expect(looked).toContain("p/m");
	});
});
