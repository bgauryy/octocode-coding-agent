import { DatabaseSync } from "node:sqlite";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentDb, backlog, openDatabase, workspaces } from "../src/api.ts";
import { tmp } from "./helpers.ts";

let agent: AgentDb;
let file: string;
beforeEach(() => {
	const dir = tmp();
	file = path.join(dir, "agent.db");
	agent = openDatabase({
		file,
		mirrorFile: path.join(dir, "transcripts.db"),
		archiveDir: path.join(dir, "archive"),
		privateParent: false,
	});
	workspaces.register(agent.db, { id: "ws", name: "test", root: "/test", binding: "1:1" });
});
afterEach(() => agent.close());

const ITEM = { goal: "g", body: "", paths: "", why: "w", evidence: "", plan: "", tags: "", createdBy: "u" };

function add(seq: number, title: string, fields: Partial<typeof ITEM> = {}, state = "todo"): number {
	agent.withActor({ id: "s1", surface: "tool" }, () =>
		backlog.insertItem(agent.db, {
			...ITEM,
			...fields,
			repo: "ws",
			seq,
			title,
			state,
			priority: 2,
			sourceSession: null,
			at: seq,
			fromItem: null,
			type: "feature",
		}),
	);
	return (agent.db.prepare("SELECT id FROM backlog WHERE seq = ?").get(seq) as { id: number }).id;
}

const find = (text: string, states = ["backlog", "todo", "ongoing", "done"]) =>
	backlog.listItems(agent.db, { repo: "ws", states, text }, -1, 0, "relevance").map((row) => row.seq);

describe("backlog full-text search", () => {
	it("chooses word fallback inside the repository and requested filters", () => {
		add(1, "Retry queue");
		expect(find("retry windows", ["todo"])).toEqual([1]);
		workspaces.register(agent.db, { id: "other", name: "other", root: "/other", binding: "1:2" });
		agent.withActor({ id: "s1", surface: "tool" }, () =>
			backlog.insertItem(agent.db, {
				...ITEM,
				repo: "other",
				seq: 1,
				title: "Retry windows",
				state: "todo",
				priority: 2,
				sourceSession: null,
				at: 1,
				fromItem: null,
				type: "feature",
			}),
		);
		expect(find("retry windows", ["todo"])).toEqual([1]);
		add(2, "Retry windows", {}, "done");
		expect(find("retry windows", ["todo"])).toEqual([1]);
		expect(backlog.statItems(agent.db, { repo: "ws", states: ["todo"], text: "retry windows" })).toEqual([
			{ state: "todo", priority: 2, type: "feature", n: 1 },
		]);
		expect(find("retry windows")).toEqual([2]);
	});

	it("matches words from different fields, notes, comments and completions, ranked by bm25", () => {
		const a = add(1, "Retry flaky runs", { why: "windows runners fail" });
		const b = add(2, "Other", { plan: "retry once" }, "done");
		agent.withActor({ id: "s1", surface: "tool" }, () => {
			agent.db
				.prepare(
					"INSERT INTO backlog_notes(item, at, author, kind, text) VALUES (?, 1, 'u', 'note', 'tuned the backoff')",
				)
				.run(b);
			agent.db
				.prepare("INSERT INTO backlog_completions(item, operation_key, payload) VALUES (?, 'k', ?)")
				.run(a, JSON.stringify({ summary: "raised budget", files: [{ path: "ci/retry.yml", role: "changed" }] }));
		});
		expect(find("retry windows")).toEqual([1]);
		expect(find("backoff")).toEqual([2]);
		expect(find("raised budget")).toEqual([1]);
		expect(find("retry")).toEqual([1, 2]);
	});

	it("finds files by name, folder prefix and whole path, in completions too", () => {
		const a = add(1, "Route", { paths: "packages/x/web-daemon/item-route.ts" });
		const b = add(2, "Render", {}, "done");
		agent.withActor({ id: "s1", surface: "tool" }, () =>
			agent.db
				.prepare("INSERT INTO backlog_completions(item, operation_key, payload) VALUES (?, 'k', ?)")
				.run(b, JSON.stringify({ summary: "s", files: [{ path: "src/ui/render.ts", role: "changed" }] })),
		);
		expect(a).toBeGreaterThan(0);
		expect(find("item-route.ts")).toEqual([1]);
		expect(find("web-daemon/")).toEqual([1]);
		expect(find("packages/x/web-daemon/item-route.ts")).toEqual([1]);
		expect(find("render.ts")).toEqual([2]);
		expect(find("src/ui/")).toEqual([2]);
	});

	it("keeps the index in step with edits and deletes, and snippets name the field", () => {
		const id = add(1, "Alpha", { plan: "uses the zebra cache" });
		expect(find("zebra")).toEqual([1]);
		agent.withActor({ id: "s1", surface: "tool" }, () =>
			agent.db.prepare("UPDATE backlog SET plan = 'nothing' WHERE id = ?").run(id),
		);
		expect(find("zebra")).toEqual([]);
		agent.withActor({ id: "s1", surface: "tool" }, () =>
			agent.db.prepare("UPDATE backlog SET why = 'a giraffe problem' WHERE id = ?").run(id),
		);
		expect(backlog.textSnippets(agent.db, [id], "giraffe").get(id)).toEqual({
			field: "why",
			snippet: "a [giraffe] problem",
		});
	});

	it("names the field that matched, not one that merely holds a bracket", () => {
		const id = add(1, "[WIP] thing", { why: "needle here" });
		expect(backlog.textSnippets(agent.db, [id], "needle").get(id)).toEqual({ field: "why", snippet: "[needle] here" });
	});

	it("builds the index for a file that lacks it", () => {
		add(1, "Alpha");
		agent.db.exec("DROP TABLE backlog_fts");
		const reader = new DatabaseSync(file);
		try {
			expect(
				backlog.listItems(reader, { repo: "ws", states: ["todo"], text: "alpha" }, -1, 0).map((r) => r.seq),
			).toEqual([1]);
			expect(reader.prepare("SELECT COUNT(*) AS n FROM backlog_fts").get()).toEqual({ n: 1 });
		} finally {
			reader.close();
		}
	});
});
