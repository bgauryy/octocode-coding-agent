import { animationClock, LIGHT_GLYPH, MOTION, visibleWidth } from "@octocodeai/octocode-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Member } from "@octocodeai/octocode-contracts/team";
import { collapsedRows } from "../../src/octocode/team/panel/rows.ts";
import { type Moving, PanelMotion } from "../../src/octocode/team/panel/motion.ts";
import { panelMark, panelState } from "../../src/octocode/team/panel/state.ts";
import { AgentsView } from "../../src/octocode/team/panel.ts";
import { TeamTicker } from "../../src/octocode/team/ticker.ts";
import { openWidgetLines as widgetLines } from "./two-line-panel.ts";
import { initTheme, theme as liveTheme } from "../../src/theme/theme.ts";
import { fakeCtx, theme } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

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

describe("panel motion", () => {
	const working: Moving = { state: "running" };
	const idle: Moving = { state: "pending" };

	it("subscribes while an agent works and lets go once none does, leaving the clock stopped", () => {
		let marks: Moving[] = [working];
		const repaint = vi.fn();
		const motion = new PanelMotion(() => marks, repaint);
		motion.sync(NOW);
		expect(motion.active).toBe(true);
		expect(animationClock.isRunning()).toBe(true);
		marks = [idle, { state: "done" }];
		motion.sync(NOW);
		expect(motion.active).toBe(false);
		expect(animationClock.isRunning()).toBe(false);
	});

	it("never subscribes for a still panel; in reduced motion a working agent keeps its second clock, which is information", () => {
		vi.useFakeTimers();
		const motion = new PanelMotion(() => [idle], vi.fn());
		motion.sync();
		expect(motion.active).toBe(false);
		expect(animationClock.isRunning()).toBe(false);
		animationClock.setReducedMotion(true);
		const repaint = vi.fn();
		const busy = new PanelMotion(() => [working], repaint);
		busy.sync();
		expect(busy.active).toBe(true);
		expect(busy.precise).toBe(true);
		vi.advanceTimersByTime(MOTION.tickMs * 3);
		expect(repaint).toHaveBeenCalledTimes(3);
		busy.dispose();
		expect(animationClock.isRunning()).toBe(false);
	});

	it("repaints on ticks and unsubscribes itself when the agents settle", () => {
		vi.useFakeTimers();
		let marks: Moving[] = [working];
		const repaint = vi.fn();
		const motion = new PanelMotion(() => marks, repaint);
		motion.sync();
		vi.advanceTimersByTime(MOTION.tickMs * 3);
		expect(repaint.mock.calls.length).toBeGreaterThanOrEqual(2);
		marks = [idle];
		vi.advanceTimersByTime(MOTION.tickMs + MOTION.spinnerMs);
		const painted = repaint.mock.calls.length;
		expect(motion.active).toBe(false);
		vi.advanceTimersByTime(1_000);
		expect(repaint.mock.calls.length).toBe(painted);
		expect(animationClock.isRunning()).toBe(false);
	});

	it("repaints a running row on the light ramp and second clock, drops the ramp in reduced motion, and stops once nothing runs", () => {
		vi.useFakeTimers();
		let marks: Moving[] = [working];
		const repaint = vi.fn();
		const motion = new PanelMotion(() => marks, repaint);
		motion.sync();
		vi.advanceTimersByTime(3_000);
		expect(motion.precise).toBe(true);
		expect(repaint).toHaveBeenCalledTimes(3_000 / MOTION.spinnerMs + 3_000 / MOTION.tickMs);
		marks = [{ state: "failed" }, { state: "waiting" }];
		vi.advanceTimersByTime(MOTION.tickMs + MOTION.spinnerMs);
		expect(motion.precise).toBe(false);
		expect(motion.active).toBe(false);
		expect(animationClock.isRunning()).toBe(false);
	});

	it("does not subscribe for a fresh done mark or a waiting one: a light is still from the first frame", () => {
		vi.useFakeTimers();
		for (const state of ["done", "waiting"] as const) {
			const repaint = vi.fn();
			const motion = new PanelMotion(() => [{ state }], repaint);
			motion.sync();
			expect(motion.active).toBe(false);
			expect(motion.precise).toBe(false);
			expect(animationClock.isRunning()).toBe(false);
			vi.advanceTimersByTime(5_000);
			expect(repaint).not.toHaveBeenCalled();
		}
	});

	it("dispose ends the subscription", () => {
		const motion = new PanelMotion(() => [working], vi.fn());
		motion.sync(NOW);
		motion.dispose();
		expect(motion.active).toBe(false);
		expect(animationClock.isRunning()).toBe(false);
	});
});

