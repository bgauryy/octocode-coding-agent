import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { closeSharedAgentDb, compactions, recallVectors, sessions } from "../../../../db/src/api.ts";
import { writeSessionRecord } from "../../../src/octocode/history/archive/record.ts";
import { type Segment, writeSegment } from "../../../src/octocode/history/archive.ts";
import { closeArchiveIndex } from "../../../src/octocode/history/index/client.ts";
import { embedInProcess } from "../../../src/octocode/history/vectors/embed-process.ts";
import { flushEmbedding, noteWorkspace } from "../../../src/octocode/history/vectors/schedule.ts";
import { resetAnnouncement } from "../../../src/octocode/history/vectors/notice.ts";
import { embedLocal } from "../../../src/octocode/history/vectors/local-model.ts";
import { embeddingsStatus } from "../../../src/octocode/memory/embeddings-command.ts";
import { lastFailure } from "../../../src/octocode/history/vectors/status.ts";
import { backfillVectors } from "../../../src/octocode/history/vectors/backfill.ts";
import { resetEmbedderFailure, useEmbedder } from "../../../src/octocode/history/vectors/embedder.ts";
import { useVectorSettings } from "../../../src/octocode/history/vectors/settings.ts";
import { memoryStore } from "../../../src/octocode/memory/store.ts";
import { RECORD_DOC_SOURCES } from "../../../src/octocode/native/tools/archive/record-docs.ts";
import { registerArchiveTool } from "../../../src/octocode/native/tools/archive/tool.ts";
import { setCurrentSession } from "../../../src/octocode/shared/home.ts";
import { sharedAgentDb } from "../../../src/storage/database.ts";
import { registerBacklog } from "../../../src/octocode/backlog/index.ts";
import { Subcommands } from "../../../src/octocode/shared/commands.ts";
import { registeredWorkspace, workspaceDb } from "../../../src/storage/workspace-database.ts";
import { backlogToolName } from "../backlog-fixture.ts";
import { fakeCtx, fakeHost } from "../fake-host.ts";
import { fakeEmbedder } from "./fake-embedder.ts";

/**
 * Semantic recall through the real archive tool with a fake embedder: two workspaces hold near-identical passages (a
 * memory, a compaction summary and an archive segment saying the same thing), and a paraphrase that shares no word with
 * them finds a workspace's own and never the other's. Without vectors, with the setting off or with a failing model,
 * the search is the word search.
 */

const TEXT = "The OAuth callback redirect now runs before the session cookie is read.";
const SUMMARY = "Moved the sign-in callback so the cookie is only read after the redirect completes.";
const QUERY = "login flow";
const WHY = { reason: "semantic recall" };

let root: string;
const saved: Record<string, string | undefined> = {};
const sides: Record<"A" | "B", { cwd: string; id: string; segment: string; summary: string }> = {} as never;
let tools: Map<string, { execute: (...args: unknown[]) => Promise<{ content: { text: string }[] }> }>;

function seed(name: "A" | "B") {
	const cwd = path.join(root, `repo-${name}`);
	fs.mkdirSync(path.join(cwd, ".git"), { recursive: true });
	const id = registeredWorkspace(cwd).id;
	const agent = sharedAgentDb();
	const segment = `seg${name}`;
	setCurrentSession(segment);
	const spec: Omit<Segment, "n"> = {
		session: segment,
		entry: `c-${segment}`,
		tokensBefore: 1_000,
		method: "standalone",
		tldr: `notes ${name}`,
		topics: ["notes"],
		readFiles: [],
		modifiedFiles: [],
		messages: 1,
	};
	writeSegment(spec, `### assistant\n${TEXT}`);
	writeSessionRecord({
		session: segment,
		repository: id,
		workspace: cwd,
		goal: { role: "user", text: `goal ${segment}` },
		ending: [],
		toolCalls: 0,
	});
	const summary = `sum${name}`;
	sessions.bind(agent.db, summary, id);
	compactions.save(agent.mirror.db, {
		workspace: id,
		sessionId: summary,
		entryId: `c-${summary}`,
		summary: `## Done\n${SUMMARY}`,
		committedAt: Date.now(),
		originVerified: true,
		metadata: {},
		detailFile: null,
		detailState: "missing",
	});
	memoryStore(cwd).set({ title: `Auth note ${name}`, body: TEXT, author: "user" });
	setCurrentSession("me");
	return { cwd, id, segment, summary };
}

