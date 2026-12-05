import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Editor } from "../src/components/editor.ts";
import { StdinBuffer } from "../src/stdin-buffer.ts";
import { TuiMainScreen } from "../src/tui-main-screen.ts";
import { defaultEditorTheme } from "./test-themes.ts";
import { VirtualTerminal } from "./virtual-terminal.ts";

const MEGABYTE_TEXT = Array.from({ length: 20_000 }, (_, i) => `line ${i} ${"x".repeat(40)}`).join("\n");

describe("a 1 MB bracketed paste", () => {
	it("arrives whole through the stdin buffer in 64 KB reads and lands in the editor unchanged and quickly", () => {
		assert.ok(MEGABYTE_TEXT.length > 900_000);
		const editor = new Editor(new TuiMainScreen(new VirtualTerminal(80, 24)), defaultEditorTheme);
		const buffer = new StdinBuffer({ escapeTimeout: 10, pasteTimeout: 1000 });
		buffer.on("paste", (content: string) => editor.handleInput(`\x1b[200~${content}\x1b[201~`));
		buffer.on("data", (key: string) => editor.handleInput(key));

		const wire = `\x1b[200~${MEGABYTE_TEXT}\x1b[201~`;
		const started = performance.now();
		for (let offset = 0; offset < wire.length; offset += 65_536) buffer.process(wire.slice(offset, offset + 65_536));
		const elapsed = performance.now() - started;

		assert.equal(editor.getExpandedText(), MEGABYTE_TEXT);
		assert.ok(elapsed < 3000, `took ${elapsed} ms`);
	});
});
