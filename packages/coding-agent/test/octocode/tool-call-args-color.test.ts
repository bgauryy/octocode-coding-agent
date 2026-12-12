import { beforeAll, describe, expect, it } from "vitest";
import { formatToolCallWithArgs } from "../../src/core/tools/render-utils.ts";
import { installMcpRenderPort } from "../../src/octocode/mcp-host/render.ts";
import { initTheme, theme } from "../../src/theme/theme.ts";
import { stripAnsi } from "../../src/utils/ansi.ts";

const paint = (token: Parameters<typeof theme.fg>[0], text: string) => theme.fg(token, text);

describe("call arguments are coloured like JSON", () => {
	beforeAll(() => {
		initTheme("dark");
		installMcpRenderPort();
	});

	it("colours keys, strings, numbers and punctuation of an expanded value", () => {
		const out = formatToolCallWithArgs("tool", { filter: { name: "abc", limit: 5 } }, theme, true);
		expect(out).toContain(paint("syntaxVariable", '"name"'));
		expect(out).toContain(paint("syntaxString", '"abc"'));
		expect(out).toContain(paint("syntaxNumber", "5"));
		expect(out).toContain(paint("syntaxPunctuation", "{"));
		expect(stripAnsi(out)).toContain('"name": "abc"');
	});

	it("colours collapsed key=value pairs without changing their text", () => {
		const out = formatToolCallWithArgs("tool", { limit: 5, path: "src" }, theme, false);
		expect(out).toContain(paint("syntaxNumber", "5"));
		expect(out).toContain(paint("syntaxString", '"src"'));
		expect(stripAnsi(out)).toBe('tool limit=5 path="src"');
	});

	it("caps one expanded value near 4 KB with an ellipsis", () => {
		const big = { rows: Array.from({ length: 3000 }, (_, index) => `item-${index}`) };
		const shown = stripAnsi(formatToolCallWithArgs("tool", big, theme, true));
		// 4096 characters of value, plus the four-space continuation indent of each pretty-printed line.
		expect(shown.length).toBeLessThan(6000);
		expect(shown.endsWith("…")).toBe(true);
		const text = stripAnsi(formatToolCallWithArgs("tool", { body: "x".repeat(50_000) }, theme, true));
		expect(text.length).toBeLessThan(4300);
		expect(text).toContain("…");
	});
});
