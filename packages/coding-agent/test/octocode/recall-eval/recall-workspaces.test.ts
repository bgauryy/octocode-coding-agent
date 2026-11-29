import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getFileStamp } from "@octocodeai/octocode-common/paths";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeSharedAgentDb, compactions, sessions, transcripts } from "../../../../db/src/api.ts";
import { writeSessionRecord } from "../../../src/octocode/history/archive/record.ts";
import { type Segment, writeSegment } from "../../../src/octocode/history/archive.ts";
import { closeArchiveIndex } from "../../../src/octocode/history/index/client.ts";
import { repairRecallIndexes } from "../../../src/octocode/history/index/startup.ts";
import { setCurrentSession } from "../../../src/octocode/shared/home.ts";
import { registerArchiveTool } from "../../../src/octocode/native/tools/archive/tool.ts";
import { sharedAgentDb } from "../../../src/storage/database.ts";
import { registeredWorkspace } from "../../../src/storage/workspace-database.ts";
import { fakeCtx, fakeHost } from "../fake-host.ts";

/**
 * Two registered workspaces whose sessions all say the same distinctive word and name the same file: a search from one
 * workspace finds its own segments, transcripts and summaries and never the other's, before and after the indexes are
 * repaired.
 */

const WORD = "zorbulate";
const FILE = "shared/lib/flux-capacitor.ts";
const WHY = { reason: "workspace isolation" };

interface Side {
	cwd: string;
	segment: string;
	transcript: string;
	summary: string;
}

let root: string;
const saved: Record<string, string | undefined> = {};
const sides: Record<"A" | "B", Side> = {} as never;
let tools: Map<string, { execute: (...args: unknown[]) => Promise<{ content: { text: string }[] }> }>;

function seed(name: "A" | "B"): Side {
	const cwd = path.join(root, `repo-${name}`);
	fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
	const workspace = registeredWorkspace(cwd).id;
	const agent = sharedAgentDb();
	const side: Side = { cwd, segment: `seg${name}`, transcript: `tra${name}`, summary: `sum${name}` };

	setCurrentSession(side.segment);
	const segment: Omit<Segment, "n"> = {
		session: side.segment,
		entry: `c-${side.segment}`,
		tokensBefore: 1_000,
		method: "standalone",
		tldr: `notes ${name}`,
		topics: ["notes"],
		readFiles: [],
		modifiedFiles: [FILE],
		messages: 1,
	};
	writeSegment(segment, `### assistant\nWe ${WORD} the queue in ${FILE}.`);
	writeSessionRecord({
		session: side.segment,
		repository: workspace,
		workspace: cwd,
		goal: { role: "user", text: `goal ${side.segment}` },
		ending: [],
		toolCalls: 0,
	});

	const entries = [
		{
			type: "message",
			id: `a-${name}`,
			timestamp: "2026-10-21T10:00:00.000Z",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: `c-${name}`, name: "read", arguments: { path: FILE, note: WORD } }],
			},
		},
	];
	const file = path.join(root, "home", "sessions", `${side.transcript}.jsonl`);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, `${entries.map((line) => JSON.stringify(line)).join("\n")}\n`);
	sessions.bind(agent.db, side.transcript, workspace);
	agent.mirror.transaction(() =>
		transcripts.save(
			agent.mirror.db,
			side.transcript,
			file,
			JSON.stringify({ type: "session", id: side.transcript, cwd }),
			getFileStamp(file),
			entries.map((line) => ({ id: line.id, parentId: null, type: line.type, json: JSON.stringify(line) })),
			0,
		),
	);
	setCurrentSession(side.transcript);
	writeSessionRecord({
		session: side.transcript,
		repository: workspace,
		workspace: cwd,
		transcript: file,
		goal: { role: "user", text: `goal ${side.transcript}` },
		ending: [],
		toolCalls: 1,
	});

	sessions.bind(agent.db, side.summary, workspace);
	compactions.save(agent.mirror.db, {
		workspace,
		sessionId: side.summary,
		entryId: `c-${side.summary}`,
		summary: `## Done\nWe ${WORD} jobs in ${FILE}.`,
		committedAt: Date.now(),
		originVerified: true,
		metadata: {},
		detailFile: null,
		detailState: "missing",
	});
	setCurrentSession("me");
	return side;
}