beforeAll(async () => {
	root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-recall-vec-")));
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

afterEach(() => {
	useEmbedder(undefined);
	resetEmbedderFailure();
});

afterAll(() => {
	setCurrentSession(undefined);
	closeSharedAgentDb();
	for (const [name, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
	fs.rmSync(root, { recursive: true, force: true });
});

async function search(from: "A" | "B", keywords = QUERY): Promise<string> {
	const out = await tools
		.get("archive")!
		.execute("vec", { ...WHY, keywords, source: "all" }, undefined, undefined, fakeCtx({ cwd: sides[from].cwd }));
	return out.content[0].text;
}

const found = (text: string, side: "A" | "B") =>
	[sides[side].segment, sides[side].summary].filter((id) => text.includes(id));

describe("semantic recall", () => {
	it("finds nothing for a paraphrase before any vector exists, and does not fail", async () => {
		useEmbedder(fakeEmbedder());
		const text = await search("A");
		expect(text).toContain("No passage matches");
	});

	it("after a background embedding, a paraphrase finds the workspace's own records and never another's", async () => {
		const embedder = fakeEmbedder();
		useEmbedder(embedder);
		for (const side of ["A", "B"] as const) {
			const result = await backfillVectors(sides[side].cwd, { sources: RECORD_DOC_SOURCES });
			expect(result.embedded).toBeGreaterThanOrEqual(3);
			expect(result.pending).toBe(0);
		}
		embedder.calls.length = 0;
		for (const [from, other] of [
			["A", "B"],
			["B", "A"],
		] as const) {
			const text = await search(from);
			expect(found(text, from).sort(), `${from} finds its own`).toEqual(
				[sides[from].segment, sides[from].summary].sort(),
			);
			expect(found(text, other), `${from} leaks ${other}`).toEqual([]);
			expect(text).toContain("similar meaning");
			expect(text).toContain(`Auth note ${from}`);
			expect(text).not.toContain(`Auth note ${other}`);
		}
		// A query embeds only its own text: the passages were embedded by the backfill alone.
		expect(embedder.calls.every((call) => call.kind === "query" && call.count === 1)).toBe(true);
	});

	it("keeps summaries within an explicit session focus", async () => {
		useEmbedder(fakeEmbedder());
		await backfillVectors(sides.A.cwd, { sources: RECORD_DOC_SOURCES });
		const out = await tools
			.get("archive")!
			.execute(
				"vec",
				{ ...WHY, keywords: QUERY, source: "sessions", sessionId: sides.A.segment },
				undefined,
				undefined,
				fakeCtx({ cwd: sides.A.cwd }),
			);
		expect(out.content[0].text).toContain(sides.A.segment);
		expect(out.content[0].text).not.toContain(sides.A.summary);
	});

	it("embeds the original query once even when repairing a typo", async () => {
		const embedder = fakeEmbedder();
		useEmbedder(embedder);
		await backfillVectors(sides.A.cwd, { sources: RECORD_DOC_SOURCES });
		const text = await search("A", "rediretc");
		expect(text).toContain("No exact match");
		expect(text).toContain("redirect");
		expect(embedder.calls.filter((call) => call.kind === "query")).toHaveLength(1);
	});

	it("never returns superseded memory text between an edit and the next vector refresh", async () => {
		useEmbedder(fakeEmbedder());
		await backfillVectors(sides.A.cwd, { sources: RECORD_DOC_SOURCES });
		const notes = memoryStore(sides.A.cwd);
		const original = notes.list("all", 10)[0];
		expect(await search("A")).toContain(original.title);
		try {
			notes.set({ id: original.id, title: "Revised decision", body: "New build configuration", author: "user" });
			expect(await search("A")).not.toContain(original.title);
		} finally {
			notes.set({ id: original.id, title: original.title, body: original.body, author: original.author });
		}
	});

	it("files every vector under its workspace, and a memory's under its scope", () => {
		const mirror = sharedAgentDb().mirror.db;
		for (const side of ["A", "B"] as const) {
			expect(recallVectors.count(mirror, sides[side].id, "fake-concepts")).toBeGreaterThanOrEqual(3);
			const hits = recallVectors.search(mirror, {
				workspace: sides[side].id,
				model: "fake-concepts",
				query: Float32Array.from({ length: 256 }, (_, at) => (at === 0 ? 1 : 0)),
				limit: 50,
			});
			expect(hits.every((hit) => !hit.payload.includes(`Auth note ${side === "A" ? "B" : "A"}`))).toBe(true);
			expect(hits.find((hit) => hit.store === "memory")?.scope).toBeTruthy();
		}
	});

	it("falls back to the word search when the setting is off", async () => {
		useEmbedder(fakeEmbedder());
		useVectorSettings(() => ({ memory: { embeddings: false } }));
		try {
			expect(await search("A")).toContain("No passage matches");
			expect(await backfillVectors(sides.A.cwd, { sources: RECORD_DOC_SOURCES })).toEqual({ embedded: 0, pending: 0 });
		} finally {
			useVectorSettings(undefined);
			registerArchiveTool(fakeHost().api);
		}
	});

	it("falls back silently to the word search when the model cannot run", async () => {
		useEmbedder({
			model: "fake-concepts",
			embed: () => Promise.reject(new Error("offline")),
		});
		expect(await search("A")).toContain("No passage matches");
		expect(await search("A", "OAuth")).toContain(sides.A.segment);
		const result = await backfillVectors(sides.A.cwd, { sources: RECORD_DOC_SOURCES });
		expect(result.embedded).toBe(0);
	});

	it("never loads a real model in a test process without an injected embedder", async () => {
		expect(await search("A")).toContain("No passage matches");
		expect(await backfillVectors(sides.A.cwd, { sources: RECORD_DOC_SOURCES })).toEqual({ embedded: 0, pending: 0 });
	});
});

describe("vectors do not outlive their source", () => {
	const mirror = () => sharedAgentDb().mirror.db;
	const stored = (side: "A" | "B", store: string) => [
		...recallVectors.known(mirror(), sides[side].id, store, "fake-concepts").keys(),
	];

	it("a deleted memory drops out of semantic search at once and its vector at the next backfill", async () => {
		useEmbedder(fakeEmbedder());
		await backfillVectors(sides.A.cwd, { sources: RECORD_DOC_SOURCES });
		expect(await search("A")).toContain("Auth note A");
		const store = memoryStore(sides.A.cwd);
		store.delete(store.list("all", 10)[0].id);
		expect(await search("A")).not.toContain("Auth note A");
		expect(stored("A", "memory")).toHaveLength(1);
		await backfillVectors(sides.A.cwd, { sources: RECORD_DOC_SOURCES });
		expect(stored("A", "memory")).toEqual([]);
		expect(await search("B")).toContain("Auth note B");
	});

	it("a deleted backlog item drops out of semantic search at once and its vector at the next backfill", async () => {
		useEmbedder(fakeEmbedder());
		const host = fakeHost();
		registerBacklog(host.api, { commands: new Subcommands(), isSubagent: false });
		const run = async (params: Record<string, unknown>) => {
			const tool = host.tools.get(backlogToolName(params.op));
			const out = await tool.execute("vec", { ...WHY, ...params }, undefined, undefined, fakeCtx({ cwd: sides.A.cwd }));
			return out.content[0].text as string;
		};
		const added = await run({
			op: "add",
			items: [
				{ title: "Sign-in callback redirect", goal: "Fix the cookie order", why: "users", type: "bug", state: "todo" },
			],
		});
		const ref = /\bB\d+\b/.exec(added)![0];
		await backfillVectors(sides.A.cwd, { sources: RECORD_DOC_SOURCES });
		expect(await search("A")).toContain(`${ref} `);
		const { agent, workspace } = workspaceDb(sides.A.cwd);
		agent.db.exec("PRAGMA foreign_keys = OFF");
		agent.db.prepare("DELETE FROM backlog WHERE workspace_id = ? AND seq = ?").run(workspace.id, Number(ref.slice(1)));
		expect(await search("A")).not.toContain(`${ref} `);
		expect(stored("A", "backlog")).toHaveLength(1);
		await backfillVectors(sides.A.cwd, { sources: RECORD_DOC_SOURCES });
		expect(stored("A", "backlog")).toEqual([]);
	});

	it("an erased session loses its summary and passage vectors and no search returns them", async () => {
		useEmbedder(fakeEmbedder());
		await backfillVectors(sides.A.cwd, { sources: RECORD_DOC_SOURCES });
		expect(await search("A")).toContain(sides.A.summary);
		expect(stored("A", "summary")).toHaveLength(1);
		const agent = sharedAgentDb();
		sessions.erase(agent.db, agent.mirror.db, [sides.A.summary, sides.A.segment]);
		expect(stored("A", "summary")).toEqual([]);
		expect(stored("A", "archive")).toEqual([]);
		const text = await search("A");
		expect(text).not.toContain(sides.A.summary);
		expect(text).not.toContain(sides.A.segment);
		expect(stored("B", "summary")).toHaveLength(1);
	});
});

describe("embedding at write time and cancellation", () => {
	const mirror = () => sharedAgentDb().mirror.db;
	const archived = () => recallVectors.known(mirror(), sides.A.id, "archive", "fake-concepts").size;

	it("a segment written is embedded soon after, in the background, never inside the write", async () => {
		const embedder = fakeEmbedder();
		useEmbedder(embedder);
		await backfillVectors(sides.A.cwd, { sources: RECORD_DOC_SOURCES });
		noteWorkspace(sides.A.cwd);
		const before = archived();
		embedder.calls.length = 0;
		setCurrentSession(sides.A.segment);
		const spec: Omit<Segment, "n"> = {
			session: sides.A.segment,
			entry: "c-late",
			tokensBefore: 1_000,
			method: "standalone",
			tldr: "late notes",
			topics: ["notes"],
			readFiles: [],
			modifiedFiles: [],
			messages: 1,
		};
		writeSegment(spec, "### assistant\nThe heartbeat reconnect backoff now survives a dropped network.");
		setCurrentSession("me");
		expect(embedder.calls).toEqual([]);
		await flushEmbedding();
		expect(archived()).toBeGreaterThan(before);
		expect(embedder.calls.length).toBeGreaterThan(0);
		expect(embedder.calls.every((call) => call.kind === "passage")).toBe(true);
	});

	it("stops waiting for the model when the signal aborts, whichever embedder runs", async () => {
		useEmbedder({ model: "fake-concepts", embed: () => new Promise<never>(() => undefined) });
		await backfillVectors(sides.B.cwd, { sources: RECORD_DOC_SOURCES });
		const controller = new AbortController();
		const store = memoryStore(sides.B.cwd);
		await store.whenReady(() =>
			store.set({
				title: "A fresh note about retries",
				body: "Retry the failing build twice.",
				author: "user",
			}),
		);
		const pending = backfillVectors(sides.B.cwd, { sources: RECORD_DOC_SOURCES, signal: controller.signal });
		setTimeout(() => controller.abort(new Error("stopped")), 20);
		await expect(pending).rejects.toThrow("stopped");
	});

	it("embedInProcess rejects at once for a signal that is already aborted", async () => {
		const controller = new AbortController();
		controller.abort(new Error("stopped"));
		await expect(embedInProcess("m", ["x"], "query", { signal: controller.signal })).rejects.toThrow("stopped");
	});

	it("announces a failed model once per session after a search, and never when the setting is off", async () => {
		useEmbedder({
			model: "fake-concepts",
			embed: () => Promise.reject(new Error("getaddrinfo ENOTFOUND huggingface.co")),
		});
		const host = fakeHost();
		registerArchiveTool(host.api);
		const ctx = fakeCtx({ cwd: sides.A.cwd });
		const text = (word: string) =>
			host.tools.get("archive")!.execute("n", { ...WHY, keywords: word, source: "all" }, undefined, undefined, ctx);
		await host.emit("session_start", {}, ctx);
		await text("login flow");
		await text("sign-in flow");
		const failed = ctx.ui.notes.filter((note) => note.message.startsWith("Semantic recall is off for now"));
		expect(failed).toHaveLength(1);
		expect(failed[0].message).toContain("getaddrinfo ENOTFOUND huggingface.co");
		resetAnnouncement();
		useVectorSettings(() => ({ memory: { embeddings: false } }));
		await text("login flow");
		expect(ctx.ui.notes.filter((note) => note.message.startsWith("Semantic recall is off for now"))).toHaveLength(1);
		useVectorSettings(undefined);
	});
});

describe("a platform without the onnxruntime binary", () => {
	it("falls back to words, says unsupported on <platform>-<arch> in the status and tells the user once", async () => {
		const label = `${process.platform}-${process.arch}`;
		memoryStore(sides.A.cwd).set({
			title: "Unsupported platform note",
			body: "Something new to embed.",
			author: "user",
		});
		useEmbedder({
			model: "fake-concepts",
			embed: (texts, kind) =>
				embedLocal("fake-concepts", path.join(root, "models"), texts, kind, () =>
					Promise.reject(new Error("Cannot find module 'onnxruntime_binding.node'")),
				),
		});
		const embedded = await backfillVectors(sides.A.cwd, { sources: RECORD_DOC_SOURCES });
		expect(embedded.embedded).toBe(0);
		expect(lastFailure()).toBe(`unsupported on ${label} (Cannot find module 'onnxruntime_binding.node')`);
		expect(embeddingsStatus(sides.A.cwd)).toContain(`Runtime: unsupported on ${label}`);
		// Word search still answers.
		expect(await search("A", "OAuth")).toContain(sides.A.segment);
		resetAnnouncement();
		const host = fakeHost();
		registerArchiveTool(host.api);
		const ctx = fakeCtx({ cwd: sides.A.cwd });
		const run = () =>
			host.tools.get("archive")!.execute("u", { ...WHY, keywords: "OAuth", source: "all" }, undefined, undefined, ctx);
		await run();
		await run();
		expect(ctx.ui.notes.map((note) => note.message)).toEqual([
			`Semantic recall is off: unsupported on ${label} (Cannot find module 'onnxruntime_binding.node'). Recall uses word search only; /memory embeddings shows the status.`,
		]);
	});
});
