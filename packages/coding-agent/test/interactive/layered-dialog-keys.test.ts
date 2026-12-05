import { setKeybindings, type TUI } from "@octocodeai/octocode-tui";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../../src/core/keybindings.ts";
import type { SessionInfo, SessionMessageEntry, SessionTreeNode } from "../../src/core/session-manager.ts";
import {
	type SettingsCallbacks,
	type SettingsConfig,
	SettingsSelectorComponent,
} from "../../src/modes/interactive/components/settings-selector.ts";
import { DialogEditorComponent } from "../../src/modes/interactive/components/dialog-editor.ts";
import { LoginDialogComponent } from "../../src/modes/interactive/components/login-dialog.ts";
import { SessionSelectorComponent } from "../../src/modes/interactive/components/session-selector.ts";
import { TreeSelectorComponent } from "../../src/modes/interactive/components/tree-selector.ts";
import { TrustPromptComponent } from "../../src/modes/interactive/components/trust-prompt.ts";
import { initTheme } from "../../src/theme/theme.ts";

const CTRL_C = "\x03";
const ESC = "\x1b";
const CTRL_BACKSPACE = "\x1b[127;5u";
const NAVIGATION = ["\x1b[6~", "\x1b[5~", "\x1b[H", "\x1b[F", "\x1b[B", "\x1b[A"];
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 10));

beforeAll(() => initTheme("dark"));
beforeEach(() => setKeybindings(new KeybindingsManager()));

const session = (n: number): SessionInfo => ({
	path: `/tmp/s${n}.jsonl`,
	id: `s${n}`,
	cwd: "/work",
	created: new Date(0),
	modified: new Date(Date.now() - n * 3_600_000),
	messageCount: 3,
	firstMessage: `Task ${n}`,
	allMessagesText: `Task ${n}`,
});

async function openSessions(count: number) {
	const sessions = Array.from({ length: count }, (_, i) => session(i + 1));
	const cancel = vi.fn();
	const select = vi.fn();
	const selector = new SessionSelectorComponent(
		async () => sessions,
		async () => sessions,
		select,
		cancel,
		() => {},
		() => {},
		{ keybindings: new KeybindingsManager(), initialSort: "recent" },
	);
	await flush();
	const list = selector.getSessionList();
	const deleted = vi.fn(async () => {});
	list.onDeleteSessions = deleted;
	return { selector, list, cancel, select, deleted };
}

describe("session selector layers", () => {
	it("Ctrl+C and Escape answer a delete question with no, delete nothing and keep the dialog open", async () => {
		for (const key of [CTRL_C, ESC]) {
			const { selector, list, cancel, deleted } = await openSessions(3);
			list.handleInput(CTRL_BACKSPACE);
			selector.handleInput(key);
			expect(deleted).not.toHaveBeenCalled();
			expect(cancel).not.toHaveBeenCalled();
			// The question is gone: the next press is the dialog's own cancel.
			selector.handleInput(key);
			expect(cancel).toHaveBeenCalledTimes(1);
			expect(deleted).not.toHaveBeenCalled();
		}
	});

	it("Ctrl+C closes the dialog once and never selects or deletes", async () => {
		const { selector, cancel, select, deleted } = await openSessions(3);
		selector.handleInput(CTRL_C);
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(select).not.toHaveBeenCalled();
		expect(deleted).not.toHaveBeenCalled();
	});

	it("Enter, Page, Home and End on an empty list select nothing and do not throw", async () => {
		const { selector, select, cancel, deleted } = await openSessions(0);
		for (const key of [...NAVIGATION, "\r"]) {
			expect(() => selector.handleInput(key)).not.toThrow();
			expect(() => selector.render(80)).not.toThrow();
		}
		expect(select).not.toHaveBeenCalled();
		expect(cancel).not.toHaveBeenCalled();
		expect(deleted).not.toHaveBeenCalled();
	});

	it("paging through many sessions stays on a real row", async () => {
		const { selector, select } = await openSessions(40);
		for (const key of [...NAVIGATION, ...NAVIGATION, "\x1b[F", "\x1b[6~", "\x1b[6~"]) selector.handleInput(key);
		selector.handleInput("\r");
		expect(select).toHaveBeenCalledTimes(1);
		expect(select.mock.calls[0][0]).toMatch(/^\/tmp\/s\d+\.jsonl$/);
	});
});

