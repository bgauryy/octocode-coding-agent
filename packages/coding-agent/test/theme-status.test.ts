import { animationClock, GLYPH, LIGHT_GLYPH, MOTION, rgbColor, SPINNER, visibleWidth } from "@octocodeai/octocode-tui";
import { afterEach, describe, expect, it } from "vitest";
import { LIGHT_COLOR, lightMoves, MARK_FRAME_MS, markMoves, STATE_COLOR, stateMark, type UiState } from "../src/theme/status.ts";

const tagged = {
	fg: (color: string, text: string) => `<${color}>${text}`,
	style: (text: string, options: { fg?: unknown }) => `<rgb ${JSON.stringify(options.fg)}>${text}`,
	colors: { warning: rgbColor(200, 150, 0), dim: rgbColor(80, 80, 80), success: rgbColor(0, 180, 0) },
	appearance: "dark" as const,
};
const states: UiState[] = ["pending", "running", "waiting", "done", "failed", "stopped"];

describe("stateMark", () => {
	afterEach(() => animationClock.setReducedMotion(false));

	it("paints each state with its one glyph and colour role when still", () => {
		animationClock.setReducedMotion(true);
		for (const state of states) expect(stateMark(tagged, state)).toBe(`<${STATE_COLOR[state]}>${GLYPH[state]}`);
		expect(states.map((state) => markMoves(state))).toEqual(states.map(() => false));
	});

	it("shows a running mark as a still ⏺ in reduced motion, the same as with motion on", () => {
		animationClock.setReducedMotion(true);
		expect(stateMark(tagged, "running")).toBe("<accent>⏺");
		animationClock.setReducedMotion(false);
		expect(stateMark(tagged, "running")).toBe("<accent>⏺");
		expect(GLYPH.running).toBe("⏺");
	});

	it("tones stopped like the stopped row text, with a glyph waiting does not share", () => {
		expect(STATE_COLOR.waiting).toBe("warning");
		expect(STATE_COLOR.stopped).toBe("error");
		expect(STATE_COLOR.stopped).not.toBe(STATE_COLOR.pending);
		expect(GLYPH.stopped).not.toBe(GLYPH.waiting);
	});

	it("holds still while running and waiting, and glows only right after done", () => {
		// An outcome mark never breathes: waiting is the same at every frame time.
		for (const now of [0, MOTION.spinnerMs, 800, 5_000]) {
			expect(stateMark(tagged, "running", { now })).toBe("<accent>⏺");
			expect(stateMark(tagged, "waiting", { now, since: 0 })).toBe(`<warning>${GLYPH.waiting}`);
		}
		expect(stateMark(tagged, "done", { now: 100, since: 100 })).toMatch(/^<rgb .*>✓$/);
		expect(stateMark(tagged, "done", { now: 100 + MOTION.flashMs, since: 100 })).toBe("<success>✓");
		expect(markMoves("done", { now: 100 + MOTION.flashMs, since: 100 })).toBe(false);
		expect(markMoves("done", { now: 150, since: 100 })).toBe(true);
		for (const state of ["running", "waiting", "failed"] as const) expect(markMoves(state)).toBe(false);
	});

	it("falls back to the token colour when the theme has no concrete colours", () => {
		const plain = { fg: tagged.fg };
		expect(stateMark(plain, "waiting", { now: 800 })).toBe(`<warning>${GLYPH.waiting}`);
		expect(stateMark(plain, "done", { now: 100, since: 100 })).toBe(`<success>${GLYPH.done}`);
	});
});

describe("the state light", () => {
	afterEach(() => animationClock.setReducedMotion(false));
	const light = (state: UiState, options = {}) => stateMark(tagged, state, { light: true, ...options });
	// A running light is the full ⏺, still: never a spinner frame, never a half-filled circle. These are the frame times
	// the working spinner would turn at.
	const frames = [...SPINNER.braille];
	const frameMs = MOTION.spinnerMs;

	it("measures one cell wide", () => {
		expect(visibleWidth(LIGHT_GLYPH.running)).toBe(1);
		expect(LIGHT_GLYPH.running).toBe("\u23FA");
		for (const state of states) expect(visibleWidth(LIGHT_GLYPH[state])).toBe(1);
		for (const frame of frames) expect(visibleWidth(frame)).toBe(1);
	});

	// ⏺ means running only, so a settled light draws its state's own circle.
	it("draws each settled state's own circle steady in its colour: settled green ◉, red ⊗ or ⊘, yellow ◐, grey ○", () => {
		for (const reduced of [true, false]) {
			animationClock.setReducedMotion(reduced);
			for (const now of [0, 1_234, 99_999]) {
				expect(light("pending", { now })).toBe("<dim>○");
				expect(light("done", { now, since: now - MOTION.flashMs })).toBe("<success>◉");
				expect(light("failed", { now })).toBe("<error>⊗");
				expect(light("stopped", { now })).toBe("<error>⊘");
				expect(light("waiting", { now, since: 0 })).toBe("<warning>◐");
				expect(light("waiting", { now })).toBe("<warning>◐");
			}
		}
		expect(LIGHT_COLOR.done).toBe("success");
		expect(LIGHT_COLOR.stopped).toBe("error");
	});

	it("steps a running light up a green ramp once per spinner frame, never back down, and holds solid in reduced motion", () => {
		animationClock.setReducedMotion(false);
		const lightness = (mark: string): number => JSON.parse(mark.match(/<rgb (.*?)>/)![1]).l;
		const frameMs = MOTION.spinnerMs;
		const steps = Array.from({ length: 4 }, (_, i) => light("running", { now: i * frameMs }));
		expect(steps[0]).toBe("<success>⏺");
		for (let i = 2; i < steps.length; i++) expect(lightness(steps[i]!)).toBeGreaterThan(lightness(steps[i - 1]!));
		// The ramp starts over; it never dims along the way.
		expect(light("running", { now: 4 * frameMs })).toBe(steps[0]);
		expect(light("running", { now: 50 })).toBe(steps[0]);
		animationClock.setReducedMotion(true);
		for (let i = 0; i < 4; i++) expect(light("running", { now: i * frameMs })).toBe("<success>⏺");
	});

	it("settles a fresh done light from bright green to success over flashMs, once", () => {
		animationClock.setReducedMotion(false);
		expect(light("done", { now: 100, since: 100 })).toMatch(/^<rgb .*>◉$/);
		expect(light("done", { now: 100 + MOTION.flashMs, since: 100 })).toBe("<success>◉");
		expect(light("done")).toBe("<success>◉");
		expect(markMoves("done", { light: true, now: 150, since: 100 })).toBe(false);
		expect(lightMoves("done", { now: 150, since: 100 })).toBe(true);
		expect(lightMoves("done", { now: 100 + MOTION.flashMs, since: 100 })).toBe(false);
	});

	it("moves only a running light on the clock; others hold still", () => {
		animationClock.setReducedMotion(false);
		for (const state of states) expect(lightMoves(state)).toBe(state === "running");
		animationClock.setReducedMotion(true);
		for (const state of states) expect(lightMoves(state)).toBe(false);
	});

	it("repaints a moving outcome mark (the done flash) at the glow pace, never faster", () => {
		expect(MARK_FRAME_MS).toBe(MOTION.glowFrameMs);
		expect(MARK_FRAME_MS).toBeGreaterThanOrEqual(MOTION.spinnerMs);
	});
});
