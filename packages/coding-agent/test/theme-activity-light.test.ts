import { activity } from "@octocodeai/octocode-projections";
import { animationClock } from "@octocodeai/octocode-common/terminal-colors";
import { visibleWidth } from "@octocodeai/octocode-common/terminal-width";
import { afterEach, describe, expect, it } from "vitest";
import { activityBadge } from "../src/theme/page-kit.ts";
import { activityMark, STATE_COLOR, stateLight, stateMark, type UiState } from "../src/theme/status.ts";
import { loadTheme } from "../src/theme/theme-loader.ts";

const tagged = (mode = "truecolor") => ({
	fg: (color: string, text: string) => `<${color}>${text}`,
	getColorMode: () => mode,
});
const states: UiState[] = ["pending", "running", "waiting", "done", "failed", "stopped"];
const strip = (text: string) => text.replace(/\x1b\[[0-9;]*m/g, "");

describe("activity lights", () => {
	afterEach(() => animationClock.setReducedMotion(false));

	it("are the running colour while working, yellow when waiting, green when done, red on failure, muted when stopped, dim when pending", () => {
		expect(STATE_COLOR).toEqual({
			running: "running",
			waiting: "warning",
			done: "success",
			failed: "error",
			stopped: "muted",
			pending: "dim",
		});
		expect(stateLight(tagged(), "running", { now: 0 })).toBe("<running>◐");
		expect(stateLight(tagged(), "waiting")).toBe("<warning>◇");
		expect(stateLight(tagged(), "done")).toBe("<success>●");
		expect(stateLight(tagged(), "failed")).toBe("<error>✗");
		expect(stateLight(tagged(), "stopped")).toBe("<muted>⊘");
		expect(stateLight(tagged(), "pending")).toBe("<dim>○");
	});

	it("draw each state's own glyph without colour (NO_COLOR), never one dot for all", () => {
		const none = tagged("none");
		const glyphs = states.map((state) => stateLight(none, state, { now: 0 }).replace(/^<\w+>/, ""));
		expect(new Set(glyphs).size).toBe(states.length);
		expect(glyphs).toEqual(["○", "◐", "◇", "●", "✗", "⊘"]);
		for (const glyph of glyphs) expect(visibleWidth(glyph)).toBe(1);

		expect(stateMark(none, "failed", { light: true, now: 0 })).toBe("<error>✗");
		expect(stateMark(none, "waiting", { light: true, now: 0, since: 0 })).toBe("<warning>◇");
		expect(
			[0, 120, 240, 360].map((now) => stateMark(none, "running", { light: true, now, reducedMotion: false })),
		).toEqual(["<running>◐", "<running>◓", "<running>◑", "<running>◒"]);
		animationClock.setReducedMotion(true);
		for (const now of [0, 120, 240, 1_234]) {
			expect(stateMark(none, "running", { light: true, now })).toBe("<running>◐");
		}
	});

	it("tell the states apart in a real theme without colour, as plain text", () => {
		const theme = loadTheme("octocode-dark", "none");
		const shown = states.map((state) => stateLight(theme, state, { now: 0 }));
		for (const mark of shown) expect(mark).not.toContain("\x1b[3");
		expect(new Set(shown.map(strip)).size).toBe(states.length);

		const coloured = loadTheme("octocode-dark", "16color");
		expect(strip(stateLight(coloured, "failed"))).toBe("✗");
		expect(strip(stateLight(coloured, "done"))).toBe("●");
		expect(strip(stateLight(coloured, "running", { now: 0 }))).toBe("◐");
		expect(stateLight(coloured, "failed")).not.toBe(stateLight(coloured, "done"));
		expect(stateLight(coloured, "waiting")).not.toBe(stateLight(coloured, "pending"));
	});

	it("say a word beside the light, loud only when it asks for attention", () => {
		animationClock.setReducedMotion(true);
		expect(activityMark(tagged(), activity({ awaiting: true }))).toBe("<warning>◇ <warning>needs you");
		expect(activityMark(tagged(), activity({ phase: { state: "failed", error: "x" } }))).toBe("<error>✗ <error>failed");
		expect(activityMark(tagged(), activity({ status: "retrying" }))).toBe("<running>◐ <muted>retrying");
		expect(activityMark(tagged(), activity({}))).toBe("<dim>○ <dim>idle");
		expect(activityMark(tagged(), activity({}), false)).toBe("<dim>○");
	});

	it("give pages a glyph and a word per activity, each glyph distinct", () => {
		const tones = ["working", "waiting", "error", "idle"] as const;
		const badges = tones.map((tone) => activityBadge(tone));
		expect(badges.map((badge) => badge.text)).toEqual(["◐ working", "◇ needs you", "✗ failed", "○ idle"]);
		expect(badges.map((badge) => badge.tone)).toEqual(["running", "warning", "error", "muted"]);
		expect(activityBadge("error", "stopped").text).toBe("✗ stopped");
		expect(() => activityBadge("nope" as never)).toThrow("Unknown activity");
	});
});
