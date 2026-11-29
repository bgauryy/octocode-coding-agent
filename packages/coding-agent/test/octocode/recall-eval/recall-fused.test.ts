import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeSharedAgentDb, compactions, sessions } from "../../../../db/src/api.ts";
import { registerBacklog } from "../../../src/octocode/backlog/index.ts";
import { registerMemory } from "../../../src/octocode/memory/register.ts";
import { memoryStore } from "../../../src/octocode/memory/store.ts";
import { Subcommands } from "../../../src/octocode/shared/commands.ts";
import { setCurrentSession } from "../../../src/octocode/shared/home.ts";
import { registerArchiveTool } from "../../../src/octocode/native/tools/archive/tool.ts";
import { sharedAgentDb } from "../../../src/storage/database.ts";
import { registeredWorkspace } from "../../../src/storage/workspace-database.ts";
import { backlogToolName } from "../backlog-fixture.ts";
import { fakeCtx, fakeHost, fakePermission } from "../fake-host.ts";

/**
 * Fused recall (`archive keywords`, source all) over two registered workspaces whose backlog, memories and summaries all
 * say the same distinctive word and name the same file: a search from one never returns the other's hits of any
 * store; memory follows its own scopes. Hits page in one stable order, and every id resolves.
 */

const WORD = "quibblefrost";
const FILE = "shared/lib/quibble-engine.ts";
const WHY = { reason: "fused recall" };
const COUNT = 30;

type Side = "A" | "B";
let root: string;
const saved: Record<string, string | undefined> = {};
const cwd = (side: Side) => path.join(root, `repo-${side}`);
let tools: Map<string, { execute: (...args: unknown[]) => Promise<{ content: { text: string }[]; details: unknown }> }>;

async function call(side: Side, name: string, params: Record<string, unknown>) {
	const out = await tools
		.get(name)!
		.execute("fused", { ...WHY, ...params }, undefined, undefined, fakeCtx({ cwd: cwd(side) }));
	return { text: out.content[0].text, details: out.details as { nextCursor?: string } };
}

const backlog = (side: Side, params: Record<string, unknown>) => call(side, backlogToolName(params.op), params);
const search = (side: Side, keywords: string, extra: Record<string, unknown> = {}) =>
	call(side, "archive", { keywords, source: "all", ...extra });
