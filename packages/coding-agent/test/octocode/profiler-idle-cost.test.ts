import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createProfiler, type ProfilerMember } from "../../src/octocode/profiler/service.ts";
import { appendPrepared, prepare, type Entry } from "../../src/octocode/profiler/entries.ts";
import { TranscriptCache } from "../../src/octocode/profiler/transcript-cache.ts";

const roots: string[] = [];
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

const reply = (id: string, text: string) =>
	`${JSON.stringify({ id, type: "message", timestamp: new Date().toISOString(), message: { role: "assistant", model: "test", provider: "test", content: text, usage: { input: 40, output: 10, cacheRead: 0, cacheWrite: 0 } } })}\n`;

function folder(): string {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), "profile-idle-"));
	roots.push(root);
	return root;
}

it("an unchanged tick derives no agent rows, and a grown transcript still reaches the listener at the next tick", () => {
	vi.useFakeTimers();
	const file = path.join(folder(), "main.jsonl");
	fs.writeFileSync(file, reply("a", "answer"));
	const self: ProfilerMember = { id: "main", role: "main", status: "idle" };
	const children = Array.from({ length: 6 }, (_, index): ProfilerMember => ({
		id: `child-${index}`,
		role: "researcher",
		status: "idle",
	}));
	// Asked once per derived row that has a model: the cost of building the rows a frame compares.
	const contextWindowOf = vi.fn(() => 200_000);
	const profiler = createProfiler({
		sessionId: "s",
		self: () => self,
		coordinatorFile: () => file,
		members: () => children,
		traffic: () => [],
		transcript: () => file,
		contextWindowOf,
	});
	const listener = vi.fn();
	try {
		profiler.subscribe(listener);
		contextWindowOf.mockClear();
		vi.advanceTimersByTime(5_000);
		expect(contextWindowOf).not.toHaveBeenCalled();
		expect(listener).not.toHaveBeenCalled();
		fs.appendFileSync(file, reply("b", "second answer"));
		vi.advanceTimersByTime(1_000);
		expect(listener).toHaveBeenCalledWith(
			expect.objectContaining({ agent: expect.objectContaining({ id: "main" }), request: expect.anything() }),
		);
	} finally {
		profiler.close();
	}
});

it("keeps the parsed transcripts under the cache's cap after many were loaded", () => {
	vi.useFakeTimers();
	const root = folder();
	const cap = 2_000;
	const cache = new TranscriptCache(cap);
	const files = Array.from({ length: 40 }, (_, index) => {
		const file = path.join(root, `agent-${index}.jsonl`);
		fs.writeFileSync(file, reply(`r${index}`, "x".repeat(200)));
		return file;
	});
	const profiler = createProfiler(
		{
			sessionId: "s",
			self: () => undefined,
			coordinatorFile: () => undefined,
			members: () =>
				files.map((_, index): ProfilerMember => ({ id: `agent-${index}`, role: "general", status: "idle" })),
			traffic: () => [],
			transcript: (id) => files[Number(id.split("-")[1])],
		},
		cache,
	);
	try {
		// One agent at a time, a minute apart: the earlier ones are no longer in use.
		for (let index = 0; index < files.length; index++) {
			profiler.requests(`agent-${index}`);
			vi.advanceTimersByTime(60_000);
			expect(cache.bytes).toBeLessThanOrEqual(cap);
		}
		// An evicted transcript is read again on demand.
		expect(profiler.requests("agent-0")?.requests).toHaveLength(1);
	} finally {
		profiler.close();
	}
});

it("evicts finished subagent transcripts immediately under 1 Hz live polling instead of pinning all M files", () => {
	vi.useFakeTimers();
	const root = folder();
	const cap = 2_000;
	const cache = new TranscriptCache(cap);
	const mainFile = path.join(root, "main.jsonl");
	fs.writeFileSync(mainFile, reply("m0", "coordinator"));
	const files = Array.from({ length: 25 }, (_, index) => {
		const file = path.join(root, `done-${index}.jsonl`);
		fs.writeFileSync(file, reply(`d${index}`, "y".repeat(300)));
		return file;
	});
	const profiler = createProfiler(
		{
			sessionId: "s",
			self: () => ({ id: "main", role: "main", status: "working" }),
			coordinatorFile: () => mainFile,
			members: () =>
				files.map((_, index): ProfilerMember => ({
					id: `done-${index}`,
					role: "researcher",
					status: "idle",
					outcome: "done",
				})),
			traffic: () => [],
			transcript: (id) => files[Number(id.split("-")[1])],
		},
		cache,
	);
	try {
		profiler.subscribe(() => {});
		vi.advanceTimersByTime(1_000);
		expect(cache.bytes).toBeLessThanOrEqual(cap);
	} finally {
		profiler.close();
	}
});

it("appendPrepared incrementally matches full prepare() across misses, warmings, compactions and MCP outcomes", () => {
	const entries: Entry[] = [
		{
			id: "u0",
			parentId: null,
			type: "message",
			timestamp: "2026-01-01T00:00:00Z",
			message: { role: "user", content: "hi" },
		},
		{
			id: "a0",
			parentId: "u0",
			type: "message",
			timestamp: "2026-01-01T00:00:01Z",
			message: {
				role: "assistant",
				provider: "anthropic",
				model: "claude",
				timestamp: 1000,
				usage: {
					input: 5000,
					output: 100,
					cacheRead: 4000,
					cacheWrite: 1000,
					cost: { input: 0.01, output: 0, cacheRead: 0.001, cacheWrite: 0.002, total: 0.013 },
				},
			},
		},
		{
			id: "t0",
			parentId: "a0",
			type: "message",
			timestamp: "2026-01-01T00:00:02Z",
			message: { role: "toolResult", toolName: "mcp__octocode__search", isError: false, content: "ok" },
		},
		{
			id: "sys",
			parentId: "t0",
			type: "message",
			timestamp: "2026-01-01T00:00:03Z",
			message: { role: "system", content: "updated" },
		},
		{
			id: "a1",
			parentId: "sys",
			type: "message",
			timestamp: "2026-01-01T00:00:04Z",
			message: {
				role: "assistant",
				provider: "anthropic",
				model: "claude",
				timestamp: 4000,
				usage: {
					input: 9500,
					output: 120,
					cacheRead: 500,
					cacheWrite: 0,
					cost: { input: 0.02, output: 0, cacheRead: 0.0005, cacheWrite: 0, total: 0.0205 },
				},
			},
		},
		{ id: "c0", parentId: "a1", type: "compaction", timestamp: "2026-01-01T00:00:05Z", summary: "sum" },
		{
			id: "a2",
			parentId: "c0",
			type: "message",
			timestamp: "2026-01-01T00:00:06Z",
			message: {
				role: "assistant",
				provider: "anthropic",
				model: "claude",
				timestamp: 6000,
				usage: { input: 3000, output: 80, cacheRead: 0, cacheWrite: 3000 },
			},
		},
	];
	let incremental = prepare([]);
	for (const entry of entries) {
		incremental = appendPrepared(incremental, [structuredClone(entry)]);
	}
	const whole = prepare(structuredClone(entries));
	expect(incremental).toEqual(whole);
});