describe("AgentsView motion", () => {
	it("animates the mounted panel only while an agent works, and not after it stops", () => {
		vi.useFakeTimers();
		const now = Date.now();
		const peer = (status: Member["status"]) =>
			member("worker-1a2b", { parentId: "me-0001", status, toolCalls: 2, joinedAt: now - 20_000, updatedAt: now });
		let members = [member("me-0001", { updatedAt: now }), peer("working")];
		const team = {
			id: "me-0001",
			get view() {
				return { members: members.map((entry) => ({ ...entry, updatedAt: Date.now() })), traffic: [] };
			},
			poll: () => undefined,
			watch(listener: () => void) {
				const timer = setInterval(listener, 1_000);
				listener();
				return () => clearInterval(timer);
			},
		};
		const view = new AgentsView(team as never);
		const ctx = fakeCtx({ cwd: tmp() });
		view.start(ctx);
		const factory = ctx.ui.widgets.get("octocode-agents") as (tui: unknown, theme: unknown) => unknown;
		const requestRender = vi.fn();
		factory({ requestRender }, theme);
		expect(animationClock.isRunning()).toBe(true);
		requestRender.mockClear();
		vi.advanceTimersByTime(MOTION.tickMs * 5);
		expect(requestRender.mock.calls.length).toBeGreaterThanOrEqual(4);
		// The worker goes idle: the next data refresh drops the animation subscription.
		members = [members[0], peer("idle")];
		vi.advanceTimersByTime(1_000);
		expect(animationClock.isRunning()).toBe(false);
		requestRender.mockClear();
		vi.advanceTimersByTime(500);
		expect(requestRender).not.toHaveBeenCalled();
		view.stop(ctx);
	});

	it("holds a waiting agent's yellow mark still: no clock, no frames", () => {
		vi.useFakeTimers();
		const now = Date.now();
		const members = [
			member("me-0001", { updatedAt: now }),
			member("asker-1a2b", { parentId: "me-0001", status: "working", waiting: "approval", joinedAt: now - 20_000 }),
		];
		const team = {
			id: "me-0001",
			get view() {
				return { members: members.map((entry) => ({ ...entry, updatedAt: Date.now() })), traffic: [] };
			},
			poll: () => undefined,
			watch(listener: () => void) {
				const timer = setInterval(listener, 1_000);
				listener();
				return () => clearInterval(timer);
			},
		};
		const view = new AgentsView(team as never);
		const ctx = fakeCtx({ cwd: tmp() });
		view.start(ctx);
		const factory = ctx.ui.widgets.get("octocode-agents") as (tui: unknown, theme: unknown) => unknown;
		const requestRender = vi.fn();
		factory({ requestRender }, theme);
		expect(animationClock.isRunning()).toBe(false);
		vi.advanceTimersByTime(3_000);
		expect(animationClock.isRunning()).toBe(false);
		// Between data refreshes (each second) nothing repaints.
		vi.advanceTimersByTime(1_000 - ((Date.now() - now) % 1_000) + 10);
		requestRender.mockClear();
		vi.advanceTimersByTime(500);
		expect(requestRender).not.toHaveBeenCalled();
		view.stop(ctx);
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

	it("keeps static marks and <= 1 Hz cadence in terminal-client mode instead of 8.33 Hz decor ticks", () => {
		vi.useFakeTimers();
		vi.setSystemTime(NOW);
		initTheme("dark");
		animationClock.setReducedMotion(false);
		const poll = vi.fn();
		const team = {
			id: "main-aaaaaa",
			ticking: true,
			view: {
				members: [member("main-aaaaaa"), member("busy-aaaa", { parentId: "main-aaaaaa", status: "working" })],
				traffic: [],
			},
			poll,
			watch(listener: () => void) {
				listener();
				return () => {};
			},
		};
		const view = new AgentsView(team as never);
		const ctx = fakeCtx({ cwd: tmp(), mode: "terminal-client" });
		view.start(ctx);
		const factory = ctx.ui.widgets.get("octocode-agents") as (
			tui: unknown,
			theme: unknown,
		) => { render: (width: number) => string[] };
		const requestRender = vi.fn();
		const widget = factory({ requestRender }, liveTheme);
		const initial = widget.render(80);
		vi.advanceTimersByTime(MOTION.spinnerMs * 2);
		expect(requestRender).not.toHaveBeenCalled();
		expect(widget.render(80)).toEqual(initial);
		vi.advanceTimersByTime(1_000);
		expect(requestRender).toHaveBeenCalledTimes(1);
		expect(poll).not.toHaveBeenCalled();
		view.stop(ctx);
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
