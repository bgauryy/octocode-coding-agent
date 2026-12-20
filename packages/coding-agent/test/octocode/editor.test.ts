import { type EditorTheme, stripTerminalSequences, visibleWidth } from "@octocodeai/octocode-tui";
import { describe, expect, it, vi } from "vitest";
import { createStubTui } from "../../../tui/test/stub-tui.ts";
import { VirtualTerminal } from "../../../tui/test/virtual-terminal.ts";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { CustomEditor } from "../../src/theme/custom-editor.ts";
import {
	BOX_MIN_WIDTH,
	decorateEditor,
	hintText,
	labelledRule,
	promptLabel,
	registerEditor,
	withHint,
} from "../../src/octocode/ui/editor.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

const identity = (text: string): string => text;
const editorTheme: EditorTheme = {
	borderColor: identity,
	selectList: {
		selectedText: identity,
		description: identity,
		scrollInfo: identity,
		noMatch: identity,
	},
};

function terminal() {
	const vt = new VirtualTerminal(100, 30);
	const tui = createStubTui(vt);
	tui.requestRender = vi.fn();
	const input = (data: string) => vt.sendInput(data);
	tui.start();
	return { tui, input, keys: new KeybindingsManager() };
}

describe("registerEditor in terminal-client mode", () => {
	it("subscribes to permission.cycle client events and cleans up on shutdown", async () => {
		const fake = fakeHost();
		const cycle = vi.fn();
		const unsubscribe = vi.fn();
		let listener: ((event: { type: string }) => unknown) | undefined;
		const ctx = fakeCtx({ cwd: "/private/tmp/editor", mode: "terminal-client", hasUI: true });
		ctx.ui.onClientEvent = vi.fn((fn) => {
			listener = fn as (event: { type: string }) => unknown;
			return unsubscribe;
		});
		registerEditor(fake.api, { cycle });
		await fake.fire("session_start", {}, ctx);
		expect(ctx.ui.onClientEvent).toHaveBeenCalledOnce();
		listener?.({ type: "permission.cycle" });
		expect(cycle).toHaveBeenCalledWith(ctx);
		await fake.fire("session_shutdown", {}, ctx);
		expect(unsubscribe).toHaveBeenCalledOnce();
	});
});

