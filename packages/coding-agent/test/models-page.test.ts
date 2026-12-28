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
		trusted?: boolean;
		dialog?: string[];
		activeModel?: { provider: string; id: string };
		contextWindow?: number;
	} = {},
) {
	const thinking: Record<string, string> = {};
	const budgets: Record<string, number | "full"> = {};
	const projectThinking: Record<string, string> = {};
	const projectBudgets: Record<string, number | "full"> = {};
	type Scope = "global" | "project";
	let projectDefault = options.projectDefault;
	const dialog = [...(options.dialog ?? [])];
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
		getModel: (provider: string, id: string) => ({
			provider,
			id,
			reasoning: true,
			contextWindow: options.contextWindow ?? 1_000_000,
		}),
		getAvailable: async () => [
			{ provider: "a", id: "m1" },
			{ provider: "a", id: "m2" },
		],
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
		getDefaultProvider: () => projectDefault?.defaultProvider ?? defaultProvider,
		getDefaultModel: () => projectDefault?.defaultModel ?? defaultModel,
		getGlobalSettings: () => ({ defaultProvider, defaultModel, enabledModels }),
		getProjectSettings: () => ({
			...projectDefault,
			modelThinkingLevels: projectThinking,
			modelContextBudgets: projectBudgets,
		}),
		isProjectTrusted: () => options.trusted ?? true,
		saveDefaultModelSelection: vi.fn(
			async (
				provider: string,
				model: string | undefined,
				opts?: { enabledModels?: string[]; scope?: "global" | "project" },
			) => {
				if (opts?.scope === "project") {
					projectDefault = { defaultProvider: provider, defaultModel: model };
					return;
				}
				defaultProvider = provider;
				defaultModel = model;
				if (opts?.enabledModels) enabledModels = opts.enabledModels;
			},
		),
		saveEnabledModels: vi.fn(async (next: string[] | undefined) => void (enabledModels = next)),
		getDefaultThinkingLevel: () => "medium",
		getContextBudget: () => 300_000,
		getModelThinkingLevel: (provider: string, id: string) =>
			projectThinking[`${provider}/${id}`] ?? thinking[`${provider}/${id}`],
		setModelThinkingLevel: (provider: string, id: string, level: string, scope: Scope = "global") =>
			void ((scope === "project" ? projectThinking : thinking)[`${provider}/${id}`] = level),
		removeModelThinkingLevel: (provider: string, id: string, scope: Scope = "global") =>
			void delete (scope === "project" ? projectThinking : thinking)[`${provider}/${id}`],
		getModelContextBudget: (provider: string, id: string) =>
			projectBudgets[`${provider}/${id}`] ?? budgets[`${provider}/${id}`],
		setModelContextBudget: (provider: string, id: string, budget: number | "full", scope: Scope = "global") =>
			void ((scope === "project" ? projectBudgets : budgets)[`${provider}/${id}`] = budget),
		removeModelContextBudget: (provider: string, id: string, scope: Scope = "global") =>
			void delete (scope === "project" ? projectBudgets : budgets)[`${provider}/${id}`],
	};
	let activeModel = options.activeModel;
	const host = {
		session: {
			get model() {
				return activeModel;
			},
			setModel: vi.fn(async (next: { provider: string; id: string }) => {
				activeModel = { provider: next.provider, id: next.id };
			}),
			setThinkingLevel: vi.fn(),
			modelRuntime: runtime,
			settingsManager,
			scopedModels: [] as unknown[],
			setScopedModels: vi.fn(),
			reapplyContextBudget: vi.fn(),
		},
		showSelectorDialog: vi.fn(async () => dialog.shift()),
		showSelector: (create: (done: () => void) => { component: unknown }) =>
			void pages.push(create(vi.fn()).component as Page),
		ui: { terminal: { rows: 40 } },
		showStatus: vi.fn(),
		showWarning: vi.fn(),
		updateAvailableProviderCount: vi.fn(),
	};
	return {
		host,
		pages,
		settingsManager,
		hidden: () => hidden,
		enabledModels: () => enabledModels,
		thinking,
		budgets,
		projectThinking,
		projectBudgets,
		projectDefault: () => projectDefault,
	};
}

const text = (page: Page) => stripAnsi(page.render(120).join("\n"));
const open = async (pages: Page[], index: number) => {
	await vi.waitFor(() => expect(pages.length).toBeGreaterThan(index));
	return pages[index];
};

