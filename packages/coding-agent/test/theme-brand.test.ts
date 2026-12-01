import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const themeDir = join(import.meta.dirname, "../src/theme");
const themeFiles = readdirSync(themeDir).filter((file) => file.endsWith(".json"));

type ThemeFile = { name: string; appearance?: string; colors: Record<string, string | number> };

function luminance(hex: string): number {
	const channel = (index: number) => {
		const value = Number.parseInt(hex.slice(1 + index * 2, 3 + index * 2), 16) / 255;
		return value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4;
	};
	return 0.2126 * channel(0) + 0.7152 * channel(1) + 0.0722 * channel(2);
}

function contrast(a: string, b: string): number {
	const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
	return (hi + 0.05) / (lo + 0.05);
}

describe("theme brand ramp", () => {
	it("covers every theme file", () => {
		expect(themeFiles).toHaveLength(7);
	});

	for (const file of themeFiles) {
		it(`${file}: start, mid and end have 3:1 contrast against the terminal background`, () => {
			const theme = JSON.parse(readFileSync(join(themeDir, file), "utf8")) as ThemeFile;
			// Without a reported terminal background, themes assume black (dark) or white (light).
			const light = theme.appearance ? theme.appearance === "light" : theme.name.includes("light");
			const background = light ? "#ffffff" : "#000000";
			for (const token of ["brandStart", "brandMid", "brandEnd"]) {
				const value = theme.colors[token];
				expect(value, `${file} ${token}`).toBeDefined();
				// ANSI palette indexes follow the user's terminal palette: no fixed colour to measure.
				if (typeof value === "number") continue;
				expect(value).toMatch(/^#[0-9a-fA-F]{6}$/);
				expect(contrast(value, background), `${file} ${token} ${value}`).toBeGreaterThanOrEqual(3);
			}
		});
	}
});
