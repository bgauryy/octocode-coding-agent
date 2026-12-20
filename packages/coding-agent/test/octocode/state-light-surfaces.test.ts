import type { Member } from "@octocodeai/octocode-contracts/team";
import { activity } from "@octocodeai/octocode-projections";
import { animationClock, GLYPH, LIGHT_GLYPH, MOTION, SPINNER } from "@octocodeai/octocode-tui";
import { afterEach, describe, expect, it } from "vitest";
import { moreLine } from "../../src/octocode/team/panel/rows.ts";
import { panelMark } from "../../src/octocode/team/panel/state.ts";
import { rowMark } from "../../src/octocode/render/motion.ts";
import { footerLines } from "../../src/octocode/ui/footer/rows.ts";
import { activityBadge } from "../../src/theme/page-kit.ts";
import { activityMark, lightMoves, STATE_COLOR, stateLight, stateMark, type UiState } from "../../src/theme/status.ts";
import { openWidgetLines as widgetLines } from "./two-line-panel.ts";
import { theme } from "./fake-host.ts";

/**
 * Running state light rule: `SPINNER.phase` (`◐ ◓ ◑ ◒`) steps every `MOTION.spinnerMs` (120ms) in `accent` with motion
 * on, and holds still at `◐` (`LIGHT_GLYPH.running`) in `accent` in reduced motion and on static summary surfaces; never a
 * braille spinner and never shared with any settled light (`○`, `◇`, `●`, `✗`, `⊘`).
 */
const PHASE_SET = new Set<string>(SPINNER.phase);
const BRAILLE = new RegExp(`[${SPINNER.braille.join("")}]`);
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
const team = [member("main-aaaa"), member("busy-bbbb", { parentId: "main-aaaa", status: "working" })];
const colourless = { fg: (_tone: string, text: string) => text, getColorMode: () => "none" };
const plain = { fg: (_tone: string, text: string) => text, bold: (text: string) => text };

afterEach(() => animationClock.setReducedMotion(false));

describe("the running light on every surface", () => {
	it("steps SPINNER.phase (◐◓◑◒) every 120ms with motion on, on rows and the agents panel, never braille", () => {
		animationClock.setReducedMotion(false);
		expect(lightMoves("running")).toBe(true);
		for (let frame = 0; frame < SPINNER.phase.length * 2; frame++) {
			const now = NOW + frame * MOTION.spinnerMs;
			const expected = SPINNER.phase[frame % SPINNER.phase.length] ?? LIGHT_GLYPH.running;
			const mark = stateMark(theme, "running", { light: true, now });
			expect(mark).toBe(expected);
			expect(mark).toBe(stateLight(theme, "running", { now }));
			const panel = widgetLines(team, "main-aaaa", now, theme, 120).join("\n");
			expect(panel).toContain(`${expected} busy-bbbb`);
			expect(panel).not.toMatch(BRAILLE);
		}
	});

	it("draws still ◐ in reduced motion, lists, the footer and `+N more`", () => {
		animationClock.setReducedMotion(true);
		expect(LIGHT_GLYPH.running).toBe("◐");
		expect(stateMark(colourless, "running", { light: true, now: NOW + MOTION.spinnerMs })).toBe(LIGHT_GLYPH.running);
		const panel = widgetLines(team, "main-aaaa", NOW + MOTION.spinnerMs, theme, 120).join("\n");
		expect(panel).toContain(`${LIGHT_GLYPH.running} busy-bbbb`);
		animationClock.setReducedMotion(false);
		// Static summary surfaces (`activityBadge`, `moreLine`, `footerLines` at t=0) show `◐`.
		expect(stateLight(colourless, "running", { now: 0 })).toBe(LIGHT_GLYPH.running);
		expect(activityMark(colourless, activity({ streaming: true }), true)).toBe("◐ working");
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
		expect(footer).toMatch(/[◐◓◑◒] working/);
		const more = moreLine([{ member: team[1], depth: 1 }], NOW, theme, 80);
		expect(more).toContain(LIGHT_GLYPH.running);
	});

	it("keeps settled lights apart without colour, and every phase frame apart from every settled glyph", () => {
		const shown = (["pending", "waiting", "done", "failed", "stopped"] as const).map((state) =>
			stateLight(colourless, state),
		);
		expect(shown).toEqual(["○", "◇", "●", "✗", "⊘"]);
		expect(new Set(shown).size).toBe(shown.length);
		for (const glyph of shown) expect(PHASE_SET.has(glyph)).toBe(false);
	});

	it("never draws a phase glyph for a settled state, in colour or not, moving or still: a done light is ● everywhere", () => {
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
					for (const mark of marks) {
						for (const frame of SPINNER.phase) {
							expect(mark, `${state} reduced=${reduced}`).not.toContain(frame);
						}
					}
				}
				expect(stateLight(paint, "done")).toContain("●");
			}
			// The agents panel's finished rows and its `+N more` count.
			const panel = widgetLines([team[0]], "main-aaaa", NOW, theme, 120, [], undefined, [
				finished("done"),
				finished("failed"),
				finished("stopped"),
			] as never).join("\n");
			expect(panel).toMatch(/● gone-done/);
			expect(panel).toMatch(/✗ gone-failed/);
			expect(panel).toMatch(/⊘ gone-stopped/);
			expect(panel).not.toContain(LIGHT_GLYPH.running);
			const doneEntry = { member: member("gone-x"), depth: 1, doneAt: NOW, end: { outcome: "done" as const } };
			const more = moreLine([doneEntry], NOW, tagged as never, 80);
			expect(more).toContain("<success>●");
			expect(more).not.toContain(LIGHT_GLYPH.running);
		}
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
		light: (state) => stateLight(tagged, state, { now: NOW }),
		"outcome mark as light": (state) => stateMark(tagged, state, { light: true, now: NOW }),
		"tool row": (state) => rowMark(tagged, state),
		"agent row": (state) => panelMark(tagged as never, { state, label: "working" }, NOW),
		"footer light": (state) => activityMark(tagged, { state, label: "x" }, false),
	};

	for (const reduced of [false, true]) {
		it.each(states)(`draws %s the same on every surface (reduced motion ${reduced})`, (state) => {
			animationClock.setReducedMotion(reduced);
			const expected = `<${STATE_COLOR[state]}>${LIGHT_GLYPH[state]}`;
			for (const [name, paint] of Object.entries(surfaces)) expect(paint(state), name).toBe(expected);
		});
	}

	const badgeToneByState = [
		["pending", "idle"],
		["running", "working"],
		["waiting", "waiting"],
		["failed", "error"],
	] as const;

	it.each(badgeToneByState)("gives the page badge of %s (%s) the same glyph and colour role", (state, tone) => {
		const badge = activityBadge(tone);
		expect(badge.glyph).toBe(LIGHT_GLYPH[state]);
		expect(badge.tone).toBe(STATE_COLOR[state] === "dim" ? "muted" : STATE_COLOR[state]);
	});
});
