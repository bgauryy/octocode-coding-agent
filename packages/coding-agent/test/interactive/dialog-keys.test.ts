import { setKeybindings, type Component, type TUI } from "@octocodeai/octocode-tui";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import { CommandSelectorComponent } from "../../src/modes/interactive/components/command-selector.ts";
import { DialogInputComponent } from "../../src/modes/interactive/components/dialog-input.ts";
import { DialogSelectorComponent } from "../../src/modes/interactive/components/dialog-selector.ts";
import { OAuthSelectorComponent } from "../../src/modes/interactive/components/oauth-selector.ts";
import { QueueListComponent } from "../../src/modes/interactive/components/queue-list.ts";
import { SearchableSelectorComponent } from "../../src/modes/interactive/components/searchable-selector.ts";
import { ThinkingSelectorComponent } from "../../src/modes/interactive/components/thinking-selector.ts";
import { UserMessageSelectorComponent } from "../../src/modes/interactive/components/user-message-selector.ts";
import { initTheme } from "../../src/theme/theme.ts";

const CTRL_C = "\x03";
const ESC = "\x1b";
const NAVIGATION = ["\x1b[6~", "\x1b[5~", "\x1b[H", "\x1b[F", "\x1b[B", "\x1b[A", "\t", "\x1b[Z"];

interface Probe {
	view: Component & { dispose?(): void };
	select: ReturnType<typeof vi.fn>;
	cancel: ReturnType<typeof vi.fn>;
}

const tui = { requestRender: vi.fn() } as unknown as TUI;
const commands = (count: number) =>
	Array.from({ length: count }, (_, i) => ({ name: `cmd${i}`, description: `d${i}` })) as never;
const messages = (count: number) => Array.from({ length: count }, (_, i) => ({ id: `e${i}`, text: `message ${i}` }));
const providers = (count: number) =>
	Array.from({ length: count }, (_, i) => ({ id: `p${i}`, name: `Provider ${i}`, authType: "api_key" as const }));

/** Each dialog that picks from a list: filled, and empty where it can be. `empty` has nothing to pick. */
const dialogs: { name: string; make: (n: number) => Probe; canBeEmpty: boolean }[] = [
	{
		name: "command selector",
		canBeEmpty: true,
		make: (n) => {
			const select = vi.fn();
			const cancel = vi.fn();
			return { view: new CommandSelectorComponent("Commands", commands(n), select, cancel), select, cancel };
		},
	},
	{
		name: "searchable selector",
		canBeEmpty: true,
		make: (n) => {
			const select = vi.fn();
			const cancel = vi.fn();
			const items = Array.from({ length: n }, (_, i) => ({ value: `v${i}`, label: `v${i}` }));
			return { view: new SearchableSelectorComponent("Pick", items, select, cancel), select, cancel };
		},
	},
	{
		name: "dialog selector",
		canBeEmpty: false,
		make: (n) => {
			const select = vi.fn();
			const cancel = vi.fn();
			const options = Array.from({ length: n }, (_, i) => `option ${i}`);
			return { view: new DialogSelectorComponent("Choose", options, select, cancel, { tui }), select, cancel };
		},
	},
	{
		name: "thinking selector",
		canBeEmpty: false,
		make: (n) => {
			const select = vi.fn();
			const cancel = vi.fn();
			const levels = (["off", "minimal", "low", "medium", "high", "xhigh"] as const).slice(0, n);
			return { view: new ThinkingSelectorComponent(levels[0], [...levels], select, cancel), select, cancel };
		},
	},
	{
		name: "user message selector (fork)",
		canBeEmpty: true,
		make: (n) => {
			const select = vi.fn();
			const cancel = vi.fn();
			// The host focuses the inner list: it takes the keys.
			const view = new UserMessageSelectorComponent(messages(n), select, cancel).getMessageList();
			return { view, select, cancel };
		},
	},
	{
		name: "sign-in selector",
		canBeEmpty: true,
		make: (n) => {
			const select = vi.fn();
			const cancel = vi.fn();
			return { view: new OAuthSelectorComponent("sign-in", providers(n), select, cancel), select, cancel };
		},
	},
	{
		name: "queue list",
		canBeEmpty: true,
		make: (n) => {
			const select = vi.fn();
			const cancel = vi.fn();
			const view = new QueueListComponent(select, cancel);
			view.setRows(Array.from({ length: n }, (_, i) => ({ mode: "steer" as const, text: `queued ${i}`, notes: [] })));
			return { view, select, cancel };
		},
	},
];

beforeEach(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});

describe.each(dialogs)("$name keys", ({ make, canBeEmpty }) => {
	it.each([
		["Ctrl+C", CTRL_C],
		["Escape", ESC],
	])("%s closes only this layer, once, and selects nothing", (_label, key) => {
		const { view, select, cancel } = make(8);
		view.handleInput?.(key);
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(select).not.toHaveBeenCalled();
		view.dispose?.();
	});

	it("Page, Home, End, arrows and Tab neither select, close nor leave the rows", () => {
		const { view, select, cancel } = make(8);
		for (let round = 0; round < 3; round++) {
			for (const key of NAVIGATION) {
				view.handleInput?.(key);
				expect(() => view.render(60)).not.toThrow();
			}
		}
		expect(select).not.toHaveBeenCalled();
		expect(cancel).not.toHaveBeenCalled();
		view.dispose?.();
	});

	if (canBeEmpty) {
		it("with nothing to pick, Enter and the navigation keys do nothing and never throw", () => {
			const { view, select, cancel } = make(0);
			for (const key of [...NAVIGATION, "\r"]) {
				expect(() => view.handleInput?.(key)).not.toThrow();
				expect(() => view.render(60)).not.toThrow();
			}
			expect(select).not.toHaveBeenCalled();
			expect(cancel).not.toHaveBeenCalled();
			view.dispose?.();
		});
	}
});

describe("dialog input keys", () => {
	it("Ctrl+C and Escape cancel once without submitting the typed text", () => {
		for (const key of [CTRL_C, ESC]) {
			const submit = vi.fn();
			const cancel = vi.fn();
			const view = new DialogInputComponent("Name", undefined, submit, cancel);
			for (const char of "draft") view.handleInput("draft".includes(char) ? char : "");
			view.handleInput(key);
			expect(cancel).toHaveBeenCalledTimes(1);
			expect(submit).not.toHaveBeenCalled();
		}
	});
});
