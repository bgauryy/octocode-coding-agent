/** @vitest-environment jsdom */
import {
	CONFIG_PROTOCOL_VERSION,
	type ConfigSettingCommand,
	type ConfigSnapshot,
} from "@octocodeai/octocode-contracts/config";
import { render, screen, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ConfigView } from "../src/app/config/ConfigView.tsx";

const base: ConfigSnapshot = {
	protocolVersion: CONFIG_PROTOCOL_VERSION,
	generatedAt: Date.UTC(2026, 9, 31),
	keychainAvailable: true,
	providers: [],
	settings: [
		{ key: "defaultProvider", source: "default" },
		{ key: "defaultModel", source: "default" },
		{ key: "requestsPerMinute", value: 20, default: 20, source: "default" },
	],
	writable: true,
};

describe("request limit", () => {
	it("shows the effective value with its default and saves an integer", async () => {
		const save = vi.fn(async (_command: ConfigSettingCommand): Promise<ConfigSnapshot> => base);
		render(<ConfigView load={async () => base} save={save} />);
		await screen.findByRole("heading", { name: "Settings" });
		expect(screen.getByText("requestsPerMinute")).toBeInTheDocument();
		expect(screen.getByText("default 20")).toBeInTheDocument();
		const form = within(screen.getByRole("form", { name: "Change requestsPerMinute" }));
		const input = form.getByLabelText("Value for requestsPerMinute");
		await userEvent.type(input, "1.5");
		expect(form.getByRole("button", { name: "Save" })).toBeDisabled();
		expect(form.getByRole("alert")).toHaveTextContent("whole number");
		await userEvent.clear(input);
		await userEvent.type(input, "0");
		await userEvent.click(form.getByRole("button", { name: "Save" }));
		expect(save).toHaveBeenCalledWith({ key: "requestsPerMinute", value: 0, scope: "global" });
		expect(await form.findByRole("status")).toHaveTextContent("Saved to global settings");
	});

	it("offers the machine-wide limit on a trusted workspace while retaining its settings context", async () => {
		const workspace = { ...base, workspace: { repo: "octo", trusted: true } };
		const save = vi.fn(async () => workspace);
		render(<ConfigView repoId="r1" load={async () => workspace} save={save} />);
		const form = within(await screen.findByRole("form", { name: "Change requestsPerMinute" }));
		expect(form.queryByRole("combobox")).toBeNull();
		expect(form.getByText("Global settings")).toBeInTheDocument();
		await userEvent.click(form.getByRole("button", { name: "Clear" }));
		expect(save).toHaveBeenCalledWith({ key: "requestsPerMinute", value: null, scope: "global", repoId: "r1" });
	});

	it("clears the value and has no editor when writes are not allowed", async () => {
		const save = vi.fn(async (_command: ConfigSettingCommand): Promise<ConfigSnapshot> => base);
		const view = render(<ConfigView load={async () => base} save={save} />);
		await screen.findByRole("heading", { name: "Settings" });
		const form = within(screen.getByRole("form", { name: "Change requestsPerMinute" }));
		await userEvent.click(form.getByRole("button", { name: "Clear" }));
		expect(save).toHaveBeenCalledWith({ key: "requestsPerMinute", value: null, scope: "global" });
		view.unmount();
		render(<ConfigView load={async () => ({ ...base, writable: false })} save={save} />);
		await screen.findByRole("heading", { name: "Settings" });
		expect(screen.queryByRole("form", { name: "Change requestsPerMinute" })).toBeNull();
	});
});

