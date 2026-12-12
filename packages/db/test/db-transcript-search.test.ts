import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentDb, compactions, openDatabase, transcriptSearch, transcripts } from "../src/api.ts";
import * as compactionSearch from "../src/queries/compaction-search.ts";
import { tmp } from "./helpers.ts";

let agent: AgentDb;
let dir: string;
beforeEach(() => {
	dir = tmp();
	agent = openDatabase({
		file: path.join(dir, "agent.db"),
		mirrorFile: path.join(dir, "transcripts.db"),
		archiveDir: path.join(dir, "archive"),
		privateParent: false,
	});
});
afterEach(() => agent.close());

const DROP_SUMMARY_INDEX =
	"DROP TRIGGER compaction_fts_insert; DROP TRIGGER compaction_fts_update; DROP TRIGGER compaction_fts_delete; DROP TABLE compaction_fts;";
const reopen = () => {
	agent.close();
	agent = openDatabase({
		file: path.join(dir, "agent.db"),
		mirrorFile: path.join(dir, "transcripts.db"),
		archiveDir: path.join(dir, "archive"),
		privateParent: false,
	});
};
const STAMP = { size: 1, mtime: "1", binding: "1:1" };
let counter = 0;
const line = (type: string, body: Record<string, unknown>) => {
	const id = `e${counter++}`;
	return {
		id,
		parentId: null,
		type,
		json: JSON.stringify({ type, id, timestamp: "2026-11-01T10:00:00.000Z", ...body }),
	};
};
const user = (text: string) => line("message", { message: { role: "user", content: [{ type: "text", text }] } });
const call = (name: string, args: Record<string, unknown>) =>
	line("message", { message: { role: "assistant", content: [{ type: "toolCall", id: "c1", name, arguments: args }] } });
const result = (tool: string, text: string, isError = false) =>
	line("message", {
		message: { role: "toolResult", toolCallId: "c1", toolName: tool, isError, content: [{ type: "text", text }] },
	});

function seed(session: string, entries: ReturnType<typeof line>[]): void {
	agent.mirror.transaction(() =>
		transcripts.save(agent.mirror.db, session, `/s/${session}.jsonl`, "{}", STAMP, entries, 0),
	);
}
const search = (text: string, sessions: string[], db = agent.mirror.db) =>
	transcriptSearch.search(db, text, sessions, 10);
const sessionsOf = (found: ReturnType<typeof search>) => [...new Set(found.hits.map((hit) => hit.sessionId))];

describe("transcript index at write time", () => {
	it("pages by the stored position even across filtered tool results and metadata", () => {
		const db = agent.mirror.db;
		const first = user("hello"),
			tool = result("read", "contents"),
			metadata = line("custom", {}),
			last = call("read", {});
		seed("pages", [first, tool, metadata, last]);
		expect(transcripts.entriesPage(db, "pages", 0, 2)).toEqual([
			{ position: 1, data: tool.json },
			{ position: 2, data: metadata.json },
		]);
		expect(transcripts.userAssistantEntriesPage(db, "pages", -1, 1)).toEqual([{ position: 0, data: first.json }]);
		expect(transcripts.userAssistantEntriesPage(db, "pages", 0, 1)).toEqual([{ position: 3, data: last.json }]);
		expect(transcripts.userAssistantEntriesPage(db, "pages", 3)).toEqual([]);
	});

	it("finds an entry in the same transaction that wrote it, with nothing left to backfill", () => {
		seed("s1", [user("please fix the flaky reconnect backoff")]);
		const rows = agent.mirror.db.prepare("SELECT count(*) AS n FROM transcript_fts").get() as { n: number };
		expect(rows.n).toBe(1);
		const found = search("reconnect backoff", ["s1"]);
		expect(found.pending).toBe(false);
		expect(found.hits).toHaveLength(1);
		expect(found.hits[0]).toMatchObject({ sessionId: "s1", role: "user" });
		expect(found.hits[0].entryId).toMatch(/^e\d+$/);
	});

	it("indexes tool calls with their arguments and tool results with errors", () => {
		seed("s2", [
			call("bash", { command: "yarn build --filter web" }),
			result("bash", "ENOSPC: no space left on device", true),
		]);
		expect(sessionsOf(search("ENOSPC", ["s2"]))).toEqual(["s2"]);
		expect(search("yarn filter", ["s2"]).hits[0].role).toBe("assistant");
		expect(search("ENOSPC", ["s2"]).hits[0].role).toBe("toolResult");
	});

	it("ranks by bm25 and stays inside the given sessions", () => {
		seed("a", [user("lease lease lease queue"), user("queue")]);
		seed("b", [user("lease")]);
		const found = search("lease", ["a", "b"]);
		expect(found.hits.map((hit) => hit.sessionId)[0]).toBe("a");
		expect(sessionsOf(search("lease", ["b"]))).toEqual(["b"]);
		expect(search("lease", []).hits).toEqual([]);
	});

	it("drops an entry's index rows with the entry: erased sessions and rewritten tails", () => {
		seed("gone", [user("zebra migration plan")]);
		seed("kept", [user("zebra migration plan")]);
		transcripts.erase(agent.mirror.db, ["gone"]);
		expect(sessionsOf(search("zebra", ["gone", "kept"]))).toEqual(["kept"]);
		agent.mirror.transaction(() => transcripts.deleteEntriesFrom(agent.mirror.db, "kept", 0));
		expect(search("zebra", ["kept"]).hits).toEqual([]);
		const left = agent.mirror.db.prepare("SELECT count(*) AS n FROM transcript_fts").get() as { n: number };
		expect(left.n).toBe(0);
	});

	it("truncates a huge tool result but keeps its head and tail, and takes an empty one", () => {
		const big = `headmarker ${"x".repeat(2_000_000)} middlemarker ${"y".repeat(2_000_000)} tailmarker`;
		seed("big", [
			result("read", big),
			result("read", ""),
			line("message", { message: { role: "toolResult", content: [] } }),
		]);
		expect(search("headmarker", ["big"]).hits).toHaveLength(1);
		expect(search("tailmarker", ["big"]).hits).toHaveLength(1);
		expect(search("middlemarker", ["big"]).hits).toHaveLength(0);
		const size = agent.mirror.db.prepare("SELECT max(length(body)) AS n FROM transcript_fts").get() as { n: number };
		expect(size.n).toBeLessThan(20_000);
	});
});

