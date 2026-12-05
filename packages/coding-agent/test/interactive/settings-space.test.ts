import { setKeybindings, setKittyProtocolActive } from "@octocodeai/octocode-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { SettingsListView } from "../../src/modes/interactive/components/settings-list-view.ts";
import { initTheme } from "../../src/theme/theme.ts";

beforeEach(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});
afterEach(() => setKittyProtocolActive(false));

describe("Space on a setting", () => {
	it.each([
		["legacy", " ", false],
		["kitty CSI-u", "\x1b[32u", true],
	])("%s changes the selected setting once", (_name, space, kitty) => {
		setKittyProtocolActive(kitty);
		const onChange = vi.fn();
		const items = [{ id: "a", label: "alpha", currentValue: "on", values: ["on", "off"] }];
		const list = new SettingsListView(items, 10, onChange, vi.fn(), { search: true });
		list.handleInput(space);
		expect(onChange).toHaveBeenCalledExactlyOnceWith("a", "off");
	});
});
