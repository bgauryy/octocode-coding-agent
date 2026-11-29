import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentDb, backlog, openDatabase, tasks, workspaces } from "../src/api.ts";
import { tmp } from "./helpers.ts";

let agent: AgentDb;
beforeEach(() => {
	const root = tmp();
	agent = openDatabase({
		file: path.join(root, "rev.db"),
		mirrorFile: path.join(root, "mirror.db"),
		archiveDir: path.join(root, "archive"),
		privateParent: false,
	});
	workspaces.register(agent.db, { id: "ws", name: "test", root: "/test", binding: "1:1" });
});
afterEach(() => agent.close());

const newItem = (seq: number) => ({
	repo: "ws",
	seq,
	title: `item ${seq}`,
	goal: "g",
	body: "",
	paths: "",
	why: "w",
	evidence: "",
	plan: "",
	state: "todo",
	priority: 2,
	tags: "",
	createdBy: "user",
	sourceSession: null,
	at: 1,
	fromItem: null,
	type: "feature",
});

/** `backlog.cursor` is the revision the web view and the task events follow: it is the newest backlog audit row. */
describe("backlog revision", () => {
	it("moves for every function that writes a backlog table, and for nothing else", () => {
		const { db } = agent;
		const cursor = () => backlog.cursor(db, "ws");
		const row = (seq: number) =>
			(db.prepare("SELECT id FROM backlog WHERE workspace_id = 'ws' AND seq = ?").get(seq) as { id: number }).id;
		const moves = (name: string, write: () => void) => {
			const before = cursor();
			write();
			expect(cursor(), name).toBeGreaterThan(before);
		};

		moves("insertItem", () => backlog.insertItem(db, newItem(1)));
		backlog.insertItem(db, newItem(2));
		const one = row(1);
		const two = row(2);
		const changes = {
			title: "renamed",
			goal: "g",
			body: "",
			paths: "",
			why: "w",
			evidence: "",
			plan: "",
			state: "ongoing",
			priority: 1,
			tags: "",
			assignee: "me",
			at: 5,
			startedAt: 5,
			doneAt: null,
			fromItem: null,
			closed: null,
		};
		moves("saveItem", () => backlog.saveItem(db, one, changes));
		moves("setParent", () => backlog.setParent(db, two, one));
		moves("setEntityColumns", () => backlog.setEntityColumns(db, two, { type: "bug" }));
		moves("setEvidence", () => backlog.setEvidence(db, one, "proof"));
		moves("setItemRank", () => backlog.setItemRank(db, one, 3.5));
		moves("addLink", () => backlog.addLink(db, one, "depends_on", '"B2"'));
		moves("clearLinks", () => backlog.clearLinks(db, one, true));
		moves("addCompletion", () => backlog.addCompletion(db, one, "key", "{}"));
		moves("addNote (note)", () => backlog.addNote(db, one, 6, "me", "note", "hello"));

		const task = tasks.insertTask(db, {
			repo: "ws",
			seq: 1,
			owner: { itemId: one },
			goal: "t",
			reason: "",
			state: "todo",
			assignee: null,
			at: 7,
		});
		expect(cursor()).toBeGreaterThan(0);
		moves("insertTask", () =>
			tasks.insertTask(db, {
				repo: "ws",
				seq: 2,
				owner: { itemId: one },
				goal: "t2",
				reason: "",
				state: "todo",
				assignee: null,
				at: 7,
			}),
		);
		moves("updateTask", () =>
			tasks.updateTask(db, task.id, {
				goal: "t",
				reason: "",
				result: "done",
				state: "done",
				assignee: null,
				at: 8,
				doneAt: 8,
			}),
		);
		moves("reparentTask", () => tasks.reparentTask(db, task.id, { itemId: two }, 9));
		moves("moveTask", () => {
			tasks.insertTask(db, {
				repo: "ws",
				seq: 3,
				owner: { itemId: two },
				goal: "t3",
				reason: "",
				state: "todo",
				assignee: null,
				at: 9,
			});
			tasks.moveTask(db, task.id, 0, 10);
		});

		const idle = cursor();
		db.exec("CREATE TABLE IF NOT EXISTS unrelated(x); INSERT INTO unrelated VALUES (1)");
		expect(cursor()).toBe(idle);
	});
});
