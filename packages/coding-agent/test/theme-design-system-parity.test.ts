import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
	colorToRgb,
	GLYPH,
	indexedColor,
	LIGHT_GLYPH,
	MOTION,
	rgbToAnsi16,
	SPINNER,
	type UiState,
} from "@octocodeai/octocode-common/terminal-colors";
import { describe, expect, it } from "vitest";
import { STOPPED_COLOR } from "../src/octocode/render/types.ts";
import { activityBadge } from "../src/theme/page-kit.ts";
import { lightMoves, lightOf, STATE_COLOR, stateLight, stateMark } from "../src/theme/status.ts";
import { THEME_TOKENS } from "../src/theme/theme-tokens.ts";

const THEME_DIR = join(import.meta.dirname, "../src/theme");

describe("Design System 1:1 parity guard", () => {
	it("matches Rust state.rs outcome glyphs, state lights, phase spinner, and 120ms motion step", () => {
		const states: readonly UiState[] = ["pending", "running", "waiting", "done", "failed", "stopped"];
		expect(Object.fromEntries(states.map((s) => [s, GLYPH[s]]))).toEqual({
			pending: "○",
			running: "◐",
			waiting: "◇",
			done: "✓",
			failed: "✗",
			stopped: "⊘",
		});
		expect(LIGHT_GLYPH).toEqual({
			pending: "○",
			running: "◐",
			waiting: "◇",
			done: "●",
			failed: "✗",
			stopped: "⊘",
		});
		expect(SPINNER.phase).toEqual(["◐", "◓", "◑", "◒"]);
		expect(GLYPH.warning).toBe("▲");
		expect(MOTION.spinnerMs).toBe(120);
		expect(MOTION.flashMs).toBe(450);
	});

	it("unifies state marks, state lights, STOPPED_COLOR, and activityBadge onto STATE_COLOR", () => {
		expect(STATE_COLOR).toEqual({
			pending: "dim",
			running: "running",
			waiting: "warning",
			done: "success",
			failed: "error",
			stopped: "muted",
		});
		expect(STOPPED_COLOR).toBe("muted");
		for (const token of Object.values(STATE_COLOR)) {
			expect(token in THEME_TOKENS).toBe(true);
		}
		expect(activityBadge("working")).toEqual({
			glyph: "◐",
			word: "working",
			tone: "running",
			text: "◐ working",
		});
	});

	it("steps running lights through SPINNER.phase at 120ms in accent and flares done/failed for 450ms", () => {
		expect([0, 120, 240, 360, 480].map((now) => lightOf("running", { now, reducedMotion: false }))).toEqual([
			{ glyph: "◐", color: "running", ramp: 0 },
			{ glyph: "◓", color: "running", ramp: 0 },
			{ glyph: "◑", color: "running", ramp: 0 },
			{ glyph: "◒", color: "running", ramp: 0 },
			{ glyph: "◐", color: "running", ramp: 0 },
		]);
		expect(lightOf("running", { now: 120, reducedMotion: true })).toEqual({
			glyph: "◐",
			color: "running",
			ramp: 0,
		});

		expect(lightOf("failed", { since: 1_000, now: 1_000, reducedMotion: false }).ramp).toBeGreaterThan(0);
		expect(lightOf("failed", { since: 1_000, now: 1_500, reducedMotion: false }).ramp).toBe(0);
		expect(lightMoves("failed", { since: 1_000, now: 1_200, reducedMotion: false })).toBe(true);
		expect(lightMoves("failed", { since: 1_000, now: 1_450, reducedMotion: false })).toBe(false);

		const styledCalls: Array<{ text: string; fg: unknown }> = [];
		const mockTheme = {
			appearance: "dark" as const,
			colors: {
				error: { kind: "rgb" as const, r: 255, g: 107, b: 107 },
				success: { kind: "rgb" as const, r: 86, g: 211, b: 100 },
			},
			fg: (color: string, text: string) => `<${color}:${text}>`,
			style: (text: string, opts: { fg?: unknown }) => {
				styledCalls.push({ text, fg: opts.fg });
				return `<glow:${text}>`;
			},
		};
		expect(stateLight(mockTheme, "failed", { since: 0, now: 0, reducedMotion: false })).toBe("<glow:✗>");
		expect(stateMark(mockTheme, "failed", { since: 0, now: 0, reducedMotion: false })).toBe("<glow:✗>");
		expect(styledCalls).toHaveLength(2);
	});

	it("keeps octocode-ansi within 0..15 ANSI indices (except 203 red for 4.5:1 WCAG AA, degrading to 9) and removes unused vars", () => {
		const ansi = JSON.parse(readFileSync(join(THEME_DIR, "octocode-ansi.json"), "utf8")) as {
			colors: Record<string, number | string>;
		};
		// Pure xterm ANSI 9 (#ff0000) has max sRGB luminance 0.2126 -> 4.17:1 on #1e1e1e (< 4.5:1 WCAG AA in theme-contrast.test.ts).
		// `error` and `toolDiffRemoved` therefore use 203 (#ff5f5f, >= 4.5:1) and map cleanly to ANSI 9 in 16-color mode.
		expect(rgbToAnsi16(colorToRgb(indexedColor(203)))).toBe(9);
		for (const [token, value] of Object.entries(ansi.colors)) {
			if (typeof value === "number") {
				if (token === "error" || token === "toolDiffRemoved") {
					expect(value).toBe(203);
				} else {
					expect(value, `octocode-ansi.${token} must fit 16-color palette 0..15`).toBeGreaterThanOrEqual(0);
					expect(value, `octocode-ansi.${token} must fit 16-color palette 0..15`).toBeLessThanOrEqual(15);
				}
			}
		}
		for (const file of ["octocode-dark.json", "octocode-colorblind.json"]) {
			const parsed = JSON.parse(readFileSync(join(THEME_DIR, file), "utf8")) as {
				vars: Record<string, string>;
				colors: Record<string, string>;
			};
			const referenced = new Set(Object.values(parsed.colors));
			for (const varName of Object.keys(parsed.vars)) {
				expect(referenced.has(varName), `${file} vars.${varName} is unused`).toBe(true);
			}
		}
	});

	it("leaks zero raw state glyphs into src/theme/*.ts runtime code", () => {
		const forbidden = /[○◐◓◑◒◇●✓✗⊘⏺◉⊗◼⚠▲]/u;
		const files = readdirSync(THEME_DIR).filter((name) => name.endsWith(".ts"));
		for (const file of files) {
			const source = readFileSync(join(THEME_DIR, file), "utf8");
			// Strip block and line comments before scanning runtime expressions/strings.
			const codeOnly = source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
			expect(codeOnly, `Raw state glyph leaked in src/theme/${file}`).not.toMatch(forbidden);
		}
	});
});
