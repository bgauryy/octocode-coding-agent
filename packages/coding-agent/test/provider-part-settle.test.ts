import { Container, Text } from "@octocodeai/octocode-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { runProviderPart } from "../src/modes/interactive/interactive-mode/provider-parts.ts";
import { showSelector } from "../src/modes/interactive/interactive-mode/view-state.ts";
import { initTheme } from "../src/theme/theme.ts";
import { createFakeHost } from "./interactive-mode-host.ts";

function slotHost(extra: object = {}) {
	const editor = new Text("editor", 0, 0);
	const editorContainer = new Container();
	editorContainer.addChild(editor);
	const context: Record<string, unknown> = {
		editor: Object.assign(editor, { getText: () => "", setText: vi.fn() }),
		defaultEditor: editor,
		editorContainer,
		activeSelectorDispose: undefined,
		activeStatusIndicator: undefined,
		programStatus: { setBlocked: vi.fn() },
		session: {
			isStreaming: false,
			thinkingLevel: "low",
			getAvailableThinkingLevels: () => ["off", "low", "high"],
		},
		settingsManager: { getDefaultThinkingLevel: () => "low" },
		showStatus: vi.fn(),
		updateEditorBorderColor: vi.fn(),
		ui: { setFocus: vi.fn(), requestRender: vi.fn(), terminal: {}, showOverlay: vi.fn(), hideOverlay: vi.fn() },
		...extra,
	};
	context.showSelector = (create: Parameters<typeof showSelector>[1]) => showSelector(host, create);
	const host = createFakeHost(context);
	return { host, editorContainer };
}

const settled = async (promise: Promise<unknown>) => {
	let done = false;
	void promise.then(() => {
		done = true;
	});
	await new Promise((resolve) => setTimeout(resolve, 5));
	return done;
};

describe("a /providers part settles when its picker closes", () => {
	beforeAll(() => initTheme("dark"));

	it("showSelector resolves on done and when another selector replaces it", async () => {
		const { host } = slotHost();
		let finish = () => {};
		const first = showSelector(host, (done) => {
			finish = done;
			const text = new Text("a", 0, 0);
			return { component: text, focus: text };
		});
		expect(await settled(first)).toBe(false);
		finish();
		expect(await settled(first)).toBe(true);

		const second = showSelector(host, () => {
			const text = new Text("b", 0, 0);
			return { component: text, focus: text };
		});
		showSelector(host, () => {
			const text = new Text("c", 0, 0);
			return { component: text, focus: text };
		});
		expect(await settled(second)).toBe(true);
	});

	it("the effort part stays pending while the effort picker is open", async () => {
		const { host, editorContainer } = slotHost();
		const run = runProviderPart(host, "effort", {});
		expect(await settled(run)).toBe(false);
		expect(editorContainer.peekChildren()).toHaveLength(1);
		const picker = editorContainer.peekChildren()[0] as { handleInput(data: string): void };
		picker.handleInput("\x1b");
		expect(await settled(run)).toBe(true);
	});
});
