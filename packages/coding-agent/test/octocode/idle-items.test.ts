import { withoutSourceHeader } from "../../src/octocode/shared/fence.ts";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { closeSharedAgentDb } from "../../../db/src/api.ts";
import { renderPrompt } from "../../src/core/prompt-template.ts";
import { openBacklog } from "../../src/octocode/backlog/context.ts";
import { registerIdleItems } from "../../src/octocode/subagents/idle-items.ts";
import { runningWorkOf } from "../../src/octocode/shared/running-work.ts";
import { encodeCondition } from "../../src/octocode/timer/conditions/index.ts";
import { timerWorkRows } from "../../src/octocode/timer/work.ts";
import type { TimerRow } from "../../../db/src/api.ts";
import { Team } from "../../src/octocode/team/session.ts";
import { registerCollab } from "../../src/octocode/native/tools/coordinate/tool.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

const READY = { goal: "Expected result", why: "Required work" };
const notice = (ref: string) => renderPrompt("notices/monitor/idle-item.md", { ref }).trim();

let tmp: string;
let savedDb: string | undefined;

beforeEach(() => {
	tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "octo-idle-items-")));
	savedDb = process.env.OCTOCODE_AGENT_DB;
	process.env.OCTOCODE_AGENT_DB = path.join(tmp, "home", "octocode.db");
});

afterEach(() => {
	vi.useRealTimers();
	closeSharedAgentDb();
	if (savedDb === undefined) delete process.env.OCTOCODE_AGENT_DB;
	else process.env.OCTOCODE_AGENT_DB = savedDb;
	fs.rmSync(tmp, { recursive: true, force: true });
});

/** No grace after a claim, so a held item is named at once; the grace tests pass the default settings. */
const NO_GRACE = { monitor: { idleItemGraceMinutes: 0 } };

function setup(realTeam = false, settings: Record<string, unknown> = NO_GRACE) {
	const fake = fakeHost(settings);
	const cwd = path.join(tmp, "repo");
	fs.mkdirSync(cwd, { recursive: true });
	const ctx = fakeCtx({ cwd });
	const reserved = new Set<string>();
	const team = realTeam
		? new Team(fake.api, { OCTOCODE_AGENT_DB: path.join(tmp, "team.sqlite") })
		: { reserved: (absolute: string) => reserved.has(absolute) };
	const runs = {
		running: new Map<string, undefined>(),
		items: new Map<string, string>(),
		chain: undefined as { items(): ReadonlySet<string> } | undefined,
	};
	const lingering = new Map<string, string>();
	if (realTeam) registerCollab(fake.api, team as Team, {});
	registerIdleItems(fake.api, team as unknown as Team, runs, { onItem: (ref) => lingering.get(ref) });
	const backlog = openBacklog(ctx, { isSubagent: false });
	const hold = (title: string, paths: string[] = []) => {
		const item = backlog.store.add({ ...READY, title, state: "todo", createdBy: "user", paths });
		return backlog.store.update(item.ref, { state: "ongoing" }, backlog.actor).ref;
	};
	const settle = async () => {
		await fake.emit("agent_settled", { aborted: false }, ctx);
	};
	return { fake, cwd, runs, reserved, lingering, hold, settle, backlog, team: team as Team };
}

