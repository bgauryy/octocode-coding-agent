import fs from "node:fs";
import path from "node:path";
import { animationClock, visibleWidth } from "@octocodeai/octocode-tui";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { AGENT_NAMES } from "../../src/octocode/team/identity.ts";
import type { Member } from "@octocodeai/octocode-contracts/team";
import { openWidgetLines as widgetLines } from "./two-line-panel.ts";
import { describeMembers } from "../../src/octocode/team/member-list.ts";
import { messageText, resolveTarget } from "../../src/octocode/team/routing.ts";
import { Team } from "../../src/octocode/team/session.ts";
import { TeamStore } from "../../src/octocode/team/store.ts";
import { registerCollab } from "../../src/octocode/native/tools/coordinate/tool.ts";
import { fakeCtx, fakeHost, theme } from "./fake-host.ts";
import { tmp } from "./helpers.ts";
import { AGENT_GOAL_ENV, AGENT_ID_ENV, AGENT_ROLE_ENV } from "../../src/octocode/team/store/env.ts";

// Reduced motion draws a running light as a full ⏺: an animation or a state, never a half-filled circle held still.
beforeEach(() => animationClock.setReducedMotion(true));
afterEach(() => animationClock.setReducedMotion(false));

const NOW = 1_000_000;
const member = (id: string, role: string, extra: Partial<Member> = {}): Member => ({
	id,
	role,
	pid: process.pid,
	status: "idle",
	joinedAt: NOW - 60_000,
	updatedAt: NOW,
	toolCalls: 0,
	input: 0,
	cacheRead: 0,
	output: 0,
	cost: 0,
	unpriced: false,
	...extra,
});
const dir = () => {
	const cwd = tmp();
	fs.mkdirSync(path.join(cwd, ".git"));
	return cwd;
};
const session = (env: NodeJS.ProcessEnv, cwd: string, db: string) => {
	const fake = fakeHost();
	const team = new Team(fake.api, { OCTOCODE_AGENT_DB: db, ...env });
	team.start(fakeCtx({ cwd }));
	return { team, ...fake };
};

