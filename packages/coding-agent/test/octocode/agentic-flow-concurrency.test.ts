import path from "node:path";
import { resolveToolConcurrency } from "@octocodeai/octocode-agent-core";
import { afterEach, describe, expect, it } from "vitest";
import { registerBacklogTool } from "../../src/octocode/native/tools/backlog/tool.ts";
import { registerBacklogPlanTool } from "../../src/octocode/native/tools/backlog-plan/tool.ts";
import { registerCollab } from "../../src/octocode/native/tools/coordinate/tool.ts";
import { createMemoryTool } from "../../src/octocode/native/tools/memory/tool.ts";
import { type TimerHost, timerTool } from "../../src/octocode/native/tools/notify/tool.ts";
import { type ModelRef, resolveTier, routeModel } from "../../src/octocode/subagents/model.ts";
import type { AgentProfile } from "../../src/octocode/subagents/profiles.ts";
import { weakTiers } from "../../src/octocode/subagents/weak-tier.ts";
import { Delivery } from "../../src/octocode/team/delivery.ts";
import { Mail } from "../../src/octocode/team/mail.ts";
import type { Message } from "../../src/octocode/team/model.ts";
import { Team } from "../../src/octocode/team/session.ts";
import { TeamStore } from "../../src/octocode/team/store.ts";
import { WakePace } from "../../src/octocode/team/wake-pace.ts";
import { fakeCtx, fakeHost, fakePermission } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

const stores: TeamStore[] = [];
const teams: Team[] = [];
afterEach(() => {
	for (const team of teams.splice(0)) team.stop();
	for (const store of stores.splice(0)) store.close();
});

function openTeamStore(members: Array<{ id: string; parentId?: string }>): TeamStore {
	const cwd = tmp();
	const store = TeamStore.open(cwd, path.join(tmp(), "team.sqlite"), {});
	stores.push(store);
	for (const entry of members) {
		store.join({
			id: entry.id,
			...(entry.parentId ? { parentId: entry.parentId } : {}),
			role: "general",
			pid: process.pid,
			status: "working",
			joinedAt: 1_000,
			updatedAt: Date.now(),
			toolCalls: 0,
			input: 0,
			cacheRead: 0,
			output: 0,
			cost: 0,
			unpriced: false,
		});
	}
	return store;
}

describe("tool batch concurrency classifications", () => {
	it("classifies backlog and backlogPlan read-only ops as shared and writes as exclusive", () => {
		const { api, tools } = fakeHost();
		registerBacklogTool(api, { isSubagent: false });
		registerBacklogPlanTool(api, { isSubagent: false });
		const backlog = tools.get("backlog");
		const plan = tools.get("backlogPlan");

		expect(resolveToolConcurrency(backlog, { op: "get" })).toBe("shared");
		for (const op of ["claim", "note", "done", "close", "step"])
			expect(resolveToolConcurrency(backlog, { op })).toBe("exclusive");

		for (const op of ["list", "stat"]) expect(resolveToolConcurrency(plan, { op })).toBe("shared");
		for (const op of ["add", "edit"]) expect(resolveToolConcurrency(plan, { op })).toBe("exclusive");
	});

	it("classifies coordinate list/changes as shared and mutating actions as exclusive", () => {
		const { api, tools } = fakeHost();
		const team = new Team(api, { OCTOCODE_AGENT_DB: path.join(tmp(), "coord.sqlite") });
		teams.push(team);
		registerCollab(api, team, { stopAgent: () => undefined });
		const coordinate = tools.get("coordinate");

		for (const action of ["list", "changes"]) expect(resolveToolConcurrency(coordinate, { action })).toBe("shared");
		for (const action of ["lock", "unlock", "join", "leave", "stop", "merge", "discard", "grant"])
			expect(resolveToolConcurrency(coordinate, { action })).toBe("exclusive");
	});

	it("classifies notify list as shared and set/on/off as exclusive", () => {
		const { api, tools } = fakeHost();
		const host: TimerHost = {
			db: () => {
				throw new Error("unused");
			},
			workspaceId: () => "ws",
			agent: () => undefined,
			now: () => 0,
			deps: {
				agentEnd: () => undefined,
				item: () => undefined,
				blockers: () => undefined,
				context: () => undefined,
				reservation: () => undefined,
				watchDatabase: () => () => undefined,
				judge: async () => {
					throw new Error("unused");
				},
			},
			checkRefusal: async () => undefined,
			implicit: () => "",
			cronRefusal: async () => undefined,
			cronCap: () => 0,
			sessionUsd: () => 0,
			changed: () => undefined,
		};
		api.tools.register(timerTool(host));
		const notify = tools.get("notify");

		expect(resolveToolConcurrency(notify, { op: "list" })).toBe("shared");
		for (const op of ["set", "on", "off"]) expect(resolveToolConcurrency(notify, { op })).toBe("exclusive");
	});

	it("classifies memory get/list/search as shared and set/delete as exclusive", () => {
		const { api, tools } = fakeHost();
		api.tools.register(
			createMemoryTool(
				() => {
					throw new Error("unused");
				},
				{ isSubagent: false, permission: fakePermission("full") },
			),
		);
		const memory = tools.get("memory");

		for (const op of ["get", "list", "search"]) expect(resolveToolConcurrency(memory, { op })).toBe("shared");
		for (const op of ["set", "delete"]) expect(resolveToolConcurrency(memory, { op })).toBe("exclusive");
	});
});

