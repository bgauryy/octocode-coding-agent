import path from "node:path";
import { describe, expect, it } from "vitest";
import { type AgentDb, openDatabase } from "../src/db.ts";
import * as backlog from "../src/queries/backlog.ts";
import { COORDINATION_FILE, type FileKind, WORKSPACE_FILE } from "../src/schema.ts";
import { loadSqlite } from "../src/sqlite.ts";
import { tmp } from "./helpers.ts";

const { DatabaseSync } = loadSqlite();

const open = (file: string, kind: FileKind = COORDINATION_FILE): AgentDb =>
	openDatabase(
		{
			file,
			mirrorFile: `${file}.transcripts`,
			archiveDir: path.join(path.dirname(file), "archive"),
			privateParent: false,
		},
		kind,
	);

const columns = (file: string): string[] => {
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		return (db.prepare("SELECT name FROM pragma_table_info('backlog')").all() as Array<{ name: string }>).map(
			(row) => row.name,
		);
	} finally {
		db.close();
	}
};

const header = (file: string) => {
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		const version = (db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
		const reader = (db.prepare("SELECT min_reader FROM schema_meta").get() as { min_reader: number }).min_reader;
		return { version, reader };
	} finally {
		db.close();
	}
};

const ADDED = ["size", "qa_started_at", "qa_round", "qa_verdict"];

/** A file of `kind` whose backlog table predates the review and size columns, holding one item. */
function olderFile(kind: FileKind): string {
	const file = path.join(tmp(), "older.db");
	const agent = open(file, kind);
	agent.db.exec(`INSERT INTO workspaces (id, name, root, binding) VALUES ('repo', 'demo', '/demo', 'b');
		INSERT INTO backlog (workspace_id, seq, title, state, created_by, created_at, updated_at)
			VALUES ('repo', 1, 'old row', 'ongoing', 'user', 1, 1);`);
	for (const column of ADDED) agent.db.exec(`ALTER TABLE backlog DROP COLUMN ${column}`);
	agent.close();
	return file;
}

describe("the backlog review and size columns", () => {
	it.each([
		["machine", COORDINATION_FILE],
		["workspace", WORKSPACE_FILE],
	] as const)(
		"are added to an older %s file at open, add-only: same version and oldest reader, rows kept",
		(_name, kind) => {
			const file = olderFile(kind);
			const before = header(file);
			expect(columns(file)).not.toContain("qa_started_at");
			const agent = open(file, kind);
			try {
				expect(columns(file)).toEqual(expect.arrayContaining(ADDED));
				expect(header(file)).toEqual(before);
				const row = agent.db.prepare("SELECT title, state, version, size, qa_started_at FROM backlog").get();
				expect(row).toEqual({ title: "old row", state: "ongoing", version: 1, size: null, qa_started_at: null });
			} finally {
				agent.close();
			}
		},
	);

	it("refuses a size other than quick", () => {
		const agent = open(path.join(tmp(), "size.db"));
		try {
			agent.db.exec("INSERT INTO workspaces (id, name, root, binding) VALUES ('repo', 'demo', '/demo', 'b')");
			expect(() =>
				agent.db.exec(
					"INSERT INTO backlog (workspace_id, seq, title, state, created_by, created_at, updated_at, size) VALUES ('repo', 1, 't', 'todo', 'u', 1, 1, 'huge')",
				),
			).toThrow(/CHECK/);
		} finally {
			agent.close();
		}
	});

	it("marks a review without moving the version or update time, counts rounds per claim and clears on the verdict", () => {
		const agent = open(path.join(tmp(), "review.db"));
		try {
			const db = agent.db;
			db.exec(`INSERT INTO workspaces (id, name, root, binding) VALUES ('repo', 'demo', '/demo', 'b');
				INSERT INTO backlog (workspace_id, seq, title, state, created_by, created_at, updated_at, started_at)
					VALUES ('repo', 1, 't', 'ongoing', 'u', 1, 1, 5);`);
			const row = () =>
				db.prepare("SELECT version, updated_at, qa_started_at, qa_round, qa_verdict FROM backlog").get() as Record<
					string,
					unknown
				>;
			expect(backlog.startReview(db, 1, 100)).toBe(1);
			expect(row()).toEqual({ version: 1, updated_at: 1, qa_started_at: 100, qa_round: 1, qa_verdict: null });
			backlog.endReview(db, 1, "Changes required");
			expect(row()).toEqual({
				version: 1,
				updated_at: 1,
				qa_started_at: null,
				qa_round: 1,
				qa_verdict: "Changes required",
			});
			expect(backlog.startReview(db, 1, 200)).toBe(2);
			backlog.endReview(db, 1, null);
			expect(row()).toMatchObject({ qa_started_at: null, qa_round: 2, qa_verdict: "Changes required" });
			// A save that keeps the claim keeps the rounds; a new claim (another start time) starts them over.
			const save = (startedAt: number | null) =>
				backlog.saveItem(db, 1, {
					title: "t",
					goal: "",
					body: "",
					paths: "",
					why: "",
					evidence: "",
					plan: "",
					state: "ongoing",
					priority: 2,
					tags: "",
					assignee: null,
					at: 2,
					startedAt,
					doneAt: null,
					fromItem: null,
					closed: null,
					size: null,
				});
			save(5);
			expect(row()).toMatchObject({ qa_round: 2, qa_verdict: "Changes required" });
			save(9);
			expect(row()).toMatchObject({ qa_round: null, qa_verdict: null });
		} finally {
			agent.close();
		}
	});
});
