import path from "node:path";
import { describe, expect, it } from "vitest";
import { type AgentDb, openDatabase } from "../src/db.ts";
import * as edits from "../src/queries/edits.ts";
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

const ADDED = ["reason", "main_goal", "item", "session", "added", "removed"];
const columns = (file: string): string[] => {
	const db = new DatabaseSync(file, { readOnly: true });
	try {
		return (db.prepare("SELECT name FROM pragma_table_info('edits')").all() as Array<{ name: string }>).map(
			(r) => r.name,
		);
	} finally {
		db.close();
	}
};
const workspace = (agent: AgentDb) =>
	agent.db.exec("INSERT INTO workspaces (id, name, root, binding) VALUES ('repo', 'demo', '/demo', 'b')");

describe("the edit log's memories", () => {
	it.each([
		["machine", COORDINATION_FILE],
		["workspace", WORKSPACE_FILE],
	] as const)("adds the memory columns to an older %s file at open and keeps its rows", (_name, kind) => {
		const file = path.join(tmp(), "older.db");
		const first = open(file, kind);
		workspace(first);
		first.db.exec("INSERT INTO edits (workspace_id, path, agent, tool, at) VALUES ('repo', 'a.ts', 'old', 'edit', 1)");
		for (const column of ADDED) first.db.exec(`ALTER TABLE edits DROP COLUMN ${column}`);
		first.close();
		expect(columns(file)).not.toContain("reason");
		const agent = open(file, kind);
		try {
			expect(columns(file)).toEqual(expect.arrayContaining(ADDED));
			expect(edits.recent(agent.db, "repo", ["a.ts"]).get("a.ts")).toEqual([
				{ path: "a.ts", agent: "old", tool: "edit", at: 1 },
			]);
		} finally {
			agent.close();
		}
	});

	it("records each path with who, when, why and its line counts, and returns the newest three per path", () => {
		const agent = open(path.join(tmp(), "w.db"));
		try {
			workspace(agent);
			for (let n = 1; n <= 4; n++)
				edits.recordAll(agent.db, "repo", [
					{
						path: "a.ts",
						agent: `ag${n}`,
						tool: "edit",
						at: n,
						reason: `why ${n}`,
						mainGoal: "goal",
						item: "B1",
						session: "s1",
						added: n,
						removed: 1,
					},
				]);
			edits.recordAll(agent.db, "repo", [{ path: "b.ts", agent: "x", tool: "file", at: 9 }]);
			const recent = edits.recent(agent.db, "repo", ["a.ts", "b.ts", "c.ts"]);
			expect(recent.get("a.ts")?.map((row) => row.reason)).toEqual(["why 4", "why 3", "why 2"]);
			expect(recent.get("a.ts")?.[0]).toEqual({
				path: "a.ts",
				agent: "ag4",
				tool: "edit",
				at: 4,
				reason: "why 4",
				mainGoal: "goal",
				item: "B1",
				session: "s1",
				added: 4,
				removed: 1,
			});
			expect(recent.get("b.ts")).toEqual([{ path: "b.ts", agent: "x", tool: "file", at: 9 }]);
			expect(recent.has("c.ts")).toBe(false);
			// The grouped view names the newest writer's reason.
			expect(
				edits.changesSince(agent.db, "repo", 0).find((row) => row.path === "a.ts" && row.agent === "ag4")?.reason,
			).toBe("why 4");
		} finally {
			agent.close();
		}
	});
});
