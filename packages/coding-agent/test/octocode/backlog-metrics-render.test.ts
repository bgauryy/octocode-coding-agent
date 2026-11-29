/** Time, tokens, cost and steps per item in the terminal: the item detail, its Runs list and the board's lines. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentDb, type AgentRun, itemMetrics } from "../../../db/src/api.ts";
import { itemRowLines } from "../../src/octocode/backlog/board-rows.ts";
import { boardLayout } from "../../src/octocode/backlog/board-model.ts";
import { itemDetail } from "../../src/octocode/backlog/format.ts";
import { detailMetrics, loadLineMetrics } from "../../src/octocode/backlog/metrics.ts";
import { runLine, spendLine, timeLine } from "../../src/octocode/backlog/metrics-format.ts";
import type { BacklogStore } from "../../src/octocode/backlog/store.ts";
import { openAgentDb } from "../../src/storage/database.ts";
import { fixtureBacklog } from "./backlog-fixture.ts";
import { theme } from "./fake-host.ts";

const MIN = 60_000;
const HOUR = 60 * MIN;
let dir: string;
let db: AgentDb;
let store: BacklogStore;
let clock: number;
const main = { id: "session-main", kind: "agent" as const };

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "backlog-metrics-"));
	db = openAgentDb(path.join(dir, "db"));
	clock = 1_000_000;
	store = fixtureBacklog(
		() => db,
		"repo",
		() => clock,
	);
	itemMetrics.ensure(db.db);
});
afterEach(() => {
	db.close();
	fs.rmSync(dir, { recursive: true, force: true });
});

const usageRow = (seq: number, over: Partial<Parameters<typeof itemMetrics.add>[1][number]> = {}) => ({
	workspaceId: store.repo,
	itemSeq: seq,
	taskSeq: 0,
	sessionId: "session-main",
	basis: "task" as const,
	held: "",
	requests: 3,
	input: 1_000,
	output: 500,
	cacheRead: 98_500,
	cacheWrite: 500,
	cost: 1.24,
	unpriced: 0,
	activeMs: 38 * MIN,
	firstAt: 1,
	lastAt: 1,
	...over,
});

const run = (over: Partial<AgentRun>): AgentRun =>
	({
		runId: "r1",
		agentId: "kid-1",
		kind: "child",
		profile: "implementer",
		startedAt: 0,
		cost: 0.296,
		unpriced: false,
		...over,
	}) as AgentRun;

describe("item metrics in the detail", () => {
	it("shows time per state with active time and lead, exact spend with the shared bound, and steps", () => {
		const item = store.add({ title: "Work", why: "w", goal: "g", createdBy: "user" });
		clock += HOUR;
		store.update(item.ref, { state: "ongoing" }, main);
		const t1 = store.tasks.add({ goal: "one", item: item.ref }, main);
		store.tasks.add({ goal: "two", item: item.ref }, main);
		store.tasks.update(t1.ref, { state: "ongoing" }, main);
		store.tasks.update(t1.ref, { state: "done", result: "ok" }, main);
		itemMetrics.add(db.db, [
			usageRow(item.seq),
			usageRow(0, { basis: "unattributed", held: `${item.ref},B99`, cost: 0.4, activeMs: 0 }),
		]);
		const now = clock + 2 * HOUR + 10 * MIN;
		const detail = itemDetail(store.get(item.ref)!, [], 0, now, detailMetrics(store, store.get(item.ref)!));
		expect(detail).toContain("Time: ongoing 2h10m (active 38m) · backlog 1h");
		expect(detail).toContain("Spend: ≈$1.24 · 2k fresh tok (99% cached) · 3 req · + up to ≈$0.40 shared");
		expect(detail).toContain("Steps: ▰▱ 1/2");
	});

	it("adds the lead time and claim count once done, and the QA marker only when the item has one", () => {
		const spans = [
			{ state: "todo", assignee: undefined, fromAt: 0, toAt: HOUR },
			{ state: "ongoing", assignee: "a", fromAt: HOUR, toAt: 2 * HOUR },
			{ state: "todo", assignee: undefined, fromAt: 2 * HOUR, toAt: 3 * HOUR },
			{ state: "ongoing", assignee: "b", fromAt: 3 * HOUR, toAt: 4 * HOUR },
			{ state: "done", assignee: "b", fromAt: 4 * HOUR, toAt: undefined },
		];
		expect(timeLine(spans, 5 * HOUR, 0)).toBe("Time: done for 1h · ongoing 2h · todo 2h · lead 3h (2 claims)");
		expect(timeLine(spans.slice(0, 2), 2 * HOUR, 0, 2 * HOUR - 6 * MIN)).toBe("Time: ongoing 1h · todo 1h · QA 6m");
		expect(spendLine({ shared: 0.4 })).toBe("Spend: $0 booked · + up to ≈$0.40 shared");
		expect(spendLine({})).toBeUndefined();
	});
});

describe("Runs lines", () => {
	it("shows a running child's live cost and duration, never $0.000 while it works", () => {
		expect(runLine(run({ live: true }), 14 * MIN)).toBe("- kid-1 (implementer) running 14m · $0.296 live");
	});

	it("shows how long an ended run took and the part of its cost booked to this item", () => {
		const ended = run({ endedAt: 22 * MIN, endReason: "done", cost: 0.5, outcome: "report" });
		const here = { ...usageRow(1), cost: 0.12 };
		expect(runLine(ended, 27 * MIN, here)).toBe(
			"- kid-1 (implementer) done 5m ago after 22m · report · $0.500 ($0.120 here)",
		);
		expect(runLine(ended, 27 * MIN, { ...here, cost: 0.5 })).toBe(
			"- kid-1 (implementer) done 5m ago after 22m · report · $0.500",
		);
	});
});

describe("board lines", () => {
	it("draw the step bar, the age in state, the item's spend and the QA marker", () => {
		const item = store.add({ title: "Work", why: "w", goal: "g", createdBy: "user" });
		store.update(item.ref, { state: "ongoing" }, main);
		const t1 = store.tasks.add({ goal: "one", item: item.ref }, main);
		for (const goal of ["two", "three"]) store.tasks.add({ goal, item: item.ref }, main);
		store.tasks.update(t1.ref, { state: "ongoing" }, main);
		store.tasks.update(t1.ref, { state: "done", result: "ok" }, main);
		itemMetrics.add(db.db, [usageRow(item.seq)]);
		const items = store.list().items;
		const data = { items, tasks: [], session: main.id, metrics: loadLineMetrics(store, items) };
		const rows = boardLayout(data).rows.filter((row) => row.kind === "item");
		const line = itemRowLines(rows, items, main.id, theme, 200, clock + 2 * HOUR).get(item.ref)!;
		expect(line).toContain("▰▱▱ 1/3");
		expect(line).toContain("2h");
		expect(line).toContain("$1.2");

		const [first] = rows;
		if (first?.kind !== "item") throw new Error("expected an item row");
		const inQa = { ...first, item: { ...first.item, qaStartedAt: clock + 2 * HOUR - 6 * MIN } };
		const qaLine = itemRowLines([inQa] as typeof rows, items, main.id, theme, 200, clock + 2 * HOUR).get(item.ref)!;
		expect(qaLine).toContain("◆ qa 6m");
	});
});
