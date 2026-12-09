import fs from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { closeSharedAgentDb, memorySources, recordAnchors } from "../../../db/src/api.ts";
import { openAgentDb, sharedAgentDb } from "../../src/storage/database.ts";
import { registeredWorkspace, workspaceDb } from "../../src/storage/workspace-database.ts";
import { getRecord, readRecords } from "../../src/octocode/archive/reads.ts";
import { saveCompaction } from "../../src/octocode/archive/summaries.ts";
import { openBacklog } from "../../src/octocode/backlog/context.ts";
import { runList } from "../../src/octocode/backlog/tool-list.ts";
import { runBacklog } from "../../src/octocode/backlog/tool-run.ts";
import { parseFileAnchor } from "../../src/octocode/memory/anchors.ts";
import { selectInjection, TOTAL_BUDGET } from "../../src/octocode/memory/inject.ts";
import { NOTE_CHARS } from "../../src/octocode/memory/limits.ts";
import { MAX_MEMORY_SOURCES } from "../../src/octocode/memory/sources.ts";
import { MemoryError, MemoryStore } from "../../src/octocode/memory/store.ts";
import { createMemoryTool } from "../../src/octocode/native/tools/memory/tool.ts";
import { fakeCtx, fakePermission } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

function writeFile(root: string, rel: string, content = "line1\nline2\nline3\n"): string {
	const full = path.join(root, rel);
	fs.mkdirSync(path.dirname(full), { recursive: true });
	fs.writeFileSync(full, content);
	return full;
}

function makeReadBranch(filePath: string, timestamp = 1_000, range?: [number, number]) {
	const toolCallId = `call-${timestamp}`;
	return [
		{
			type: "message",
			id: `a-${timestamp}`,
			message: {
				role: "assistant",
				timestamp,
				content: [
					{
						type: "toolCall",
						id: toolCallId,
						name: "mcp__octocode__localFetch",
						arguments: { queries: [{ path: filePath }] },
					},
				],
			},
		},
		{
			type: "message",
			id: `r-${timestamp}`,
			message: {
				role: "toolResult",
				toolCallId,
				toolName: "mcp__octocode__localFetch",
				timestamp: timestamp + 1,
				isError: false,
				details: {
					localReads: [
						{
							file: filePath,
							sha256: "a".repeat(64),
							size: 100,
							whole: range === undefined,
							...(range ? { lines: range } : {}),
						},
					],
				},
				content: [{ type: "text", text: "ok" }],
			},
		},
	];
}

function storeFor(db: ReturnType<typeof openAgentDb>, repoKey: string, workspaceDir: string): MemoryStore {
	const ws = registeredWorkspace(workspaceDir, db);
	return new MemoryStore(db, repoKey, ws.id, undefined, workspaceDir);
}