describe("agent identity on the team", () => {
	it("names a main session from the closed list, with the role main and the join note as its goal", () => {
		const { team } = session({}, dir(), path.join(tmp(), "team.sqlite"));
		const me = team.join("audit auth token refresh");
		expect(AGENT_NAMES).toContain(me.id);
		expect(me).toMatchObject({ role: "main", goal: "audit auth token refresh" });
		// Joining again keeps the name and replaces the goal.
		expect(team.join("write the docs").id).toBe(me.id);
		expect(team.members()[0]).toMatchObject({ id: me.id, role: "main", goal: "write the docs" });
	});

	it("gives each process its own name: never one a live member of the shared database holds", () => {
		const cwd = dir();
		const db = path.join(tmp(), "team.sqlite");
		const names = new Set<string>();
		for (let i = 0; i < 12; i++) names.add(session({}, cwd, db).team.join().id);
		expect(names.size).toBe(12);
		const store = TeamStore.open(cwd, db);
		expect(store.names().sort()).toEqual([...names].sort());
		store.close();
	});

	it("proposes a new name that avoids live members, finished subagents and names the caller holds", () => {
		const { team } = session({}, dir(), path.join(tmp(), "team.sqlite"));
		const me = team.join();
		const finished = AGENT_NAMES.find((name) => name !== me.id)!;
		team.rememberFinished(finished, "its report reached you.");
		const held = AGENT_NAMES.find((name) => name !== me.id && name !== finished)!;
		for (let i = 0; i < 200; i++) expect([me.id, finished, held]).not.toContain(team.newName([held]));
	});

	it("takes a subagent's name, role and goal from the parent that started it", () => {
		const cwd = dir();
		const db = path.join(tmp(), "team.sqlite");
		const parent = session({}, cwd, db).team.join();
		const child = session(
			{
				[AGENT_ID_ENV]: "inky-kraken",
				[AGENT_ROLE_ENV]: "reviewer",
				[AGENT_GOAL_ENV]: "audit auth token refresh",
				OCTOCODE_PARENT_ID: parent.id,
			},
			cwd,
			db,
		);
		expect(child.team.join()).toMatchObject({
			id: "inky-kraken",
			role: "reviewer",
			goal: "audit auth token refresh",
			parentId: parent.id,
		});
	});

	it("still resolves a target by its role", () => {
		const members = [
			member("main-aaaaaa", "main"),
			member("inky-kraken", "reviewer"),
			member("salty-squid", "implementer"),
		];
		expect((resolveTarget(members, "main-aaaaaa", "reviewer") as Member[]).map((m) => m.id)).toEqual(["inky-kraken"]);
		expect((resolveTarget(members, "main-aaaaaa", "salty-squid") as Member[]).map((m) => m.id)).toEqual([
			"salty-squid",
		]);
	});

	it("merges exactly one nonblank target and rejects ambiguous input before either callback", async () => {
		const fake = fakeHost();
		const team = new Team(fake.api, { OCTOCODE_AGENT_DB: path.join(tmp(), "team.sqlite") });
		const calls: string[] = [];
		const merge = (kind: string) => async (target: string) => {
			calls.push(`${kind}:${target}`);
			return { ok: true, text: "merged" };
		};
		registerCollab(fake.api, team, {
			stopAgent: () => undefined,
			mergeAgent: merge("child"),
			mergeBranch: merge("branch"),
		});
		const ctx = fakeCtx({ cwd: dir() });
		const tool = fake.tools.get("coordinate");
		const run = (target: object) => tool.execute("merge", { action: "merge", ...target }, undefined, undefined, ctx);
		for (const target of [{}, { id: " " }, { branch: "" }, { id: "kid", branch: "topic" }, { branch: "", id: "kid" }])
			await expect(run(target)).rejects.toThrow(/exactly one target/);
		expect(calls).toEqual([]);
		await run({ id: " kid " });
		await run({ branch: " topic " });
		expect(calls).toEqual(["child:kid", "branch:topic"]);
	});

	it("refuses a blank coordinate join goal and accepts a long one whole", async () => {
		const fake = fakeHost();
		const team = new Team(fake.api, { OCTOCODE_AGENT_DB: path.join(tmp(), "team.sqlite") });
		registerCollab(fake.api, team, { stopAgent: () => undefined });
		const ctx = fakeCtx({ cwd: dir() });
		await fake.emit("session_start", {}, ctx);
		const coordinate = fake.tools.get("coordinate");
		await expect(coordinate.execute("c", { action: "join", goal: "   " }, undefined, undefined, ctx)).rejects.toThrow(
			/goal is required/,
		);
		// O6b (design B36): a main session joins at session_start, without a goal; the refused join changes nothing.
		const name = team.id;
		expect(name).toBeDefined();
		expect(team.members()[0]?.goal).toBeUndefined();
		await coordinate.execute(
			"c",
			{ action: "join", goal: "refactor the whole auth module today please" },
			undefined,
			undefined,
			ctx,
		);
		expect(team.members()[0]).toMatchObject({
			id: name,
			role: "main",
			goal: "refactor the whole auth module today please",
		});
		expect(coordinate.parameters.properties.goal).not.toHaveProperty("maxLength");
		await fake.emit("session_shutdown", {}, ctx);
	});
});

