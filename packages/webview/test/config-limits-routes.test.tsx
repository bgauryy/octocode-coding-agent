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

	it("lists what each purpose and profile runs on, read-only", async () => {
		render(<ConfigView load={async () => ({ ...base, routes })} save={vi.fn()} />);
		const heading = await screen.findByRole("heading", { name: "Subagent models" });
		const panel = within(heading.closest("section")!);
		expect(panel.getByText("openai/gpt-5-mini (subagents.models.small)")).toBeInTheDocument();
		expect(panel.getByText("browser")).toBeInTheDocument();
		expect(panel.queryByRole("button")).toBeNull();
		expect(panel.queryByRole("textbox")).toBeNull();
	});

	it("shows no routes panel without routes", async () => {
		render(<ConfigView load={async () => base} />);
		await screen.findByRole("heading", { name: "Settings" });
		expect(screen.queryByRole("heading", { name: "Subagent models" })).toBeNull();
	});
});
