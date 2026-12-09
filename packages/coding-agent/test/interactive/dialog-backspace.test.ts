import { setKeybindings, setKittyProtocolActive, type TUI } from "@octocodeai/octocode-tui";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { DialogSelectorComponent } from "../../src/modes/rust-tui/host/components/dialog-selector.ts";
import { initTheme } from "../../src/theme/theme.ts";

beforeEach(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});
afterEach(() => setKittyProtocolActive(false));

describe("Backspace in a dialog's typed message", () => {
	it.each([
		["legacy DEL", "\x7f", false],
		["kitty CSI-u", "\x1b[127u", true],
	])("%s removes the last character", (_name, backspace, kitty) => {
		setKittyProtocolActive(kitty);
		const submit = vi.fn();
		const tui = { requestRender: vi.fn() } as unknown as TUI;
		const view = new DialogSelectorComponent("Choose", ["one", "two"], vi.fn(), vi.fn(), {
			tui,
			onSubmitText: submit,
		});
		for (const char of "ab") view.handleInput(char);
		view.handleInput(backspace);
		view.handleInput("\r");
		expect(submit).toHaveBeenCalledWith("a");
	});
});