describe("paths", () => {
	const FILE = "packages/mcp/src/harness-document.ts";
	beforeEach(() => {
		seed("edit", [call("edit", { path: FILE, edits: [] })]);
		seed("shell", [call("bash", { command: `git diff ${FILE} && ls "my docs/Read Me.md"` })]);
		seed("other", [call("read", { path: "packages/tui/src/file-index.ts" })]);
	});

	it.each([[FILE], ["harness-document.ts"], ["packages/mcp/"], ["packages/mcp"], ["src/harness-document"]])(
		"finds the sessions that touched a file by %s",
		(query) => {
			expect(sessionsOf(search(query, ["edit", "shell", "other"])).sort()).toEqual(["edit", "shell"]);
		},
	);

	it("finds a path with spaces by its parts", () => {
		expect(sessionsOf(search("my docs/Read Me.md", ["edit", "shell", "other"]))).toEqual(["shell"]);
	});

	it("ranks a path hit above a passing mention, and the newer of equal hits first", () => {
		seed("mention", [user("someone said harness was a fine document")]);
		seed("late", [call("read", { path: FILE })]);
		const order = sessionsOf(search("harness-document.ts", ["edit", "shell", "mention", "late"]));
		expect(order.slice(0, 3)).toEqual(["late", "edit", "shell"]);
	});
});

