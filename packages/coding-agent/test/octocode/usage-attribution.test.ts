/** Booking each recorded request to a backlog item (`usage/attribution.ts`, `usage/record.ts`) and the error bound it keeps. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentDb, itemMetrics } from "../../../db/src/api.ts";
import { sessionMirrorSettled } from "../../src/core/session-manager/mirror.ts";
import { SessionManager } from "../../src/core/session-manager.ts";
import type { BacklogStore } from "../../src/octocode/backlog/store.ts";
import { openAgentDb } from "../../src/storage/database.ts";
import { focusOf } from "../../src/octocode/usage/attribution.ts";
import { ACTIVE_GAP_MS, type Board, registerUsageRecording } from "../../src/octocode/usage/record.ts";
import { fixtureBacklog } from "./backlog-fixture.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

let dir: string;
let db: AgentDb;
let store: BacklogStore;
let stop: () => void = () => undefined;
const main = { id: "session-main", kind: "agent" as const };

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "usage-attribution-"));
	db = openAgentDb(path.join(dir, "db"));
	store = fixtureBacklog(() => db, "repo");
});
afterEach(async () => {
	stop();
	const settled = await sessionMirrorSettled();
	db.close();
	fs.rmSync(dir, { recursive: true, force: true });
	if (!settled) throw new Error("Session mirror did not settle before teardown");
});

const add = (title: string) => store.add({ title, why: "w", goal: "g", createdBy: "user" });
const claim = (title: string) => store.update(add(title).ref, { state: "ongoing" }, main);

const reply = (cost: number) =>
	({
		role: "assistant",
		content: [{ type: "text", text: "ok" }],
		api: "anthropic-messages",
		provider: "anthropic",
		model: "claude-opus-5-5",
		usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, totalTokens: 110, cost: { total: cost } },
		stopReason: "stop",
		timestamp: Date.now(),
	}) as never;

/** A saved session whose requests the recorder books to `store` as `self`, with a clock the test moves. */
async function session(self: string, startedFor?: string) {
	const sessionDir = fs.mkdtempSync(path.join(dir, "session-"));
	const manager = SessionManager.create(sessionDir, path.join(sessionDir, "sessions"));
	const clock = { at: new Date(2026, 10, 29, 9, 0).getTime() };
	const board: Board = { store, self, startedFor, post: async (rows) => itemMetrics.add(db.db, rows) };
	const f = fakeHost();
	stop = registerUsageRecording(f.api, {
		post: async () => undefined,
		now: () => new Date(clock.at),
		board: () => board,
	});
	const ctx = fakeCtx({ cwd: manager.getCwd() });
	Object.assign(ctx, { sessionManager: manager, model: { provider: "anthropic", id: "claude-opus-5-5" } });
	Object.assign(ctx.modelRegistry, { getProviderBilling: () => "metered" });
	const emit = (event: string) => f.emit(event, { type: event, messages: [] }, ctx);
	await emit("session_start");
	return {
		board,
		request: (cost: number, afterMs = 1000) => {
			clock.at += afterMs;
			manager.appendMessage(reply(cost));
		},
		flush: () => emit("agent_end"),
		id: manager.getSessionId(),
	};
}

const rows = () =>
	db.db
		.prepare(
			"SELECT item_seq, task_seq, basis, held, cost, requests FROM item_usage ORDER BY item_seq, task_seq, basis",
		)
		.all()
		.map((row) => ({ ...row }));