describe("/models page", () => {
	it("lists enabled providers first and marks one that is off, unhides a hidden model when set as default, and displays the default visibly", async () => {
		const { host, pages, settingsManager, hidden } = setup();
		const run = showModelsPage(host as never);
		const first = await open(pages, 0);
		expect(text(first)).toContain("Alpha");
		expect(text(first)).toMatch(/Alpha[\s\S]*Beta · provider disabled\n\s+n1 .*off/);
		expect(text(first)).toContain("automatic");
		expect(
			text(first)
				.split("\n")
				.find((line) => line.includes(`${GLYPH.cursor} `)),
		).toContain("m1");
		first.handleInput("t");
		const second = await open(pages, 1);
		expect(hidden()).toEqual({ a: ["m1"] });
		expect(text(second)).toMatch(/m1 .*off/);
		// Pressing d on a hidden model saves it as default AND turns it back on so startup can use it.
		second.handleInput("d");
		const third = await open(pages, 2);
		expect(settingsManager.saveDefaultModelSelection).toHaveBeenCalledWith("a", "m1");
		expect(host.session.setModel).toHaveBeenCalledWith(expect.objectContaining({ provider: "a", id: "m1" }), {
			persist: false,
		});
		expect(hidden()).toEqual({});
		expect(text(third)).toContain("a/m1");
		expect(text(third)).toMatch(/m1 .*default/);
		expect(text(third)).toMatch(/m1 .*ready/);
		expect(host.updateAvailableProviderCount).toHaveBeenCalledTimes(2);
		third.handleInput("\x1b");
		await run;
	});

	it("opens switch / set-default actions on Enter, marks active model, and switches or saves default", async () => {
		const switchRun = setup({
			activeModel: { provider: "a", id: "m2" },
			dialog: ["Switch for this chat"],
		});
		const switching = showModelsPage(switchRun.host as never);
		const page0 = await open(switchRun.pages, 0);
		expect(text(page0)).toMatch(/m2 .*active/);
		// Cursor starts on active model m2; move up to m1 and press Enter -> Switch for this chat.
		page0.handleInput("\x1b[A");
		page0.handleInput("\r");
		await switching;
		expect(switchRun.host.showSelectorDialog).toHaveBeenCalledWith(
			"Model a/m1",
			expect.arrayContaining(["Switch for this chat", "Set as default (all projects)", "Set as project default"]),
		);
		expect(switchRun.host.session.setModel).toHaveBeenCalledWith(expect.objectContaining({ provider: "a", id: "m1" }), {
			persist: false,
		});

		const defaultRun = setup({
			dialog: ["Set as default (all projects)"],
		});
		const savingGlobal = showModelsPage(defaultRun.host as never);
		const gPage = await open(defaultRun.pages, 0);
		gPage.handleInput("\r");
		await savingGlobal;
		expect(defaultRun.settingsManager.saveDefaultModelSelection).toHaveBeenCalledWith("a", "m1");
		expect(defaultRun.host.session.setModel).toHaveBeenCalledWith(
			expect.objectContaining({ provider: "a", id: "m1" }),
			{ persist: false },
		);

		const projectRun = setup({
			dialog: ["Set as project default"],
		});
		const savingProject = showModelsPage(projectRun.host as never);
		const pPage = await open(projectRun.pages, 0);
		pPage.handleInput("\r");
		await savingProject;
		expect(projectRun.projectDefault()).toEqual({ defaultProvider: "a", defaultModel: "m1" });
		expect(projectRun.host.session.setModel).toHaveBeenCalledWith(
			expect.objectContaining({ provider: "a", id: "m1" }),
			{ persist: false },
		);
	});

	it("adds the new default to a non-empty global enabledModels list and warns on project override", async () => {
		const { host, pages, settingsManager, enabledModels } = setup({
			enabledModels: ["a/m2"],
			projectDefault: { defaultProvider: "b", defaultModel: "n1" },
		});
		const run = showModelsPage(host as never);
		const first = await open(pages, 0);
		expect(text(first)).toMatch(/Project default.*b\/n1/);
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

	it("shows the default facts and saves project default, per-model effort, context and shortcut from row keys", async () => {
		const { host, pages, thinking, budgets, projectDefault, enabledModels } = setup({
			defaultProvider: "a",
			defaultModel: "m2",
			dialog: ["low", "128k"],
		});
		const run = showModelsPage(host as never);
		const first = await open(pages, 0);
		const page = text(first);
		expect(page).toMatch(/Global default.*a\/m2/);
		expect(page).toMatch(/Default effort.*medium/);
		expect(page).toMatch(/Default context.*300k/);
		first.handleInput("D");
		const second = await open(pages, 1);
		expect(projectDefault()).toEqual({ defaultProvider: "a", defaultModel: "m1" });
		expect(host.session.setModel).toHaveBeenCalledWith(expect.objectContaining({ provider: "a", id: "m1" }), {
			persist: false,
		});
		expect(text(second)).toMatch(/m1 .*project default/);
		second.handleInput("e");
		const third = await open(pages, 2);
		expect(thinking).toEqual({ "a/m1": "low" });
		third.handleInput("c");
		const fourth = await open(pages, 3);
		expect(budgets).toEqual({ "a/m1": 128_000 });
		expect(text(fourth)).toMatch(/m1 .*effort:low · ctx:128k/);
		fourth.handleInput("s");
		const fifth = await open(pages, 4);
		expect(enabledModels()).toEqual(["a/m1"]);
		expect(host.session.setScopedModels).toHaveBeenCalledWith([{ model: { provider: "a", id: "m1" } }]);
		expect(text(fifth)).toMatch(/m1 .*shortcut/);
		fifth.handleInput("\x1b");
		await run;
	});

	it("saves project-scoped per-model effort and context with E/C and marks them local", async () => {
		const { host, pages, thinking, budgets, projectThinking, projectBudgets } = setup({
			dialog: ["high", "200k", "inherit (use the default effort)"],
		});
		const run = showModelsPage(host as never);
		const first = await open(pages, 0);
		first.handleInput("E");
		const second = await open(pages, 1);
		expect(projectThinking).toEqual({ "a/m1": "high" });
		expect(thinking).toEqual({});
		expect(host.showSelectorDialog).toHaveBeenLastCalledWith("Project effort for a/m1", expect.any(Array));
		second.handleInput("C");
		const third = await open(pages, 2);
		expect(projectBudgets).toEqual({ "a/m1": 200_000 });
		expect(budgets).toEqual({});
		expect(text(third)).toMatch(/m1 .*effort:high \(local\) · ctx:200k \(local\)/);
		// Inherit clears only the project override.
		third.handleInput("E");
		const fourth = await open(pages, 3);
		expect(projectThinking).toEqual({});
		expect(text(fourth)).not.toMatch(/m1 .*effort:/);
		fourth.handleInput("\x1b");
		await run;
	});

	it("refuses project-scoped per-model effort and context in an untrusted folder", async () => {
		const { host, pages, projectThinking, projectBudgets } = setup({ trusted: false, dialog: ["high", "200k"] });
		const run = showModelsPage(host as never);
		const first = await open(pages, 0);
		first.handleInput("E");
		const second = await open(pages, 1);
		expect(text(second)).toContain("not trusted");
		second.handleInput("C");
		const third = await open(pages, 2);
		expect(text(third)).toContain("not trusted");
		expect(host.showSelectorDialog).not.toHaveBeenCalled();
		expect(projectThinking).toEqual({});
		expect(projectBudgets).toEqual({});
		third.handleInput("\x1b");
		await run;
	});

	it("refuses a project default in an untrusted folder with an alert", async () => {
		const { host, pages, projectDefault } = setup({ trusted: false });
		const run = showModelsPage(host as never);
		const first = await open(pages, 0);
		first.handleInput("D");
		const second = await open(pages, 1);
		expect(projectDefault()).toBeUndefined();
		expect(text(second)).toContain("not trusted");
		second.handleInput("\x1b");
		await run;
	});

	it("warns and displays an alert when hiding the current default model via Enter -> Turn model off or t", async () => {
		const { host, pages } = setup({
			defaultProvider: "a",
			defaultModel: "m1",
			dialog: ["Turn model off"],
		});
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

	it("applies effort to active model immediately and filters context choices by model capacity", async () => {
		const { host, pages } = setup({
			activeModel: { provider: "a", id: "m1" },
			contextWindow: 200_000,
			dialog: ["high", "128k"],
		});
		const run = showModelsPage(host as never);
		const first = await open(pages, 0);
		first.handleInput("e");
		const second = await open(pages, 1);
		expect(host.session.setThinkingLevel).toHaveBeenCalledWith("high");
		second.handleInput("c");
		const third = await open(pages, 2);
		expect(host.showSelectorDialog).toHaveBeenLastCalledWith("Default context for a/m1", [
			"64k",
			"128k",
			"full",
			"inherit (use the default context)",
		]);
		third.handleInput("\x1b");
		await run;
	});
});
