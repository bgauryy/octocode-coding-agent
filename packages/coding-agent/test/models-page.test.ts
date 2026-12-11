import { GLYPH, setKeybindings } from "@octocodeai/octocode-tui";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import { showModelsPage } from "../src/modes/rust-tui/host/models-page.ts";
import { initTheme } from "../src/theme/theme.ts";
import { stripAnsi } from "../src/utils/ansi.ts";

type Page = { render(width: number): string[]; handleInput(data: string): void };

beforeAll(() => {
	initTheme("dark");
	setKeybindings(new KeybindingsManager());
});

function setup(
	options: {
		defaultProvider?: string;
		defaultModel?: string;
		enabledModels?: string[];
		projectDefault?: { defaultProvider?: string; defaultModel?: string };
	} = {},
) {
	let hidden: Record<string, string[]> = {};
	let defaultProvider = options.defaultProvider;
	let defaultModel = options.defaultModel;
	let enabledModels = options.enabledModels;
	const pages: Page[] = [];
	const runtime = {
		getProviders: () => [
			{ id: "a", name: "Alpha", auth: { apiKey: { name: "API key" } } },
			{ id: "b", name: "Beta", auth: { apiKey: { name: "API key" } } },
		],
		getProvider: (id: string) => ({ id, name: id === "a" ? "Alpha" : "Beta", auth: { apiKey: { name: "API key" } } }),
		getProviderKind: () => "API key",
		getProviderAuthStatus: () => ({ configured: true, source: "environment", label: "KEY" }),
		hasConfiguredAuth: () => true,
		getAvailableSnapshot: () => [
			{ provider: "a", id: "m1" },
			{ provider: "a", id: "m2" },
			{ provider: "b", id: "n1" },
		],
		getModels: (id: string) => (id === "a" ? [{ id: "m1" }, { id: "m2" }] : [{ id: "n1" }]),
		getModel: (provider: string, id: string) => ({ provider, id }),
		getPlanDisabledReason: () => undefined,
		getProviderDefinitionFile: () => undefined,
		listCredentials: async () => [],
		readCredential: async () => undefined,
		getAuth: async () => undefined,
		setHiddenModels: vi.fn(),
		setDisabledProviders: vi.fn(),
	};
	const settingsManager = {
		getDisabledProviders: () => ["b"],
		getHiddenModels: () => hidden,
		setHiddenModels: (next: Record<string, string[]>) => void (hidden = next),
		getDefaultProvider: () => options.projectDefault?.defaultProvider ?? defaultProvider,
		getDefaultModel: () => options.projectDefault?.defaultModel ?? defaultModel,
		getGlobalSettings: () => ({ defaultProvider, defaultModel, enabledModels }),
		getProjectSettings: () => options.projectDefault ?? {},
		saveDefaultModelSelection: vi.fn(
			async (provider: string, model: string | undefined, opts?: { enabledModels?: string[] }) => {
				defaultProvider = provider;
				defaultModel = model;
				if (opts?.enabledModels) enabledModels = opts.enabledModels;
			},
		),
	};
	const host = {
		session: { modelRuntime: runtime, settingsManager },
		showSelector: (create: (done: () => void) => { component: unknown }) =>
			void pages.push(create(vi.fn()).component as Page),
		ui: { terminal: { rows: 40 } },
		showStatus: vi.fn(),
		showWarning: vi.fn(),
		updateAvailableProviderCount: vi.fn(),
	};
	return { host, pages, settingsManager, hidden: () => hidden, enabledModels: () => enabledModels };
}

const text = (page: Page) => stripAnsi(page.render(120).join("\n"));
const open = async (pages: Page[], index: number) => {
	await vi.waitFor(() => expect(pages.length).toBeGreaterThan(index));
	return pages[index];
};

describe("/models page", () => {
	it("lists enabled providers, unhides a hidden model when set as default, and displays the default visibly", async () => {
		const { host, pages, settingsManager, hidden } = setup();
		const run = showModelsPage(host as never);
		const first = await open(pages, 0);
		expect(text(first)).toContain("Alpha");
		expect(text(first)).not.toContain("Beta");
		expect(text(first)).toContain("automatic");
		expect(
			text(first)
				.split("\n")
				.find((line) => line.includes(`${GLYPH.cursor} `)),
		).toContain("m1");
		first.handleInput("\r");
		const second = await open(pages, 1);
		expect(hidden()).toEqual({ a: ["m1"] });
		expect(text(second)).toMatch(/m1 .*off/);
		// Pressing d on a hidden model saves it as default AND turns it back on so startup can use it.
		second.handleInput("d");
		const third = await open(pages, 2);
		expect(settingsManager.saveDefaultModelSelection).toHaveBeenCalledWith("a", "m1");
		expect(hidden()).toEqual({});
		expect(text(third)).toContain("a/m1");
		expect(text(third)).toMatch(/m1 .*default/);
		expect(text(third)).toMatch(/m1 .*ready/);
		expect(host.updateAvailableProviderCount).toHaveBeenCalledTimes(2);
		third.handleInput("\x1b");
		await run;
	});

	it("adds the new default to a non-empty global enabledModels list and warns on project override", async () => {
		const { host, pages, settingsManager, enabledModels } = setup({
			enabledModels: ["a/m2"],
			projectDefault: { defaultProvider: "b", defaultModel: "n1" },
		});
		const run = showModelsPage(host as never);
		const first = await open(pages, 0);
		expect(text(first)).toContain("b/n1 (project)");
		first.handleInput("d");
		const second = await open(pages, 1);
		expect(settingsManager.saveDefaultModelSelection).toHaveBeenCalledWith("a", "m1", {
			enabledModels: ["a/m2", "a/m1"],
		});
		expect(enabledModels()).toEqual(["a/m2", "a/m1"]);
		expect(host.showWarning).toHaveBeenCalledWith(expect.stringContaining("b/n1"));
		expect(text(second)).toContain("takes precedence here");
		second.handleInput("\x1b");
		await run;
	});

	it("warns and displays an alert when hiding the current default model", async () => {
		const { host, pages } = setup({ defaultProvider: "a", defaultModel: "m1" });
		const run = showModelsPage(host as never);
		const first = await open(pages, 0);
		expect(text(first)).toMatch(/m1 .*default/);
		first.handleInput("\r");
		const second = await open(pages, 1);
		expect(host.showWarning).toHaveBeenCalledWith(expect.stringContaining("a/m1 is your default model"));
		expect(text(second)).toContain("a/m1 is your default model");
		second.handleInput("\x1b");
		await run;
	});
});
