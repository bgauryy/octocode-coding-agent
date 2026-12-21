import { describe, expect, it } from "vitest";
import {
	DARK_THEME_TOKENS,
	LIGHT_THEME_TOKENS,
	SEMANTIC_STATE_TOKENS,
	SEMANTIC_UI_STATES,
	formatThemeTokensCss,
	normalizeSemanticUiState,
	semanticStateToken,
} from "../src/index.ts";

describe("design-tokens contract", () => {
	it("defines all 6 canonical semantic UI states with distinct Unicode and 7-bit ASCII glyphs", () => {
		expect(SEMANTIC_UI_STATES).toEqual(["pending", "running", "done", "stopped", "failed", "not-run"]);

		const unicodeGlyphs = new Set<string>();
		const asciiGlyphs = new Set<string>();
		for (const state of SEMANTIC_UI_STATES) {
			const token = SEMANTIC_STATE_TOKENS[state];
			expect(token.state).toBe(state);
			expect(token.className).toBe(`status-${state}`);
			expect(token.cssVar).toBe(`--state-${state}`);
			expect(token.label.length).toBeGreaterThan(0);
			// Every ASCII glyph must be 7-bit printable ASCII.
			expect(/^[\x21-\x7e]+$/.test(token.asciiGlyph)).toBe(true);
			unicodeGlyphs.add(token.glyph);
			asciiGlyphs.add(token.asciiGlyph);
		}
		expect(unicodeGlyphs.size).toBe(SEMANTIC_UI_STATES.length);
		expect(asciiGlyphs.size).toBe(SEMANTIC_UI_STATES.length);

		expect(SEMANTIC_STATE_TOKENS.pending).toMatchObject({ glyph: "○", asciiGlyph: "o", className: "status-pending" });
		expect(SEMANTIC_STATE_TOKENS.running).toMatchObject({ glyph: "◐", asciiGlyph: "*", className: "status-running" });
		expect(SEMANTIC_STATE_TOKENS.done).toMatchObject({ glyph: "✓", asciiGlyph: "+", className: "status-done" });
		expect(SEMANTIC_STATE_TOKENS.stopped).toMatchObject({ glyph: "■", asciiGlyph: "x", className: "status-stopped" });
		expect(SEMANTIC_STATE_TOKENS.failed).toMatchObject({ glyph: "✗", asciiGlyph: "!", className: "status-failed" });
		expect(SEMANTIC_STATE_TOKENS["not-run"]).toMatchObject({
			glyph: "◌",
			asciiGlyph: ".",
			className: "status-not-run",
		});
	});

	it("normalizes raw and aliased status strings to canonical semantic states", () => {
		expect(normalizeSemanticUiState("not run")).toBe("not-run");
		expect(normalizeSemanticUiState("NOT_RUN")).toBe("not-run");
		expect(normalizeSemanticUiState("skipped")).toBe("not-run");
		expect(normalizeSemanticUiState("completed")).toBe("done");
		expect(normalizeSemanticUiState("aborted")).toBe("stopped");
		expect(normalizeSemanticUiState("error")).toBe("failed");
		expect(normalizeSemanticUiState("ongoing")).toBe("running");
		expect(normalizeSemanticUiState("unknown-future-state")).toBe("pending");

		expect(semanticStateToken("not run").className).toBe("status-not-run");
		expect(semanticStateToken("stopped").glyph).toBe("■");
	});

	it("exports matching light and dark theme token palettes and formats CSS custom properties", () => {
		expect(LIGHT_THEME_TOKENS.colorScheme).toBe("light");
		expect(DARK_THEME_TOKENS.colorScheme).toBe("dark");
		expect(Object.keys(LIGHT_THEME_TOKENS.vars).sort()).toEqual(Object.keys(DARK_THEME_TOKENS.vars).sort());

		const lightCss = formatThemeTokensCss(LIGHT_THEME_TOKENS);
		const darkCss = formatThemeTokensCss(DARK_THEME_TOKENS);
		expect(lightCss).toContain("color-scheme: light;");
		expect(lightCss).toContain("--bg: #f6f8fa;");
		expect(darkCss).toContain("color-scheme: dark;");
		expect(darkCss).toContain("--bg: #0d1117;");
	});
});
