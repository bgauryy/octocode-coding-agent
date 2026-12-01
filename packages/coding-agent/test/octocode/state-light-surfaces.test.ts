import type { Member } from "@octocodeai/octocode-contracts/team";
import { activity } from "@octocodeai/octocode-projections";
import { animationClock, GLYPH, LIGHT_GLYPH, MOTION, SPINNER } from "@octocodeai/octocode-tui";
import { afterEach, describe, expect, it } from "vitest";
import { moreLine } from "../../src/octocode/team/panel/rows.ts";
import { panelMark } from "../../src/octocode/team/panel/state.ts";
import { rowMark } from "../../src/octocode/render/motion.ts";
import { footerLines } from "../../src/octocode/ui/footer/rows.ts";
import { activityBadge } from "../../src/theme/page-kit.ts";
import { activityMark, LIGHT_COLOR, lightMoves, stateLight, stateMark, type UiState } from "../../src/theme/status.ts";
import { openWidgetLines as widgetLines } from "./two-line-panel.ts";
import { theme } from "./fake-host.ts";

/**
 * The rule for a running state: a full ⏺ on every surface, with motion on or reduced; never a spinner frame and never a
 * half-filled circle (◐ is the waiting light). Its colour steps along a green ramp; the glyph never changes. One
 * mapping (`lightOf`) drives every terminal surface, so each is checked here.
 */
const HALF = /[◒◐◓◑]/;
const BRAILLE = new RegExp(`[${SPINNER.braille.join("")}]`);
const NOW = 1_000_000;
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
const team = [member("main-aaaa"), member("busy-bbbb", { parentId: "main-aaaa", status: "working" })];
const colourless = { fg: (_tone: string, text: string) => text, getColorMode: () => "none" };
const plain = { fg: (_tone: string, text: string) => text, bold: (text: string) => text };

afterEach(() => animationClock.setReducedMotion(false));