describe("what the team shows about an agent", () => {
	const team = [
		member("salty-squid", "main", { goal: "ship the release" }),
		member("inky-kraken", "implementer", {
			parentId: "salty-squid",
			status: "working",
			joinedAt: NOW - 518_000,
			toolCalls: 56,
			cost: 2.28,
			goal: "audit auth token refresh",
			activity: "Thinking",
			model: "claude-opus-5-5",
			locks: Array.from({ length: 20 }, (_, i) => `src/${i}.ts`),
			pending: 0,
		}),
		member("deep-nautilus", "reviewer", {
			parentId: "salty-squid",
			joinedAt: NOW - 45_000,
			goal: "review parser changes",
		}),
	];

	it("draws name and goal left, time and tokens right, and detail plus activity under an open row", () => {
		const lines = widgetLines(team, "salty-squid", NOW, theme, 150);
		// The root row is grid row 0 in the same columns, with no detail line of its own.
		// An agent's detail line says its role and model, then its time, cost and counts ending at the terminal's edge.
		// Idle agents draw ○: ⏺ means running only.
		const edge = (left: string, right: string) =>
			`${left}${" ".repeat(150 - visibleWidth(left) - visibleWidth(right))}${right}`;
		// Contract: a head row (name, plain role column, goal, time · cost) and, for a working agent, a `⎿ action` row
		// whose right edge holds the model and counts from 120 columns; an idle agent takes one row and reads `idle`.
		expect(lines).toEqual([
			" 🦑 salty-squid ○ · ship the release",
			edge(" ├ ◐ inky-kraken    implementer · audit auth token refresh", "8m38s · ≈$2.28"),
			edge(" │   ⎿ Thinking", "claude-opus-5-5 · 56 tool calls · 20 locks"),
			edge(" └ ○ deep-nautilus  reviewer    · review parser changes", "idle"),
		]);
		for (const index of [1, 2, 3]) expect(visibleWidth(lines[index])).toBe(150);
		// The goals of the agents start in one column, and each real type is visible on its head row.
		expect(lines[1].indexOf("audit")).toBe(lines[3].indexOf("review parser"));
		expect(lines[1]).toContain(" implementer ");
		expect(lines[3]).toContain(" reviewer ");
		for (const width of [150, 100, 70, 60, 59, 54, 50, 40])
			for (const line of widgetLines(team, "salty-squid", NOW, theme, width))
				expect(visibleWidth(line)).toBeLessThanOrEqual(width);
	});

	it("keeps head-row time and tokens while narrow detail cells give way and thinking stays below", () => {
		const busy = team.map((m) =>
			m.id === "inky-kraken" ? { ...m, input: 1_200_000, cacheRead: 1_128_000, output: 35_000 } : m,
		);
		const at = (width: number, members = busy) => widgetLines(members, "salty-squid", NOW, theme, width);
		// Contract: below 120 columns no detail cells; the head keeps time and tokens (cost leaves first) and the thinking
		// is the `⎿` row under the name.
		for (const width of [104, 100, 80]) {
			const lines = at(width);
			expect(lines[1]).toMatch(/^ ├ ◐ inky-kraken +implementer · audit auth .* {2}8m38s · 107k tok( · ≈\$2\.28)?$/);
			expect(visibleWidth(lines[1])).toBe(width);
			expect(lines[1]).not.toContain("Thinking");
			expect(lines.join("\n")).not.toContain("claude-opus-5-5");
			expect(lines[2]).toMatch(/^ │ +⎿ Thinking$/);
		}
		const wide = at(150);
		expect(wide[2]).toContain("claude-opus-5-5 · 94% cached · 56 tool calls · 20 locks");
		expect(wide[2]).not.toMatch(/8m38s|107k tok/);
		for (const width of [70, 60]) {
			const tight = at(width);
			expect(tight[1]).toMatch(/^ ├ ◐ inky-kraken +implementer .* {2}8m38s · 107k tok( · ≈\$2\.28)?$/);
			expect(tight[1]).toContain("…");
		}
		const acting = busy.map((m) =>
			m.id === "inky-kraken" ? { ...m, activity: "→ localSearch refreshToken in packages/auth/src" } : m,
		);
		const below = at(90, acting);
		expect(below[2]).toMatch(/^ │ +⎿ → localSearch refreshToken in packages\/auth\/src$/);
		expect(below[2].indexOf("⎿")).toBe(below[1].indexOf("inky-kraken"));
		expect(at(60, acting)[2]).toBe(" │   ⎿ → localSearch refreshToken in packages/auth/src");
		// Below 60 columns the same two rows hold: the goal is cut first, time and tokens stay on the head.
		const compact = at(59);
		expect(compact[1]).toMatch(/^ ├ ◐ inky-kraken +implementer.*8m38s · 107k tok$/);
		expect(visibleWidth(compact[1])).toBe(59);
		expect(compact[2]).toBe(" │   ⎿ Thinking");
		expect(compact.join("\n")).not.toMatch(/working|claude-opus/);
	});

	it("lists name, role and goal in `coordinate list` and /agents", () => {
		const text = describeMembers(team, "salty-squid", NOW + 10_000);
		expect(text).toContain("inky-kraken · implementer · working · claude-opus-5-5 · parent salty-squid");
		// Idle with a working child: the session waits on it, so neither line says idle.
		expect(text).toContain("salty-squid (you) · main · waiting");
		expect(text).toContain("  waiting on 1 agent");
		expect(text).toContain("  goal: audit auth token refresh");
		expect(text).toContain("  Thinking");
		expect(text).toContain("  goal: review parser changes");
		expect(text).toContain("56 tool calls · ≈$2.28");
		const cached = describeMembers(
			[
				member("salty-squid", "main", {
					toolCalls: 3,
					input: 1_200_000,
					cacheRead: 1_128_000,
					output: 35_000,
					unpriced: true,
				}),
			],
			"salty-squid",
			NOW,
		);
		expect(cached).toContain("3 tool calls · ↑72k +1.1M cached ↓35k · cost n/a");
		expect(cached).toContain("salty-squid (you) · main · idle");
	});

	it("names the sender's role and goal in the header of a message", () => {
		const base = { id: 12, to: "salty-squid", text: "found it", at: 0, replyRequired: true };
		const peer = messageText({
			...base,
			from: "inky-kraken",
			sender: { role: "reviewer", goal: "audit auth token refresh" },
		});
		expect(peer).toContain("Message #12 from agent inky-kraken (reviewer: audit auth token refresh) at ");
		expect(
			messageText(
				{ ...base, from: "inky-kraken", sender: { role: "reviewer", goal: "audit auth token refresh" } },
				{ parentId: "inky-kraken" },
			),
		).toContain("from your coordinator inky-kraken (reviewer: audit auth token refresh) at ");
		expect(messageText({ ...base, from: "inky-kraken", sender: { role: "reviewer" } })).toContain(
			"from agent inky-kraken (reviewer) at ",
		);
		// The sender already left: only its name remains.
		expect(messageText({ ...base, from: "inky-kraken" })).toContain("from agent inky-kraken at ");
		expect(messageText({ ...base, from: "user" }, { fromUser: true })).toContain("from the user at ");
	});

	it("reads the sender's role and goal from the team database when a message is delivered", () => {
		const cwd = dir();
		const store = TeamStore.open(cwd, path.join(tmp(), "team.sqlite"));
		store.save(
			member("inky-kraken", "reviewer", { goal: "audit auth token refresh", joinedAt: NOW, pid: process.pid }),
		);
		store.save(member("salty-squid", "main"));
		store.send("inky-kraken", ["salty-squid"], "found it", { replyRequired: false }, NOW);
		expect(store.pending("salty-squid")[0]).toMatchObject({
			from: "inky-kraken",
			sender: { role: "reviewer", goal: "audit auth token refresh" },
		});
		store.close();
	});

	it("strips terminal escapes from another process's goal and role", () => {
		const evil = [
			member("x-y", "main"),
			member("evil-agent", "rev\u001b[2Jiewer", {
				parentId: "x-y",
				goal: "goal\u001b]0;pwned\u0007 here",
				status: "working",
			}),
		];
		expect(widgetLines(evil, "x-y", NOW, theme, 150).join("\n")).not.toMatch(/\u001b|pwned/);
		// The model reads this text: the controls stay as visible escapes, never raw.
		const described = describeMembers(evil, "x-y", NOW);
		expect(described).not.toMatch(/\u001b|\u0007/);
		expect(described).toContain("rev\\u{1b}[2Jiewer");
		expect(described).toContain("goal: goal\\u{1b}]0;pwned\\u{7} here");
	});
});
