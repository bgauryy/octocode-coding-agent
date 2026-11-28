import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type AgentDb, pressureEpisodes } from "../../../../db/src/api.ts";
import { openAgentDb } from "../../../src/storage/database.ts";
import { tmp } from "../helpers.ts";
import { fixtureBacklog } from "../backlog-fixture.ts";
import {
	checkRecurringErrors,
	errorTag,
	recurringErrors,
	type ErrorScan,
} from "../../../src/octocode/monitor/attention/harness.ts";
import { PressureSession, type PressureMode } from "../../../src/octocode/monitor/attention/pressure.ts";
import { MonitorLedger } from "../../../src/octocode/monitor/ledger.ts";

let agent: AgentDb;
beforeEach(() => {
	agent = openAgentDb(path.join(tmp(), "workspace.db"));
});
afterEach(() => agent.close());

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 28, 12);

interface Group {
	tool?: string;
	signature: string;
	command?: boolean;
	count?: number;
	sessions?: number;
	lastAgoMs?: number;
}
const found = (groups: Group[], at = NOW): ErrorScan => ({
	groups: groups.map((group) => ({
		tool: group.tool ?? "notify",
		signature: group.signature,
		command: group.command ?? false,
		count: group.count ?? 3,
		sessions: new Set(Array.from({ length: group.sessions ?? 2 }, (_, index) => `s${index}`)),
		last: new Date(at - (group.lastAgoMs ?? 1000)).toISOString(),
	})),
});

describe("recurringErrors", () => {
	it("keeps refusals seen 3+ times in 2+ sessions with an error in the last day, most errors first", () => {
		const list = recurringErrors(
			found([
				{ signature: "few", count: 2 },
				{ signature: "one session", sessions: 1 },
				{ signature: "stale", lastAgoMs: 2 * DAY },
				{ signature: "a command", command: true, count: 50 },
				{ signature: "ok", count: 4 },
				{ signature: "more", count: 9 },
			]),
			NOW,
		);
		expect(list.map((error) => error.signature)).toEqual(["more", "ok"]);
		expect(list[0].tag).toBe(errorTag("notify", "more"));
	});
});

function watch(mode: PressureMode, scanned: ErrorScan, clock = { now: NOW }) {
	const store = fixtureBacklog(
		() => agent,
		"w1",
		() => clock.now,
	);
	const ledger = new MonitorLedger(() => clock.now);
	const pressure = new PressureSession({
		workspaceId: "w1",
		sessionId: "s1",
		db: () => agent.db,
		mode: () => mode,
		ledger,
		now: () => clock.now,
	});
	return {
		store,
		run: () =>
			checkRecurringErrors({
				session: pressure,
				scan: async () => scanned,
				hasItem: (tag) => store.list({ tags: [tag] }).total > 0,
				propose: (error) =>
					store.add({
						title: `Recurring tool error: ${error.signature}`,
						goal: "g",
						why: "w",
						evidence: [`error signature: ${error.signature}`],
						tags: [error.tag],
						state: "backlog",
						createdBy: "octocode-monitor",
					}).ref,
				now: () => clock.now,
			}),
	};
}

