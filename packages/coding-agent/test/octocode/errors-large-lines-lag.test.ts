import { getFileStamp } from "@octocodeai/octocode-common/paths";
import { sessions, transcripts } from "../../../db/src/api.ts";
import { sharedAgentDb } from "../../src/storage/database.ts";
import { registeredWorkspace } from "../../src/storage/workspace-database.ts";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerArchiveTool } from "../../src/octocode/native/tools/archive/tool.ts";
import { writeSessionRecord } from "../../src/octocode/history/archive/record.ts";
import { setCurrentSession } from "../../src/octocode/shared/home.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

const why = { reason: "the user asked which tool errors keep happening" };

let saved: string | undefined;
beforeEach(() => {
	saved = process.env.OCTOCODE_HOME;
	process.env.OCTOCODE_HOME = tmp();
	setCurrentSession("me");
});
afterEach(() => {
	setCurrentSession(undefined);
	if (saved === undefined) delete process.env.OCTOCODE_HOME;
	else process.env.OCTOCODE_HOME = saved;
});

let entry = 0;
const result = (toolName: string, text: string, isError: boolean) => ({
	type: "message",
	id: `e${entry++}`,
	timestamp: "2026-10-25T10:00:00.000Z",
	message: { role: "toolResult", toolCallId: `toolu_${entry}`, toolName, content: [{ type: "text", text }], isError },
});

/** A repository whose one session's transcript holds `entries`; returns a caller of the archive tool in it. */
function archiveOver(entries: unknown[]) {
	const cwd = tmp();
	fs.mkdirSync(path.join(cwd, ".git"));
	const transcript = path.join(process.env.OCTOCODE_HOME!, "sessions", "a.jsonl");
	fs.mkdirSync(path.dirname(transcript), { recursive: true });
	fs.writeFileSync(transcript, entries.map((line) => JSON.stringify(line)).join("\n") + "\n");
	const id = "a";
	const workspaceId = registeredWorkspace(cwd).id;
	const db = sharedAgentDb();
	sessions.bind(db.db, id, workspaceId);
	db.mirror.transaction(() => {
		transcripts.save(
			db.mirror.db,
			id,
			transcript,
			JSON.stringify({ type: "session", id, cwd }),
			getFileStamp(transcript),
			(entries as { id: string; parentId?: string; type: string }[]).map((entry) => ({
				id: entry.id,
				parentId: entry.parentId ?? null,
				type: entry.type,
				json: JSON.stringify(entry),
			})),
			0,
		);
	});
	setCurrentSession("a");
	writeSessionRecord({
		session: "a",
		repository: registeredWorkspace(cwd).id,
		workspace: cwd,
		transcript,
		goal: { role: "user", text: "goal of a" },
		ending: [],
		toolCalls: 0,
	});
	setCurrentSession("me");
	const fake = fakeHost();
	registerArchiveTool(fake.api);
	const archive = fake.tools.get("archive");
	const ctx = fakeCtx({ cwd });
	return async (params: Record<string, unknown>) => {
		const out = await archive.execute("t1", params, undefined, undefined, ctx);
		return { text: out.content[0].text as string, details: out.details };
	};
}

/** Runs `work` while a 50 ms ticker records the longest event-loop stall. */
async function longestStall(work: () => Promise<unknown>): Promise<number> {
	let last = Date.now();
	let longest = 0;
	const ticker = setInterval(() => {
		longest = Math.max(longest, Date.now() - last);
		last = Date.now();
	}, 50);
	try {
		await work();
	} finally {
		clearInterval(ticker);
	}
	return Math.max(longest, Date.now() - last);
}

const MB = 1024 * 1024;
const bigText = (mb: number) => `error: ${"x".repeat(mb * MB)}`;
const toolCallLine = (id: string, mb: number) => ({
	type: "message",
	id: `c${id}`,
	timestamp: "2026-10-25T09:59:00.000Z",
	message: {
		role: "assistant",
		content: [
			{ type: "toolCall", id: `toolu_${id}`, name: "bash", arguments: { command: "x".repeat(mb * MB), cwd: "/" } },
		],
	},
});

describe("error scan over very large transcript lines", () => {
	for (const [name, entries] of [
		["20 MB error results", () => [result("bash", bigText(20), true), result("bash", bigText(20), true)]],
		["20 MB tool-call arguments", () => [toolCallLine("1", 20), toolCallLine("2", 20), result("bash", "boom", true)]],
		["20 MB ok results", () => [result("bash", bigText(20), false), result("bash", "boom", true)]],
	] as const) {
		it(`keeps the event loop free for ${name}`, async () => {
			const call = archiveOver(entries());
			const stall = await longestStall(async () => {
				await call({ ...why, errors: true });
			});
			// Measured on 20 MB lines: 8-170 ms per scan, linear in the line length; the yield every MiB and the 15 s budget bound the rest.
			expect(stall).toBeLessThan(1_000);
		}, 120_000);
	}
});
