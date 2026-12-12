import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { agentRuns, archiveHistory, itemMetrics, openDatabase, type AgentDb, type ItemUsageRow } from "../src/api.ts";
import { tmp } from "./helpers.ts";

const DAY = 86_400_000;
let agent: AgentDb;
beforeEach(() => {
	const dir = tmp();
	agent = openDatabase({
		file: path.join(dir, "agent.db"),
		mirrorFile: path.join(dir, "transcripts.db"),
		archiveDir: path.join(dir, "archive"),
		privateParent: false,
	});
	agent.db.exec("INSERT INTO workspaces (id, name, root, binding) VALUES ('w1', 'one', '/one', '1:1')");
});
afterEach(() => agent.close());

/** Inserts item `seq` at `at` and returns its row id. */
function item(seq: number, at: number, state = "todo"): number {
	agent.db
		.prepare(
			"INSERT INTO backlog (workspace_id, seq, title, state, created_by, created_at, updated_at) VALUES ('w1', ?, 't', ?, 'me', ?, ?)",
		)
		.run(seq, state, at, at);
	return Number(agent.db.prepare("SELECT id FROM backlog WHERE seq = ?").get(seq)!.id);
}
const move = (id: number, state: string, assignee: string | null, at: number) =>
	agent.db
		.prepare("UPDATE backlog SET state = ?, assignee = ?, updated_at = ?, version = version + 1 WHERE id = ?")
		.run(state, assignee, at, id);

const usage = (over: Partial<ItemUsageRow>): ItemUsageRow => ({
	workspaceId: "w1",
	itemSeq: 1,
	taskSeq: 0,
	sessionId: "s1",
	basis: "task",
	held: "",
	requests: 1,
	input: 100,
	output: 10,
	cacheRead: 1000,
	cacheWrite: 5,
	cost: 0.25,
	unpriced: 0,
	activeMs: 1000,
	firstAt: 1,
	lastAt: 1,
	...over,
});

describe("item state spans", () => {
	it("opens a span per state or holder change once ensured, and closes the previous one", () => {
		itemMetrics.ensure(agent.db);
		const id = item(1, 1000);
		move(id, "ongoing", "s1", 2000);
		agent.db.prepare("UPDATE backlog SET title = 'x', updated_at = 2500 WHERE id = ?").run(id);
		move(id, "ongoing", "kid", 3000);
		move(id, "done", "kid", 5000);
		expect(itemMetrics.spans(agent.db, id)).toEqual([
			{ state: "todo", assignee: undefined, fromAt: 1000, toAt: 2000 },
			{ state: "ongoing", assignee: "s1", fromAt: 2000, toAt: 3000 },
			{ state: "ongoing", assignee: "kid", fromAt: 3000, toAt: 5000 },
			{ state: "done", assignee: "kid", fromAt: 5000, toAt: undefined },
		]);
		expect(itemMetrics.currentSince(agent.db, [id]).get(id)).toBe(5000);
	});

	it("fills the spans of items changed before the table existed from their audit rows", () => {
		const id = item(1, 1000);
		move(id, "ongoing", "s1", 2000);
		move(id, "done", "s1", 4000);
		const quiet = item(2, 1500, "backlog");
		itemMetrics.ensure(agent.db);
		expect(itemMetrics.spans(agent.db, id).map((span) => [span.state, span.fromAt, span.toAt])).toEqual([
			["todo", 1000, 2000],
			["ongoing", 2000, 4000],
			["done", 4000, undefined],
		]);
		expect(itemMetrics.spans(agent.db, quiet)).toEqual([
			{ state: "backlog", assignee: undefined, fromAt: 1500, toAt: undefined },
		]);
	});
});