describe("subagent routes", () => {
	const routes = {
		sessionModel: "openai/gpt-5",
		small: "openai/gpt-5-mini (subagents.models.small)",
		medium: "openai/gpt-5 (inherits the session model)",
		large: "openai/gpt-5",
		profiles: [{ name: "browser", runs: "openai/gpt-5-mini (small purpose)" }],
	};

	it("lists what each purpose and profile runs on, read-only when not writable, and edits routes when writable", async () => {
		const save = vi.fn().mockImplementation(async () => ({ ...base, routes }));
		const readonlyView = render(<ConfigView load={async () => ({ ...base, writable: false, routes })} save={save} />);
		const readonlyHeading = await screen.findByRole("heading", { name: "Subagent models" });
		const readonlyPanel = within(readonlyHeading.closest("section")!);
		expect(readonlyPanel.getByText("openai/gpt-5-mini (subagents.models.small)")).toBeInTheDocument();
		expect(readonlyPanel.getByText("browser")).toBeInTheDocument();
		expect(readonlyPanel.queryByRole("button")).toBeNull();
		expect(readonlyPanel.queryByRole("textbox")).toBeNull();
		readonlyView.unmount();

		const snapshotWithModels = {
			...base,
			routes,
			providers: [
				{
					provider: "openai",
					name: "OpenAI",
					configured: true,
					sources: [{ kind: "auth-json" as const }],
					modelChoice: { ids: ["gpt-5", "gpt-5-mini"], hidden: [] },
				},
			],
			settings: [
				...base.settings,
				{ key: "subagents.models.small", value: "openai/gpt-5-mini:low", source: "global" as const },
			],
		};
		render(<ConfigView load={async () => snapshotWithModels} save={save} />);
		const heading = await screen.findByRole("heading", { name: "Subagent models" });
		const panel = within(heading.closest("section")!);
		// subagents.models.* rows stay out of SettingsPanel's list so they are edited only here.
		const settingsHeading = screen.getByRole("heading", { name: "Settings" });
		const settingsPanel = within(settingsHeading.closest("section")!);
		expect(settingsPanel.queryByText("subagents.models.small")).toBeNull();

		const smallForm = within(panel.getByRole("form", { name: "Change small route" }));
		await userEvent.selectOptions(smallForm.getByLabelText("Choose small model"), "openai/gpt-5");
		expect(smallForm.getByLabelText("Model for small")).toHaveValue("openai/gpt-5:low");
		await userEvent.click(smallForm.getByRole("button", { name: "Save" }));
		expect(save).toHaveBeenCalledWith({
			key: "subagents.models.small",
			value: "openai/gpt-5:low",
			scope: "global",
		});
		const refreshedSmallForm = within(panel.getByRole("form", { name: "Change small route" }));
		await userEvent.click(refreshedSmallForm.getByRole("button", { name: "Clear" }));
		expect(save).toHaveBeenCalledWith({
			key: "subagents.models.small",
			value: null,
			scope: "global",
		});
	});

	it("edits startup model via dropdown, defaultThinkingLevel, and contextBudget in SettingsPanel", async () => {
		const rich = {
			...base,
			providers: [
				{
					provider: "openai",
					name: "OpenAI",
					configured: true,
					sources: [{ kind: "auth-json" as const }],
					modelChoice: { ids: ["gpt-5", "gpt-5-mini"], hidden: ["gpt-5-mini"] },
				},
			],
			settings: [
				...base.settings,
				{ key: "defaultThinkingLevel", source: "default" as const },
				{ key: "contextBudget", source: "default" as const },
			],
		};
		const save = vi.fn().mockImplementation(async () => rich);
		render(<ConfigView load={async () => rich} save={save} />);
		await screen.findByRole("heading", { name: "Settings" });

		const modelForm = within(screen.getByRole("form", { name: "Change startup model" }));
		const modelSelect = modelForm.getByLabelText<HTMLSelectElement>("Choose startup model");
		expect([...modelSelect.querySelectorAll("option")].map((opt) => opt.value)).toEqual(["", "openai/gpt-5"]);
		await userEvent.selectOptions(modelSelect, "openai/gpt-5");
		await userEvent.click(modelForm.getByRole("button", { name: "Save" }));
		expect(save).toHaveBeenCalledWith({
			key: "modelDefault",
			value: { provider: "openai", model: "gpt-5" },
			scope: "global",
		});

		const thinkingForm = within(screen.getByRole("form", { name: "Change defaultThinkingLevel" }));
		await userEvent.selectOptions(thinkingForm.getByLabelText("Value for defaultThinkingLevel"), "high");
		await userEvent.click(thinkingForm.getByRole("button", { name: "Save" }));
		expect(save).toHaveBeenCalledWith({
			key: "defaultThinkingLevel",
			value: "high",
			scope: "global",
		});

		const budgetForm = within(screen.getByRole("form", { name: "Change contextBudget" }));
		await userEvent.selectOptions(budgetForm.getByLabelText("Value for contextBudget"), "200000");
		await userEvent.click(budgetForm.getByRole("button", { name: "Save" }));
		expect(save).toHaveBeenCalledWith({
			key: "contextBudget",
			value: 200000,
			scope: "global",
		});
		await userEvent.selectOptions(budgetForm.getByLabelText("Value for contextBudget"), "full");
		await userEvent.click(budgetForm.getByRole("button", { name: "Save" }));
		expect(save).toHaveBeenCalledWith({
			key: "contextBudget",
			value: "full",
			scope: "global",
		});
	});

	it("scrolls every deep-linked section into view", async () => {
		const scrolled: string[] = [];
		const original = HTMLElement.prototype.scrollIntoView;
		HTMLElement.prototype.scrollIntoView = function () {
			const wrapper = this.closest("[data-config-section]");
			if (wrapper) scrolled.push(wrapper.getAttribute("data-config-section") ?? "");
		};
		try {
			for (const section of [
				"sources",
				"providers",
				"settings",
				"routes",
				"mcp",
				"harness",
				"runners",
				"security",
				"tools",
				"research",
			] as const) {
				const view = render(<ConfigView load={async () => ({ ...base, routes })} section={section} />);
				await screen.findByRole("heading", { name: "Settings" });
				view.unmount();
			}
			expect(scrolled).toEqual([
				"sources",
				"providers",
				"settings",
				"routes",
				"mcp",
				"harness",
				"runners",
				"security",
				"tools",
				"research",
			]);
		} finally {
			HTMLElement.prototype.scrollIntoView = original;
		}
	});

	it("shows no routes panel without routes", async () => {
		render(<ConfigView load={async () => base} />);
		await screen.findByRole("heading", { name: "Settings" });
		expect(screen.queryByRole("heading", { name: "Subagent models" })).toBeNull();
	});
});