describe("the running light on every surface", () => {
	it("keeps the full ⏺ glyph with motion on, on rows and the agents panel, at every spinner frame time", () => {
		animationClock.setReducedMotion(false);
		expect(lightMoves("running")).toBe(true);
		for (let frame = 0; frame < SPINNER.braille.length * 2; frame++) {
			const now = NOW + frame * MOTION.spinnerMs;
			const mark = stateMark(theme, "running", { light: true, now });
			expect(mark).toBe(LIGHT_GLYPH.running);
			expect(mark).toBe(stateLight(theme, "running", { now }));
			const panel = widgetLines(team, "main-aaaa", now, theme, 120).join("\n");
			expect(panel).toContain(`${LIGHT_GLYPH.running} busy-bbbb`);
			expect(panel).not.toMatch(BRAILLE);
			expect(panel).not.toMatch(HALF);
		}
	});

	it("draws the same full ⏺ in reduced motion, lists, the footer and `+N more`", () => {
		animationClock.setReducedMotion(true);
		expect(LIGHT_GLYPH.running).toBe("⏺");
		expect(stateMark(colourless, "running", { light: true, now: NOW })).toBe(LIGHT_GLYPH.running);
		const panel = widgetLines(team, "main-aaaa", NOW, theme, 120).join("\n");
		expect(panel).toContain(`${LIGHT_GLYPH.running} busy-bbbb`);
		expect(panel).not.toMatch(HALF);
		animationClock.setReducedMotion(false);
		// Still surfaces stay full even with motion on.
		expect(stateLight(colourless, "running")).toBe(LIGHT_GLYPH.running);
		expect(activityMark(colourless, activity({ streaming: true }))).toBe(`${LIGHT_GLYPH.running} working`);
		expect(activityBadge("working").text).toBe(`${LIGHT_GLYPH.running} working`);
		const footer = footerLines(
			{
				model: "m",
				usage: { input: 0, cacheRead: 0, output: 0, cost: 0, unpriced: false },
				cwd: "/w",
				activity: activity({ streaming: true }),
			},
			"main",
			new Map(),
			plain,
			80,
		).join("\n");
		expect(footer).toContain(`${LIGHT_GLYPH.running} working`);
		const more = moreLine([{ member: team[1], depth: 1 }], NOW, theme, 80);
		expect(more).toContain(LIGHT_GLYPH.running);
		for (const text of [footer, more]) expect(text).not.toMatch(HALF);
	});

	it("keeps settled lights apart without colour, and the working ⏺ apart from every settled glyph", () => {
		const shown = (["pending", "waiting", "done", "failed", "stopped"] as const).map((state) =>
			stateLight(colourless, state),
		);
		expect(shown).toEqual(["○", "◐", "◉", "⊗", "⊘"]);
		expect(new Set(shown).size).toBe(shown.length);
		expect(shown).not.toContain(stateLight(colourless, "running"));
	});

	it("never draws ⏺ for a settled state, in colour or not, moving or still: a done light is ◉ everywhere", () => {
		const settled = ["pending", "waiting", "done", "failed", "stopped"] as const;
		const tagged = { fg: (tone: string, text: string) => `<${tone}>${text}`, getColorMode: () => "truecolor" };
		const finished = (outcome: "done" | "failed" | "stopped") => ({
			member: member(`gone-${outcome}`, { parentId: "main-aaaa" }),
			at: NOW - 1_000,
			end: { outcome },
		});
		for (const reduced of [false, true]) {
			animationClock.setReducedMotion(reduced);
			for (const paint of [theme, tagged, colourless]) {
				for (const state of settled) {
					const marks = [stateMark(paint, state, { light: true, now: NOW, since: NOW }), stateLight(paint, state)];
					for (const mark of marks) expect(mark, `${state} reduced=${reduced}`).not.toContain(LIGHT_GLYPH.running);
				}
				expect(stateLight(paint, "done")).toContain("◉");
			}
			// The agents panel's finished rows and its `+N more` count.
			const panel = widgetLines([team[0]], "main-aaaa", NOW, theme, 120, [], undefined, [
				finished("done"),
				finished("failed"),
				finished("stopped"),
			] as never).join("\n");
			expect(panel).toMatch(/◉ gone-done/);
			expect(panel).toMatch(/⊗ gone-failed/);
			expect(panel).toMatch(/⊘ gone-stopped/);
			expect(panel).not.toContain(LIGHT_GLYPH.running);
			const doneEntry = { member: member("gone-x"), depth: 1, doneAt: NOW, end: { outcome: "done" as const } };
			const more = moreLine([doneEntry], NOW, tagged as never, 80);
			// Contract change: a done light is green (success) on every surface.
			expect(more).toContain("<success>◉");
			expect(more).not.toContain(LIGHT_GLYPH.running);
		}
		// Lists and the footer: a done or idle session reads ○ with its word, never ⏺.
		expect(activityBadge("idle").text).toBe(`${GLYPH.pending} idle`);
		const footer = footerLines(
			{
				model: "m",
				usage: { input: 0, cacheRead: 0, output: 0, cost: 0, unpriced: false },
				cwd: "/w",
				activity: activity({ phase: { state: "done" } }),
			},
			"main",
			new Map(),
			plain,
			80,
		).join("\n");
		expect(footer).not.toContain(LIGHT_GLYPH.running);
	});
});

describe("one light per state on every surface", () => {
	const states: UiState[] = ["pending", "running", "waiting", "done", "failed", "stopped"];
	const tagged = { fg: (role: string, text: string) => `<${role}>${text}`, getColorMode: () => "truecolor" };
	const surfaces: Record<string, (state: UiState) => string> = {
		light: (state) => stateLight(tagged, state),
		"outcome mark as light": (state) => stateMark(tagged, state, { light: true }),
		"tool row": (state) => rowMark(tagged, state),
		"agent row": (state) => panelMark(tagged as never, { state, label: "working" }, NOW),
		"footer light": (state) => activityMark(tagged, { state, label: "x" }, false),
	};

	for (const reduced of [false, true]) {
		it.each(states)(`draws ${"%s"} the same on every surface (reduced motion ${reduced})`, (state) => {
			animationClock.setReducedMotion(reduced);
			const expected = `<${LIGHT_COLOR[state]}>${LIGHT_GLYPH[state]}`;
			for (const [name, paint] of Object.entries(surfaces)) expect(paint(state), name).toBe(expected);
		});
	}

	it.each(states)("gives the page badge of %s the same glyph and colour role", (state) => {
		const tone = { pending: "idle", running: "working", waiting: "waiting", failed: "error" } as const;
		if (!(state in tone)) return;
		const badge = activityBadge(tone[state as keyof typeof tone]);
		expect(badge.glyph).toBe(LIGHT_GLYPH[state]);
		expect(badge.tone).toBe(LIGHT_COLOR[state] === "dim" ? "muted" : LIGHT_COLOR[state]);
	});
});
