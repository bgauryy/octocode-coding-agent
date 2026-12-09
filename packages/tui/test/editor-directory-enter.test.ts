import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Editor } from "../src/components/editor.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { defaultEditorTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

/** An editor whose `/path` tokens complete to one directory and one file. */
function createEditor() {
	const editor = new Editor(new TuiMainScreen(new VirtualTerminal(80, 24)), defaultEditorTheme);
	const submitted: string[] = [];
	editor.onSubmit = (text) => submitted.push(text);
	editor.setAutocompleteProvider({
		getSuggestions: async (lines, cursorLine, cursorCol) => {
			const token = /\/\S*$/.exec((lines[cursorLine] ?? "").slice(0, cursorCol))?.[0];
			if (!token) return null;
			const items =
				token === "/tmp/sub/"
					? [{ value: "/tmp/sub/a.ts", label: "a.ts" }]
					: [
							{ value: "/tmp/sub/", label: "sub/", kind: "directory" as const },
							{ value: "/tmp/file.ts", label: "file.ts" },
						];
			return { prefix: token, items };
		},
		applyCompletion: (lines, cursorLine, cursorCol, item, prefix) => {
			const line = lines[cursorLine] ?? "";
			const next = line.slice(0, cursorCol - prefix.length) + item.value + line.slice(cursorCol);
			return { lines: [next], cursorLine, cursorCol: cursorCol - prefix.length + item.value.length };
		},
	});
	return { editor, submitted };
}

const type = async (editor: Editor, text: string) => {
	for (const char of text) editor.handleInput(char);
	await settle();
};

describe("Enter in a path list", () => {
	it("opens a directory instead of submitting", async () => {
		const { editor, submitted } = createEditor();
		await type(editor, "/import /tmp/");
		assert.ok(editor.isShowingAutocomplete());
		editor.handleInput("\r");
		await settle();
		assert.deepEqual(submitted, []);
		assert.equal(editor.getText(), "/import /tmp/sub/");
	});

	it("inserts an absolute path typed mid-prompt without submitting", async () => {
		const { editor, submitted } = createEditor();
		await type(editor, "read /tmp/");
		editor.handleInput("\x1b[B"); // the file row
		editor.handleInput("\r");
		await settle();
		assert.deepEqual(submitted, []);
		assert.equal(editor.getText(), "read /tmp/file.ts");
	});
});
