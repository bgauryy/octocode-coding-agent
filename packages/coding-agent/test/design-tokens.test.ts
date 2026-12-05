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
 * Every token in THEME_TOKENS must have a row in DESIGN.md. This test fails when a token is added
 * to the source without a corresponding documentation row, keeping the design contract in sync.
 */

describe("DESIGN.md token coverage", () => {
	const designPath = path.resolve(__dirname, "../docs/DESIGN.md");
	const design = fs.readFileSync(designPath, "utf-8");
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
		for (const section of ["Color tokens", "Glyph contract", "Motion contract", "Layout", "Interaction contract"]) {
			expect(design).toContain(section);
		}
	});

	it("documents all LIGHT_GLYPH states with their source values in table rows", () => {
		for (const [state, glyph] of Object.entries(LIGHT_GLYPH)) {
			// Table row: | `glyph` | `ascii` | state | ... |
			const rowPattern = new RegExp("\\|\\s*`" + escapeRegex(glyph) + "`\\s*\\|[^|]*\\|\\s*" + state + "\\s*\\|");
			expect(design, `LIGHT_GLYPH ${state} (${glyph}) in a table row`).toMatch(rowPattern);
		}
	});

	it("documents all GLYPH states with their source values in table rows", () => {
		for (const state of ["pending", "running", "waiting", "done", "failed", "stopped"] as const) {
			const glyph = GLYPH[state];
			const rowPattern = new RegExp("\\|\\s*`" + escapeRegex(glyph) + "`\\s*\\|[^|]*\\|\\s*" + state + "\\s*\\|");
			expect(design, `GLYPH ${state} (${glyph}) in a table row`).toMatch(rowPattern);
		}
	});

	it("documents all motion timings with their source values", () => {
		for (const [timing, value] of Object.entries(MOTION)) {
			expect(design).toContain(`\`${timing}\``);
			expect(design).toContain(`${value}ms`);
		}
	});
});
