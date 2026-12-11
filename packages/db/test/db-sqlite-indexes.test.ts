import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentEvents, openDatabase, recordAnchors, workspaces, type AgentDb } from "../src/api.ts";
import { tmp } from "./helpers.ts";

let agent: AgentDb;
beforeEach(() => {
	const dir = tmp();
	agent = openDatabase({
		file: path.join(dir, "agent.db"),
		mirrorFile: path.join(dir, "transcripts.db"),
		archiveDir: path.join(dir, "archive"),
		privateParent: false,
	});
});
afterEach(() => agent.close());

const indexNames = (db: DatabaseSync, table: string): string[] =>
	db
		.prepare("SELECT name FROM pragma_index_list(?)")
		.all(table)
		.map((row) => String(row.name));

describe("agent_events time index", () => {
	it("exists on a new file, and is added again when an opened file lacks it", () => {
		expect(indexNames(agent.db, "agent_events")).toContain("agent_events_time");
		const file = path.join(tmp(), "old.db");
		const old = openDatabase({
			file,
			mirrorFile: `${file}.t`,
			archiveDir: path.join(path.dirname(file), "archive"),
			privateParent: false,
		});
		old.db.exec("DROP INDEX agent_events_time");
		old.close();
		const reopened = openDatabase({
			file,
			mirrorFile: `${file}.t`,
			archiveDir: path.join(path.dirname(file), "archive"),
			privateParent: false,
		});
		expect(indexNames(reopened.db, "agent_events")).toContain("agent_events_time");
		reopened.close();
	});

	it("purgeBefore spares each workspace's newest event and honours the limit", () => {
		for (const id of ["a", "b"]) workspaces.register(agent.db, { id, name: id, root: `/${id}`, binding: "1:1" });
		const add = (workspace: string, id: string, time: number) =>
			agentEvents.append(agent.db, workspace, {
				id,
				time: new Date(time).toISOString(),
				name: "n",
				parentId: null,
				sessionId: null,
				type: "update",
				data: {},
				version: 1,
			});
		add("a", "a1", 1_000);
		add("a", "a2", 2_000);
		add("b", "b1", 1_000);
		add("b", "b2", 5_000_000);
		expect(agentEvents.purgeBefore(agent.db, 3_000, 1)).toBe(1);
		expect(agentEvents.purgeBefore(agent.db, 3_000, 10)).toBe(1);
		expect(agentEvents.purgeBefore(agent.db, 3_000, 10)).toBe(0);
		const left = (w: string) => agentEvents.list(agent.db, w).map((row) => row.id);
		expect(left("a")).toEqual(["a2"]);
		expect(left("b")).toEqual(["b2"]);
	});
});

describe("record anchors", () => {
	const mirror = () => new DatabaseSync(":memory:");

	it("finds anchors case-insensitively by exact path, line suffix and path suffix, never by substring", () => {
		const db = mirror();
		recordAnchors.upsert(db, "w", "backlog", "B1", ["Src/App.ts:3-9"]);
		recordAnchors.upsert(db, "w", "backlog", "B2", ["Other_file.ts"]);
		recordAnchors.upsert(db, "w", "backlog", "B3", ["xapp.ts"]);
		expect(recordAnchors.matchingRecordIds(db, "w", "backlog", ["src/app.ts"])).toEqual(["B1"]);
		expect(recordAnchors.matchingRecordIds(db, "w", "backlog", ["APP.ts"])).toEqual(["B1"]);
		expect(recordAnchors.matchingRecordIds(db, "w", "backlog", ["other_file.ts"])).toEqual(["B2"]);
		expect(recordAnchors.matchingRecordIds(db, "w", "backlog", ["other%file.ts"])).toEqual([]);
		expect(recordAnchors.matchingRecordIds(db, "x", "backlog", ["src/app.ts"])).toEqual([]);
		db.close();
	});

	it("adds and backfills anchor_lc and session_id on a table that predates them", () => {
		const db = mirror();
		db.exec(`CREATE TABLE record_anchors (
			workspace_id TEXT NOT NULL, store TEXT NOT NULL CHECK(store IN ('backlog','compaction')),
			record_id TEXT NOT NULL, anchor TEXT NOT NULL, created_at INTEGER NOT NULL,
			PRIMARY KEY (workspace_id, store, record_id, anchor)) WITHOUT ROWID;
			INSERT INTO record_anchors VALUES ('w','compaction','compaction:s1:e1','Lib/A.ts:1',1);
			INSERT INTO record_anchors VALUES ('w','backlog','B1','Lib/B.ts',1);`);
		expect(recordAnchors.matchingRecordIds(db, "w", "compaction", ["a.ts"])).toEqual(["compaction:s1:e1"]);
		const rows = db.prepare("SELECT record_id, anchor_lc, session_id FROM record_anchors ORDER BY record_id").all();
		expect(rows.map((r) => ({ ...r }))).toEqual([
			{ record_id: "B1", anchor_lc: "lib/b.ts", session_id: null },
			{ record_id: "compaction:s1:e1", anchor_lc: "lib/a.ts:1", session_id: "s1" },
		]);
		expect(indexNames(db, "record_anchors")).toEqual(
			expect.arrayContaining(["record_anchors_lc", "record_anchors_session"]),
		);
		db.close();
	});

	const seeded = () => {
		const db = mirror();
		recordAnchors.upsert(db, "w", "compaction", "compaction:s1:e1", ["a.ts"]);
		recordAnchors.upsert(db, "w", "compaction", "compaction:s2:e1", ["b.ts"]);
		recordAnchors.upsert(db, "w", "compaction", "compaction:s_3:e1", ["c.ts"]);
		recordAnchors.upsert(db, "w", "backlog", "B1", ["d.ts"]);
		recordAnchors.upsert(db, "v", "compaction", "compaction:s1:e2", ["e.ts"]);
		return db;
	};
	const remaining = (db: DatabaseSync) =>
		db
			.prepare("SELECT record_id FROM record_anchors ORDER BY workspace_id, record_id")
			.all()
			.map((r) => String(r.record_id));

	it("eraseSessions removes only the named sessions' compaction rows", () => {
		const db = seeded();
		expect(recordAnchors.eraseSessions(db, ["s1", "s1", "s%"])).toBe(2);
		expect(remaining(db)).toEqual(["B1", "compaction:s2:e1", "compaction:s_3:e1"]);
		db.close();
	});

	it("purgeWorkspace spares other workspaces and the kept sessions' compaction rows", () => {
		const db = seeded();
		expect(recordAnchors.purgeWorkspace(db, "w", ["s2"])).toBe(3);
		expect(remaining(db)).toEqual(["compaction:s1:e2", "compaction:s2:e1"]);
		expect(recordAnchors.purgeWorkspace(db, "w")).toBe(1);
		expect(remaining(db)).toEqual(["compaction:s1:e2"]);
		db.close();
	});

	it("keepOnly keeps just the kept sessions' compaction rows", () => {
		const db = seeded();
		expect(recordAnchors.keepOnly(db, ["s1", "s_3"])).toBe(2);
		expect(remaining(db)).toEqual(["compaction:s1:e2", "compaction:s1:e1", "compaction:s_3:e1"]);
		expect(recordAnchors.keepOnly(db)).toBe(3);
		expect(remaining(db)).toEqual([]);
		db.close();
	});
});