describe("idle item notice", () => {
	it("names an idle ongoing item once while children run, and again when the idle set changes", async () => {
		const s = setup();
		const first = s.hold("first");
		s.runs.running.set("child", undefined);
		await s.settle();
		expect(s.fake.sent).toHaveLength(1);
		expect(s.fake.sent[0]).toMatchObject({
			message: { content: expect.stringContaining(notice(first)) },
			options: { triggerTurn: true },
		});
		await s.settle();
		expect(s.fake.sent).toHaveLength(1);
		const second = s.hold("second");
		await s.settle();
		expect(s.fake.sent).toHaveLength(2);
		expect(withoutSourceHeader(s.fake.sent[1].message.content)).toBe(notice(second));
	});

	it("does not name the same item again each time work stops and starts: repeats back off", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.UTC(2026, 11, 5, 10));
		const s = setup();
		s.hold("first");
		const work = async () => {
			s.runs.running.set("child", undefined);
			await s.settle();
			s.runs.running.delete("child");
			await s.settle();
		};
		await work();
		expect(s.fake.sent).toHaveLength(1);
		for (let round = 0; round < 4; round++) {
			vi.setSystemTime(Date.now() + 5 * 60_000);
			await work();
		}
		expect(s.fake.sent).toHaveLength(1);
		// Past the first back-off it is named once more, and the wait before the next one is longer.
		vi.setSystemTime(Date.now() + 40 * 60_000);
		await work();
		expect(s.fake.sent).toHaveLength(2);
		vi.setSystemTime(Date.now() + 40 * 60_000);
		await work();
		expect(s.fake.sent).toHaveLength(2);
		vi.setSystemTime(Date.now() + 40 * 60_000);
		await work();
		expect(s.fake.sent).toHaveLength(3);
	});

	it("does not name an item whose reported child can still be resumed", async () => {
		const s = setup();
		const reported = s.hold("reported");
		const free = s.hold("free");
		s.lingering.set(reported, "reported-child");
		s.runs.running.set("other", undefined);
		await s.settle();
		expect(s.fake.sent.map((entry) => withoutSourceHeader(entry.message.content))).toEqual([notice(free)]);
	});

	it("says nothing for an item a timer wait names, and names it once the wait ends", async () => {
		const s = setup();
		const ref = s.hold("waited on");
		const free = s.hold("free");
		runningWorkOf(s.fake.api).set("timer", [{ kind: "timer", id: "#1", title: "after 5m", items: [ref] }]);
		s.runs.running.set("child", undefined);
		await s.settle();
		expect(s.fake.sent.map((entry) => withoutSourceHeader(entry.message.content))).toEqual([notice(free)]);
	});

	it("says nothing for an item an item-state notify wait names (ref or items), and names it once the wait ends", async () => {
		const s = setup();
		const one = s.hold("waited on by ref");
		const two = s.hold("waited on by items");
		const three = s.hold("also in items");
		const free = s.hold("free");
		const wait = (id: number, ref: string): TimerRow =>
			({
				id,
				note: "wait",
				kind: "until",
				due_at: 2,
				interval_ms: null,
				condition_kind: "item",
				condition: encodeCondition({ kind: "item", ref, state: "done" }),
				max_runs: null,
				runs: 0,
				deadline_at: 9,
				status: "active",
				created_at: 1,
			}) as TimerRow;
		runningWorkOf(s.fake.api).set("timer", timerWorkRows([wait(1, one), wait(2, `${two},${three}`)]));
		s.runs.running.set("child", undefined);
		await s.settle();
		expect(s.fake.sent.map((entry) => withoutSourceHeader(entry.message.content))).toEqual([notice(free)]);
	});

	it("says nothing for an item a queued agent-after child will work on", async () => {
		const s = setup();
		const ref = s.hold("queued child's item");
		const free = s.hold("free");
		s.runs.chain = { items: () => new Set([ref]) };
		s.runs.running.set("child", undefined);
		await s.settle();
		expect(s.fake.sent.map((entry) => withoutSourceHeader(entry.message.content))).toEqual([notice(free)]);
	});

	it("names every item while a timer wait names none", async () => {
		const s = setup();
		const ref = s.hold("not waited on");
		runningWorkOf(s.fake.api).set("timer", [{ kind: "timer", id: "#1", title: "after 5m" }]);
		await s.settle();
		expect(s.fake.sent.map((entry) => withoutSourceHeader(entry.message.content))).toEqual([notice(ref)]);
	});

	it("tells the same item again after the wait ended, once the back-off has passed", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.UTC(2026, 11, 5, 10));
		const s = setup();
		s.hold("first");
		s.runs.running.set("child", undefined);
		await s.settle();
		s.runs.running.clear();
		await s.settle();
		vi.setSystemTime(Date.now() + 31 * 60_000);
		s.runs.running.set("child", undefined);
		await s.settle();
		expect(s.fake.sent).toHaveLength(2);
	});

	it("says nothing for an item a running child works on", async () => {
		const s = setup();
		const ref = s.hold("linked");
		s.runs.running.set("child", undefined);
		s.runs.items.set("child", ref);
		await s.settle();
		expect(s.fake.sent).toHaveLength(0);
	});

	it("says nothing for an item whose derived items (from, any depth) have running children, and names it once they end", async () => {
		const s = setup();
		const backlog = openBacklog(fakeCtx({ cwd: path.join(s.cwd) }), { isSubagent: false });
		const p = s.hold("parent");
		const claim = (input: Record<string, unknown>) => {
			const item = backlog.store.add({ ...READY, title: "derived", state: "todo", createdBy: "user", ...input });
			return backlog.store.update(item.ref, { state: "ongoing" }, backlog.actor).ref;
		};
		const c1 = claim({ from: p });
		const c2 = claim({ from: p });
		const deep = claim({ from: c1 });
		s.runs.running.set("a", undefined);
		s.runs.running.set("b", undefined);
		s.runs.items.set("a", deep);
		s.runs.items.set("b", c2);
		await s.settle();
		expect(s.fake.sent).toHaveLength(0);
		s.runs.running.clear();
		s.runs.running.set("other", undefined);
		await s.settle();
		expect(s.fake.sent.length).toBeGreaterThan(0);
		expect(s.fake.sent.some((m) => m.message.content.includes(p))).toBe(true);
	});

	it("says nothing for an item a child serves through a derived item that also has an epic parent", async () => {
		const s = setup();
		const backlog = openBacklog(fakeCtx({ cwd: path.join(s.cwd) }), { isSubagent: false });
		const p = s.hold("origin");
		const epic = backlog.store.add({ ...READY, title: "epic", type: "epic", createdBy: "user" }).ref;
		const child = backlog.store.add({
			...READY,
			title: "slice",
			state: "todo",
			createdBy: "user",
			parentId: epic,
			from: p,
		}).ref;
		s.runs.running.set("a", undefined);
		s.runs.items.set("a", child);
		await s.settle();
		expect(s.fake.sent).toHaveLength(0);
	});

	it("names an item whose child ended", async () => {
		const s = setup();
		const ref = s.hold("ended");
		s.runs.running.set("other", undefined);
		s.runs.items.set("gone", ref);
		await s.settle();
		expect(s.fake.sent).toHaveLength(1);
	});

	it("says nothing for an item whose paths any agent reserves, this session included", async () => {
		const s = setup();
		s.hold("reserved", ["packages/"]);
		s.reserved.add(path.resolve(s.cwd, "packages/"));
		s.runs.running.set("child", undefined);
		await s.settle();
		expect(s.fake.sent).toHaveLength(0);
	});

	it("says nothing for an item when a reservation lies inside its directory, and names it once that is released", async () => {
		const s = setup(true);
		await s.fake.emit("session_start", {}, fakeCtx({ cwd: s.cwd }));
		s.team.join("coordinate");
		s.hold("folder move", ["packages/"]);
		expect(s.team.lock([path.join(s.cwd, "packages/tools/agent.ts")], "peer edit").ok).toBe(true);
		s.runs.running.set("child", undefined);
		await s.settle();
		expect(s.fake.sent).toHaveLength(0);
		s.team.unlock();
		await s.settle();
		expect(s.fake.sent).toHaveLength(1);
	});

	it("says nothing for an item whose paths this session holds in the team database", async () => {
		const s = setup(true);
		await s.fake.emit("session_start", {}, fakeCtx({ cwd: s.cwd }));
		s.team.join("coordinate");
		s.hold("mine", ["packages/"]);
		expect(s.team.lock([path.join(s.cwd, "packages/")], "work").ok).toBe(true);
		s.runs.running.set("child", undefined);
		await s.settle();
		expect(s.fake.sent).toHaveLength(0);
		s.team.unlock();
		await s.settle();
		expect(s.fake.sent).toHaveLength(1);
	});

	it("waits the grace period after a claim before naming the item", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const s = setup(false, {});
		const ref = s.hold("fresh claim");
		s.runs.running.set("child", undefined);
		vi.setSystemTime(Date.now() + 9 * 60_000);
		await s.settle();
		expect(s.fake.sent).toHaveLength(0);
		vi.setSystemTime(Date.now() + 2 * 60_000);
		await s.settle();
		expect(s.fake.sent.map((entry) => withoutSourceHeader(entry.message.content))).toEqual([notice(ref)]);
	});

	it("takes the grace from monitor.idleItemGraceMinutes", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const s = setup(false, { monitor: { idleItemGraceMinutes: 30 } });
		s.hold("fresh claim");
		s.runs.running.set("child", undefined);
		vi.setSystemTime(Date.now() + 20 * 60_000);
		await s.settle();
		expect(s.fake.sent).toHaveLength(0);
	});

	it("says nothing for an item whose latest note names a blocker, and names it after a later note", async () => {
		const s = setup();
		const ref = s.hold("waiting");
		s.backlog.store.update(ref, { note: "Blocked: the user owes the API key" }, s.backlog.actor);
		s.runs.running.set("child", undefined);
		await s.settle();
		expect(s.fake.sent).toHaveLength(0);
		s.backlog.store.update(ref, { note: "Got the key; unblocked" }, s.backlog.actor);
		await s.settle();
		expect(s.fake.sent).toHaveLength(1);
	});

	it("says nothing when nothing runs", async () => {
		const s = setup();
		s.hold("idle");
		await s.settle();
		expect(s.fake.sent).toHaveLength(0);
	});

	it("says nothing after an aborted turn", async () => {
		const s = setup();
		s.hold("idle");
		s.runs.running.set("child", undefined);
		await s.fake.emit("agent_settled", { aborted: true }, fakeCtx({ cwd: s.cwd }));
		expect(s.fake.sent).toHaveLength(0);
	});
});