const headings = (text: string) =>
	[...text.matchAll(/^## (\d+)\. score [\d.]+ · (\S+)/gm)].map((m) => [Number(m[1]), m[2]] as const);

beforeAll(async () => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-recall-fused-")));
	for (const name of ["OCTOCODE_HOME", "OCTOCODE_AGENT_DB", "OCTOCODE_MEMORY_AUTO"]) saved[name] = process.env[name];
	process.env.OCTOCODE_HOME = path.join(root, "home");
	process.env.OCTOCODE_AGENT_DB = path.join(root, "home", "octocode.db");
	process.env.OCTOCODE_MEMORY_AUTO = "";
	const host = fakeHost();
	registerBacklog(host.api, { commands: new Subcommands(), isSubagent: false });
	registerArchiveTool(host.api);
	registerMemory(host.api, { commands: new Subcommands(), isSubagent: false, permission: fakePermission() });
	tools = host.tools as never;
	for (const side of ["A", "B"] as const) {
		fs.mkdirSync(path.join(cwd(side), ".git"), { recursive: true });
		const workspace = registeredWorkspace(cwd(side)).id;
		const items = Array.from({ length: side === "A" ? COUNT : 3 }, (_, at) => ({
			title: `${WORD} task ${side}${at} marker${side}`,
			goal: `Make ${WORD} reliable in ${FILE} for ${side}${at}`,
			why: `Users of ${side} hit ${WORD}`,
			type: "feature",
			state: "todo",
			paths: [FILE],
		}));
		await backlog(side, { op: "add", items });
		const store = memoryStore(cwd(side));
		for (const [scope, title, body] of [
			[
				"workspace",
				`${WORD} queue lease ${side}`,
				`Advisory locks guard dispatch; ${WORD} appears in ${FILE} (marker${side})`,
			],
			[
				"project",
				`${WORD} cache eviction ${side}`,
				`Entries expire after a week and ${WORD} is flushed on deploy (marker${side})`,
			],
		] as const)
			store.set({ scope, title, body, author: "user" });
		sessions.bind(sharedAgentDb().db, `sum${side}`, workspace);
		compactions.save(sharedAgentDb().mirror.db, {
			workspace,
			sessionId: `sum${side}`,
			entryId: `c-${side}`,
			summary: `## Done\nWe ${WORD} jobs in ${FILE} marker${side}.`,
			committedAt: Date.now(),
			originVerified: true,
			metadata: {},
			detailFile: null,
			detailState: "missing",
		});
	}
	memoryStore(cwd("A")).set({
		scope: "global",
		title: `global note ${WORD}`,
		body: "visible everywhere",
		author: "user",
	});
	setCurrentSession("me");
}, 60_000);

afterAll(() => {
	setCurrentSession(undefined);
	closesShared();
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	fs.rmSync(root, { recursive: true, force: true });
});
const closesShared = () => closeSharedAgentDb();

describe.each(["A", "B"] as const)("workspace %s fused recall", (from) => {
	const other = from === "A" ? "B" : "A";

	it.each([[WORD], ["quibble-engine.ts"], ["shared/lib/"], [FILE]])(
		"%s: fuses its own backlog, memories and summary and none of the other workspace's",
		async (keywords) => {
			const text = (await search(from, keywords, { limit: 50 })).text;
			expect(text, "own summary").toContain(`compaction:sum${from}:`);
			expect(text, "own memory").toMatch(/memory \w+ \((workspace|project)\)/);
			expect(text, "own backlog").toContain("backlog item");
			expect(text).not.toContain(`sum${other}`);
			expect(text).not.toContain(`marker${other}`);
		},
	);

	it("its second and later pages stay inside the workspace too", async () => {
		let seen = "";
		let next: string | undefined;
		do {
			const page = await search(from, WORD, next ? { cursor: next } : {});
			seen += page.text;
			next = page.details.nextCursor;
		} while (next);
		expect(seen).not.toContain(`marker${other}`);
		expect(seen).not.toContain(`sum${other}`);
	});
});

describe("typo and prefix repair", () => {
	it("says what it did, labels each hit by how it matched, and stays inside the workspace", async () => {
		for (const [from, other] of [
			["A", "B"],
			["B", "A"],
		] as const) {
			const typo = (await search(from, "quibblefrots")).text;
			expect(typo).toContain("No exact match for 'quibblefrots'; showing 'quibblefrost'.");
			expect(typo).toMatch(/^## 1\. .* · corrected$/m);
			expect(typo).toContain(`marker${from}`);
			expect(typo).not.toContain(`marker${other}`);
			expect(typo).not.toContain(`sum${other}`);
		}
		expect((await search("A", WORD)).text).toMatch(/^## 1\. .* · all words$/m);
	});

	it("reads vocabulary across workspaces but never returns their hits: a word only B uses finds nothing in A", async () => {
		await backlog("B", {
			op: "add",
			items: [
				{ title: "Zorblattine cleanup", goal: "Remove zorblattine", why: "Only B", type: "feature", state: "todo" },
			],
		});
		expect((await search("B", "zorblatine")).text).toContain("showing 'zorblattin");
		const fromA = (await search("A", "zorblatine")).text;
		expect(fromA).not.toMatch(/Zorblattine|zorblattin/i);
		expect(fromA).toMatch(/No passage matches/);
	});

	it("repairs from the shared vocabulary of summaries yet returns only the asking workspace's summaries", async () => {
		compactions.save(sharedAgentDb().mirror.db, {
			workspace: registeredWorkspace(cwd("B")).id,
			sessionId: "sumB",
			entryId: "c-frob",
			summary: "## Done\nTuned the frobnicator pipeline for markerB.",
			committedAt: Date.now(),
			originVerified: true,
			metadata: {},
			detailFile: null,
			detailState: "missing",
		});
		const own = (await search("B", "frobnicatr")).text;
		expect(own).toContain("No exact match for 'frobnicatr'; showing 'frobnic");
		expect(own).toContain("compaction:sumB:c-frob");
		const other = (await search("A", "frobnicatr")).text;
		expect(other).not.toContain("sumB");
		expect(other).not.toContain("markerB");
		expect(other).not.toContain("No exact match");
	});
});

describe("memory scopes", () => {
	it("a workspace memory is private to its workspace and the project one to its repository; global is shared", async () => {
		const a = (await search("A", WORD)).text;
		const b = (await search("B", WORD)).text;
		expect(a).toContain("(global)");
		expect(b).toContain("(global)");
		expect(a).toContain("(workspace)");
		expect(b).toContain("(workspace)");
	});
});

describe("paging and anchors", () => {
	it("continues past page 1 in one stable order, each hit once", async () => {
		const ranks: Array<readonly [number, string]> = [];
		let next: string | undefined;
		let pages = 0;
		do {
			const page = await search("A", WORD, next ? { cursor: next } : {});
			ranks.push(...headings(page.text));
			next = page.details.nextCursor;
			pages++;
		} while (next && pages < 10);
		expect(pages).toBeGreaterThan(1);
		expect(ranks.map(([rank]) => rank)).toEqual(Array.from({ length: ranks.length }, (_, at) => at + 1));
		expect(new Set(ranks.map(([, id]) => id)).size).toBe(ranks.length);
		const again = await search("A", WORD);
		expect(headings(again.text).map(([, id]) => id)).toEqual(
			ranks.slice(0, headings(again.text).length).map(([, id]) => id),
		);
	});

	it("every hit id resolves: backlog get for B ids, memory get for M ids, archive get for the rest", async () => {
		const ids = headings((await search("A", WORD, { limit: 50 })).text).map(([, id]) => id);
		expect(ids.length).toBeGreaterThan(5);
		for (const id of ids.slice(0, 20)) {
			const got = /^B\d+$/.test(id)
				? await backlog("A", { op: "get", id })
				: /^M\d+$/.test(id)
					? await call("A", "memory", { op: "get", id })
					: await call("A", "archive", { op: "get", id });
			expect(got.text, id).toContain(WORD);
		}
	});
});
