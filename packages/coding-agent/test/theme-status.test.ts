import {
	animationClock,
	GLYPH,
	LIGHT_GLYPH,
	MOTION,
	rgbColor,
	SPINNER,
} from "@octocodeai/octocode-common/terminal-colors";
import { visibleWidth } from "@octocodeai/octocode-common/terminal-width";
import { afterEach, describe, expect, it } from "vitest";
import { lightMoves, MARK_FRAME_MS, markMoves, STATE_COLOR, stateMark, type UiState } from "../src/theme/status.ts";

const tagged = {
	fg: (color: string, text: string) => `<${color}>${text}`,
	style: (text: string, options: { fg?: unknown }) => `<rgb ${JSON.stringify(options.fg)}>${text}`,
	colors: {
		warning: rgbColor(200, 150, 0),
		dim: rgbColor(80, 80, 80),
		success: rgbColor(0, 180, 0),
		error: rgbColor(220, 60, 60),
	},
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

	it("shows a running outcome mark as a still ◐ in the running colour with or without reduced motion", () => {
		animationClock.setReducedMotion(true);
		expect(stateMark(tagged, "running")).toBe("<running>◐");
		animationClock.setReducedMotion(false);
		expect(stateMark(tagged, "running")).toBe("<running>◐");
		expect(GLYPH.running).toBe("◐");
	});

	it("tones stopped in muted with ⊘, distinct from error (✗), waiting (◇), and pending (dim ○)", () => {
		expect(STATE_COLOR.waiting).toBe("warning");
		expect(STATE_COLOR.stopped).toBe("muted");
		expect(STATE_COLOR.failed).toBe("error");
		expect(STATE_COLOR.stopped).not.toBe(STATE_COLOR.pending);
		expect(GLYPH.stopped).toBe("⊘");
		expect(GLYPH.stopped).not.toBe(GLYPH.waiting);
	});

	it("holds outcome marks still while running and waiting, and flashes done and failed for 450 ms", () => {
		for (const now of [0, MOTION.spinnerMs, 800, 5_000]) {
			expect(stateMark(tagged, "running", { now })).toBe("<running>◐");
			expect(stateMark(tagged, "waiting", { now, since: 0 })).toBe(`<warning>${GLYPH.waiting}`);
		}
		expect(stateMark(tagged, "done", { now: 100, since: 100 })).toMatch(/^<rgb .*>✓$/);
		expect(stateMark(tagged, "done", { now: 100 + MOTION.flashMs, since: 100 })).toBe("<success>✓");
		expect(markMoves("done", { now: 100 + MOTION.flashMs, since: 100 })).toBe(false);
		expect(markMoves("done", { now: 150, since: 100 })).toBe(true);

		expect(stateMark(tagged, "failed", { now: 100, since: 100 })).toMatch(/^<rgb .*>✗$/);
		expect(stateMark(tagged, "failed", { now: 100 + MOTION.flashMs, since: 100 })).toBe("<error>✗");
		expect(markMoves("failed", { now: 150, since: 100 })).toBe(true);
		expect(markMoves("failed", { now: 100 + MOTION.flashMs, since: 100 })).toBe(false);

		for (const state of ["running", "waiting", "done", "failed"] as const) expect(markMoves(state)).toBe(false);
	});

	it("falls back to the token colour when the theme has no concrete colours", () => {
		const plain = { fg: tagged.fg };
		expect(stateMark(plain, "waiting", { now: 800 })).toBe(`<warning>${GLYPH.waiting}`);
		expect(stateMark(plain, "done", { now: 100, since: 100 })).toBe(`<success>${GLYPH.done}`);
		expect(stateMark(plain, "failed", { now: 100, since: 100 })).toBe(`<error>${GLYPH.failed}`);
	});
});

describe("the state light", () => {
	afterEach(() => animationClock.setReducedMotion(false));
	const light = (state: UiState, options = {}) => stateMark(tagged, state, { light: true, ...options });
	const frames = [...SPINNER.braille, ...SPINNER.phase];

	it("measures one cell wide", () => {
		expect(visibleWidth(LIGHT_GLYPH.running)).toBe(1);
		expect(LIGHT_GLYPH.running).toBe("◐");
		for (const state of states) expect(visibleWidth(LIGHT_GLYPH[state])).toBe(1);
		for (const frame of frames) expect(visibleWidth(frame)).toBe(1);
	});

	it("draws each settled state's own mark steady in its token: green ●, red ✗, muted ⊘, yellow ◇, dim ○", () => {
		for (const reduced of [true, false]) {
			animationClock.setReducedMotion(reduced);
			for (const now of [0, 1_234, 99_999]) {
				expect(light("pending", { now })).toBe("<dim>○");
				expect(light("done", { now, since: now - MOTION.flashMs })).toBe("<success>●");
				expect(light("failed", { now, since: now - MOTION.flashMs })).toBe("<error>✗");
				expect(light("stopped", { now })).toBe("<muted>⊘");
				expect(light("waiting", { now, since: 0 })).toBe("<warning>◇");
				expect(light("waiting", { now })).toBe("<warning>◇");
			}
		}
		expect(STATE_COLOR.done).toBe("success");
		expect(STATE_COLOR.stopped).toBe("muted");
	});

	it("steps a running light through SPINNER.phase (◐◓◑◒) every 120ms in the running colour, and holds ◐ in reduced motion", () => {
		animationClock.setReducedMotion(false);
		const frameMs = MOTION.spinnerMs;
		expect(frameMs).toBe(120);
		const steps = Array.from({ length: 4 }, (_, i) => light("running", { now: i * frameMs }));
		expect(steps).toEqual(["<running>◐", "<running>◓", "<running>◑", "<running>◒"]);
		expect(light("running", { now: 4 * frameMs })).toBe("<running>◐");
		expect(light("running", { now: 50 })).toBe("<running>◐");
		animationClock.setReducedMotion(true);
		for (let i = 0; i < 4; i++) expect(light("running", { now: i * frameMs })).toBe("<running>◐");
	});

	it("flares fresh done and failed lights once over flashMs (450ms) and settles to role colour", () => {
		animationClock.setReducedMotion(false);
		expect(light("done", { now: 100, since: 100 })).toMatch(/^<rgb .*>●$/);
		expect(light("done", { now: 100 + MOTION.flashMs, since: 100 })).toBe("<success>●");
		expect(light("done")).toBe("<success>●");
		expect(markMoves("done", { light: true, now: 150, since: 100 })).toBe(false);
		expect(lightMoves("done", { now: 150, since: 100 })).toBe(true);
		expect(lightMoves("done", { now: 100 + MOTION.flashMs, since: 100 })).toBe(false);

		expect(light("failed", { now: 100, since: 100 })).toMatch(/^<rgb .*>✗$/);
		expect(light("failed", { now: 100 + MOTION.flashMs, since: 100 })).toBe("<error>✗");
		expect(lightMoves("failed", { now: 150, since: 100 })).toBe(true);
		expect(lightMoves("failed", { now: 100 + MOTION.flashMs, since: 100 })).toBe(false);
	});

	it("moves only a running light on the clock without a since timestamp; others hold still", () => {
		animationClock.setReducedMotion(false);
		for (const state of states) expect(lightMoves(state)).toBe(state === "running");
		animationClock.setReducedMotion(true);
		for (const state of states) expect(lightMoves(state)).toBe(false);
	});

	it("steps moving outcome marks on the shared 120ms motion grid", () => {
		expect(MARK_FRAME_MS).toBe(MOTION.spinnerMs);
		expect(MARK_FRAME_MS).toBe(120);
	});
});