describe("checkRecurringErrors", () => {
	it("files one proposed item per signature in on mode, tagged and not filed twice", async () => {
		const { store, run } = watch("on", found([{ signature: "needs a note" }]));
		const filed = await run();
		expect(filed).toHaveLength(1);
		const item = store.get(filed[0])!;
		expect(item.state).toBe("backlog");
		expect(item.tags).toContain(errorTag("notify", "needs a note"));
		expect(item.evidence).toContain("error signature: needs a note");
		expect(await run()).toEqual([]);
		expect(store.list({ tags: [errorTag("notify", "needs a note")] }).total).toBe(1);
	});

	it("does not spend the daily budget on a signature that already has its item", async () => {
		const groups = Array.from({ length: 4 }, (_, index) => ({ signature: `sig ${index}`, count: 20 - index }));
		const clock = { now: NOW };
		const first = watch("on", found(groups.slice(0, 3)), clock);
		expect(await first.run()).toHaveLength(3);
		clock.now += DAY + 1;
		// Its three items exist and its episodes are closed by a day of silence in the scan; sig 3 is new.
		const next = watch("on", found(groups, clock.now), clock);
		const filed = await next.run();
		expect(filed.map((ref) => next.store.get(ref)?.title)).toEqual(["Recurring tool error: sig 3"]);
	});

	it("counts only fires that acted against the daily budget", async () => {
		const groups = Array.from({ length: 6 }, (_, index) => ({ signature: `sig ${index}`, count: 20 - index }));
		const clock = { now: NOW };
		// Three shadow fires an hour ago: they filed nothing, so they leave today's budget whole once the rule is on.
		expect(await watch("shadow", found(groups.slice(0, 3)), clock).run()).toEqual([]);
		clock.now += 3_600_000;
		const on = watch("on", found(groups, clock.now), clock);
		expect((await on.run()).map((ref) => on.store.get(ref)?.title)).toEqual([
			"Recurring tool error: sig 0",
			"Recurring tool error: sig 1",
			"Recurring tool error: sig 2",
		]);
		expect(await on.run()).toEqual([]);
	});

	it("keeps the first-run top-5 limit for the first acting run after a shadow run", async () => {
		const groups = Array.from({ length: 8 }, (_, index) => ({ signature: `sig ${index}`, count: 20 - index }));
		const clock = { now: NOW };
		await watch("shadow", found(groups.slice(0, 2)), clock).run();
		clock.now += DAY + 1;
		const on = watch("on", found(groups, clock.now), clock);
		// The three most frequent already have items, so only the 4th and 5th are left inside the top 5.
		for (const index of [0, 1, 2])
			on.store.add({
				title: `old ${index}`,
				goal: "g",
				why: "w",
				tags: [errorTag("notify", `sig ${index}`)],
				state: "backlog",
				createdBy: "t",
			});
		const filed = (await on.run()).map((ref) => on.store.get(ref)?.title);
		expect(filed).toEqual(["Recurring tool error: sig 3", "Recurring tool error: sig 4"]);
		clock.now += DAY + 1;
		const next = watch("on", found(groups, clock.now), clock);
		expect((await next.run()).map((ref) => next.store.get(ref)?.title)).toEqual([
			"Recurring tool error: sig 5",
			"Recurring tool error: sig 6",
			"Recurring tool error: sig 7",
		]);
	});

	it("acts on nothing in shadow: no item, only the recorded episode", async () => {
		const { store, run } = watch("shadow", found([{ signature: "needs a note" }]));
		expect(await run()).toEqual([]);
		expect(store.list({}).total).toBe(0);
		expect(pressureEpisodes.list(agent.db, "w1", "recurring-errors")).toHaveLength(1);
	});

	it("does not scan when off", async () => {
		const { run } = watch("off", found([{ signature: "x" }]));
		expect(await run()).toEqual([]);
		expect(pressureEpisodes.list(agent.db, "w1")).toEqual([]);
	});

	it("looks at the top 5 on the first run and files at most 3 a day", async () => {
		const groups = Array.from({ length: 8 }, (_, index) => ({ signature: `sig ${index}`, count: 20 - index }));
		const clock = { now: NOW };
		const { store, run } = watch("on", found(groups), clock);
		const first = await run();
		expect(first).toHaveLength(3);
		expect(first.map((ref) => store.get(ref)!.title)).toEqual([
			"Recurring tool error: sig 0",
			"Recurring tool error: sig 1",
			"Recurring tool error: sig 2",
		]);
		expect(await run()).toEqual([]);
		clock.now += DAY + 1;
		const next = watch("on", found(groups, clock.now), clock);
		// The same episodes: the next day files the next three signatures, not the three it filed.
		expect((await next.run()).map((ref) => next.store.get(ref)!.title)).toEqual([
			"Recurring tool error: sig 3",
			"Recurring tool error: sig 4",
			"Recurring tool error: sig 5",
		]);
	});

	it("closes the episode of a signature that stops recurring", async () => {
		const clock = { now: NOW };
		await watch("shadow", found([{ signature: "a" }]), clock).run();
		await watch("shadow", found([]), clock).run();
		expect(pressureEpisodes.list(agent.db, "w1")[0]?.state).toBe("closed");
	});
});