describe("old and read-only files", () => {
	/** The mirror as a file made before the indexes: no tables, and a new connection that has not seen them. */
	function makeOld(): void {
		agent.mirror.db.exec(
			"DROP TRIGGER transcript_fts_delete; DROP TABLE transcript_fts; DROP TABLE transcript_fts_keys; DROP TABLE transcript_fts_meta; " +
				DROP_SUMMARY_INDEX,
		);
		reopen();
	}
	const tables = () =>
		(
			agent.mirror.db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'transcript_fts%'").all() as {
				name: string;
			}[]
		).map((row) => row.name);
	const keys = () =>
		(agent.mirror.db.prepare("SELECT count(*) AS n FROM transcript_fts_keys").get() as { n: number }).n;

	it("a search never builds, fills or scans: on a file with no index it says pending and creates nothing", () => {
		seed("old", [user("legacy tombstone entry")]);
		makeOld();
		const found = search("tombstone", ["old"]);
		expect(found).toMatchObject({ indexed: false, pending: true, hits: [] });
		expect(tables()).toEqual([]);
	});

	it("a search on a half-filed mirror returns the index's hits and says pending, without filing the rest", () => {
		seed("old", [user("legacy tombstone entry")]);
		makeOld();
		seed("new", [user("fresh tombstone entry")]);
		const before = keys();
		const found = search("tombstone", ["old", "new"]);
		expect(found.indexed).toBe(true);
		expect(found.pending).toBe(true);
		expect(sessionsOf(found)).toEqual(["new"]);
		expect(keys()).toBe(before);
	});

	it("repair files the older entries in bounded steps and clears pending", () => {
		seed("old", [user("legacy tombstone entry")]);
		seed("old2", [user("another tombstone entry")]);
		makeOld();
		seed("new", [user("fresh tombstone entry")]);
		expect(transcriptSearch.repair(agent.mirror.db, 0)).toBe(false);
		expect(search("tombstone", ["old", "old2", "new"]).pending).toBe(true);
		while (!transcriptSearch.repair(agent.mirror.db, 1000));
		const found = search("tombstone", ["old", "old2", "new"]);
		expect(found.pending).toBe(false);
		expect(sessionsOf(found).sort()).toEqual(["new", "old", "old2"]);
	});

	it("repair creates the index on a file that has none and files its entries", () => {
		seed("old", [user("legacy tombstone entry")]);
		makeOld();
		while (!transcriptSearch.repair(agent.mirror.db, 1000));
		const found = search("tombstone", ["old"]);
		expect(found).toMatchObject({ indexed: true, pending: false });
		expect(found.hits).toHaveLength(1);
	});

	it("an index missing only its meta table (an older shape) reads as pending, then repair completes it", () => {
		seed("old", [user("legacy tombstone entry")]);
		agent.mirror.db.exec("DROP TABLE transcript_fts_meta;");
		reopen();
		expect(search("tombstone", ["old"])).toMatchObject({ indexed: false, pending: true, hits: [] });
		expect(transcriptSearch.repair(agent.mirror.db, 1000)).toBe(true);
		expect(search("tombstone", ["old"])).toMatchObject({ indexed: true, pending: false });
		expect(search("tombstone", ["old"]).hits).toHaveLength(1);
	});

	it("an index dropped under an open handle reads as pending, not an error", () => {
		seed("s", [user("vanishing tombstone entry")]);
		expect(search("tombstone", ["s"]).hits).toHaveLength(1);
		agent.mirror.db.exec("DROP TRIGGER transcript_fts_delete; DROP TABLE transcript_fts;");
		expect(search("tombstone", ["s"])).toMatchObject({ indexed: false, pending: true, hits: [] });
	});

	it("a read-only handle on a file without the index reads no entries and says pending", () => {
		seed("old", [user("legacy tombstone entry"), call("read", { path: "src/cache.ts" })]);
		makeOld();
		const file = path.join(dir, "transcripts.db");
		const reader = new DatabaseSync(file, { readOnly: true });
		try {
			expect(search("tombstone", ["old"], reader)).toMatchObject({ indexed: false, pending: true, hits: [] });
			expect(search("cache.ts", ["old"], reader).hits).toEqual([]);
		} finally {
			reader.close();
		}
	});
});

