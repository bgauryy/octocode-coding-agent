import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { appendPrepared, prepare, sealPrepared, type Entry } from "../../src/octocode/profiler/entries.ts";
import { createProfiler, type ProfilerMember } from "../../src/octocode/profiler/service.ts";
import { TranscriptCache } from "../../src/octocode/profiler/transcript-cache.ts";

const roots: string[] = [];
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const folder = (): string => {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "profile-heap-"));
	roots.push(root);
	return root;
};

const reply = (id: string, text: string) =>
	`${JSON.stringify({
		id,
		type: "message",
		timestamp: "2026-01-01T00:00:00Z",
		message: {
			role: "assistant",
			model: "test",
			provider: "test",
			content: text,
			usage: { input: 40, output: 10, cacheRead: 0, cacheWrite: 0 },
		},
	})}\n`;

describe("profiler heap bounds and lifecycle", () => {
	it("sealPrepared releases incremental cursor state and appendPrepared falls back cleanly", () => {
		const entry: Entry = {
			id: "a0",
			type: "message",
			timestamp: "2026-01-01T00:00:00Z",
			message: { role: "assistant", model: "test", provider: "test", usage: { input: 10, output: 5 } },
		};
		const models = { getModel: () => undefined };
		const prepared = prepare([entry], models);
		expect(appendPrepared(prepared, [])).toBe(prepared);

		sealPrepared(prepared);
		const rebuilt = appendPrepared(prepared, []);
		expect(rebuilt).not.toBe(prepared);
		expect(rebuilt.entries).toEqual(prepared.entries);
		expect(rebuilt.models).toBe(models);
	});

	it("releases codec when active transitions to false and falls back to full re-parse if file later grows", () => {
		const dir = folder();
		const activeFile = path.join(dir, "active.jsonl");
		const endedFile = path.join(dir, "ended.jsonl");
		fs.writeFileSync(activeFile, reply("a0", "first"));
		fs.writeFileSync(endedFile, reply("e0", "first"));

		const cache = new TranscriptCache();
		cache.load(activeFile, { active: true });
		cache.load(endedFile, { active: true });
		// Transition endedFile to inactive: releases codec and seals prepared cursor.
		cache.load(endedFile, { active: false });

		const readSpy = vi.spyOn(fs, "readSync");
		const readCalls = () => readSpy.mock.calls as unknown[][];
		fs.appendFileSync(activeFile, reply("a1", "second"));
		const grownActive = cache.load(activeFile, { active: true });
		expect(grownActive?.requests).toHaveLength(2);
		expect(readCalls().at(-1)?.[4]).toBeGreaterThan(0);

		readSpy.mockClear();
		fs.appendFileSync(endedFile, reply("e1", "second"));
		const grownEnded = cache.load(endedFile, { active: false });
		expect(grownEnded?.requests).toHaveLength(2);
		expect(readCalls().at(-1)?.[4]).toBe(0);
	});

	it("preserves active state on one-shot load(file) reads instead of flipping ended entries back to active", () => {
		const dir = folder();
		const endedFile = path.join(dir, "ended.jsonl");
		const activeFile = path.join(dir, "active.jsonl");
		const oneShotFile = path.join(dir, "oneshot.jsonl");
		fs.writeFileSync(endedFile, reply("e0", "done"));
		fs.writeFileSync(activeFile, reply("a0", "working"));
		fs.writeFileSync(oneShotFile, reply("o0", "historical"));

		const cache = new TranscriptCache();
		cache.load(endedFile, { active: false });
		cache.load(activeFile, { active: true });
		// One-shot reads without options must keep ended as inactive, active as active, and new files as inactive.
		cache.load(endedFile);
		cache.load(activeFile);
		cache.load(oneShotFile);

		const activeSize = fs.statSync(activeFile).size;
		cache.trimIdle();
		expect(cache.bytes).toBe(activeSize);
	});

	it("evicts ended transcripts in LRU order once idle bytes exceed idleMaxBytes without waiting for maxBytes", () => {
		const dir = folder();
		const activeFile = path.join(dir, "main.jsonl");
		fs.writeFileSync(activeFile, reply("m0", "a".repeat(300)));
		const endedFiles = Array.from({ length: 6 }, (_, index) => {
			const file = path.join(dir, `ended-${index}.jsonl`);
			fs.writeFileSync(file, reply(`e${index}`, "b".repeat(300)));
			return file;
		});

		const activeSize = fs.statSync(activeFile).size;
		const endedSize = fs.statSync(endedFiles[0]).size;
		// maxBytes is large (100 KiB), but idleMaxBytes only holds 2 ended transcripts.
		const idleCap = endedSize * 2;
		const cache = new TranscriptCache(100_000, undefined, idleCap);

		cache.load(activeFile, { active: true });
		for (const file of endedFiles) cache.load(file, { active: false });

		expect(cache.bytes).toBeLessThanOrEqual(activeSize + idleCap);
		expect(cache.bytes).toBeGreaterThanOrEqual(activeSize);
	});

	it("trims idle entries when the last subscriber unsubscribes and clears cache on close()", () => {
		vi.useFakeTimers();
		const dir = folder();
		const mainFile = path.join(dir, "main.jsonl");
		const doneFile = path.join(dir, "done.jsonl");
		fs.writeFileSync(mainFile, reply("m0", "working"));
		fs.writeFileSync(doneFile, reply("d0", "finished"));

		const cache = new TranscriptCache();
		const self: ProfilerMember = { id: "main", role: "main", status: "working" };
		const done: ProfilerMember = { id: "done-1", role: "researcher", status: "idle", outcome: "done" };
		const profiler = createProfiler(
			{
				sessionId: "s",
				self: () => self,
				coordinatorFile: () => mainFile,
				members: () => [done],
				traffic: () => [],
				transcript: (id) => (id === done.id ? doneFile : undefined),
			},
			cache,
		);

		const mainSize = fs.statSync(mainFile).size;
		const doneSize = fs.statSync(doneFile).size;

		const stop = profiler.subscribe(() => {});
		expect(cache.bytes).toBe(mainSize + doneSize);

		// One-shot requests/transcript reads on ended member keep it inactive.
		expect(profiler.requests(done.id)?.requests).toHaveLength(1);
		expect(profiler.transcript(done.id, 0)?.entries).toHaveLength(1);

		// Last unsubscribe trims idle entries immediately, keeping only the active main transcript.
		stop();
		expect(cache.bytes).toBe(mainSize);

		// close() clears the entire cache.
		profiler.close();
		expect(cache.bytes).toBe(0);
	});
});
