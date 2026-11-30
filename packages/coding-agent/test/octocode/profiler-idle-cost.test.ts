import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { createProfiler, type ProfilerMember } from "../../src/octocode/profiler/service.ts";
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