const entry = (id: string, parentId: string | null, text: string): SessionMessageEntry => ({
	type: "message",
	id,
	parentId,
	timestamp: new Date().toISOString(),
	message: { role: "user", content: text, timestamp: Date.now() },
});
const chain = (count: number): SessionTreeNode[] => {
	let node: SessionTreeNode | undefined;
	for (let i = count - 1; i >= 0; i--)
		node = {
			entry: entry(`e${i}`, i === 0 ? null : `e${i - 1}`, `message ${i}`),
			children: node ? [node] : [],
		} as SessionTreeNode;
	return node ? [node] : [];
};

describe("tree selector layers", () => {
	it("Ctrl+C and Escape cancel once and never select", () => {
		for (const key of [CTRL_C, ESC]) {
			const select = vi.fn();
			const cancel = vi.fn();
			const tree = new TreeSelectorComponent(chain(30), "e29", 24, select, cancel);
			tree.handleInput(key);
			expect(cancel).toHaveBeenCalledTimes(1);
			expect(select).not.toHaveBeenCalled();
		}
	});

	it("Page, Home and End keep a real selection and Enter selects it; an empty tree selects nothing", () => {
		const select = vi.fn();
		const tree = new TreeSelectorComponent(chain(30), "e29", 24, select, vi.fn());
		for (const key of [...NAVIGATION, ...NAVIGATION]) {
			tree.handleInput(key);
			expect(() => tree.render(80)).not.toThrow();
		}
		tree.handleInput("\r");
		expect(select).toHaveBeenCalledTimes(1);
		expect(select.mock.calls[0][0]).toMatch(/^e\d+$/);

		const none = vi.fn();
		const empty = new TreeSelectorComponent([], null, 24, none, vi.fn());
		for (const key of [...NAVIGATION, "\r"]) expect(() => empty.handleInput(key)).not.toThrow();
		expect(none).not.toHaveBeenCalled();
	});
});

describe("trust prompt", () => {
	it("Ctrl+C and Escape decline without choosing a grant", () => {
		for (const key of [CTRL_C, ESC]) {
			const choose = vi.fn();
			const cancel = vi.fn();
			const prompt = new TrustPromptComponent({
				title: "Trust this folder?",
				body: ["It has project files."],
				rows: [
					{ label: "Not now", value: "no" },
					{ label: "Trust", value: "yes" },
				],
				onCancel: cancel,
				onChoose: choose,
			});
			prompt.handleInput(key);
			prompt.handleInput(key);
			expect(cancel).toHaveBeenCalledTimes(1);
			expect(choose).not.toHaveBeenCalled();
		}
	});
});

describe("settings selector", () => {
	const open = () => {
		const changes: string[] = [];
		const onCancel = vi.fn();
		const config = {
			warnings: {},
			defaultModel: "not set",
			availableDefaultModels: [],
			availableThinkingLevels: [],
			modelThinkingLevels: {},
			availableThemes: [],
		} as unknown as SettingsConfig;
		// Any callback a row calls records that a setting changed.
		const callbacks = new Proxy({ onCancel } as Record<string, unknown>, {
			get: (target, name) => (name in target ? target[name as string] : () => changes.push(String(name))),
		}) as unknown as SettingsCallbacks;
		return { list: new SettingsSelectorComponent(config, callbacks).getSettingsList(), onCancel, changes };
	};

	it("Ctrl+C and Escape close the dialog without changing a setting", () => {
		for (const key of [CTRL_C, ESC]) {
			const { list, onCancel, changes } = open();
			list.handleInput(key);
			expect(onCancel).toHaveBeenCalledTimes(1);
			expect(changes).toEqual([]);
		}
	});

	it("Page, Home, End and Tab change no setting and do not close the dialog", () => {
		const { list, onCancel, changes } = open();
		for (const key of [...NAVIGATION, ...NAVIGATION, "\t"]) {
			expect(() => list.handleInput(key)).not.toThrow();
		}
		expect(changes).toEqual([]);
		expect(onCancel).not.toHaveBeenCalled();
	});
});

describe("input dialogs", () => {
	it("a login dialog and an editor dialog cancel once on Ctrl+C and Escape and submit nothing", () => {
		const tui = { requestRender: vi.fn() } as unknown as TUI;
		for (const key of [CTRL_C, ESC]) {
			const done = vi.fn();
			new LoginDialogComponent(tui, "provider", done).handleInput(key);
			expect(done).toHaveBeenCalledTimes(1);
			expect(done.mock.calls[0][0]).toBe(false);

			const submit = vi.fn();
			const cancel = vi.fn();
			const editor = new DialogEditorComponent(tui, new KeybindingsManager(), "Edit", "prefill", submit, cancel);
			editor.handleInput(key);
			expect(cancel).toHaveBeenCalledTimes(1);
			expect(submit).not.toHaveBeenCalled();
		}
	});
});