describe("Octocode prompt box", () => {
	const CODES: Record<string, number> = { error: 31, accent: 35, muted: 90, dim: 2 };
	const tagged = { fg: (color: string, text: string) => `\x1b[${CODES[color] ?? 39}m${text}\x1b[39m` };
	const painted = (code: number, text: string) => `\x1b[${code}m${text}\x1b[39m`;
	const plain = (line: string) => stripTerminalSequences(line);
	function boxed(hint = { value: true }) {
		const { tui, input, keys } = terminal();
		const editor = decorateEditor(
			new CustomEditor(tui, editorTheme, keys, { embedWorkingStatus: true }),
			() => tagged,
			() => hint.value,
		);
		tui.setFocus(editor);
		return { editor, input, hint };
	}
	/** Column `x` of row `y` in the box at `width`, as a terminal reports a left click there. */
	const click = (editor: CustomEditor, x: number, y: number, width = 60) => {
		editor.handleMouse({ type: "press", button: "left", x, y, width, height: 10 } as never);
		return editor.handleMouse({ type: "click", button: "left", x, y, width, height: 10 } as never);
	};

	it("draws a closed box with the idle label and the hint while empty, every row exactly the width", () => {
		const { editor } = boxed();
		const lines = editor.render(80);
		const text = lines.map(plain);
		expect(text[0]).toMatch(/^╭── octocode ─+╮$/);
		expect(text[1]).toMatch(/^│ .*Ask about any code · \/ commands · @ files · ! shell +│$/);
		// The footer is the one home of the permission mode: the bottom border stays a plain rule.
		expect(text[2]).toMatch(/^╰─+╯$/);
		expect(text.map((line) => visibleWidth(line))).toEqual([80, 80, 80]);
		expect(lines[1]).toContain(painted(90, "Ask about any code").slice(0, -5));
	});

	it("shows the skills a word points to in the bottom rule while the cursor is on it, and clears it after", () => {
		const { tui, input, keys } = terminal();
		const editor = decorateEditor(
			new CustomEditor(tui, editorTheme, keys, { embedWorkingStatus: true }),
			() => tagged,
			() => false,
			(line, column) => (line.slice(0, column).endsWith("debug") ? "debug → octocode-debugging" : undefined),
		);
		tui.setFocus(editor);
		input("debug");
		expect(plain(editor.render(60).at(-1) ?? "")).toContain("debug → octocode-debugging");
		input(" ");
		expect(plain(editor.render(60).at(-1) ?? "")).toMatch(/^╰─+╯$/);
	});

	it("shows a passing note in the bottom rule over the word hint, then the plain rule again", async () => {
		const { showPromptNote, clearPromptNote } = await import("../../src/octocode/ui/prompt-note.ts");
		const { editor } = boxed({ value: false });
		showPromptNote("ctrl+c again to exit", 30);
		expect(plain(editor.render(60).at(-1) ?? "")).toMatch(/^╰── ctrl\+c again to exit ─+╯$/);
		await new Promise((resolve) => setTimeout(resolve, 60));
		expect(plain(editor.render(60).at(-1) ?? "")).toMatch(/^╰─+╯$/);
		showPromptNote("again", 1_000);
		clearPromptNote();
		expect(plain(editor.render(60).at(-1) ?? "")).toMatch(/^╰─+╯$/);
	});

	it("drops the hint on the first keystroke and keeps the typed text inside the box", () => {
		const { editor, input } = boxed();
		input("hello");
		const text = editor.render(60).map(plain);
		expect(text[1]).toMatch(/^│ hello +│$/);
		expect(text.join("\n")).not.toContain("Ask about any code");
	});

	it("keeps the accent border and uses Octocode’s colour for a ! command", () => {
		const { editor, input } = boxed();
		editor.borderColor = (text) => painted(36, text);
		const lines = editor.render(60);
		expect(lines[0].startsWith(painted(35, "╭─"))).toBe(true);
		expect(plain(lines[2])).toMatch(/^╰─+╯$/);
		input("!ls");
		expect(editor.render(60)[0].startsWith(painted(36, "╭─"))).toBe(true);
		expect(plain(editor.render(60)[0])).toMatch(/^╭── ! shell ─+╮$/);
	});

	it("names the ! modes in the top border instead of the idle label", () => {
		const theme = { fg: (_color: string, text: string) => text };
		expect(promptLabel("", theme)).toBe(" octocode ");
		expect(promptLabel("  !ls", theme)).toBe(" ! shell ");
		expect(promptLabel("!!ls", theme)).toBe(" !! shell · no context ");
	});

	it("gives the top border to Octocode’s working line during a run", () => {
		const { editor } = boxed();
		editor.setWorkingStatusIndicator({ renderInBorder: () => "Working", renderSpinnerInBorder: () => "⠋" });
		const top = plain(editor.render(60)[0]);
		expect(top).toMatch(/^╭─── Working ─+╮$/);
		expect(top).not.toContain("octocode");
		editor.setWorkingStatusIndicator(undefined);
		expect(plain(editor.render(60)[0])).toContain(" octocode ");
	});

	it("places the cursor where a click lands inside the box", () => {
		const { editor, input } = boxed();
		input("hello world");
		editor.render(60);
		click(editor, 2 + 3, 1);
		input("X");
		expect(editor.getText()).toBe("helXlo world");
	});

	it.each([
		{ where: "the left border", x: 0, expected: "Xhello world" },
		{ where: "the left padding", x: 1, expected: "Xhello world" },
		{ where: "the first text column", x: 2, expected: "Xhello world" },
		{ where: "the right border", x: 59, expected: "hello worldX" },
	])("places the cursor at the nearest text column for a click on $where", ({ x, expected }) => {
		const { editor, input } = boxed();
		input("hello world");
		editor.render(60);
		click(editor, x, 1);
		input("X");
		expect(editor.getText()).toBe(expected);
	});

	it("shows the hint only while `hint()` holds (the conversation has not started)", () => {
		const { editor, hint } = boxed();
		expect(plain(editor.render(80)[1])).toContain("Ask about any code");
		hint.value = false;
		expect(plain(editor.render(80)[1])).toMatch(/^│ \S? +│$/);
	});

	it("keeps Octocode’s scroll indicators when the text overflows", () => {
		const { editor } = boxed();
		editor.setText(Array.from({ length: 20 }, (_, line) => `line ${line}`).join("\n"));
		const text = editor.render(60).map(plain);
		expect(text[0].startsWith("╭─")).toBe(true);
		expect(text[0]).toContain("↑");
		expect(text[0]).not.toContain("octocode");
		expect(text.every((line) => visibleWidth(line) === 60)).toBe(true);
	});

	it("steps aside below the minimum width: Octocode’s plain rules, no labels, no hint", () => {
		const { editor } = boxed();
		const text = editor.render(BOX_MIN_WIDTH - 1).map(plain);
		expect(text[0]).toBe("─".repeat(BOX_MIN_WIDTH - 1));
		expect(text.join("")).not.toMatch(/[╭│╰]|octocode|Ask/);
	});

	it("boxes from the minimum width up, every row exactly the width", () => {
		const { editor, input } = boxed();
		for (const width of [BOX_MIN_WIDTH, 40]) {
			const text = editor.render(width).map(plain);
			expect(text[0].startsWith("╭─")).toBe(true);
			expect(text.every((line) => visibleWidth(line) === width)).toBe(true);
		}
		input("a prompt long enough to wrap inside the narrow box");
		const text = editor.render(BOX_MIN_WIDTH).map(plain);
		expect(text.length).toBeGreaterThan(3);
		expect(text.every((line) => visibleWidth(line) === BOX_MIN_WIDTH)).toBe(true);
	});

	it("shortens the hint part by part and keeps labels inside the rule", () => {
		expect(hintText(200)).toBe("Ask about any code · / commands · @ files · ! shell");
		expect(hintText(40)).toBe("Ask about any code · / commands");
		expect(plain(hintText(10))).toBe("Ask about…");
		expect(labelledRule(20, " left ", " right ", (text) => text)).toBe("─ left ───── right ─");
		expect(visibleWidth(labelledRule(10, " a long label ", " right ", (text) => text))).toBe(10);
		expect(withHint("ab   ", 5, tagged as never)).toBe("ab   ");
	});
});
