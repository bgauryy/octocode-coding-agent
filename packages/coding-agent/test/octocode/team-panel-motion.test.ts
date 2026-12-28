import { animationClock, LIGHT_GLYPH, MOTION, visibleWidth } from "@octocodeai/octocode-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Member } from "@octocodeai/octocode-contracts/team";
import { collapsedRows } from "../../src/octocode/team/panel/rows.ts";
import { panelMark, panelState } from "../../src/octocode/team/panel/state.ts";
import { TeamTicker } from "../../src/octocode/team/ticker.ts";
import { openWidgetLines as widgetLines } from "./two-line-panel.ts";
import { initTheme, theme as liveTheme } from "../../src/theme/theme.ts";
import { theme } from "./fake-host.ts";

const NOW = 1_000 * MOTION.spinnerMs * 4;
const member = (id: string, extra: Partial<Member> = {}): Member => ({
	id,
	role: "general",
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

afterEach(() => {
	animationClock.setReducedMotion(false);
	vi.useRealTimers();
});

describe("panel state", () => {
	it("maps working to running, idle and departed agents to pending", () => {
		const working = { member: member("a", { status: "working" }), depth: 0 };
		const idle = { member: member("b"), depth: 0 };
		const gone = { member: member("c", { status: "working" }), depth: 0, doneAt: NOW - 1_000 };
		expect(panelState(working, NOW)).toEqual({ state: "running", label: "working" });
		expect(panelState(idle, NOW)).toEqual({ state: "pending", label: "idle" });
		expect(panelState(gone, NOW)).toEqual({ state: "pending", label: "left" });
	});

	const lit = LIGHT_GLYPH.running;

	it("draws the state marks: ◐/phase for a working agent, ○ for an idle agent", () => {
		const team = [
			member("main-aaaaaa"),
			member("busy-aaaa", { parentId: "main-aaaaaa", status: "working" }),
			member("rest-bbbb", { parentId: "main-aaaaaa" }),
		];
		const rows = widgetLines(team, "main-aaaaaa", NOW, theme, 120);
		// The mark says the state; an idle agent reads `idle` in its stats, a working one its elapsed time.
		const edge = (left: string, right: string) =>
			`${left}${" ".repeat(120 - visibleWidth(left) - visibleWidth(right))}${right}`;
		expect(lit).toBe("◐");
		const drawn = [" 🦑 main-aaaaaa ○", edge(` ├ ${lit} busy-aaaa`, "1m"), edge(" └ ○ rest-bbbb", "idle")];
		expect(rows).toEqual(drawn);
		expect(widgetLines(team, "main-aaaaaa", NOW + 4 * MOTION.spinnerMs, theme, 120)).toEqual(drawn);
		const tree = [
			{ member: team[1], depth: 0 },
			{ member: team[2], depth: 0 },
			{ member: team[2], depth: 0, doneAt: NOW - 20_000 },
		];
		const compact = collapsedRows(tree, NOW, theme, 120).map((row) => row.slice(0, 5));
		expect(compact).toEqual([` ├ ${lit} `, " ├ ○ ", " └ ○ "]);
	});

	it("steps SPINNER.phase with motion on and holds ◐ in reduced motion", () => {
		const state = panelState({ member: member("a", { status: "working" }), depth: 0 }, NOW);
		expect(panelMark(theme, state, NOW)).toBe("◐");
		expect(panelMark(theme, state, NOW + MOTION.spinnerMs)).toBe("◓");
		animationClock.setReducedMotion(true);
		expect(panelMark(theme, state, NOW + MOTION.spinnerMs)).toBe("◐");
	});

	it("keeps the root row free of a tally: each agent's mark says it works, and `left` is on the ⎿ line", () => {
		const team = [
			member("main-aaaaaa"),
			member("a-1111", { parentId: "main-aaaaaa", status: "working" }),
			member("b-2222", { parentId: "main-aaaaaa", status: "working" }),
		];
		const done = [{ member: member("c-3333", { parentId: "main-aaaaaa" }), at: NOW - 1_000 }];
		const lines = widgetLines(team, "main-aaaaaa", NOW, theme, 120, [], undefined, done);
		const edge = (left: string, right: string) =>
			`${left}${" ".repeat(120 - visibleWidth(left) - visibleWidth(right))}${right}`;
		expect(lines).toEqual([
			" 🦑 main-aaaaaa ○",
			edge(` ├ ${lit} a-1111`, "1m"),
			edge(` ├ ${lit} b-2222`, "1m"),
			edge(" └ ○ c-3333", "59s"),
			"     ⎿ left",
		]);
	});
});

describe("a stalled event loop", () => {
	// The running light's step is read from the wall clock at paint, so a repaint after a stall (no tick fired for
	// many steps) lands on the step of that moment instead of continuing from the last tick.
	it("draws the light step of the paint's own time, however many ticks were missed", () => {
		initTheme("dark");
		animationClock.setReducedMotion(false);
		const running = panelState(
			{ member: member("busy-aaaa", { status: "working", parentId: "main-aaaaaa" }), depth: 0 },
			NOW,
		);
		const step = MOTION.spinnerMs;
		const base = Math.ceil(NOW / (step * 4)) * step * 4;
		const markAt = (at: number) => panelMark(liveTheme, running, at);
		// A paint right after a stall of several steps: its step is the one of its time, and it wraps like a steady run.
		expect(markAt(base + 3 * step + 17)).toBe(markAt(base + 3 * step));
		expect(markAt(base + 7 * step + 5)).toBe(markAt(base + 3 * step));
		expect(markAt(base + 4 * step + 5)).toBe(markAt(base));
		const steps = new Set([0, 1, 2, 3].map((index) => markAt(base + index * step)));
		expect(steps.size).toBe(4);
		// The panel's rows use the same time: drawn after the stall, they carry that step's mark.
		const team = [member("main-aaaaaa"), member("busy-aaaa", { parentId: "main-aaaaaa", status: "working" })];
		const at = base + 7 * step + 5;
		const rows = widgetLines(team, "main-aaaaaa", at, liveTheme, 80);
		expect(rows[1]).toContain(markAt(base + 3 * step));
		// Reduced motion holds one solid light at any time.
		animationClock.setReducedMotion(true);
		expect(markAt(base + step)).toBe(markAt(base + 2 * step));
	});

	it("quiesces TeamTicker when idle with no team DB, no active subagents and no active turn, waking on activity", () => {
		vi.useFakeTimers();
		const state: { joined: boolean; active: boolean; dbFile?: string } = { joined: false, active: false };
		const ticker = new TeamTicker({
			joined: () => state.joined,
			active: () => state.active,
			beat: () => {},
			dbFile: () => state.dbFile,
			read: () => ({ members: [], traffic: [] }),
			resumed: () => {},
			maxAgeMs: 5_000,
		});
		const stopWatch = ticker.watch(() => {});
		expect(ticker.ticking).toBe(false);
		expect(vi.getTimerCount()).toBe(0);

		state.active = true;
		ticker.sync();
		expect(ticker.ticking).toBe(true);

		state.active = false;
		ticker.sync();
		expect(ticker.ticking).toBe(false);

		state.joined = true;
		ticker.sync();
		expect(ticker.ticking).toBe(true);

		state.joined = false;
		state.dbFile = "/tmp/team.sqlite";
		ticker.sync();
		expect(ticker.ticking).toBe(true);

		stopWatch();
		expect(ticker.ticking).toBe(false);
	});
});
