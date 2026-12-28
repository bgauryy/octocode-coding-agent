/** @vitest-environment jsdom */
import {
	CONFIG_PROTOCOL_VERSION,
	type ConfigSettingCommand,
	type ConfigSnapshot,
} from "@octocodeai/octocode-contracts/config";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ConfigView } from "../src/app/config/ConfigView.tsx";
import { SettingEditor } from "../src/app/config/SettingEditor.tsx";

const base: ConfigSnapshot = {
	protocolVersion: CONFIG_PROTOCOL_VERSION,
	generatedAt: Date.UTC(2026, 9, 31),
	keychainAvailable: true,
	providers: [],
	settings: [
		{ key: "defaultProvider", value: "openai", source: "global" },
		{ key: "defaultModel", source: "default" },
	],
	writable: true,
};

function editor(_key: string) {
	return within(screen.getByRole("form", { name: "Change startup model" }));
}

describe("ConfigView settings editing", () => {
	it("explains workspace precedence when a paired default is saved globally", async () => {
		const snapshot = {
			...base,
			settings: base.settings.map((setting) => ({ ...setting, source: "workspace" as const })),
			workspace: { repo: "octo-repo", trusted: true },
		};
		const save = vi.fn(async () => snapshot);
		render(<ConfigView load={async () => snapshot} save={save} repoId="r1" />);
		await screen.findByRole("heading", { name: "Settings" });
		const form = editor("defaultModel");
		await userEvent.selectOptions(form.getByLabelText("File for defaultModel"), "global");
		await userEvent.type(form.getByLabelText("Value for defaultModel"), "model");
		await userEvent.click(form.getByRole("button", { name: "Save" }));
		expect(save).toHaveBeenCalledWith({
			key: "modelDefault",
			scope: "global",
			repoId: "r1",
			value: { provider: "openai", model: "model" },
		});
		expect(await form.findByRole("status")).toHaveTextContent("Workspace defaults still take precedence here.");
	});
	it("discards a pending save and the previous workspace's controls when the repository changes", async () => {
		const alpha = { ...base, workspace: { repo: "Alpha", trusted: true } };
		const beta = { ...base, workspace: { repo: "Beta", trusted: false }, writable: false };
		const next = Promise.withResolvers<ConfigSnapshot>();
		const pending = Promise.withResolvers<ConfigSnapshot>();
		const load = (repoId?: string) => (repoId === "a" ? Promise.resolve(alpha) : next.promise);
		const save = () => pending.promise;
		const view = render(<ConfigView repoId="a" load={load} save={save} />);
		const form = within(await screen.findByRole("form", { name: "Change startup model" }));
		fireEvent.click(form.getByRole("button", { name: "Clear" }));
		view.rerender(<ConfigView repoId="b" load={load} save={save} />);
		expect(screen.getByLabelText("Loading settings")).toBeInTheDocument();
		expect(screen.queryByText("Alpha")).toBeNull();
		expect(screen.queryByRole("form")).toBeNull();
		await act(async () => next.resolve(beta));
		await act(async () => pending.resolve(alpha));
		expect(screen.getByText("Beta")).toBeInTheDocument();
		expect(screen.queryByRole("form")).toBeNull();
	});

	it("tells where hosts and custom providers are defined", async () => {
		const snapshot = { ...base, modelsPath: "/home/u/.octocode/octocodecode/models.json" };
		render(<ConfigView load={async () => snapshot} save={vi.fn()} />);
		await screen.findByRole("heading", { name: "Settings" });
		expect(editor("defaultModel").getByText(/defined in models\.json/)).toHaveTextContent(
			"/home/u/.octocode/octocodecode/models.json",
		);
	});

	it("has no editor when the host does not allow writes or no save is given", async () => {
		const save = vi.fn();
		const view = render(<ConfigView load={async () => ({ ...base, writable: false })} save={save} />);
		await screen.findByRole("heading", { name: "Settings" });
		expect(screen.queryByRole("form")).toBeNull();
		expect(screen.getByText(/Read-only here/)).toBeInTheDocument();
		view.unmount();

		render(<ConfigView load={async () => base} />);
		await screen.findByRole("heading", { name: "Settings" });
		expect(screen.queryByRole("form")).toBeNull();
	});

	it("saves a global value, then shows the host's fresh snapshot and when the default applies", async () => {
		const save = vi.fn(async (command: ConfigSettingCommand): Promise<ConfigSnapshot> => ({
			...base,
			settings:
				command.key === "modelDefault" && command.value
					? [
							{ key: "defaultProvider", value: command.value.provider, source: "global" },
							{ key: "defaultModel", value: command.value.model, source: "global" },
						]
					: base.settings,
		}));
		render(<ConfigView load={async () => base} save={save} />);
		await screen.findByRole("heading", { name: "Settings" });

		const form = editor("defaultProvider");
		const input = form.getByLabelText("Default provider");
		await userEvent.clear(input);
		await userEvent.type(input, "  anthropic ");
		await userEvent.type(form.getByLabelText("Value for defaultModel"), "claude-example");
		await userEvent.click(form.getByRole("button", { name: "Save" }));

		expect(save).toHaveBeenCalledWith({
			key: "modelDefault",
			scope: "global",
			value: { provider: "anthropic", model: "claude-example" },
		});
		expect(await form.findByRole("status")).toHaveTextContent(
			"Saved to global settings. Model defaults apply to new sessions; the current chat keeps its model.",
		);
		const row = screen.getByText("defaultProvider").closest("li") as HTMLElement;
		expect(within(row).getAllByText("anthropic").length).toBeGreaterThan(0);
	});

	it("clears a setting in the chosen file", async () => {
		const save = vi.fn(async (): Promise<ConfigSnapshot> => ({
			...base,
			settings: [{ key: "defaultProvider", source: "default" }, base.settings[1]],
		}));
		render(<ConfigView load={async () => base} save={save} />);
		await screen.findByRole("heading", { name: "Settings" });
		const form = editor("defaultProvider");
		await userEvent.click(form.getByRole("button", { name: "Clear" }));
		expect(save).toHaveBeenCalledWith({ key: "modelDefault", scope: "global", value: null });
		expect(await form.findByRole("status")).toHaveTextContent("Cleared in global settings");
		expect(form.getByLabelText("Default provider")).toHaveValue("");
	});

	it("shows the host's refusal as an alert and keeps the typed value", async () => {
		const save = vi.fn().mockRejectedValue(new Error("The global settings file is invalid, so it was not changed."));
		render(<ConfigView load={async () => base} save={save} />);
		await screen.findByRole("heading", { name: "Settings" });
		const form = editor("defaultModel");
		await userEvent.type(form.getByLabelText("Value for defaultModel"), "gpt-5");
		await userEvent.click(form.getByRole("button", { name: "Save" }));
		expect(await form.findByRole("alert")).toHaveTextContent("settings file is invalid");
		expect(form.getByLabelText("Value for defaultModel")).toHaveValue("gpt-5");
	});

	it("does not save an empty value", async () => {
		const save = vi.fn();
		render(<ConfigView load={async () => base} save={save} />);
		await screen.findByRole("heading", { name: "Settings" });
		expect(editor("defaultModel").getByRole("button", { name: "Save" })).toBeDisabled();
		expect(save).not.toHaveBeenCalled();
	});

	it("offers the workspace file only on a trusted workspace page, and sends its repository", async () => {
		const untrusted: ConfigSnapshot = { ...base, workspace: { repo: "octo-repo", trusted: false } };
		const trusted: ConfigSnapshot = { ...base, workspace: { repo: "octo-repo", trusted: true } };
		const load = vi.fn(async (repoId?: string) => (repoId ? untrusted : base));
		const save = vi.fn(async (): Promise<ConfigSnapshot> => trusted);
		const machine = render(<ConfigView load={load} save={save} />);
		await screen.findByRole("heading", { name: "Settings" });
		expect(editor("defaultModel").getByRole("option", { name: /Workspace settings/ })).toBeDisabled();
		machine.unmount();

		// The page's workspace (the switcher's choice) names the repository; there is no chooser.
		render(<ConfigView load={load} save={save} repoId="r1" />);
		await waitFor(() => expect(load).toHaveBeenLastCalledWith("r1", expect.any(AbortSignal)));
		expect(screen.queryByRole("combobox", { name: "Workspace" })).toBeNull();
		await screen.findByText("Not trusted");
		expect(editor("defaultModel").getByRole("option", { name: /needs a trusted workspace/ })).toBeDisabled();

		load.mockResolvedValue(trusted);
		await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
		await screen.findByText("Trusted");
		const form = editor("defaultModel");
		await userEvent.selectOptions(form.getByLabelText("File for defaultModel"), "workspace");
		await userEvent.type(form.getByLabelText("Value for defaultModel"), "gpt-5");
		await userEvent.click(form.getByRole("button", { name: "Save" }));
		expect(save).toHaveBeenCalledWith({
			key: "modelDefault",
			scope: "workspace",
			value: { provider: "openai", model: "gpt-5" },
			repoId: "r1",
		});
	});
});

