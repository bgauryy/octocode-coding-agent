import { setKeybindings } from "@octocodeai/octocode-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { createLiveSettingsSelector } from "../src/modes/interactive/interactive-mode/settings-selector.ts";
import { initTheme } from "../src/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

type Host = Parameters<typeof createLiveSettingsSelector>[0];

function liveSelector(settings: { requestsPerMinute?: number }, workspace?: { requestsPerMinute?: number }) {
	const settingsManager = SettingsManager.inMemory(settings);
	if (workspace) vi.spyOn(settingsManager, "getProjectSettings").mockReturnValue(workspace);
	if (workspace?.requestsPerMinute !== undefined)
		vi.spyOn(settingsManager, "getRequestsPerMinute").mockReturnValue(workspace.requestsPerMinute);
	const setter = vi.spyOn(settingsManager, "setRequestsPerMinute").mockImplementation(() => undefined);
	const host = {
		settingsManager,
		session: {
			model: undefined,
			modelRuntime: { getAvailableSnapshot: () => [] },
			steeringMode: "all",
			followUpMode: "all",
		},
		uiStore: { getState: () => ({ view: { hideThinking: false } }) },
		themeController: { getThemeSelection: () => "dark", getTerminalTheme: () => "dark" },
		ui: { mode: "regular", requestRender: () => undefined },
	} as unknown as Host;
	const list = createLiveSettingsSelector(host, () => undefined).getSettingsList();
	for (const character of "Requests per minute") list.handleInput(character);
	return { list, setter };
}

describe("live /settings request limit", () => {
	beforeAll(() => {
		initTheme("dark");
		setKeybindings(new KeybindingsManager());
	});

	it("shows the effective value and the default, and saves a chosen value to the global file", () => {
		const { list, setter } = liveSelector({ requestsPerMinute: 30 });
		const screen = stripAnsi(list.render(120).join("\n"));
		expect(screen).toContain("30");
		expect(screen).toContain("default 20");
		list.handleInput("\r");
		expect(setter).toHaveBeenCalledWith("global", 60);
	});

	it("saves to the workspace file when the workspace sets the shown value", () => {
		const { list, setter } = liveSelector({ requestsPerMinute: 30 }, { requestsPerMinute: 10 });
		expect(stripAnsi(list.render(120).join("\n"))).toContain("10");
		list.handleInput("\r");
		expect(setter).toHaveBeenCalledWith("project", 20);
	});

	it("cycles on from the default 20 and shows 0 as off", () => {
		const { list, setter } = liveSelector({ requestsPerMinute: 20 });
		expect(stripAnsi(list.render(120).join("\n"))).toContain("20");
		list.handleInput("\r");
		expect(setter).toHaveBeenLastCalledWith("global", 30);
		const off = liveSelector({ requestsPerMinute: 0 });
		expect(stripAnsi(off.list.render(120).join("\n"))).toContain("off");
	});
});
