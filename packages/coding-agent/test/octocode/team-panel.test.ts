import fs from "node:fs";
import path from "node:path";
import { animationClock, stripRowMarks, visibleWidth } from "@octocodeai/octocode-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Member, Traffic } from "@octocodeai/octocode-contracts/team";
import type { TerminalAgentsWidget } from "@octocodeai/octocode-contracts";
import type { ClientUiEvent } from "../../src/core/features/types/ui.ts";
import { AgentsView, trafficRow } from "../../src/octocode/team/panel.ts";
import { ActivityHold, THINKING_HOLD_MS } from "../../src/octocode/team/panel/hold.ts";
import { buildStructuredWidget } from "../../src/octocode/team/panel/structured.ts";
import { formatModelBadge, formatRoleBadge } from "../../src/octocode/team/panel/telemetry.ts";
import { createChecklistStore } from "../../src/octocode/shared/checklist.ts";
import { openWidgetLines as widgetLines } from "./two-line-panel.ts";
import { FINISHED_MS, shownWorking } from "../../src/octocode/team/panel/compact.ts";
import { collapsedRows } from "../../src/octocode/team/panel/rows.ts";
import { FinishedTracker } from "../../src/octocode/team/panel/finished.ts";
import { describeMembers } from "../../src/octocode/team/member-list.ts";
import { Team } from "../../src/octocode/team/session.ts";
import { TeamStore } from "../../src/octocode/team/store.ts";
import { fakeCtx, fakeHost, theme } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