describe("item usage", () => {
	it("adds requests up per key and reports exact item totals, task and session splits", () => {
		itemMetrics.add(agent.db, [
			usage({ taskSeq: 4 }),
			usage({ taskSeq: 4, cost: 0.5, firstAt: 0, lastAt: 9 }),
			usage({ sessionId: "kid-s", basis: "child", agentId: "kid", cost: 1 }),
			usage({ itemSeq: 2, cost: 7 }),
		]);
		const totals = itemMetrics.totals(agent.db, "w1", [1, 2, 3]);
		expect(totals.get(1)).toEqual({
			requests: 3,
			input: 300,
			output: 30,
			cacheRead: 3000,
			cacheWrite: 15,
			cost: 1.75,
			unpriced: 0,
			activeMs: 3000,
		});
		expect(totals.get(2)?.cost).toBe(7);
		expect(totals.has(3)).toBe(false);
		expect(itemMetrics.byTask(agent.db, "w1", 1).get(4)?.cost).toBe(0.75);
		expect(itemMetrics.bySession(agent.db, "w1", 1).get("kid-s")?.cost).toBe(1);
	});

	it("keeps unattributed spend apart and reports it per held item as an upper bound, never split", () => {
		itemMetrics.add(agent.db, [
			usage({ itemSeq: 0, basis: "unattributed", held: "B1,B12", cost: 0.4 }),
			usage({ itemSeq: 0, basis: "unattributed", held: "B12", cost: 0.1 }),
			usage({ cost: 1.2 }),
		]);
		expect(itemMetrics.totals(agent.db, "w1", [1]).get(1)?.cost).toBe(1.2);
		const shared = itemMetrics.shared(agent.db, "w1", [1, 2, 12]);
		expect(shared.get(1)).toBeCloseTo(0.4);
		expect(shared.get(12)).toBeCloseTo(0.5);
		// `B1` is not a prefix match of `B12`.
		expect(shared.has(2)).toBe(false);
	});
});

describe("batched reads", () => {
	it("uses one bound list even beyond SQLite's variable limit", () => {
		itemMetrics.ensure(agent.db);
		const id = item(1, 1000);
		itemMetrics.add(agent.db, [usage({ cost: 2 })]);
		const ids = Array.from({ length: 250_001 }, (_, i) => i + 1);
		expect(itemMetrics.totals(agent.db, "w1", ids).get(1)?.cost).toBe(2);
		expect(itemMetrics.currentSince(agent.db, ids).get(id)).toBe(1000);
	});
	it("counts each shared row only once for each requested item", () => {
		const unattributed = { itemSeq: 0, basis: "unattributed" as const };
		itemMetrics.add(agent.db, [
			usage({ ...unattributed, held: "B2,B2,B11", cost: 1 }),
			usage({ ...unattributed, held: "B11,B2", cost: 2 }),
			usage({ ...unattributed, held: "B11,B2", sessionId: "other", cost: 4 }),
			usage({ ...unattributed, held: "B2", workspaceId: "other", cost: 10 }),
			usage({ ...unattributed, held: "B1", cost: 0 }),
		]);
		expect(itemMetrics.shared(agent.db, "w1", [2, 1, 2])).toEqual(new Map([[2, 7]]));
		expect(itemMetrics.shared(agent.db, "w1", [])).toEqual(new Map());
	});

	it("return what the per-item reads return, keyed by item, without creating tables", () => {
		const before = agent.db.prepare("SELECT count(*) AS n FROM sqlite_schema").get()!.n;
		expect(itemMetrics.bySessionFor(agent.db, "w1", [1, 2])).toEqual(new Map());
		expect(itemMetrics.byTaskFor(agent.db, "w1", [1, 2])).toEqual(new Map());
		expect(itemMetrics.spansFor(agent.db, [1, 2])).toEqual(new Map());
		expect(agent.db.prepare("SELECT count(*) AS n FROM sqlite_schema").get()!.n).toBe(before);

		itemMetrics.ensure(agent.db);
		const ids = [item(1, 1000), item(2, 1000), item(3, 1000)];
		move(ids[0] ?? 0, "ongoing", "s1", 2000);
		itemMetrics.add(agent.db, [
			usage({ taskSeq: 4 }),
			usage({ taskSeq: 5, sessionId: "s2", cost: 1 }),
			usage({ itemSeq: 2, cost: 7 }),
			usage({ itemSeq: 0, basis: "unattributed", held: "B1", cost: 9 }),
		]);
		const seqs = [1, 2, 3];
		const sessions = itemMetrics.bySessionFor(agent.db, "w1", seqs);
		const tasks = itemMetrics.byTaskFor(agent.db, "w1", seqs);
		const spans = itemMetrics.spansFor(agent.db, ids);
		for (const [index, seq] of seqs.entries()) {
			const id = ids[index] ?? 0;
			expect(sessions.get(seq) ?? new Map()).toEqual(itemMetrics.bySession(agent.db, "w1", seq));
			expect(tasks.get(seq) ?? new Map()).toEqual(itemMetrics.byTask(agent.db, "w1", seq));
			expect(spans.get(id) ?? []).toEqual(itemMetrics.spans(agent.db, id));
		}
		expect(sessions.has(3)).toBe(false);
		expect(sessions.has(0)).toBe(false);
	});
});

