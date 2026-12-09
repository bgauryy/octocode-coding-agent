import { describe, expect, it, vi } from "vitest";
import type { PromptIO } from "../src/cli/plain-prompt.ts";
import { showFirstTimeSetup } from "../src/cli/startup-ui.ts";
import type { SettingsManager } from "../src/core/settings-manager.ts";

function script(answers: Array<string | undefined>): PromptIO {
	return { print: () => {}, ask: async () => answers.shift() };
}
function settings() {
	return {
		setTheme: vi.fn(),
		setEnableAnalytics: vi.fn(),
		flush: vi.fn(async () => {}),
	};
}

describe("first-time setup in the plain terminal", () => {
	it("saves the theme and the analytics answer", async () => {
		const s = settings();
		await showFirstTimeSetup(s as unknown as SettingsManager, script(["3", "2"]));
		expect(s.setTheme).toHaveBeenCalledWith("light");
		expect(s.setEnableAnalytics).toHaveBeenCalledWith(true);
		expect(s.flush).toHaveBeenCalled();
	});

	it("defaults to the system theme and no analytics on bare Enters", async () => {
		const s = settings();
		await showFirstTimeSetup(s as unknown as SettingsManager, script(["", ""]));
		expect(s.setTheme).toHaveBeenCalledWith("system");
		expect(s.setEnableAnalytics).toHaveBeenCalledWith(false);
	});

	it("saves nothing when cancelled at either step", async () => {
		for (const answers of [["q"], ["2", "q"], [undefined]]) {
			const s = settings();
			await showFirstTimeSetup(s as unknown as SettingsManager, script(answers));
			expect(s.setTheme).not.toHaveBeenCalled();
			expect(s.setEnableAnalytics).not.toHaveBeenCalled();
		}
	});
});
