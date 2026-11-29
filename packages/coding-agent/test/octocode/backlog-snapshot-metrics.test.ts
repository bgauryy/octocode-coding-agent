/** The board snapshot carries each item's time and spend, so the web board can show them without another route. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentDb, itemMetrics } from "../../../db/src/api.ts";
import { backlogSnapshot } from "../../src/octocode/backlog/snapshot.ts";
import type { BacklogStore } from "../../src/octocode/backlog/store.ts";
import { openAgentDb } from "../../src/storage/database.ts";
import { fixtureBacklog } from "./backlog-fixture.ts";

const HOUR = 3_600_000;
let dir: string;
let db: AgentDb;
let store: BacklogStore;
let clock: number;
const main = { id: "session-main", kind: "agent" as const };

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "backlog-snapshot-metrics-"));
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

const usage = (seq: number, over: Partial<Parameters<typeof itemMetrics.add>[1][number]> = {}) => ({
	workspaceId: store.repo,
	itemSeq: seq,
	taskSeq: 0,
	sessionId: "session-main",
	basis: "task" as const,
	held: "",
	requests: 3,
	input: 1_000,
	output: 500,
	cacheRead: 9_000,
	cacheWrite: 500,
	cost: 0.42,
	unpriced: 0,
	activeMs: 60_000,
	firstAt: 1,
	lastAt: 1,
	...over,
});

describe("snapshot item metrics", () => {
	it("carries spend, the shared bound, time in state, spans and per-task and per-session splits", () => {
		const item = store.add({ title: "Work", why: "w", goal: "g", createdBy: "user" });
		clock += HOUR;
		store.update(item.ref, { state: "ongoing" }, main);
		const task = store.tasks.add({ goal: "one", item: item.ref }, main);
		itemMetrics.add(db.db, [
			usage(item.seq, { taskSeq: task.seq }),
			usage(0, { basis: "unattributed", held: item.ref, cost: 0.4, sessionId: "other" }),
		]);
		clock += HOUR;
		const metrics = backlogSnapshot(store, "repo", clock).items.find((it) => it.ref === item.ref)?.metrics;
		expect(metrics?.spend).toEqual({
			requests: 3,
			fresh: 2_000,
			cached: 9_000,
			cost: 0.42,
			unpriced: false,
			activeMs: 60_000,
		});
		expect(metrics?.shared).toBeCloseTo(0.4);
		expect(metrics?.since).toBe(1_000_000 + HOUR);
		expect(metrics?.spans.map((span) => span.state)).toEqual(["backlog", "ongoing"]);
		expect(metrics?.byTask?.[task.ref]?.cost).toBeCloseTo(0.42);
		expect(Object.keys(metrics?.bySession ?? {})).toEqual(["session-main"]);
	});

	it("leaves metrics out for an item with nothing recorded", () => {
		itemMetrics.clear(db.db);
		const item = store.add({ title: "Idle", why: "w", goal: "g", createdBy: "user" });
		db.db.prepare("DELETE FROM backlog_state_spans").run();
		const shown = backlogSnapshot(store, "repo", clock).items.find((it) => it.ref === item.ref);
		expect(shown).toBeDefined();
		expect(shown?.metrics).toBeUndefined();
	});
});
