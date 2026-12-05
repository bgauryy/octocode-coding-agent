import { setKeybindings, TuiMainScreen } from "@octocodeai/octocode-tui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defaultEditorTheme } from "../../../tui/test/test-themes.ts";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { clearEditor } from "../../src/modes/interactive/interactive-mode/display.ts";
import { handleCtrlC } from "../../src/modes/interactive/interactive-mode/lifecycle.ts";
import { createUiStore } from "../../src/modes/interactive/state/store.ts";
import { promptNoteStore } from "../../src/octocode/ui/prompt-note.ts";
import { CustomEditor } from "../../src/theme/custom-editor.ts";

afterEach(() => setKeybindings(new KeybindingsManager()));
const settle = () => new Promise((resolve) => setTimeout(resolve, 100));

function setup(session: Record<string, boolean> = {}) {
	const keybindings = new KeybindingsManager();
	setKeybindings(keybindings);
	const editor = new CustomEditor(new TuiMainScreen(new VirtualTerminal()), defaultEditorTheme, keybindings);
	const shutdown = vi.fn();
	const host = {
		defaultEditor: editor,
		editor,
		uiStore: createUiStore(),
		session: { isStreaming: false, isBashRunning: false, isCompacting: false, ...session },
		ui: { requestRender: vi.fn() },
		shutdown,
		clearEditor: () => clearEditor({ editor, ui: { requestRender: vi.fn() } } as never),
	};
	editor.onAction("app.clear", () => handleCtrlC(host as never));
	return { editor, host, shutdown };
}

describe("Ctrl+C on the prompt", () => {
	it("keeps a cleared multi-line draft recoverable with Up and says so", () => {
		const { editor, shutdown } = setup();
		for (const ch of "first line") editor.handleInput(ch);
		editor.handleInput("\x1b[13;2u"); // shift+enter
		for (const ch of "second line") editor.handleInput(ch);
		const draft = editor.getText();
		expect(draft).toBe("first line\nsecond line");

		editor.handleInput("\x03");
		expect(editor.getText()).toBe("");
		expect(promptNoteStore.getState().text).toContain("restores");
		expect(shutdown).not.toHaveBeenCalled();

		editor.handleInput("\x1b[A");
		expect(editor.getText()).toBe(draft);
	});

	it("closes an open suggestion list first and leaves the text and the exit window alone", async () => {
		const { editor, shutdown } = setup();
		editor.setAutocompleteProvider({
			getSuggestions: async () => ({ prefix: "@", items: [{ value: "@a", label: "a", kind: "file" }] }),
			applyCompletion: (lines, cursorLine, cursorCol) => ({ lines, cursorLine, cursorCol }),
		});
		editor.handleInput("@");
		editor.handleInput("a");
		await settle();
		expect(editor.isShowingAutocomplete()).toBe(true);

		editor.handleInput("\x03");
		expect(editor.isShowingAutocomplete()).toBe(false);
		expect(editor.getText()).toBe("@a");

		// The list press was no first press: this one clears, it does not exit.
		editor.handleInput("\x03");
		expect(editor.getText()).toBe("");
		expect(shutdown).not.toHaveBeenCalled();
	});
});