describe("query plans", () => {
	it("a transcript keyword search reads the full-text index and entries by key, never scanning entries", () => {
		seed("s", [user("plan check")]);
		const plan = (
			agent.mirror.db.prepare(`EXPLAIN QUERY PLAN ${transcriptSearch.RANK_SQL}`).all("plan", '["s"]', 10) as {
				detail: string;
			}[]
		).map((row) => row.detail);
		expect(plan.join("\n")).toMatch(/VIRTUAL TABLE INDEX .*transcript_fts|transcript_fts VIRTUAL TABLE INDEX/);
		expect(plan.filter((detail) => /^SCAN (e|k|session_entries|transcript_fts_keys)\b/.test(detail))).toEqual([]);
	});

	it("a summary search reads the full-text index and rows by key, never scanning summaries", () => {
		compactions.save(agent.mirror.db, {
			workspace: "ws",
			sessionId: "s",
			entryId: "a",
			summary: "plan check",
			committedAt: 1,
			originVerified: true,
			metadata: {},
			detailFile: null,
			detailState: "missing",
		});
		for (const [sql, params] of [
			[compactionSearch.rankSql(false), ["plan", "ws", "[]", 10]],
			[compactionSearch.rankSql(true), ["plan", "ws", "[]", "[]", 10]],
			[compactions.rankedRowsSql(true), ["[1]", "ws", "[]", "[]"]],
			[compactions.rankedRowsSql(false), ["[1]", "ws", "[]"]],
		] as const) {
			const plan = (agent.mirror.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map(
				(row) => row.detail,
			);
			expect(
				plan.filter((detail) => /^SCAN (compaction_summaries|c)\b/.test(detail)),
				sql,
			).toEqual([]);
		}
		const first = (
			agent.mirror.db.prepare(`EXPLAIN QUERY PLAN ${compactionSearch.rankSql(false)}`).all("plan", "ws", "[]", 10) as {
				detail: string;
			}[]
		)
			.map((row) => row.detail)
			.join("\n");
		expect(first).toContain("compaction_fts");
	});
});

describe("compaction summaries", () => {
	const save = (entryId: string, summary: string, sessionId = "s") =>
		compactions.save(agent.mirror.db, {
			workspace: "ws",
			sessionId,
			entryId,
			summary,
			committedAt: 1,
			originVerified: true,
			metadata: {},
			detailFile: null,
			detailState: "missing",
		});

	it("ranks by bm25 with stemming, Topics included, instead of listing by recency", () => {
		save("old", "## Goal\nQueue.\nAdvisory locks queue lease handoff. Locks guard the lease.\nTopics: locks, lease");
		save(
			"new",
			"## Goal\nOther work: a lock and a lease mentioned once among many unrelated words about colors and fonts and themes.",
		);
		const rows = compactions.ranked(agent.mirror.db, "ws", [], "lock lease", 10);
		expect(rows?.map((row) => row.entryId)).toEqual(["old", "new"]);
		expect(compactions.ranked(agent.mirror.db, "ws", [], "handoffs", 10)?.map((row) => row.entryId)).toEqual(["old"]);
	});

	it("filters by workspace and session inside the index query: another workspace's many matches never hide this one's", () => {
		const other = (n: number) =>
			compactions.save(agent.mirror.db, {
				workspace: "wsB",
				sessionId: `b${n}`,
				entryId: `e${n}`,
				summary: "quokka quokka quokka quokka quokka",
				committedAt: 1,
				originVerified: true,
				metadata: {},
				detailFile: null,
				detailState: "missing",
			});
		agent.mirror.db.exec("BEGIN");
		for (let n = 0; n < 1100; n++) other(n);
		agent.mirror.db.exec("COMMIT");
		save("mine", "One long summary that mentions a quokka once among many other unrelated words about work");
		expect(compactions.ranked(agent.mirror.db, "ws", [], "quokka", 10)?.map((row) => row.entryId)).toEqual(["mine"]);
		expect(compactions.ranked(agent.mirror.db, "ws", [], "quokka", 10, ["s"])?.map((row) => row.entryId)).toEqual([
			"mine",
		]);
		expect(compactions.ranked(agent.mirror.db, "ws", [], "quokka", 10, ["other"])).toEqual([]);
		expect(compactions.ranked(agent.mirror.db, "wsB", [], "quokka", 5)).toHaveLength(5);
	});

	it("indexes at save time, replaces on update and drops on erase", () => {
		save("a", "Summary about quokka habitat");
		expect(compactions.ranked(agent.mirror.db, "ws", [], "quokka", 10)).toHaveLength(1);
		save("a", "Summary about wombat habitat");
		expect(compactions.ranked(agent.mirror.db, "ws", [], "quokka", 10)).toHaveLength(0);
		expect(compactions.ranked(agent.mirror.db, "ws", [], "wombat", 10)).toHaveLength(1);
		compactions.erase(agent.mirror.db, ["s"]);
		expect(compactions.ranked(agent.mirror.db, "ws", [], "wombat", 10)).toHaveLength(0);
	});

	it("leaves an older file to substring listing until a save or a repair builds the index, then honours session scope", () => {
		save("a", "Summary about quokka habitat");
		save("b", "Summary about quokka food", "t");
		agent.mirror.db.exec(DROP_SUMMARY_INDEX);
		reopen();
		expect(compactions.ranked(agent.mirror.db, "ws", [], "quokka", 10)).toBeUndefined();
		compactions.ensureIndex(agent.mirror.db);
		expect(compactions.ranked(agent.mirror.db, "ws", [], "quokka", 10)).toHaveLength(2);
		expect(compactions.ranked(agent.mirror.db, "ws", [], "quokka", 10, ["t"])?.map((row) => row.entryId)).toEqual([
			"b",
		]);
	});

	it("a save into an older file builds the index and files every summary", () => {
		save("a", "Summary about quokka habitat");
		agent.mirror.db.exec(DROP_SUMMARY_INDEX);
		reopen();
		save("b", "Summary about quokka food", "t");
		expect(compactions.ranked(agent.mirror.db, "ws", [], "quokka", 10)).toHaveLength(2);
	});

	it("returns undefined where the index cannot exist, so the caller lists by substring", () => {
		save("a", "Summary about quokka habitat");
		agent.mirror.db.exec(DROP_SUMMARY_INDEX);
		reopen();
		const reader = new DatabaseSync(path.join(dir, "transcripts.db"), { readOnly: true });
		try {
			expect(compactions.ranked(reader, "ws", [], "quokka", 10)).toBeUndefined();
		} finally {
			reader.close();
		}
	});
});