const NOW = 1_000_000;
// Reduced motion draws a running light as a full ⏺: an animation or a state, never a half-filled circle held still.
beforeEach(() => animationClock.setReducedMotion(true));
afterEach(() => animationClock.setReducedMotion(false));
/** Lines without the style resets a cut (`…`) adds, for exact comparisons. */
/** A row as drawn: no colour, and no row marks (the renderer strips them before output). */
const plain = (lines: string[]) => lines.map((line) => stripRowMarks(line).replace(/\x1b\[[0-9;]*m/g, ""));
const edge = (width: number, left: string, right: string) =>
	`${left}${" ".repeat(width - visibleWidth(left) - visibleWidth(right))}${right}`;
/** An agent's grid row and the line under it (its stats line when open and it has stats). */
const groupOf = (lines: string[], name: string): [string, string] => {
	const at = lines.findIndex((line) => line.includes(name));
	return [lines[at], lines[at + 1]];
};
const member = (id: string, extra: Partial<Member> = {}): Member => ({
	id,
	role: id.replace(/-[0-9a-f]{4,6}$/, ""),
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

describe("agents panel", () => {
	it("shows a subagent that joined moments ago as working, without changing its stored status", () => {
		const fresh = member("general-1a2b", { parentId: "me-0001", joinedAt: NOW - 1_000 });
		expect(fresh.status).toBe("idle");
		expect(shownWorking(fresh, NOW)).toBe(true);
		// Later, or once it has worked, its stored status speaks again; a top-level session never gets the grace.
		expect(shownWorking({ ...fresh, joinedAt: NOW - 5_000 }, NOW)).toBe(false);
		expect(shownWorking({ ...fresh, toolCalls: 2 }, NOW)).toBe(false);
		expect(shownWorking(member("peer-1a2b", { joinedAt: NOW - 1_000 }), NOW)).toBe(false);
		const rows = widgetLines([member("me-0001"), fresh], "me-0001", NOW, theme, 120);
		// The running light says it works; the mark is the only state shown, never a word.
		expect(rows[1]).toBe(edge(120, " └ ◐ general-1a2b", "1s"));
		expect(rows).toHaveLength(2);
		expect(rows.join("\n")).not.toMatch(/working|idle/);
	});

	it("bounds six working agents by the terminal height and keeps their names distinct", () => {
		const agents = ["a1f3", "b2e4", "c3d5", "d4c6", "e5b7", "f6a8"].map((hash) =>
			member(`researcher-${hash}`, {
				parentId: "main",
				status: "working",
				goal: "Investigate the flaky tests ".repeat(4),
				model: "provider/a-very-long-model-name",
				activity: "reading files",
			}),
		);
		const terminalRows = 24;
		for (const width of [40, 80]) {
			const rows = widgetLines(agents, "main", NOW, theme, width, [], terminalRows);
			// Bound: a third of the terminal (8 of 24 rows). Contract: each agent shown keeps its head and `⎿` rows, and
			// the agents left out are counted in a `+N more` row.
			expect(rows.length).toBeLessThanOrEqual(Math.floor(terminalRows / 3));
			expect(rows.every((row) => visibleWidth(row) <= width)).toBe(true);
			for (const agent of agents) expect(rows.filter((row) => row.includes(agent.id)).length).toBeLessThanOrEqual(1);
			const shown = agents.filter((agent) => rows.some((row) => row.includes(agent.id)));
			expect(shown.length).toBeGreaterThanOrEqual(1);
			expect(rows.filter((row) => row.includes("⎿ reading files"))).toHaveLength(shown.length);
			expect(rows.at(-1)).toContain(`+${agents.length - shown.length} more`);
		}
	});

	it("reserves at least eight cells for a name beside a long state", () => {
		const rows = widgetLines(
			[member("researcher-a1f3", { parentId: "main", status: "working", pending: 12, locks: ["a", "b"] })],
			"main",
			NOW,
			theme,
			24,
		);
		expect(rows[1]).toMatch(/researc/);
		expect(rows.every((row) => visibleWidth(row) <= 24)).toBe(true);
	});

	it("keeps identity and state visible when a long goal and model cannot fit", () => {
		const rows = widgetLines(
			[
				member("research-a", {
					parentId: "main",
					status: "working",
					goal: "Investigate ".repeat(20),
					model: "provider/a-very-long-model-name",
				}),
			],
			"main",
			NOW,
			theme,
			48,
		);
		// Contract: narrow widths keep the same head row (the goal is cut first); the model shows only on a wide terminal.
		expect(plain(rows)).toEqual([" 🦑 main ○", " └ ◐ research-a · Investigate Investigate I…  1m"]);
		expect(rows.join("\n")).not.toMatch(/\b(age|working)\b/);
		expect(rows.every((row) => visibleWidth(row) <= 48)).toBe(true);
	});

	it("elapsed time follows the member's join time at the head row's right edge in wide and narrow forms", () => {
		const agents = [member("research-a", { parentId: "main", status: "working", goal: "Inspect ".repeat(20) })];
		const wide = plain(widgetLines(agents, "main", NOW, theme, 80));
		const [head] = groupOf(wide, "research-a");
		expect(head).toMatch(/^ └ ◐ research-a · Inspect Inspect .*… {2}1m$/);
		expect(wide).toHaveLength(2);
		expect(widgetLines(agents, "main", NOW + 5_000, theme, 80)[1]).toMatch(/ {2}1m05s$/);
		expect(plain(widgetLines(agents, "main", NOW, theme, 32))).toEqual([
			" 🦑 main ○",
			" └ ◐ research-a · Inspect I…  1m",
		]);
	});

	it("narrow layout: below 60 columns an agent keeps its head row and its ⎿ action row, the goal cut first", () => {
		const id = "researcher-with-a-really-long-name-0001";
		const idle = widgetLines([member(id, { parentId: "main", goal: "Inspect ".repeat(20) })], "main", NOW, theme, 56);
		// An idle agent takes one row and says `idle` in its stats.
		expect(plain(idle)[1]).toMatch(/^ └ ○ researcher-with-a-r… +researcher-… · .* {2}idle$/);
		expect(idle).toHaveLength(2);
		const busy = member(id, {
			parentId: "main",
			status: "working",
			goal: "Inspect things",
			activity: "localFetch x.ts",
		});
		for (const width of [56, 52, 48]) {
			const lines = plain(widgetLines([busy], "main", NOW, theme, width));
			expect(lines).toHaveLength(3);
			expect(lines[1]).toMatch(/^ └ ◐ researcher-with-a-r… +researcher-….* {2}1m$/);
			expect(visibleWidth(lines[1])).toBe(width);
			expect(lines[2]).toBe("     ⎿ localFetch x.ts");
		}
		const [wideHead, wideActivity] = groupOf(widgetLines([busy], "main", NOW, theme, 100), "researcher-with-a-r");
		expect(wideHead).toBe(edge(100, " └ ◐ researcher-with-a-r…  researcher-… · Inspect things", "1m"));
		expect(wideActivity).toBe("     ⎿ localFetch x.ts");
	});

	const team = [
		member("main-aaaaaa"),
		member("researcher-3fa9", {
			parentId: "main-aaaaaa",
			status: "working",
			joinedAt: NOW - 134_000,
			toolCalls: 12,
			input: 12_000,
			output: 3_000,
			cost: 0.04,
			goal: "Find where tools register",
			activity: "localSearch registerTool",
			model: "anthropic/claude-opus-4-5",
		}),
		member("reviewer-a1b2", {
			parentId: "main-aaaaaa",
			joinedAt: NOW - 45_000,
			toolCalls: 3,
			input: 4_000,
			output: 1_000,
			goal: "Review the diff",
			pending: 1,
			locks: ["src/a.ts"],
			model: "gpt-5",
		}),
		member("general-77aa", {
			parentId: "researcher-3fa9",
			status: "working",
			joinedAt: NOW - 5_000,
			toolCalls: 1,
			activity: "bash yarn test",
			model: "claude-haiku-4-5",
		}),
	];

	it("aligns goal and usage columns and keeps expanded activity under the goal column", () => {
		const lines = widgetLines(team, "main-aaaaaa", NOW, theme, 160);
		const groups = ["researcher-3fa9", "general-77aa", "reviewer-a1b2"].map((name) => groupOf(lines, name));
		const rows = groups.map(([row]) => row);
		// Rows with a goal share its separator; a goal-less grandchild has only its usage separator.
		expect(new Set([rows[0], rows[2]].map((row) => row.indexOf(" · "))).size).toBe(1);
		expect(rows[0].indexOf("Find where")).toBe(rows[2].indexOf("Review the diff"));
		// Contract: the `⎿` row starts under the name, so each action is read under the agent that does it.
		const activities = groups.map(([, detail]) => detail);
		expect(activities[0].indexOf("⎿")).toBe(rows[0].indexOf("researcher-3fa9"));
		expect(activities[1].indexOf("⎿")).toBe(rows[1].indexOf("general-77aa"));
		for (const row of rows) expect(row).not.toContain("›");
		// Model, cache, tool calls and locks end every row under an agent at the terminal's edge (cost is on the head).
		const spend = [
			"claude-opus-4-5 · 12 tool calls",
			"claude-haiku-4-5 · 1 tool call",
			"gpt-5 · 3 tool calls · 1 lock",
		];
		for (const [index, [, detail]] of groups.entries()) {
			expect(detail.endsWith(`  ${spend[index]}`), detail).toBe(true);
			expect(visibleWidth(detail)).toBe(160);
		}
		expect(lines.every((row) => visibleWidth(row) <= 160)).toBe(true);
	});

	it("roots the list at this session's row (name and mark; no role, time, tally or cost), then each agent's grid row, working first, and its stats when open", () => {
		const lines = widgetLines(team, "main-aaaaaa", NOW, theme, 200);
		const squash = (line: string | undefined) => line!.replace(/ +/g, " ");
		// No tally and no cost on the root row: the marks say the states, and the footer's Σ is the one total.
		expect(squash(lines[0])).toBe(" 🦑 main-aaaaaa ○");
		// The head says who, what, elapsed time, tokens and cost; the action and detail cells are on the row under it.
		expect(squash(lines[1])).toBe(
			" ├ ◐ researcher-3fa9 researcher · Find where tools register 2m14s · 15k tok · ≈$0.04",
		);
		expect(squash(lines[2])).toBe(" │ ⎿ localSearch registerTool claude-opus-4-5 · 12 tool calls");
		// A grandchild sits under its parent with the tree line beside it.
		expect(squash(lines[3])).toBe(" │ └ ◐ general-77aa 5s");
		expect(squash(lines[4])).toBe(" │ ⎿ bash yarn test claude-haiku-4-5 · 1 tool call");
		// The waiting messages close the goal cell; the locks are on the detail row.
		expect(squash(lines[5])).toBe(" └ ○ reviewer-a1b2 reviewer · Review the diff ✉ 1 idle · 5k tok");
		expect(squash(lines[6])).toBe(" gpt-5 · 3 tool calls · 1 lock");
		expect(lines).toHaveLength(7);
		expect(lines.join("\n")).not.toMatch(/working|🐙/);
		// A type the id already starts with (`researcher-3fa9`) still shows on the visible row.
		expect(lines[1]).toContain("researcher ");
		// Provider prefixes stay out of the panel.
		expect(lines.join("\n")).not.toMatch(/anthropic\//);
	});

	it("gives way as the width shrinks: tool calls leave the detail line, the action moves to a ↳ line; the head keeps name and goal; below 60 the narrow form", () => {
		const at = (width: number) => {
			const lines = widgetLines(team, "main-aaaaaa", NOW, theme, width);
			expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
			const start = lines.findIndex((line) => line.includes("researcher-3fa9"));
			return { lines, head: lines[start], below: lines.slice(start + 1, start + 3) };
		};
		// Contract: the same two rows at every width; the goal is cut first, then the cost leaves the stats; the model and
		// tool-call cells of an open agent join the `⎿` row from 120 columns.
		const wide = at(120);
		expect(wide.head).toBe(
			edge(120, " ├ ◐ researcher-3fa9  researcher   · Find where tools register", "2m14s · 15k tok · ≈$0.04"),
		);
		expect(wide.below[0]).toBe(edge(120, " │   ⎿ localSearch registerTool", "claude-opus-4-5 · 12 tool calls"));
		const medium = at(70);
		expect(medium.head).toMatch(/^ ├ ◐ researcher-3fa9  researcher +· Find .*… {2}2m14s · 15k tok( · ≈\$0\.04)?$/);
		expect(medium.below[0]).toBe(" │   ⎿ localSearch registerTool");
		const narrow = at(60);
		expect(narrow.head).toMatch(/^ ├ ◐ researcher-3fa9  researcher +· .*2m14s · 15k tok( · ≈\$0\.04)?$/);
		expect(narrow.below[0]).toBe(" │   ⎿ localSearch registerTool");
		expect(narrow.lines.join("\n")).toMatch(/reviewer-a1b2 +reviewer.*✉ 1/);
		const compact = at(56);
		expect(compact.head).toMatch(/^ ├ ◐ researcher-3fa9  researcher +.*2m14s · 15k tok( · ≈\$0\.04)?$/);
		expect(compact.lines[2]).toBe(" │   ⎿ localSearch registerTool");
		expect(compact.lines.join("\n")).toMatch(/ └ ○ reviewer-a1b2 +reviewer +.*✉ 1/);
	});

	it("keeps a long activity whole below the head without dropping head-row tokens or detail cache", () => {
		const busy = member("glowing-prawn", {
			parentId: "main-aaaaaa",
			status: "working",
			goal: "ask parent a color, sleep, report",
			model: "guy-provider/claude-haiku-5-5",
			joinedAt: NOW - 5_000,
			// `input` is every prompt token: 275 new ones and 58.4k read from cache.
			input: 58_675,
			cacheRead: 58_400,
			output: 135,
			activity: "Running shell: sleep 25",
		});
		const lines = widgetLines([member("main-aaaaaa"), busy], "main-aaaaaa", NOW, theme, 70);
		const [row, stats] = groupOf(lines, "glowing-prawn");
		expect(row).toBe(edge(70, " └ ◐ glowing-prawn · ask parent a color, sleep, report", "5s · 410 tok"));
		// Below 120 columns the action row carries no detail cells: the action stays whole and under the name.
		expect(stats).toBe("     ⎿ Running shell: sleep 25");
		const wide = widgetLines([member("main-aaaaaa"), busy], "main-aaaaaa", NOW, theme, 200);
		expect(groupOf(wide, "glowing-prawn")[0]).toBe(
			edge(200, " └ ◐ glowing-prawn · ask parent a color, sleep, report", "5s · 410 tok"),
		);
		expect(wide.some((line) => line.includes("⎿ Running shell: sleep 25"))).toBe(true);
	});

	it("keeps a departed agent as a neutral row for FINISHED_MS, after the live ones", () => {
		const gone = member("sly-crab", { parentId: "main-aaaaaa", status: "working", joinedAt: NOW - 24_000 });
		const finished = [{ member: gone, at: NOW - 9_000 }];
		const main = member("main-aaaaaa");
		const live = member("wobbly-siphon", { parentId: "main-aaaaaa", status: "working" });
		// The last moment its row shows, and the next one; the live agents keep their heartbeat.
		const lastShown = NOW - 9_000 + FINISHED_MS;
		const beat = (at: number) => [
			{ ...main, updatedAt: at },
			{ ...live, updatedAt: at },
		];
		const lines = widgetLines([main, live], "main-aaaaaa", NOW, theme, 120, [], undefined, finished);
		// The root row has no tally: each agent's mark says its state, and `left` is on the departed agent's ⎿ line.
		expect(lines).toEqual([
			" 🦑 main-aaaaaa ○",
			edge(120, " ├ ◐ wobbly-siphon", "1m"),
			edge(120, " └ ○ sly-crab", "15s"),
			"     ⎿ left",
		]);
		// The elapsed time stays the run's length while the row is shown (`FINISHED_MS` after it left, inclusive).
		const later = widgetLines(beat(lastShown), "main-aaaaaa", lastShown, theme, 120, [], undefined, finished);
		expect(later.slice(later.findIndex((line) => line.includes("sly-crab")))).toEqual([
			edge(120, " └ ○ sly-crab", "15s"),
			"     ⎿ left",
		]);
		// Then the row is gone; a lone departed agent keeps the panel for that long only.
		expect(
			widgetLines(beat(lastShown + 1), "main-aaaaaa", lastShown + 1, theme, 120, [], undefined, finished),
		).toHaveLength(2);
		expect(widgetLines([main], "main-aaaaaa", NOW, theme, 120, [], undefined, finished)).toHaveLength(3);
		expect(widgetLines([main], "main-aaaaaa", lastShown + 1, theme, 120, [], undefined, finished)).toEqual([]);
		// Collapsed to one grid row per agent (few terminal rows) it keeps its tree connector and its neutral mark.
		const [row] = collapsedRows([{ member: gone, depth: 0, doneAt: NOW - 9_000 }], NOW, theme, 120);
		expect(row).toBe(edge(120, " └ ○ sly-crab", "15s"));
	});

	it("does not claim a departed child succeeded when its outcome is unknown", () => {
		const main = member("main-aaaaaa");
		const child = member("reviewer-a1b2", { parentId: main.id, status: "working" });
		const tracker = new FinishedTracker();
		tracker.update(main.id, [main, child], [child], NOW);
		tracker.update(main.id, [main], [], NOW + 1_000);
		const lines = widgetLines([main], main.id, NOW + 1_000, theme, 120, [], undefined, tracker.finished);
		expect(lines.join("\n")).toContain("reviewer-a1b2");
		expect(lines.join("\n")).toContain("left");
		expect(lines.join("\n")).not.toContain("done");
	});

	it("shows new tokens with the cached share and marks a model without pricing on its detail line", () => {
		const priced = member("researcher-3fa9", {
			parentId: "main-aaaaaa",
			toolCalls: 2,
			input: 1_200_000,
			cacheRead: 1_128_000,
			output: 35_000,
			cost: 2.28,
		});
		const free = member("general-77aa", {
			parentId: "main-aaaaaa",
			toolCalls: 1,
			input: 4_000,
			output: 500,
			unpriced: true,
		});
		const lines = widgetLines([member("main-aaaaaa"), priced, free], "main-aaaaaa", NOW, theme, 200).map((line) =>
			line.replace(/ +/g, " "),
		);
		// 72k new prompt tokens and 35k output; the 1.128M cache reads show as the cached share. The root row has no total.
		expect(lines).toEqual([
			" 🦑 main-aaaaaa ○",
			" ├ ○ researcher-3fa9 researcher idle · 107k tok · ≈$2.28",
			" │ 94% cached · 2 tool calls",
			" └ ○ general-77aa idle · 4.5k tok · cost n/a",
			" 1 tool call",
		]);
	});

	it('keeps every line within a narrow width, the "+N more" line too', () => {
		const many = [
			member("main-aaaaaa"),
			...Array.from({ length: 20 }, (_, i) =>
				member(`general-${String(i).padStart(6, "0")}`, { parentId: "main-aaaaaa" }),
			),
		];
		const lines = widgetLines(many, "main-aaaaaa", NOW, theme, 4);
		expect(lines.some((line) => line.includes("+"))).toBe(true);
		for (const line of lines) expect(visibleWidth(line)).toBeLessThanOrEqual(4);
	});

	it("hides agents whose heartbeat stopped (killed or hung) and shows nothing when none are left", () => {
		const stale = [
			member("main-aaaaaa"),
			member("general-dead", { parentId: "main-aaaaaa", status: "working", updatedAt: NOW - 20_000 }),
		];
		expect(widgetLines(stale, "main-aaaaaa", NOW, theme, 120)).toEqual([]);
		const mixed = widgetLines(
			[...stale, member("general-live", { parentId: "main-aaaaaa" })],
			"main-aaaaaa",
			NOW,
			theme,
			120,
		).join("\n");
		expect(mixed).toContain("general-live");
		expect(mixed).not.toContain("general-dead");
	});

	it("keeps healthy nested agents whose parent's heartbeat stopped", () => {
		const lines = widgetLines(
			[
				member("main-aaaaaa"),
				member("general-dead", { parentId: "main-aaaaaa", status: "working", updatedAt: NOW - 20_000 }),
				member("explore-kid", { parentId: "general-dead", status: "working" }),
			],
			"main-aaaaaa",
			NOW,
			theme,
			120,
		).join("\n");
		expect(lines).toContain("explore-kid");
		expect(lines).not.toContain("general-dead");
	});
});

/** A member whose heartbeat is current in wall-clock time (the store stamps real times). */
const live = (id: string, extra: Partial<Member> = {}): Member => member(id, { updatedAt: Date.now(), ...extra });
const repo = () => {
	const dir = tmp();
	fs.mkdirSync(path.join(dir, ".git"));
	return dir;
};
const open = (cwd: string, db: string) => TeamStore.open(cwd, db);
const sent = (result: { id: number | undefined }) => result.id!;

describe("agent model", () => {
	it("stores each agent's model and shows it in `coordinate list`", () => {
		const store = open(repo(), path.join(tmp(), "team.sqlite"));
		store.save(live("main-aaaaaa"));
		store.save(live("researcher-bbbbbb", { parentId: "main-aaaaaa", model: "claude-opus-4-5" }));
		const listed = store.list();
		expect(listed.find((agent) => agent.id === "researcher-bbbbbb")?.model).toBe("claude-opus-4-5");
		expect(listed.find((agent) => agent.id === "main-aaaaaa")?.model).toBeUndefined();
		expect(describeMembers(listed, "main-aaaaaa")).toContain(
			"researcher-bbbbbb · researcher · idle · claude-opus-4-5 · parent main-aaaaaa",
		);
	});
});

describe("panel traffic", () => {
	it("keeps delivery state visible ahead of long addresses on narrow terminals", () => {
		const row = trafficRow(
			{
				id: 1,
				from: "researcher-with-a-long-name",
				to: ["reviewer-with-a-long-name"],
				text: "Check this",
				at: NOW,
				state: "awaiting reply",
			},
			NOW,
			theme,
			48,
		);
		expect(row).toContain("awaiting reply");
		expect(visibleWidth(row)).toBeLessThanOrEqual(48);
	});

	it("keeps this session's subagent messages when other sessions are busier", () => {
		const store = open(repo(), path.join(tmp(), "team.sqlite"));
		store.save(live("main-aaaaaa"));
		store.save(live("researcher-bbbbbb", { parentId: "main-aaaaaa" }));
		store.save(live("tester-cccccc", { parentId: "main-aaaaaa" }));
		store.save(live("main-dddddd"));
		store.save(live("helper-eeeeee", { parentId: "main-dddddd" }));
		const mine = sent(store.send("researcher-bbbbbb", ["tester-cccccc"], "ours", { replyRequired: false }));
		for (let index = 0; index < 5; index += 1)
			store.send("main-dddddd", ["helper-eeeeee"], `theirs ${index}`, { replyRequired: false });
		const traffic = store.recent();
		expect(traffic.map((message) => message.id)).toContain(mine);
		const lines = widgetLines(
			[
				live("main-aaaaaa"),
				live("researcher-bbbbbb", { parentId: "main-aaaaaa", model: "claude-haiku-4-5" }),
				live("tester-cccccc", { parentId: "main-aaaaaa" }),
			],
			"main-aaaaaa",
			Date.now(),
			theme,
			200,
			traffic,
		);
		expect(lines.join("\n")).toContain(`#${mine}`);
		// The message block follows its sender's row and stats line, under the sender's tree line.
		const at = lines.findIndex((line) => line.includes(`#${mine}`));
		expect(lines[at - 2]).toMatch(/^ ├ ○ researcher-bbbbbb  researcher {2,}idle$/);
		// The detail cells keep the model at the right edge; type and elapsed time stay on the head row above it.
		expect(lines[at - 1]).toMatch(/^ │ {3} +claude-haiku-4-5$/);
		expect(visibleWidth(lines[at - 2])).toBe(200);
		expect(visibleWidth(lines[at - 1])).toBe(200);
		expect(lines[at]).toMatch(new RegExp(`^ │   ✉ #${mine} → tester-cccccc · queued · `));
		expect(lines[at + 1]).toBe(' │     "ours"');
		expect(lines.join("\n")).not.toContain("theirs");
	});

	it("shows one latest message per sender and cuts long rows with a single-character ellipsis", () => {
		const now = Date.now();
		const panel = [live("main-aaaaaa"), live("researcher-bbbbbb", { parentId: "main-aaaaaa", goal: "x".repeat(300) })];
		const traffic = [1, 2, 3, 4, 5].map((id) => ({
			id,
			from: "researcher-bbbbbb",
			to: ["tester-c"],
			text: "y".repeat(200),
			at: now,
			state: "delivered" as const,
		}));
		const lines = widgetLines(panel, "main-aaaaaa", now, theme, 60, traffic);
		// One block: the latest message's head, then its body on two lines ending in a one-character ellipsis.
		const heads = lines.filter((line) => line.includes("✉"));
		expect(heads).toHaveLength(1);
		expect(heads[0]).toMatch(/^ {5}✉ #5 → tester-c · delivered · /);
		const block = lines.slice(lines.indexOf(heads[0]));
		expect(block).toHaveLength(3);
		expect(plain(block)[2]).toMatch(/^ {8}y+…"$/);
		expect(plain(lines)[1]).toMatch(/^ └ ○ researcher-bbbbbb  researcher · x+… {2}\S+$/);
		expect(lines.every((line) => visibleWidth(line) <= 60)).toBe(true);
		expect(lines.join("\n")).not.toContain("...");
	});
});

describe("background subagents in the footer", () => {
	it("counts them while the panel shows no team rows (the team database is off or unused), and clears at none", () => {
		const f = fakeHost();
		const team = new Team(f.api, { OCTOCODE_AGENT_DB: path.join(tmp(), "none", "team.sqlite") });
		const ctx = fakeCtx({ cwd: tmp() });
		team.start(ctx);
		const view = new AgentsView(team);
		view.start(ctx);
		view.setBackground(["general-1a2b", "general-3c4d"]);
		expect(ctx.ui.statuses.get("octocode-running")).toBe("🐙 2 agents");
		view.setBackground([]);
		expect(ctx.ui.statuses.get("octocode-running")).toBeUndefined();
		view.setBackground(["general-1a2b"]);
		view.stop(ctx);
		expect(ctx.ui.statuses.get("octocode-running")).toBeUndefined();
		team.stop();
	});

	it("counts a child resumed after it stopped with the previous process, not its stale stopped row", () => {
		const f = fakeHost();
		const team = new Team(f.api, { OCTOCODE_AGENT_DB: path.join(tmp(), "none", "team.sqlite") });
		const ctx = fakeCtx({ cwd: tmp() });
		team.start(ctx);
		const view = new AgentsView(team);
		view.start(ctx);
		view.restoreFinished([
			{ member: member("general-1a2b"), end: { outcome: "stopped", headline: "stopped with the session" } },
		]);
		view.setBackground(["general-1a2b"]);
		expect(ctx.ui.statuses.get("octocode-running")).toBe("🐙 1 agent");
		view.stop(ctx);
		team.stop();
	});
});

describe("the subagent list: a head row and an action row per live agent", () => {
	const working = (count: number) =>
		Array.from({ length: count }, (_, index) =>
			member(`worker-${index}`, {
				parentId: "main",
				status: "working",
				goal: `Goal number ${index}`,
				activity: `shell: task ${index}`,
			}),
		);

	it("shows every live agent's current activity with three agents at 80 and 120 columns", () => {
		for (const width of [80, 120]) {
			const lines = plain(widgetLines([member("main"), ...working(3)], "main", NOW, theme, width));
			expect(lines.every((line) => visibleWidth(line) <= width)).toBe(true);
			for (let index = 0; index < 3; index += 1) {
				const at = lines.findIndex((line) => line.includes(`worker-${index}`));
				expect(at, `worker-${index} at ${width}`).toBeGreaterThan(0);
				expect(lines[at]).toContain(`Goal number ${index}`);
				expect(lines[at + 1]).toMatch(new RegExp(`^ [│ ] {3}⎿ shell: task ${index}$`));
			}
		}
	});

	it("keeps at most 10 rows with 12 agents: live agents keep their action rows, the rest are counted", () => {
		const idle = Array.from({ length: 4 }, (_, index) =>
			member(`rest-${index}`, { parentId: "main", goal: "Waiting" }),
		);
		for (const width of [80, 120]) {
			const lines = plain(widgetLines([member("main"), ...working(8), ...idle], "main", NOW, theme, width));
			expect(lines.length).toBeLessThanOrEqual(10);
			const shown = lines.filter((line) => /worker-\d/.test(line));
			expect(shown.length).toBeGreaterThan(0);
			// Every live agent shown has its action row right under it; idle agents leave first.
			for (const line of shown) {
				const at = lines.indexOf(line);
				expect(lines[at + 1]).toMatch(/^ [│ ] {3}⎿ shell: task \d$/);
			}
			expect(lines.join("\n")).not.toContain("rest-");
			expect(lines.at(-1)).toContain(`+${12 - shown.length} more`);
		}
	});
});

describe("the structured agents widget (host.widgets)", () => {
	const team = () => [
		member("me-0001"),
		member("general-1a2b", {
			parentId: "me-0001",
			status: "working",
			goal: "audit the footer",
			activity: "reading footer.rs",
		}),
	];

	it("marks agent rows clickable by their index and opens an expanded agent's goal under it", () => {
		const closed = buildStructuredWidget(team(), [], "me-0001", [], [], NOW);
		const row = closed?.rows.find((r) => r.id === "general-1a2b");
		expect(row).toMatchObject({ clickable: true, lineIndex: closed?.rows.indexOf(row!) });
		expect(row?.sublines).toBeUndefined();
		const open = buildStructuredWidget(team(), [], "me-0001", [], [], NOW, new Set(["general-1a2b"]));
		expect(open?.rows.find((r) => r.id === "general-1a2b")?.sublines).toEqual(["audit the footer"]);
	});

	it("leads a job row with its reason, keeps the command after it, and shows the command of a job without one", () => {
		const command = "cd /repo/packages/agent && npx vitest run";
		const rows = buildStructuredWidget(
			team(),
			[
				{ kind: "bash", id: "bash-5", title: "Run the agent suite", detail: command, startedAt: NOW },
				{ kind: "bash", id: "bash-6", title: command, startedAt: NOW },
			],
			"me-0001",
			[],
			[],
			NOW,
		)?.rows;
		expect(rows?.find((r) => r.name === "bash-5")?.detail).toBe(`Run the agent suite · ${command}`);
		expect(rows?.find((r) => r.name === "bash-6")?.detail).toBe(command);
	});

	it("heads the agents only when the head says more than one agent's own row", () => {
		const spent = (id: string, extra: Partial<Member> = {}) =>
			member(id, { parentId: "me-0001", status: "working", input: 10_000, output: 5_000, cost: 0.48, ...extra });
		const widget = (...children: Member[]) =>
			buildStructuredWidget([member("me-0001"), ...children], [], "me-0001", [], [], NOW);
		const one = widget(spent("giddy-lion"));
		expect(one?.header).toBeUndefined();
		// The totals the head would repeat.
		expect(one?.rows[0]).toMatchObject({ name: "giddy-lion", tokens: 15_000, cost: 0.48 });
		expect(one?.rows[0]?.prefix).toBeUndefined();

		const two = widget(spent("giddy-lion"), spent("calm-otter"));
		// The totals are a field of their own: the client sets them at the right edge, over the rows' own numbers.
		expect(two?.header).toBe("Agents 2 active");
		expect(two?.totals).toBe("30k tok · ≈$0.96");
		// One level needs no tree lines; an agent under another agent keeps its branch.
		expect(two?.rows.map((r) => r.prefix)).toEqual([undefined, undefined]);
		const nested = widget(spent("giddy-lion"), spent("calm-otter", { parentId: "giddy-lion" }));
		expect(nested?.rows.find((r) => r.name === "calm-otter")?.prefix).toBe("└─ ");
		// A row has no word for a cost nobody can price: the head stays to say it.
		expect(widget(spent("giddy-lion", { unpriced: true }))?.totals).toContain("n/a");
	});

	it("shows the latest message only while it still needs something", () => {
		const footer = (state: Traffic["state"]) =>
			buildStructuredWidget(
				team(),
				[],
				"me-0001",
				[{ id: 7, from: "me-0001", to: ["general-1a2b"], text: "Spec reviewed", at: NOW, state }],
				[],
				NOW,
			)?.footer;
		expect(footer("delivered")).toBeUndefined();
		expect(footer("answered")).toBeUndefined();
		for (const state of ["queued", "awaiting reply", "dead-lettered"] as const)
			expect(footer(state)).toContain(`(${state}, `);
	});

	it("toggles an agent's detail when the client reports a click on its row, and stops listening on stop", () => {
		const f = fakeHost();
		const t = new Team(f.api, { OCTOCODE_AGENT_DB: path.join(tmp(), "none", "team.sqlite") });
		const now = Date.now();
		const live = (id: string, extra: Partial<Member> = {}) =>
			member(id, { joinedAt: now - 5_000, updatedAt: now, ...extra });
		const members = [
			live("me-0001"),
			live("general-1a2b", { parentId: "me-0001", status: "working", goal: "audit the footer", activity: "reading" }),
		];
		Object.defineProperty(t, "view", { get: () => ({ members, traffic: [] }) });
		Object.defineProperty(t, "id", { get: () => "me-0001" });
		let listener: ((event: ClientUiEvent) => unknown) | undefined;
		const sent: Array<TerminalAgentsWidget | null | undefined> = [];
		const ctx = fakeCtx({
			cwd: tmp(),
			mode: "terminal-client",
			ui: {
				onClientEvent: (fn) => {
					listener = fn;
					return () => {
						listener = undefined;
					};
				},
			},
		});
		Object.assign(ctx.ui, {
			setStatusWidgets: (patch: { agents?: TerminalAgentsWidget | null }) => sent.push(patch.agents),
		});
		const view = new AgentsView(t);
		view.start(ctx);
		// A change of work paints the structured widget.
		view.setBackground([]);
		view.setBackground(["bash-1"]);
		// The rows name the subagents only: this session's own id, which others write to, stays in the footer.
		expect(ctx.ui.statuses.get("octocode-team")).toContain("me-0001");
		const row = () => sent.at(-1)?.rows.find((r) => r.id === "general-1a2b");
		const line = row()?.lineIndex;
		expect(row()).toMatchObject({ clickable: true });
		expect(row()?.sublines).toBeUndefined();
		listener?.({ type: "widget.click", key: "octocode-agents", line: line! });
		expect(row()?.sublines).toEqual(["audit the footer"]);
		listener?.({ type: "widget.click", key: "octocode-agents", line: line! });
		expect(row()?.sublines).toBeUndefined();
		// Another widget's click is not this panel's.
		const count = sent.length;
		listener?.({ type: "widget.click", key: "other", line: line! });
		expect(sent.length).toBe(count);
		view.stop(ctx);
		expect(listener).toBeUndefined();
	});

	it("surfaces vendor/model:effort badges, item + title + live tool & thinking, inter-agent messages, and deep-down expanded telemetry", () => {
		expect(formatModelBadge({ role: "implementer", model: "gemini-custom/gemini-4-carbon:medium" })).toBe(
			"gemini/carbon:med",
		);
		expect(formatModelBadge({ role: "researcher", model: "anthropic-custom/claude-sonnet-5-5:high" })).toBe(
			"anthropic/sonnet-5-5:high",
		);
		expect(formatRoleBadge({ role: "runner codex", model: "codex", mailbox: "pull" })).toBe("runner · codex-cli");

		const hold = new ActivityHold();
		const me = member("me-0001");
		const lion = member("giddy-lion", {
			role: "implementer",
			parentId: "me-0001",
			status: "working",
			model: "gemini-custom/gemini-4-carbon:medium",
			goal: "Audit bash reservation gate",
			activity: "Thinking: Checking sh script gate edge cases",
			cwd: "/repo",
			checkout: "/repo",
			locks: ["src/gate.ts"],
			toolCalls: 14,
			input: 100_000,
			cacheRead: 90_000,
			output: 5_000,
			cost: 0.48,
			sessionId: "01a29459-00e7-74ab-8942-0882e7529111",
		});
		const step1 = [me, lion];
		hold.apply(step1, NOW);
		const step2 = [
			me,
			{
				...lion,
				activity: "shell: cd /repo && cargo test -p octocode-core-policy",
			},
		];
		const held = hold.apply(step2, NOW + 500);
		expect(hold.thoughtOf("giddy-lion")).toBe("Checking sh script gate edge cases");

		const traffic: Traffic[] = [
			{
				id: 42,
				from: "giddy-lion",
				to: ["me-0001"],
				text: "May I also lock check.ts?",
				at: NOW - 4_000,
				state: "awaiting reply",
				replyRequired: true,
			},
		];
		const telemetry = {
			details: new Map([
				["giddy-lion", { item: { seq: 626, title: "Fix bash gate", why: "", more: 0 }, transcripts: "/logs" }],
			]),
			thoughts: hold.thoughtsSnapshot(),
			inspections: new Map([
				[
					"giddy-lion",
					{
						recentCalls: [{ name: "bash", args: "command=cargo test", at: NOW - 2_000, output: "42 passed; 0 failed" }],
						thinking: [{ text: "Line one of deep thought.\nLine two verifying falsifier.", at: NOW - 3_000 }],
						contextTokens: 84_000,
					},
				],
			]),
			contextWindows: new Map([["giddy-lion", 200_000]]),
		};

		const closed = buildStructuredWidget(held, [], "me-0001", traffic, [], NOW, new Set(), telemetry);
		// One agent: its row carries the totals and the ask, so no head repeats them.
		expect(closed?.header).toBeUndefined();
		const pair = [...held, member("calm-otter", { parentId: "me-0001", status: "working" })];
		const headed = buildStructuredWidget(pair, [], "me-0001", traffic, [], NOW, new Set(), telemetry);
		expect(headed?.header).toContain("2 active");
		expect(headed?.totals).toBe("15k tok · ≈$0.48");
		expect(headed?.header).toContain("✉ 1 ask");
		expect(closed?.footer).toContain(
			'✉ #42 giddy-lion → me-0001 (awaiting reply, 4s ago): "May I also lock check.ts?"',
		);
		const closedRow = closed?.rows.find((r) => r.id === "giddy-lion");
		expect(closedRow?.role).toBe("implementer · gemini/carbon:med");
		expect(closedRow?.model).toBe("gemini/carbon:med");
		expect(closedRow?.tokens).toBe(15_000);
		expect(closedRow?.cost).toBe(0.48);
		expect(closedRow?.detail).toContain("B626 · Audit bash reservation gate");
		expect(closedRow?.detail).toContain("shell: cargo test -p octocode-core-policy");
		expect(closedRow?.detail).toContain("∴ Checking sh script gate edge cases");
		expect(closedRow?.detail).toContain("✉ 1 awaiting reply");
		// Closed row with an unanswered ask surfaces the live message subline immediately.
		expect(closedRow?.sublines?.[0]).toContain("✉ #42 → me-0001 (awaiting reply, 4s ago)");

		const open = buildStructuredWidget(held, [], "me-0001", traffic, [], NOW, new Set(["giddy-lion"]), telemetry);
		const sublines = open?.rows.find((r) => r.id === "giddy-lion")?.sublines ?? [];
		expect(sublines.join("\n")).toContain("B626 · Audit bash reservation gate");
		expect(sublines.join("\n")).toContain("meta: gemini/carbon:med · ≈$0.48");
		expect(sublines.join("\n")).toContain("90% cached · ctx 42% (84k/200k) · 14 tool calls");
		expect(sublines.join("\n")).toContain("holds: src/gate.ts");
		expect(sublines.join("\n")).toContain("∴ (3s ago) Line one of deep thought.");
		expect(sublines.join("\n")).toContain("∴ Line two verifying falsifier.");
		expect(sublines.join("\n")).toContain("↳ bash command=cargo test (2s ago) → ✓ 42 passed; 0 failed");
		expect(sublines.join("\n")).toContain("✉ #42 → me-0001");
		expect(sublines.join("\n")).toContain("inspect: /agents giddy-lion · archive session:01a29459");
	});

	it("enriches working-line checklist subagent items with vendor/effort, item, stripped shell action, and live thinking", () => {
		const f = fakeHost();
		const t = new Team(f.api, { OCTOCODE_AGENT_DB: path.join(tmp(), "none", "team.sqlite") });
		const now = Date.now();
		const minnow = member("steady-minnow", {
			role: "implementer",
			parentId: "me-0001",
			status: "working",
			model: "gemini-custom/gemini-4-neon:low",
			goal: "Upgrade subagent UX",
			activity: "Thinking: Designing compact vendor badge",
			cwd: "/repo",
			checkout: "/repo",
			joinedAt: now - 5_000,
			updatedAt: now,
		});
		const members = [member("me-0001", { joinedAt: now - 10_000, updatedAt: now }), minnow];
		let watcher: (() => void) | undefined;
		Object.defineProperty(t, "view", { get: () => ({ members, traffic: [] }) });
		Object.defineProperty(t, "id", { get: () => "me-0001" });
		Object.defineProperty(t, "watch", {
			value: (cb: () => void) => {
				watcher = cb;
				cb();
				return () => {
					watcher = undefined;
				};
			},
		});
		Object.defineProperty(t, "audit", {
			value: {
				details: () => new Map([["steady-minnow", { item: { seq: 629, title: "Subagent UX", why: "", more: 0 } }]]),
			},
		});
		vi.useFakeTimers();
		try {
			vi.setSystemTime(now);
			const checklist = createChecklistStore();
			const view = new AgentsView(t, undefined, undefined, checklist);
			const ctx = fakeCtx({ cwd: tmp(), mode: "rpc" });
			view.start(ctx);
			const item1 = checklist.getState().agents[0];
			expect(item1?.label).toBe("steady-minnow (implementer · gemini/neon:low): B629 · Upgrade subagent UX");
			expect(item1?.detail).toBe("∴ Designing compact vendor badge");

			vi.setSystemTime(now + THINKING_HOLD_MS + 50);
			members[1] = { ...minnow, activity: "shell: cd /repo; yarn vitest run" };
			watcher?.();
			const item2 = checklist.getState().agents[0];
			expect(item2?.detail).toBe("shell: yarn vitest run · ∴ Designing compact vendor badge");
			view.stop(ctx);
		} finally {
			vi.useRealTimers();
		}
	});
});
