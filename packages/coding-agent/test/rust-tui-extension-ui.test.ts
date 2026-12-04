import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import type { AutocompleteProvider } from "@octocodeai/octocode-tui";
import { describe, expect, it } from "vitest";
import { createExtensionUi } from "../src/modes/rust-tui/extension-ui.ts";

function harness() {
	const sent: TerminalHostFrame[] = [];
	const ui = createExtensionUi({ send: (frame) => sent.push(frame), keybindings: () => ({}) as never });
	return { sent, ui, types: () => sent.map((frame) => frame.type) };
}

const flush = () => new Promise<void>((resolve) => queueMicrotask(resolve));

describe("ui.custom over the bridge", () => {
	it("opens a panel with the component's rows, forwards keys, re-renders and closes on done", async () => {
		const { sent, ui } = harness();
		let rows = ["one"];
		const widths: number[] = [];
		let disposed = 0;
		let finish: ((value: string) => void) | undefined;
		const result = ui.members.custom<string>((_tui, _theme, _kb, done) => {
			finish = done;
			return {
				render: (width: number) => {
					widths.push(width);
					return rows;
				},
				handleInput: (data: string) => {
					if (data === "\x1b") done("closed");
					else rows = [`key ${JSON.stringify(data)}`];
				},
				invalidate: () => {},
				dispose: () => disposed++,
			};
		});
		await flush();
		const open = sent.find((frame) => frame.type === "panel.open");
		expect(open).toMatchObject({ type: "panel.open", lines: ["one"] });
		const id = (open as { id: string }).id;

		await ui.handle({ type: "panel.key", id, data: "a" });
		expect(sent.at(-1)).toEqual({ type: "panel.lines", id, lines: ['key "a"'] });

		await ui.handle({ type: "panel.size", id, width: 100, height: 30 });
		expect(widths.at(-1)).toBe(100);

		await ui.handle({ type: "panel.key", id, data: "\x1b" });
		expect(await result).toBe("closed");
		expect(sent.at(-1)).toEqual({ type: "panel.close", id });
		expect(disposed).toBe(1);
		expect(finish).toBeDefined();
		// A key for a closed panel does nothing.
		await ui.handle({ type: "panel.key", id, data: "x" });
		expect(sent.at(-1)).toEqual({ type: "panel.close", id });
	});

	it("resolves undefined and sends nothing when the component closes itself while it is built", async () => {
		const { sent, ui } = harness();
		const result = await ui.members.custom<string>((_tui, _theme, _kb, done) => {
			done("early");
			return { render: () => [], invalidate: () => {} };
		});
		expect(result).toBe("early");
		expect(sent).toEqual([]);
	});

	it("a render requested by the component reaches the client once per tick", async () => {
		const { sent, ui } = harness();
		let rows = ["a"];
		let request: (() => void) | undefined;
		void ui.members.custom<void>((tui) => {
			request = () => tui.requestRender();
			return { render: () => rows, invalidate: () => {} };
		});
		await flush();
		rows = ["b"];
		request?.();
		request?.();
		await flush();
		expect(sent.filter((frame) => frame.type === "panel.lines")).toHaveLength(1);
	});

	it("reset closes open panels with no result", async () => {
		const { sent, ui } = harness();
		const result = ui.members.custom<string>(() => ({ render: () => ["x"], invalidate: () => {} }));
		await flush();
		ui.reset();
		expect(await result).toBeUndefined();
		expect(sent.at(-1)).toMatchObject({ type: "panel.close" });
	});
});

describe("onTerminalInput over the bridge", () => {
	it("asks the client for keys while a listener exists and delivers them (Esc cancels)", async () => {
		const { sent, ui } = harness();
		const heard: string[] = [];
		const stop = ui.members.onTerminalInput((data) => {
			heard.push(data);
			return undefined;
		});
		expect(sent).toEqual([{ type: "input.watch", on: true }]);
		await ui.handle({ type: "input.key", data: "\x1b" });
		expect(heard).toEqual(["\x1b"]);
		const other = ui.members.onTerminalInput(() => undefined);
		expect(sent).toHaveLength(1);
		stop();
		expect(sent).toHaveLength(1);
		other();
		expect(sent.at(-1)).toEqual({ type: "input.watch", on: false });
	});
});

describe("prompt editor hooks over the bridge", () => {
	it("completes through the composed provider and sends each row as an insertion", async () => {
		const { sent, ui } = harness();
		expect(sent).toEqual([]);
		ui.members.addAutocompleteProvider((base) => {
			const provider: AutocompleteProvider = {
				getSuggestions: async (lines, line, col, options) =>
					options.force && lines[0]?.startsWith("!")
						? {
								prefix: (lines[line] ?? "").slice(0, col).split(" ").pop() ?? "",
								items: [
									{ value: "status", label: "status", description: "Show the tree" },
									{ value: "stash", label: "stash" },
								],
							}
						: base.getSuggestions(lines, line, col, options),
				applyCompletion: (lines, line, col, item, prefix) => {
					const text = lines[line] ?? "";
					const before = text.slice(0, col - prefix.length);
					return {
						lines: [`${before}${item.value} ${text.slice(col)}`],
						cursorLine: line,
						cursorCol: before.length + item.value.length + 1,
					};
				},
			};
			return provider;
		});
		expect(sent).toEqual([{ type: "editor.watch", change: false, complete: true }]);
		await ui.handle({ type: "editor.complete", id: "c1", text: "!git sta", cursor: 8 });
		expect(sent.at(-1)).toEqual({
			type: "editor.completions",
			id: "c1",
			prefix: "sta",
			items: [
				{ label: "status", insert: "status ", description: "Show the tree" },
				{ label: "stash", insert: "stash " },
			],
		});
		// Not a shell line: the base provider has nothing, so the client falls back to its own list.
		await ui.handle({ type: "editor.complete", id: "c2", text: "hello", cursor: 5 });
		expect(sent.at(-1)).toEqual({ type: "editor.completions", id: "c2", prefix: "", items: [] });
	});

	it("a provider that throws offers nothing", async () => {
		const { sent, ui } = harness();
		ui.members.addAutocompleteProvider(() => ({
			getSuggestions: async () => {
				throw new Error("boom");
			},
			applyCompletion: (lines, line, col) => ({ lines, cursorLine: line, cursorCol: col }),
		}));
		await ui.handle({ type: "editor.complete", id: "c1", text: "!x", cursor: 2 });
		expect(sent.at(-1)).toEqual({ type: "editor.completions", id: "c1", prefix: "", items: [] });
	});

	it("reports changes only while a listener exists, and sets and clears ghost text", async () => {
		const { sent, ui } = harness();
		const seen: string[] = [];
		const stop = ui.members.onEditorChange((text) => seen.push(text));
		expect(sent).toEqual([{ type: "editor.watch", change: true, complete: false }]);
		await ui.handle({ type: "editor.change", text: "!ls", cursor: 3 });
		expect(seen).toEqual(["!ls"]);
		ui.members.setEditorSuggestion("!ls -la");
		expect(sent.at(-1)).toEqual({ type: "editor.suggestion", text: "!ls -la" });
		ui.members.setEditorSuggestion(undefined);
		expect(sent.at(-1)).toEqual({ type: "editor.suggestion" });
		stop();
		expect(sent.at(-1)).toEqual({ type: "editor.watch", change: false, complete: false });
	});
});
