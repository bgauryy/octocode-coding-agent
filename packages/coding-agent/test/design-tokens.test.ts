import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { THEME_TOKENS } from "../src/theme/theme-tokens.ts";
import { GLYPH, LIGHT_GLYPH, MOTION } from "@octocodeai/octocode-common/terminal-colors";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function escapeRegex(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Every token in THEME_TOKENS must have a row in TOKENS.md. This test fails when a token is added
 * to the source without a corresponding documentation row, keeping the design contract in sync.
 */

describe("design page coverage", () => {
	const pages = path.resolve(__dirname, "../../../docs/terminal-design-system");
	const design = fs.readFileSync(path.join(pages, "TOKENS.md"), "utf-8");
	const components = fs.readFileSync(path.join(pages, "COMPONENTS.md"), "utf-8");
	const tokenNames = Object.keys(THEME_TOKENS);

	it("documents every theme token", () => {
		const missing = tokenNames.filter((name) => !design.includes(`\`${name}\``));
		expect(missing).toEqual([]);
	});

	it("documents every token in a table row", () => {
		const missing = tokenNames.filter((name) => {
			// Each token should appear as `tokenName` in a table row (between | pipes)
			const pattern = new RegExp("\\|\\s*\\`" + name + "\\`");
			return !pattern.test(design);
		});
		expect(missing).toEqual([]);
	});

	it("has the required sections", () => {
		for (const section of [
			"Semantic color tokens",
			"Unified state lights",
			"Glyphs and ASCII fallback",
			"Motion tokens",
		]) {
			expect(design).toContain(`## ${section}`);
		}
		for (const section of [
			"Page template",
			"Spacing and sizes",
			"Keyboard contract",
			"Mouse contract",
			"Flow indication",
		]) {
			expect(components).toContain(`### ${section}`);
		}
	});

	it("documents the light and the outcome mark of every state in one table row", () => {
		for (const state of ["pending", "running", "waiting", "done", "failed", "stopped"] as const) {
			// Table row: | State | `light` | `outcome` | ...
			const cells = [LIGHT_GLYPH[state], GLYPH[state]].map((glyph) => "`" + escapeRegex(glyph) + "`");
			const row = new RegExp("^\\|\\s*" + [state, ...cells].join("\\s*\\|\\s*") + "\\s*\\|", "im");
			expect(design, `${state} (${cells.join(" ")}) in a table row`).toMatch(row);
		}
	});

	it("documents all motion timings with their source values", () => {
		for (const [timing, value] of Object.entries(MOTION)) {
			const row = new RegExp("\\|\\s*`" + timing + "`\\s*\\|\\s*" + value + " ms\\s*\\|");
			expect(design, timing).toMatch(row);
		}
	});
});
