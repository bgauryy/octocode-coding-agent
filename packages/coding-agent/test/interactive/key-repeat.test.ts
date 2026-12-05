import { setKeybindings, setKittyProtocolActive, TuiMainScreen } from "@octocodeai/octocode-tui";
import { afterEach, describe, expect, it } from "vitest";
import { defaultEditorTheme } from "../../../tui/test/test-themes.ts";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { CustomEditor } from "../../src/theme/custom-editor.ts";

afterEach(() => {
	setKittyProtocolActive(false);
	setKeybindings(new KeybindingsManager());
});

describe("held keys (kitty repeat events)", () => {
	it("a held Escape or Ctrl+C is one press, not a burst of them", () => {
		setKittyProtocolActive(true);
		const keybindings = new KeybindingsManager();
		setKeybindings(keybindings);
		const editor = new CustomEditor(new TuiMainScreen(new VirtualTerminal()), defaultEditorTheme, keybindings);
		let escapes = 0;
		let clears = 0;
		editor.onEscape = () => escapes++;
		editor.onAction("app.clear", () => clears++);

		editor.handleInput("\x1b[27u");
		editor.handleInput("\x1b[27;1:2u");
		editor.handleInput("\x1b[27;1:2u");
		editor.handleInput("\x1b[99;5u");
		editor.handleInput("\x1b[99;5:2u");
		expect({ escapes, clears }).toEqual({ escapes: 1, clears: 1 });
	});
});

describe("held keys that edit", () => {
	it("a held Ctrl+D with text keeps deleting forward", () => {
		setKittyProtocolActive(true);
		const keybindings = new KeybindingsManager();
		setKeybindings(keybindings);
		const editor = new CustomEditor(new TuiMainScreen(new VirtualTerminal()), defaultEditorTheme, keybindings);
		editor.setText("abcd");
		editor.handleInput("\x1b[1;1H"); // home
		editor.handleInput("\x1b[100;5:2u");
		editor.handleInput("\x1b[100;5:2u");
		expect(editor.getText()).toBe("cd");
	});
});
