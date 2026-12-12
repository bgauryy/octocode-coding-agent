import assert from "node:assert/strict";
import type { Stats } from "node:fs";
import type { SessionInfo } from "../../src/core/session-manager/types.ts";
import * as current from "../../src/core/session-manager/listing-cache.ts";

export async function verifyListingCache(cache: typeof current = current) {
	const stats = { size: 1, mtimeMs: 1, ctimeMs: 1, ino: 1 } as Stats;
	const info = (path: string, text: string): SessionInfo => ({
		path,
		id: path,
		cwd: "/fixture",
		created: new Date(0),
		modified: new Date(0),
		messageCount: 1,
		firstMessage: "",
		allMessagesText: text,
	});
	cache.clearListedSessionInfos();
	try {
		const scanText = "s".repeat(1024 * 1024);
		const scan = async (first: string) => {
			const generation = cache.beginListing();
			let parsed = 0;
			for (let index = 0; index < 40; index++) {
				const file = index === 0 ? first : String(index);
				await cache.listedSessionInfo(
					file,
					async () => {
						parsed++;
						return info(file, scanText);
					},
					stats,
					generation,
				);
			}
			return parsed;
		};
		assert.equal(await scan("first"), 40);
		assert.equal(await scan("first"), 9, "a full scan must not evict its own newest rows");
		assert.equal(await scan("new"), 10, "the next scan can admit a new session");
		assert.equal(await scan("new"), 9);
		cache.clearListedSessionInfos();
		const big = "x".repeat(10 * 1024 * 1024);
		const reads = new Map<string, number>();
		const read = (file: string) =>
			cache.listedSessionInfo(
				file,
				async () => {
					reads.set(file, (reads.get(file) ?? 0) + 1);
					return info(file, big);
				},
				stats,
			);
		await read("a");
		await read("b");
		await read("c");
		await read("a"); // a is hot; b is the eviction candidate.
		await read("d");
		await read("d");
		assert.equal(reads.get("d"), 1, "a full cache must admit newly hot sessions");
		await read("a");
		assert.equal(reads.get("a"), 1, "a recently read session stays cached");
		await read("b");
		assert.equal(reads.get("b"), 2, "the least recently read session was evicted");
		assert(cache.listedSessionInfoUsage().size <= 32 * 1024 * 1024);
		cache.clearListedSessionInfos();
		let finish!: (value: SessionInfo | null) => void;
		const older = cache.listedSessionInfo(
			"race",
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
			stats,
		);
		const changed = { ...stats, mtimeMs: 2 };
		await cache.listedSessionInfo("race", async () => info("race", "newest"), changed);
		finish(info("race", "old"));
		await older;
		let reparses = 0;
		assert.equal(
			(
				await cache.listedSessionInfo(
					"race",
					async () => {
						reparses++;
						return info("race", "fallback");
					},
					changed,
				)
			)?.allMessagesText,
			"newest",
		);
		assert.equal(reparses, 0, "an older parse cannot replace a newer cached identity");
		cache.clearListedSessionInfos();
		const pending = cache.listedSessionInfo(
			"reset",
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
			stats,
		);
		cache.clearListedSessionInfos();
		finish(info("reset", "late"));
		await pending;
		assert.equal(cache.listedSessionInfoUsage().entries, 0, "clearing the cache invalidates in-flight admission");
		const gone = "/missing-octocode-listing-cache-fixture/session.jsonl";
		const deleted = cache.listedSessionInfo(
			gone,
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
			stats,
		);
		await cache.listedSessionInfo(gone, async () => null);
		finish(info(gone, "deleted"));
		await deleted;
		assert.equal(cache.listedSessionInfoUsage().entries, 0, "a missing file invalidates its older in-flight parse");
		return { lruAdmission: true, staleParseRefused: true, clearInvalidatesInFlight: true, bounded: true };
	} finally {
		cache.clearListedSessionInfos();
	}
}