describe("per-model overrides", () => {
	const snapshotWithOverrides: ConfigSnapshot = {
		...base,
		workspace: { repo: "octo", trusted: true },
		providers: [
			{
				provider: "openai",
				name: "OpenAI",
				configured: true,
				sources: [{ kind: "auth-json" }],
				modelChoice: { ids: ["gpt-5", "gpt-5-mini"], hidden: ["gpt-5-mini"] },
			},
		],
		modelOverrides: [
			{ model: "openai/gpt-5", scope: "global", thinkingLevel: "high", contextBudget: 96000 },
			{ model: "openai/gpt-5-mini", scope: "workspace", contextBudget: "full" },
		],
	};

	it("renders existing overrides, updates inline selects, adds a new override, and clears an override", async () => {
		const readonlyView = render(<ConfigView load={async () => ({ ...snapshotWithOverrides, writable: false })} />);
		await screen.findByRole("heading", { name: "Settings" });
		const readonlyList = within(screen.getByRole("list", { name: "Per-model overrides" }));
		expect(readonlyList.getByText("openai/gpt-5")).toBeInTheDocument();
		expect(readonlyList.getByText("effort: high")).toBeInTheDocument();
		expect(readonlyList.getByText("context: 96000")).toBeInTheDocument();
		expect(screen.queryByRole("form", { name: "Add model override" })).toBeNull();
		readonlyView.unmount();

		const save = vi.fn(async (_command: ConfigSettingCommand): Promise<ConfigSnapshot> => snapshotWithOverrides);
		render(<ConfigView repoId="r1" load={async () => snapshotWithOverrides} save={save} />);
		await screen.findByRole("heading", { name: "Settings" });

		const list = within(screen.getByRole("list", { name: "Per-model overrides" }));
		const customBudgetSelect = list.getByLabelText<HTMLSelectElement>("Context window for openai/gpt-5 (global)");
		expect(customBudgetSelect.value).toBe("96000");
		expect([...customBudgetSelect.options].some((opt) => opt.value === "96000")).toBe(true);

		await userEvent.selectOptions(list.getByLabelText("Effort for openai/gpt-5 (global)"), "max");
		expect(save).toHaveBeenCalledWith({
			key: "modelThinkingLevel",
			value: { model: "openai/gpt-5", level: "max" },
			scope: "global",
			repoId: "r1",
		});

		await userEvent.selectOptions(customBudgetSelect, "200000");
		expect(save).toHaveBeenCalledWith({
			key: "modelContextBudget",
			value: { model: "openai/gpt-5", budget: 200000 },
			scope: "global",
			repoId: "r1",
		});

		// Add a new per-model override in workspace scope
		save.mockClear();
		const addForm = within(screen.getByRole("form", { name: "Add model override" }));
		const modelSelect = addForm.getByLabelText<HTMLSelectElement>("Model for override");
		expect([...modelSelect.querySelectorAll("option")].map((opt) => opt.value)).toEqual([
			"",
			"openai/gpt-5",
			"openai/gpt-5-mini",
		]);
		await userEvent.selectOptions(modelSelect, "openai/gpt-5-mini");
		await userEvent.selectOptions(addForm.getByLabelText("Scope for model override"), "workspace");
		await userEvent.selectOptions(addForm.getByLabelText("Effort for model override"), "low");
		await userEvent.selectOptions(addForm.getByLabelText("Context window for model override"), "128000");
		await userEvent.click(addForm.getByRole("button", { name: "Save override" }));
		expect(save).toHaveBeenNthCalledWith(1, {
			key: "modelThinkingLevel",
			value: { model: "openai/gpt-5-mini", level: "low" },
			scope: "workspace",
			repoId: "r1",
		});
		expect(save).toHaveBeenNthCalledWith(2, {
			key: "modelContextBudget",
			value: { model: "openai/gpt-5-mini", budget: 128000 },
			scope: "workspace",
			repoId: "r1",
		});

		// Clear an existing override row
		save.mockClear();
		const rows = list.getAllByRole("listitem");
		await userEvent.click(within(rows[0]).getByRole("button", { name: "Clear" }));
		expect(save).toHaveBeenNthCalledWith(1, {
			key: "modelThinkingLevel",
			value: { model: "openai/gpt-5", level: null },
			scope: "global",
			repoId: "r1",
		});
		expect(save).toHaveBeenNthCalledWith(2, {
			key: "modelContextBudget",
			value: { model: "openai/gpt-5", budget: null },
			scope: "global",
			repoId: "r1",
		});
	});
});
