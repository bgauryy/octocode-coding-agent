import { describe, expect, it } from "vitest";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { ClientThemeState } from "../src/modes/rust-tui/theme.ts";

const resolve = (theme: string) => new ClientThemeState("dark").resolve(SettingsManager.inMemory({ theme }));

describe("the client theme's palette tokens", () => {
	it("sends an ANSI-index theme's indices as they are, beside the hex fallback", () => {
		const theme = resolve("octocode-ansi");
		expect(theme.indexed).toMatchObject({ accent: 13, border: 8, error: 203 });
		expect(theme.colors.accent).toMatch(/^#[0-9a-f]{6}$/i);
		// A terminal-default token is not an index.
		expect(theme.indexed).not.toHaveProperty("text");
		expect(theme.defaults).toContain("text");
	});

	it("sends no indices for a theme of hex colours", () => {
		expect(resolve("dark").indexed).toBeUndefined();
	});
});