describe("terminal auto suggestions", () => {
	const key = "terminal.nextSteps";
	function snapshot(value: boolean | null): ConfigSnapshot {
		return {
			...base,
			workspace: { repo: "octo-repo", trusted: true },
			settings: [
				...base.settings,
				{ key, value: value ?? true, default: true, source: value === null ? "default" : "global" },
			],
		};
	}

	it("toggles globally from a workspace and restores the host default", async () => {
		const save = vi.fn(async (command: ConfigSettingCommand) => {
			if (command.key !== key) throw new Error("Expected the terminal setting");
			return snapshot(command.value);
		});
		render(<ConfigView repoId="r1" load={async () => snapshot(null)} save={save} />);
		const toggle = await screen.findByRole("checkbox", { name: "Auto suggestions" });
		expect(toggle).toBeChecked();
		expect(toggle).toHaveAccessibleDescription(/Terminal only.*one extra model request.*removes the suggestion tool/);
		expect(screen.getByText("Global default")).toBeInTheDocument();
		expect(screen.queryByRole("button", { name: /Restore default/ })).toBeNull();
		expect(save).not.toHaveBeenCalled();

		await userEvent.click(toggle);
		expect(save).toHaveBeenLastCalledWith({ key, scope: "global", repoId: "r1", value: false });
		expect(toggle).not.toBeChecked();
		expect(screen.getByText("Global override")).toBeInTheDocument();

		await userEvent.click(toggle);
		expect(save).toHaveBeenLastCalledWith({ key, scope: "global", repoId: "r1", value: true });
		expect(toggle).toBeChecked();
		await userEvent.click(screen.getByRole("button", { name: "Restore default (on)" }));
		expect(save).toHaveBeenLastCalledWith({ key, scope: "global", repoId: "r1", value: null });
		expect(screen.getByText("Global default")).toBeInTheDocument();
		expect(toggle).toBeChecked();
	});

	it("keeps the host value on refusal and blocks competing changes while saving", async () => {
		const pending = Promise.withResolvers<ConfigSnapshot>();
		const save = vi.fn(() => pending.promise);
		render(<ConfigView load={async () => snapshot(false)} save={save} />);
		const toggle = await screen.findByRole("checkbox", { name: "Auto suggestions" });
		await userEvent.click(toggle);
		expect(save).toHaveBeenCalledWith({ key, scope: "global", value: true });
		expect(toggle).toBeDisabled();
		expect(screen.getByRole("button", { name: /Restore default/ })).toBeDisabled();
		await act(async () => pending.reject(new Error("Cannot write global settings.")));
		expect(await screen.findByRole("alert")).toHaveTextContent("Cannot write global settings.");
		expect(toggle).toBeEnabled();
		expect(toggle).not.toBeChecked();
	});

	it("shows a read-only value and hides the row entirely on older hosts", async () => {
		const save = vi.fn();
		const view = render(<ConfigView load={async () => ({ ...snapshot(false), writable: false })} save={save} />);
		const row = (await screen.findByText("Auto suggestions")).closest("li") as HTMLElement;
		expect(within(row).getByText("Off")).toBeInTheDocument();
		expect(within(row).queryByRole("checkbox")).toBeNull();
		expect(within(row).queryByRole("button")).toBeNull();
		view.unmount();
		render(<ConfigView load={async () => base} save={save} />);
		await screen.findByRole("heading", { name: "Settings" });
		expect(screen.queryByText("Auto suggestions")).toBeNull();
		expect(save).not.toHaveBeenCalled();
	});
});