beforeAll(async () => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-recall-ws-")));
	for (const name of ["OCTOCODE_HOME", "OCTOCODE_AGENT_DB", "OCTOCODE_MEMORY_AUTO"]) saved[name] = process.env[name];
	process.env.OCTOCODE_HOME = path.join(root, "home");
	process.env.OCTOCODE_AGENT_DB = path.join(root, "home", "octocode.db");
	process.env.OCTOCODE_MEMORY_AUTO = "";
	sides.A = seed("A");
	sides.B = seed("B");
	const host = fakeHost();
	registerArchiveTool(host.api);
	tools = host.tools as never;
	await closeArchiveIndex();
}, 60_000);

afterAll(() => {
	setCurrentSession(undefined);
	closeSharedAgentDb();
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	fs.rmSync(root, { recursive: true, force: true });
});

async function search(from: "A" | "B", keywords: string, source: string): Promise<string> {
	const out = await tools
		.get("archive")!
		.execute("iso", { ...WHY, keywords, source }, undefined, undefined, fakeCtx({ cwd: sides[from].cwd }));
	return out.content[0].text;
}

const ids = (side: Side) => [side.segment, side.transcript, side.summary];

describe.each(["A", "B"] as const)("workspace %s searches", (from) => {
	const other = from === "A" ? "B" : "A";

	it.each([[WORD], ["flux-capacitor.ts"], ["shared/lib/"], [FILE]])(
		"%s: only its own sessions come back",
		async (keywords) => {
			for (const source of ["sessions", "all"]) {
				const text = await search(from, keywords, source);
				for (const own of [sides[from].segment, sides[from].transcript])
					expect(text, `${source}: ${own}`).toContain(own);
				for (const foreign of ids(sides[other])) expect(text, `${source}: leaked ${foreign}`).not.toContain(foreign);
			}
		},
	);

	it("its summary hit is its own, by keywords on compactions as well", async () => {
		const text = await search(from, WORD, "compactions");
		expect(text).toContain(sides[from].summary);
		expect(text).not.toContain(sides[other].summary);
	});
});

describe("after the indexes are repaired", () => {
	it("repair files every session but a search still returns only the searching workspace's", async () => {
		const db = sharedAgentDb().mirror.db;
		db.exec(
			"DROP TRIGGER transcript_fts_delete; DROP TABLE transcript_fts; DROP TABLE transcript_fts_keys; DROP TABLE transcript_fts_meta; DROP TRIGGER compaction_fts_insert; DROP TRIGGER compaction_fts_update; DROP TRIGGER compaction_fts_delete; DROP TABLE compaction_fts;",
		);
		closeSharedAgentDb();
		await repairRecallIndexes();
		const indexed = sharedAgentDb().mirror.db;
		const filed = indexed.prepare("SELECT DISTINCT session_id FROM transcript_fts_keys ORDER BY session_id").all() as {
			session_id: string;
		}[];
		expect(filed.map((row) => row.session_id)).toEqual([sides.A.transcript, sides.B.transcript].sort());
		for (const from of ["A", "B"] as const) {
			const other = from === "A" ? "B" : "A";
			for (const keywords of [WORD, "flux-capacitor.ts", "shared/lib/"]) {
				const text = await search(from, keywords, "sessions");
				expect(text, keywords).toContain(sides[from].transcript);
				for (const foreign of ids(sides[other])) expect(text, `${keywords}: leaked ${foreign}`).not.toContain(foreign);
			}
			const summaries = await search(from, WORD, "compactions");
			expect(summaries).toContain(sides[from].summary);
			expect(summaries).not.toContain(sides[other].summary);
		}
	});
});