describe("booking requests to items", () => {
	it("restores an earlier failed item write after a later flush completes", async () => {
		const s = await session(main.id);
		const started = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const post = s.board.post;
		let calls = 0;
		s.board.post = async (batch) => {
			if (++calls !== 1) return post(batch);
			started.resolve();
			await release.promise;
			throw new Error("writer busy");
		};
		s.request(0.5);
		const first = s.flush();
		try {
			await started.promise;
			s.request(0.25);
			await s.flush();
		} finally {
			release.resolve();
			await first;
		}
		expect(rows()).toMatchObject([{ requests: 1, cost: 0.25 }]);
		await s.flush();
		await s.flush();
		expect(rows()).toMatchObject([{ requests: 2, cost: 0.75 }]);
	});

	it("follows the order: ongoing step's item, then the child's item, then the one held item, else unattributed", () => {
		expect(focusOf({ store, self: main.id })).toEqual({ itemSeq: 0, taskSeq: 0, basis: "unattributed", held: "" });
		const one = claim("one");
		expect(focusOf({ store, self: main.id })).toEqual({ itemSeq: one.seq, taskSeq: 0, basis: "held", held: "" });
		const two = claim("two");
		expect(focusOf({ store, self: main.id })).toEqual({
			itemSeq: 0,
			taskSeq: 0,
			basis: "unattributed",
			held: `${one.ref},${two.ref}`,
		});
		const step = store.tasks.add({ goal: "s", item: two.ref, state: "ongoing" }, main);
		expect(focusOf({ store, self: main.id })).toEqual({
			itemSeq: two.seq,
			taskSeq: step.seq,
			basis: "task",
			held: "",
		});
		// A session step has no item: it does not decide the focus.
		store.tasks.update(step.ref, { state: "done", result: "ok" }, main);
		store.tasks.add({ goal: "scratch", session: main.id, state: "ongoing" }, main);
		expect(focusOf({ store, self: main.id }).basis).toBe("unattributed");
		// A child started for an item books to it, whatever its parent holds.
		const three = add("three");
		expect(focusOf({ store, self: "kid", startedFor: three.ref })).toEqual({
			itemSeq: three.seq,
			taskSeq: 0,
			basis: "child",
			held: "",
		});
	});

	it("books each request exactly where the session was focused when it was made, and bounds the rest", async () => {
		const s = await session(main.id);
		const one = claim("one");
		const step = store.tasks.add({ goal: "s", item: one.ref, state: "ongoing" }, main);
		s.request(0.5);
		s.request(0.25);
		store.tasks.update(step.ref, { state: "done", result: "ok" }, main);
		s.request(0.125); // holds only B1: booked to it, no task
		const two = claim("two");
		s.request(1); // holds B1 and B2, no step: shared
		await s.flush();
		expect(rows()).toEqual([
			{ item_seq: 0, task_seq: 0, basis: "unattributed", held: `${one.ref},${two.ref}`, cost: 1, requests: 1 },
			{ item_seq: one.seq, task_seq: 0, basis: "held", held: "", cost: 0.125, requests: 1 },
			{ item_seq: one.seq, task_seq: step.seq, basis: "task", held: "", cost: 0.75, requests: 2 },
		]);
		// Exact for what was attributed; the shared request is an upper bound on each holder, never split.
		const totals = itemMetrics.totals(db.db, store.repo, [one.seq, two.seq]);
		expect(totals.get(one.seq)?.cost).toBe(0.875);
		expect(totals.has(two.seq)).toBe(false);
		const shared = itemMetrics.shared(db.db, store.repo, [one.seq, two.seq]);
		expect([shared.get(one.seq), shared.get(two.seq)]).toEqual([1, 1]);
		// Every recorded dollar is either booked once or shared: nothing is lost or counted twice.
		const booked = rows().reduce((sum, row) => sum + Number(row.cost), 0);
		expect(booked).toBe(0.5 + 0.25 + 0.125 + 1);
	});

	it("counts working time as the gap between requests, capped, and books a child to its item", async () => {
		const three = add("three");
		const s = await session("kid", three.ref);
		s.request(0.1);
		s.request(0.1, 30_000);
		s.request(0.1, 3_600_000); // an hour's wait counts as one capped gap
		await s.flush();
		const total = itemMetrics.totals(db.db, store.repo, [three.seq]).get(three.seq);
		expect(total).toMatchObject({ requests: 3, activeMs: 30_000 + ACTIVE_GAP_MS });
		expect(itemMetrics.bySession(db.db, store.repo, three.seq).has(s.id)).toBe(true);
	});
});