describe("setting save timing", () => {
	it.each([
		{ key: "defaultProvider", action: "Save" },
		{ key: "defaultProvider", action: "Clear" },
		{ key: "defaultModel", action: "Save" },
		{ key: "defaultModel", action: "Clear" },
	])("explains that $action of $key affects new sessions", async ({ key, action }) => {
		const save = vi.fn().mockResolvedValue(undefined);
		render(<SettingEditor setting={{ key, value: "fixture-value", source: "global" }} save={save} />);

		await userEvent.click(screen.getByRole("button", { name: action }));

		expect(save).toHaveBeenCalledWith({ key, scope: "global", value: action === "Clear" ? null : "fixture-value" });
		const status = await screen.findByRole("status");
		expect(status).toHaveTextContent("Model defaults apply to new sessions; the current chat keeps its model.");
		expect(status).not.toHaveTextContent("/reload");
	});

	it("retains reload guidance for other settings", async () => {
		const save = vi.fn().mockResolvedValue(undefined);
		render(<SettingEditor setting={{ key: "theme", value: "dark", source: "global" }} save={save} />);

		await userEvent.click(screen.getByRole("button", { name: "Save" }));

		expect(await screen.findByRole("status")).toHaveTextContent(
			"Saved to global settings. Running sessions pick it up with /reload.",
		);
	});
});