describe("Delivery.deliverBeforeLeave settling-child guard", () => {
	it("drains unread delivery:'next' mail before departure and promotes it to wake", () => {
		const store = openTeamStore([{ id: "parent" }, { id: "child", parentId: "parent" }]);
		const host = fakeHost();
		const mail = new Mail(host.api);
		const ctx = fakeCtx({ cwd: tmp(), hasUI: false, idle: true });
		const delivery = new Delivery(
			{
				id: () => "child",
				parentId: () => "parent",
				ctx: () => ctx,
				headless: () => true,
				heartbeat: () => false,
				relays: () => undefined,
				reporting: () => false,
				checkIn: () => ({ seconds: 0, parentWaits: false }),
			},
			mail,
			new WakePace(() => 1_000_000),
		);

		store.send("parent", ["child"], "last-minute constraint", { replyRequired: false, wake: false });
		expect(delivery.deliverBeforeLeave(store)).toBe(true);
		expect(host.sent).toHaveLength(1);
		expect(host.sent[0].options?.triggerTurn).toBe(true);
		const delivered = (host.sent[0].message.details?.messages ?? []) as Message[];
		expect(delivered.map((message) => message.text)).toContain("last-minute constraint");
	});

	it("returns false when no pending mail waits before departure", () => {
		const store = openTeamStore([{ id: "parent" }, { id: "child", parentId: "parent" }]);
		const host = fakeHost();
		const mail = new Mail(host.api);
		const ctx = fakeCtx({ cwd: tmp(), hasUI: false, idle: true });
		const delivery = new Delivery(
			{
				id: () => "child",
				parentId: () => "parent",
				ctx: () => ctx,
				headless: () => true,
				heartbeat: () => false,
				relays: () => undefined,
				reporting: () => false,
				checkIn: () => ({ seconds: 0, parentWaits: false }),
			},
			mail,
			new WakePace(() => 1_000_000),
		);

		expect(delivery.deliverBeforeLeave(store)).toBe(false);
		expect(host.sent).toHaveLength(0);
	});
});

describe("subagent tier reasoning preference", () => {
	const model = (id: string, input: number, reasoning: boolean): ModelRef => ({
		provider: "p",
		id,
		cost: { input, output: input * 4 },
		contextWindow: 200_000,
		reasoning,
	});
	const opus = model("opus", 10, true);
	const sonnet = model("sonnet", 4, true);
	const midPlain = model("mid-plain", 5, false);
	const haikuThinker = model("haiku-thinker", 0.25, true);
	const flash = model("flash", 0.1, false);

	it("prefers a reasoning-capable small-band model when thinking !== 'off' and falls back to cheapest when 'off'", () => {
		const available = [opus, sonnet, haikuThinker, flash];
		expect(resolveTier("small", available, opus, undefined, {}, true)?.id).toBe("haiku-thinker");
		expect(resolveTier("small", available, opus, undefined, {}, false)?.id).toBe("flash");
		expect(routeModel({ preferred: "small:medium", available, parent: opus })).toMatchObject({
			model: "p/haiku-thinker:medium",
		});
		expect(routeModel({ preferred: "small:off", available, parent: opus })).toMatchObject({
			model: "p/flash:off",
		});
	});

	it("prefers a reasoning-capable model within the medium price band when thinking !== 'off'", () => {
		const available = [opus, midPlain, sonnet, flash];
		expect(resolveTier("medium", available, opus, undefined, {}, true)?.id).toBe("sonnet");
		expect(resolveTier("medium", available, opus, undefined, {}, false)?.id).toBe("mid-plain");
	});

	it("eliminates weak-tier warnings for automatic small:medium when a reasoning small model exists, while preserving explicit settings", () => {
		const available = [opus, sonnet, haikuThinker, flash];
		const researcher = { name: "researcher", description: "Reads", model: "small:medium" } as AgentProfile;
		const autoWeak = weakTiers({ available, parent: opus, catalog: undefined, refused: () => false, configured: {} }, [
			researcher,
		]);
		expect(autoWeak).toEqual([]);

		const pinnedWeak = weakTiers(
			{ available, parent: opus, catalog: undefined, refused: () => false, configured: { small: "p/flash:off" } },
			[researcher],
		);
		expect(pinnedWeak).toHaveLength(1);
		expect(pinnedWeak[0].model).toBe("p/flash");
	});
});