describe("agent runs for an item", () => {
	const run = (id: string, over: Record<string, string | number | null> = {}) => {
		const row = {
			run_id: id,
			registration_id: id,
			workspace_id: "w1",
			agent_id: id,
			kind: "child",
			session_id: `${id}-s`,
			backlog_workspace: "w1",
			backlog_seq: 1,
			started_at: 1000,
			ended_at: null,
			cost: 0,
			input: 0,
			...over,
		};
		const columns = Object.keys(row);
		agent.db
			.prepare(`INSERT INTO agent_runs (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
			.run(...Object.values(row));
	};
	const member = (id: string, cost: number) =>
		agent.db
			.prepare(
				"INSERT INTO agents (id, team, workspace_id, role, pid, status, joined_at, seen_at, input, output, cost, registration_id) VALUES (?, 't', 'w1', 'implementer', 1, 'working', 1, 1, 500, 50, ?, ?)",
			)
			.run(id, cost, id);

	it("reads an open run's usage from its agent's live counters, not the $0 it stores until the end", () => {
		run("kid");
		member("kid", 0.296);
		run("old", { ended_at: 2000, cost: 0.5 });
		const [open, ended] = agentRuns.forItem(agent.db, "w1", 1).sort((a, b) => a.runId.localeCompare(b.runId));
		expect(open).toMatchObject({ runId: "kid", cost: 0.296, input: 500, live: true });
		expect(ended).toMatchObject({ runId: "old", cost: 0.5 });
		expect(ended?.live).toBeUndefined();
		expect(agentRuns.forSessions(agent.db, "w1", ["old-s"]).map((each) => each.runId)).toEqual(["old"]);
	});

	it("reads the runs of many items at once, the same as one item at a time", () => {
		run("a", { backlog_seq: 1, started_at: 1000 });
		run("b", { backlog_seq: 1, started_at: 3000, ended_at: 4000 });
		run("c", { backlog_seq: 2, started_at: 2000, ended_at: 2500 });
		member("a", 0.3);
		const batched = agentRuns.forItems(agent.db, "w1", [1, 2, 3]);
		for (const seq of [1, 2, 3]) expect(batched.get(seq) ?? []).toEqual(agentRuns.forItem(agent.db, "w1", seq));
		expect(batched.get(1)?.map((each) => each.runId)).toEqual(["b", "a"]);
		expect(batched.has(3)).toBe(false);
	});

	it("leaves a deleted run's spend on its item, once, when retention deletes it", () => {
		const now = 100 * DAY;
		run("gone", { ended_at: 2000, cost: 0.75, input: 900 });
		// This child booked its own requests: folding its run would count them twice.
		run("booked", { ended_at: 2000, cost: 2 });
		itemMetrics.add(agent.db, [usage({ sessionId: "booked-s", basis: "child", cost: 2 })]);
		archiveHistory(agent, now, { archiveAfterDays: 14, keepDays: 30 });
		expect(agentRuns.forItem(agent.db, "w1", 1)).toEqual([]);
		const total = itemMetrics.totals(agent.db, "w1", [1]).get(1);
		expect(total).toMatchObject({ cost: 2.75, input: 1000 });
		expect(itemMetrics.bySession(agent.db, "w1", 1).get("gone-s")?.cost).toBe(0.75);
		archiveHistory(agent, now + DAY, { archiveAfterDays: 14, keepDays: 30 });
		expect(itemMetrics.totals(agent.db, "w1", [1]).get(1)?.cost).toBe(2.75);
	});
});

describe("item metric reads", () => {
	it("answer empty before the tables exist, without taking the write lock another writer holds", () => {
		const id = item(1, 0);
		const other = new DatabaseSync(agent.db.location()!);
		other.exec("PRAGMA busy_timeout = 0; BEGIN IMMEDIATE");
		try {
			expect(itemMetrics.totals(agent.db, "w1", [1])).toEqual(new Map());
			expect(itemMetrics.shared(agent.db, "w1", [1])).toEqual(new Map());
			expect(itemMetrics.byTask(agent.db, "w1", 1)).toEqual(new Map());
			expect(itemMetrics.bySession(agent.db, "w1", 1)).toEqual(new Map());
			expect(itemMetrics.spans(agent.db, id)).toEqual([]);
			expect(itemMetrics.currentSince(agent.db, [id])).toEqual(new Map());
		} finally {
			other.exec("ROLLBACK");
			other.close();
		}
	});
});
