import fs from "node:fs";
import type * as Fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeSharedAgentDb, type Db } from "../../../db/src/api.ts";
import type { Member } from "@octocodeai/octocode-contracts/team";
import { execCommand } from "../../src/core/exec.ts";
import { workspaceDb } from "../../src/storage/workspace-database.ts";
import { messagesPorts } from "../../src/octocode/profiler/messages-source.ts";
import { recentCalls } from "../../src/octocode/subagents/detail/recent-calls.ts";
import { TeamStore } from "../../src/octocode/team/store.ts";
import { tmp } from "./helpers.ts";

/** Bytes `fs.readSync` returned: the tail reader imports it by name, so the module itself is wrapped. */
const counted = vi.hoisted(() => ({ bytes: 0 }));
vi.mock("node:fs", async (original) => {
	const real = await original<typeof Fs>();
	const readSync = ((...args: Parameters<typeof real.readSync>) => {
		const n = real.readSync(...args);
		counted.bytes += n;
		return n;
	}) as typeof real.readSync;
	return { ...real, default: { ...real, readSync }, readSync };
});

afterEach(() => {
	vi.restoreAllMocks();
	closeSharedAgentDb();
});

const MB = 1024 * 1024;

const message = (id: string, parent: string | null, role: string, content: unknown, at: number): string =>
	JSON.stringify({
		type: "message",
		id,
		parentId: parent,
		timestamp: new Date(at).toISOString(),
		message: {
			role,
			content,
			timestamp: at,
			...(role === "assistant" ? { usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } } : {}),
		},
	});

/** A transcript of about `bytes` bytes: filler lines, then `calls` assistant lines each holding one tool call. */
function writeTranscript(file: string, bytes: number, calls = 0): void {
	const filler = message("f", null, "user", "x".repeat(8 * 1024), 1_000) + "\n";
	const fd = fs.openSync(file, "w");
	try {
		fs.writeSync(
			fd,
			JSON.stringify({ type: "session", version: 3, id: "s", timestamp: new Date(0).toISOString(), cwd: "/" }) + "\n",
		);
		const block = filler.repeat(128);
		for (let written = 0; written < bytes; written += block.length) fs.writeSync(fd, block);
		for (let n = 0; n < calls; n++) {
			const call = { type: "toolCall", id: `c${n}`, name: `tool${n}`, arguments: { command: `run ${n}` } };
			fs.writeSync(fd, message(`a${n}`, null, "assistant", [call], 2_000 + n) + "\n");
		}
	} finally {
		fs.closeSync(fd);
	}
}

describe("heavy flows stay bounded", () => {
	it("lists the last calls of a ~50 MB transcript from a bounded tail window, fast", () => {
		const dir = tmp();
		writeTranscript(path.join(dir, "2026_big.jsonl"), 50 * MB, 8);
		expect(fs.statSync(path.join(dir, "2026_big.jsonl")).size).toBeGreaterThan(50 * MB);
		counted.bytes = 0;
		const calls = recentCalls(dir, "big", 5);
		expect(calls.map((call) => call.name)).toEqual(["tool7", "tool6", "tool5", "tool4", "tool3"]);
		// The tail reader's window never exceeds 4 MiB, however long the file is.
		expect(counted.bytes).toBeGreaterThan(0);
		expect(counted.bytes).toBeLessThanOrEqual(4 * MB);
	});

	it("parses an unchanged large transcript once across 100 reads of the messages ports", () => {
		const file = path.join(tmp(), "own.jsonl");
		writeTranscript(file, 8 * MB, 2);
		const ports = messagesPorts({
			db: {} as Db,
			team: "t",
			members: () => [],
			ownId: "me",
			ownFile: () => file,
		});
		const ref = { agentId: "me", entry: 0 };
		const first = ports.transcript(ref);
		// Every later read of the unchanged file is a stat, never an open or a parse.
		const open = vi.spyOn(fs, "openSync");
		const stat = vi.spyOn(fs, "statSync");
		for (let n = 0; n < 100; n++) expect(ports.transcript(ref)).toEqual(first);
		expect(open.mock.calls.filter(([target]) => target === file)).toHaveLength(0);
		expect(stat.mock.calls.filter(([target]) => target === file).length).toBeGreaterThanOrEqual(100);
	});

	it("makes 50 edit declarations under a held write lock without waiting, and writes them all on the next save", () => {
		const cwd = tmp();
		fs.mkdirSync(path.join(cwd, ".git"));
		const file = path.join(tmp(), "team.sqlite");
		const store = TeamStore.open(cwd, file);
		const me: Member = {
			id: "inky",
			role: "inky",
			pid: process.pid,
			status: "idle",
			joinedAt: 1_000,
			updatedAt: Date.now(),
			toolCalls: 0,
			input: 0,
			cacheRead: 0,
			output: 0,
			cost: 0,
			unpriced: false,
		};
		const other = new DatabaseSync(workspaceDb(cwd, { ...process.env, OCTOCODE_AGENT_DB: file }).agent.file);
		try {
			store.save(me);
			other.exec("BEGIN IMMEDIATE");
			const quick = vi.spyOn(store, "quick");
			for (let n = 0; n < 50; n++) store.editing.declareWithoutWaiting("inky", path.join(store.workspace, `f${n}.ts`));
			// Each ran with no busy wait (`quick`); none waited for the lock.
			expect(quick).toHaveBeenCalledTimes(50);
			quick.mockRestore();
			expect(other.prepare("SELECT COUNT(*) AS n FROM leases WHERE owner = 'inky'").get()).toEqual({ n: 0 });
			other.exec("COMMIT");
			expect(store.save({ ...me, updatedAt: Date.now() })).toBe(true);
			expect(other.prepare("SELECT COUNT(*) AS n FROM leases WHERE owner = 'inky'").get()).toEqual({ n: 50 });
		} finally {
			store.close();
			other.close();
		}
	});

	it("keeps at most maxBytes of a child printing 50 MiB, and says it truncated", async () => {
		const script = `const c=Buffer.alloc(1<<20,97);for(let i=0;i<50;i++)process.stdout.write(c);for(let i=0;i<50;i++)process.stderr.write(c);`;
		const result = await execCommand(process.execPath, ["-e", script], process.cwd(), {
			maxBytes: 64 * 1024,
			timeout: 15_000,
		});
		expect(result.code).toBe(0);
		expect(result.truncated).toBe(true);
		// 100 MiB went through the pipes; the result holds at most maxBytes of each.
		expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(64 * 1024);
		expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(64 * 1024);
	});
});