describe("structured path:line RecordAnchors", () => {
	it("auto-extracts workspace-relative path:line anchors from text and session reads on memory set", async () => {
		const workspace = tmp();
		const outside = tmp();
		writeFile(workspace, "packages/core/auth.ts");
		writeFile(workspace, "src/cache/store.ts");
		writeFile(workspace, "src/turn-read.ts");
		const outsideFile = writeFile(outside, "secret.ts");

		const db = openAgentDb(path.join(tmp(), "memory.db"));
		try {
			const store = storeFor(db, "repo-a", workspace);
			const tool = createMemoryTool(() => store, { isSubagent: false, permission: fakePermission() });
			const branch = makeReadBranch(path.join(workspace, "src/turn-read.ts"), 1_000, [10, 25]);
			const ctx = {
				...fakeCtx({ cwd: workspace }),
				sessionManager: {
					...fakeCtx({ cwd: workspace }).sessionManager,
					getBranch: () => branch,
				},
				tools: [],
			} as never;

			await tool.execute(
				"c1",
				{
					op: "set",
					scope: "workspace",
					title: "Serialize refreshes in packages/core/auth.ts:42",
					body: `Also check ${path.join(workspace, "src/cache/store.ts")}:12-20, ignore ghost/missing.ts:9 and ${outsideFile}:3`,
					sources: ["archive:s1/1/e1"],
				} as never,
				undefined,
				undefined,
				ctx,
			);

			const [saved] = store.list("workspace");
			expect(saved).toBeDefined();
			const anchors = store.sourcesOf(saved);
			expect(anchors[0]).toBe("archive:s1/1/e1");
			expect(anchors).toContain("packages/core/auth.ts:42");
			expect(anchors).toContain("src/cache/store.ts:12-20");
			expect(anchors).toContain("src/turn-read.ts:10-25");
			expect(anchors.some((a) => a.includes("ghost/missing.ts"))).toBe(false);
			expect(anchors.some((a) => a.includes("secret.ts"))).toBe(false);
		} finally {
			db.close();
		}
	});

	it("caps combined explicit + auto-extracted anchors at MAX_MEMORY_SOURCES with explicit sources winning first", async () => {
		const workspace = tmp();
		const files = Array.from({ length: 12 }, (_, i) => {
			const rel = `src/f${i}.ts`;
			writeFile(workspace, rel);
			return rel;
		});

		const db = openAgentDb(path.join(tmp(), "memory.db"));
		try {
			const store = storeFor(db, "repo-a", workspace);
			const tool = createMemoryTool(() => store, { isSubagent: false, permission: fakePermission() });
			const ctx = { ...fakeCtx({ cwd: workspace }), tools: [] } as never;

			await tool.execute(
				"c1",
				{
					op: "set",
					scope: "workspace",
					title: "Many files touched",
					body: files.map((f, i) => `${f}:${i + 1}`).join(" "),
					sources: ["archive:s1/1/e1", `${files[0]}:99`],
				} as never,
				undefined,
				undefined,
				ctx,
			);

			const [saved] = store.list("workspace");
			const anchors = store.sourcesOf(saved);
			expect(anchors).toHaveLength(MAX_MEMORY_SOURCES);
			expect(anchors[0]).toBe("archive:s1/1/e1");
			expect(anchors[1]).toBe(`${files[0]}:99`);
		} finally {
			db.close();
		}
	});

	it("rejects bogus explicit sources while accepting valid file anchors", () => {
		const workspace = tmp();
		writeFile(workspace, "src/valid.ts");
		const db = openAgentDb(path.join(tmp(), "memory.db"));
		try {
			const store = storeFor(db, "repo-a", workspace);
			expect(() => store.set({ title: "Bad", author: "agent" }, 1_000, undefined, ["bogus"])).toThrow(MemoryError);
			const { memory } = store.set({ title: "Good", author: "agent" }, 2_000, undefined, ["src/valid.ts:15"]);
			store.finalizeSources(memory);
			expect(store.sourcesOf(memory)).toEqual(["src/valid.ts:15"]);
		} finally {
			db.close();
		}
	});

	it("ranks anchored records #1 above unanchored records on path queries and exposes anchors in search, get, and injection", async () => {
		const workspace = tmp();
		writeFile(workspace, "packages/billing/ledger.ts");
		const db = openAgentDb(path.join(tmp(), "memory.db"));
		try {
			const store = storeFor(db, "repo-a", workspace);
			const tool = createMemoryTool(() => store, { isSubagent: false, permission: fakePermission() });
			const ctx = { ...fakeCtx({ cwd: workspace }), tools: [] } as never;

			// Unanchored memory repeats the path name in title and body.
			const unanchored = store.set(
				{
					scope: "workspace",
					title: "Notes about ledger.ts and billing",
					body: "General thoughts on packages/billing/ledger.ts design",
					keywords: "billing ledger",
					author: "agent",
				},
				1_000,
			).memory;

			// Anchored memory does NOT repeat the directory path in prose, only linked via anchor.
			const anchored = store.set(
				{
					scope: "workspace",
					title: "Always wrap balance updates in IMMEDIATE transaction",
					body: "Prevents concurrent overdraft race conditions",
					author: "agent",
				},
				2_000,
				undefined,
				["packages/billing/ledger.ts:110-125"],
			).memory;
			store.finalizeSources(anchored);

			// 1. Direct store.search ranks anchored #1 and attaches sources
			const hits = store.search("packages/billing/ledger.ts", "workspace", 5);
			expect(hits[0]?.id).toBe(anchored.id);
			expect(hits[0]?.sources).toEqual(["packages/billing/ledger.ts:110-125"]);
			expect(hits.some((h) => h.id === unanchored.id)).toBe(true);

			// 2. memory tool search ranks anchored #1 and displays [anchor: ...]
			const searchRes = (
				await tool.execute(
					"s1",
					{ op: "search", scope: "workspace", keywords: "packages/billing/ledger.ts" } as never,
					undefined,
					undefined,
					ctx,
				)
			).content[0] as { text: string };
			const anchoredPos = searchRes.text.indexOf(`M${anchored.id}`);
			const unanchoredPos = searchRes.text.indexOf(`M${unanchored.id}`);
			expect(anchoredPos).toBeGreaterThan(-1);
			expect(anchoredPos).toBeLessThan(unanchoredPos);
			expect(searchRes.text).toContain("[anchor: packages/billing/ledger.ts:110-125]");

			// 3. memory tool get shows sources
			const getRes = (
				await tool.execute("g1", { op: "get", id: `M${anchored.id}` } as never, undefined, undefined, ctx)
			).content[0] as { text: string };
			expect(getRes.text).toContain("sources: packages/billing/ledger.ts:110-125");

			// 4. selectInjection recalls anchored memory on path prompt and surfaces [anchor: ...] within budgets
			const injection = selectInjection(store, {
				query: "Fix concurrency bug in packages/billing/ledger.ts",
				scope: "workspace",
				seen: new Set(),
				topK: 3,
				pinned: false,
				cwd: workspace,
			});
			expect(injection).toBeDefined();
			expect(injection!.ids[0]).toBe(anchored.id);
			expect(injection!.content).toContain("[anchor: packages/billing/ledger.ts:110-125]");
			expect(injection!.content.length).toBeLessThanOrEqual(TOTAL_BUDGET);
			for (const line of injection!.content.split("\n")) {
				if (line.startsWith(`M${anchored.id} `)) expect(line.length).toBeLessThanOrEqual(NOTE_CHARS);
			}
		} finally {
			db.close();
		}
	});

	it("flags deleted anchored files as stale in get, search, and injection", async () => {
		const workspace = tmp();
		const target = writeFile(workspace, "src/legacy/router.ts");
		const db = openAgentDb(path.join(tmp(), "memory.db"));
		try {
			const store = storeFor(db, "repo-a", workspace);
			const tool = createMemoryTool(() => store, { isSubagent: false, permission: fakePermission() });
			const ctx = { ...fakeCtx({ cwd: workspace }), tools: [] } as never;

			const { memory } = store.set(
				{
					scope: "workspace",
					title: "Router fallback order",
					body: "Keep wildcard route last",
					author: "agent",
				},
				1_000,
				undefined,
				["src/legacy/router.ts:88"],
			);
			store.finalizeSources(memory);

			// Delete the anchored file to simulate rename/removal
			fs.unlinkSync(target);

			const getRes = (await tool.execute("g1", { op: "get", id: `M${memory.id}` } as never, undefined, undefined, ctx))
				.content[0] as { text: string };
			expect(getRes.text).toContain("[stale anchor: src/legacy/router.ts:88 missing]");

			const searchRes = (
				await tool.execute(
					"s1",
					{ op: "search", scope: "workspace", keywords: "src/legacy/router.ts" } as never,
					undefined,
					undefined,
					ctx,
				)
			).content[0] as { text: string };
			expect(searchRes.text).toContain("[stale anchor: src/legacy/router.ts:88 missing]");

			const injection = selectInjection(store, {
				query: "Check src/legacy/router.ts",
				scope: "workspace",
				seen: new Set(),
				topK: 3,
				pinned: false,
				cwd: workspace,
			});
			expect(injection).toBeDefined();
			expect(injection!.content).toContain("[stale anchor: src/legacy/router.ts:88 missing]");
		} finally {
			db.close();
		}
	});

	it("parses root-level file.ext:line anchors without mistaking them for URI schemes", () => {
		expect(parseFileAnchor("README.md:10")).toEqual({ path: "README.md", startLine: 10 });
		expect(parseFileAnchor("package.json:4-8")).toEqual({ path: "package.json", startLine: 4, endLine: 8 });
		expect(parseFileAnchor("Cargo.toml")).toEqual({ path: "Cargo.toml" });
		expect(parseFileAnchor("https://example.com:443")).toBeUndefined();
		expect(parseFileAnchor("archive:s1/1/e1")).toBeUndefined();
		expect(parseFileAnchor("transcript:s1/e2")).toBeUndefined();
		expect(parseFileAnchor("C:/foo/bar.ts:10")).toBeUndefined();
	});

	it("auto-extracts path:line anchors on backlog note/done into record_anchors, boosts path queries, and flags stale files", () => {
		const workspace = fs.realpathSync(tmp());
		fs.mkdirSync(path.join(workspace, ".git"));
		const rootFile = writeFile(workspace, "README.md");
		const targetFile = writeFile(workspace, "src/engine/worker.ts");
		const turnRead = writeFile(workspace, "src/engine/lease.ts");
		vi.stubEnv("OCTOCODE_HOME", path.join(workspace, ".home"));
		vi.stubEnv("OCTOCODE_AGENT_DB", path.join(workspace, ".home", "agent.db"));
		try {
			const branch = makeReadBranch(turnRead, 1_000, [30, 45]);
			const baseCtx = fakeCtx({ cwd: workspace });
			const ctx = {
				...baseCtx,
				sessionManager: {
					...baseCtx.sessionManager,
					getBranch: () => branch as unknown as ReturnType<typeof baseCtx.sessionManager.getBranch>,
				},
			};
			const backlog = openBacklog(ctx, { isSubagent: false });
			// Item 1: unanchored item mentioning worker.ts in body/title
			runBacklog(
				backlog,
				{
					op: "add",
					title: "General worker.ts thoughts",
					goal: "Review src/engine/worker.ts later",
					why: "Cleanup",
					state: "todo",
				},
				{ subagent: false },
			);
			// Item 2: anchored via note and done
			const added = runBacklog(
				backlog,
				{
					op: "add",
					title: "Enforce canonical root check",
					goal: "Containment holds",
					why: "Security",
					state: "ongoing",
				},
				{ subagent: false },
			);
			const ref = (added.details as { item: { ref: string; rowId: number } }).item.ref;
			runBacklog(
				backlog,
				{
					op: "update",
					id: ref,
					note: "Inspected README.md:12 and src/engine/worker.ts:77-90 during audit.",
				},
				{ subagent: false, word: "note" },
			);

			const storedAfterNote = recordAnchors.forRecord(
				backlog.store.agent.db,
				workspaceDb(workspace).workspace.id,
				"backlog",
				ref,
			);
			expect(storedAfterNote).toContain("README.md:12");
			expect(storedAfterNote).toContain("src/engine/worker.ts:77-90");
			// Only the item's own evidence anchors it: a file the session merely read (lease.ts) belongs to other work.
			expect(storedAfterNote).not.toContain("src/engine/lease.ts:30-45");

			// Querying by path ranks the anchored item #1 and shows [anchor: ...]
			const listRes = runList(backlog, { query: "src/engine/worker.ts", states: ["todo", "ongoing", "done"] });
			const listText = listRes.content[0].text;
			expect(listText.indexOf(ref)).toBeGreaterThan(-1);
			expect(listText.indexOf(ref)).toBeLessThan(listText.indexOf("B1"));
			expect(listText).toMatch(/\[anchor: [^\]]*src\/engine\/worker\.ts:77-90[^\]]*\]/);

			// Delete worker.ts & README.md -> get flags stale anchor
			fs.unlinkSync(targetFile);
			fs.unlinkSync(rootFile);
			const getRes = runBacklog(backlog, { op: "get", id: ref }, { subagent: false });
			expect(getRes.content[0].text).toContain("[stale anchor: src/engine/worker.ts:77-90 missing]");
			expect(getRes.content[0].text).toContain("[stale anchor: README.md:12 missing]");
		} finally {
			closeSharedAgentDb();
			vi.unstubAllEnvs();
		}
	});

	it("auto-extracts path:line anchors on compaction save into record_anchors, boosts archive recall, and flags stale files", async () => {
		const workspace = fs.realpathSync(tmp());
		fs.mkdirSync(path.join(workspace, ".git"));
		const target = writeFile(workspace, "packages/core/compactor.ts");
		writeFile(workspace, "README.md");
		vi.stubEnv("OCTOCODE_HOME", path.join(workspace, ".home"));
		vi.stubEnv("OCTOCODE_AGENT_DB", path.join(workspace, ".home", "agent.db"));
		try {
			const agent = sharedAgentDb();
			const wsId = workspaceDb(workspace).workspace.id;
			// First compaction: unanchored summary repeating compactor.ts words (higher raw BM25, no real file anchor)
			saveCompaction(agent, workspace, "sess-1", {
				id: "c-unanchored",
				type: "compaction",
				parentId: null,
				timestamp: "2026-12-01T10:00:00.000Z",
				summary: "Discussed packages, core compactor.ts behavior, and compactor.ts metrics.",
				firstKeptEntryId: "k1",
				tokensBefore: 1000,
			});
			// Second compaction: anchored via details.modifiedFiles + README.md:5 even without repeating directory path in prose
			saveCompaction(agent, workspace, "sess-1", {
				id: "c-anchored",
				type: "compaction",
				parentId: null,
				timestamp: "2026-12-01T10:05:00.000Z",
				summary: "Fixed boundary condition in packages/core/compactor.ts:140-158 and documented in README.md:5.",
				firstKeptEntryId: "k2",
				tokensBefore: 1200,
				details: { modifiedFiles: [target], readFiles: [] },
			});

			const mirrorAnchors = recordAnchors.forRecord(
				agent.mirror.db,
				wsId,
				"compaction",
				"compaction:sess-1:c-anchored",
			);
			expect(mirrorAnchors).toContain("packages/core/compactor.ts:140-158");
			expect(mirrorAnchors).toContain("README.md:5");

			const searchLive = await readRecords(workspace, {
				source: "compactions",
				op: "search",
				keywords: "packages/core/compactor.ts",
			});
			const posAnchored = searchLive.text.indexOf("compaction:sess-1:c-anchored");
			const posUnanchored = searchLive.text.indexOf("compaction:sess-1:c-unanchored");
			expect(posAnchored).toBeGreaterThan(-1);
			expect(posAnchored).toBeLessThan(posUnanchored);
			expect(searchLive.text).toMatch(/\[anchor: [^\]]*packages\/core\/compactor\.ts:140-158[^\]]*\]/);

			// Remove file -> getRecord and readRecords flag [stale anchor: ... missing]
			fs.unlinkSync(target);
			const full = getRecord(workspace, "compaction:sess-1:c-anchored");
			expect(full).toContain("[stale anchor: packages/core/compactor.ts:140-158 missing]");

			const searchStale = await readRecords(workspace, {
				source: "compactions",
				op: "search",
				keywords: "packages/core/compactor.ts",
			});
			expect(searchStale.text).toContain("[stale anchor: packages/core/compactor.ts:140-158 missing]");
		} finally {
			closeSharedAgentDb();
			vi.unstubAllEnvs();
		}
	});

	it("enforces workspace isolation for anchored memories and batch DB queries", () => {
		const wsA = tmp();
		const wsB = tmp();
		writeFile(wsA, "src/shared.ts");
		writeFile(wsB, "src/shared.ts");

		const db = openAgentDb(path.join(tmp(), "memory.db"));
		try {
			const storeA = storeFor(db, "repo-a", wsA);
			const storeB = storeFor(db, "repo-b", wsB);

			const memA = storeA.set(
				{ scope: "workspace", title: "Workspace A secret invariant", body: "Only for A", author: "agent" },
				1_000,
				undefined,
				["src/shared.ts:12"],
			).memory;
			storeA.finalizeSources(memA);

			const memB = storeB.set(
				{ scope: "workspace", title: "Workspace B invariant", body: "Only for B", author: "agent" },
				2_000,
				undefined,
				["src/shared.ts:99"],
			).memory;
			storeB.finalizeSources(memB);

			const hitsA = storeA.search("src/shared.ts", "all", 10);
			const hitsB = storeB.search("src/shared.ts", "all", 10);
			expect(hitsA.map((h) => h.id)).toEqual([memA.id]);
			expect(hitsB.map((h) => h.id)).toEqual([memB.id]);

			const batch = memorySources.finalAnchorsByMemoryIds(db.db, [
				{ id: memA.id, updatedAt: memA.updatedAt },
				{ id: memB.id, updatedAt: memB.updatedAt },
			]);
			expect(batch.get(memA.id)).toEqual(["src/shared.ts:12"]);
			expect(batch.get(memB.id)).toEqual(["src/shared.ts:99"]);
		} finally {
			db.close();
		}
	});
});
