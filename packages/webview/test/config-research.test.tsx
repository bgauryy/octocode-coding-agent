/** @vitest-environment jsdom */
import type { ResearchConfigCommand } from "@octocodeai/octocode-contracts/config";
import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ResearchPanel } from "../src/app/config/ResearchPanel.tsx";

afterEach(cleanup);

const row = (over: { key: string } & Record<string, unknown>) => ({
	setting: null,
	value: null,
	set: false,
	source: "default",
	path: null,
	default: null,
	workspace: "no",
	credential: false,
	...over,
});
const list = {
	settings: [
		row({ key: "OCTOCODE_ENABLE_LOCAL", setting: "local.enabled", value: false, default: false }),
		row({ key: "GITHUB_API_URL", value: "https://ghe.test", set: true, source: "home .env", path: "/h/.env" }),
		row({ key: "TAVILY_API_KEY", set: true, source: "env", credential: true }),
		row({ key: "EXA_API_KEY", credential: true }),
	],
	diagnostics: [],
};

const api = () => ({
	list: vi.fn(async () => list),
	change: vi.fn(async (_command: ResearchConfigCommand) => list),
});

describe("ResearchPanel", () => {
	it("shows every setting with where its value comes from, and never a key", async () => {
		render(<ResearchPanel api={api()} reloadKey="a" />);
		expect(await screen.findByText("GITHUB_API_URL")).toBeTruthy();
		expect(screen.getByText("https://ghe.test")).toBeTruthy();
		expect(screen.getByText("/h/.env")).toBeTruthy();
		expect(screen.getByText("Key set")).toBeTruthy();
		expect(screen.getByText("No key")).toBeTruthy();
	});

	it("saves a text value, flips a switch and unsets", async () => {
		const host = api();
		render(<ResearchPanel api={host} reloadKey="a" />);
		const field = await screen.findByLabelText("Value for GITHUB_API_URL");
		await userEvent.clear(field);
		await userEvent.type(field, "https://other.test");
		await userEvent.click(screen.getAllByRole("button", { name: "Save" })[0]);
		expect(host.change).toHaveBeenLastCalledWith({ action: "set", key: "GITHUB_API_URL", value: "https://other.test" });
		await userEvent.click(screen.getByLabelText("Value for OCTOCODE_ENABLE_LOCAL"));
		expect(host.change).toHaveBeenLastCalledWith({ action: "set", key: "OCTOCODE_ENABLE_LOCAL", value: "true" });
		await userEvent.click(screen.getByRole("button", { name: "Unset" }));
		expect(host.change).toHaveBeenLastCalledWith({ action: "unset", key: "GITHUB_API_URL" });
	});

	it("takes a key in a write-only field and empties it after saving", async () => {
		const host = api();
		render(<ResearchPanel api={host} reloadKey="a" />);
		const field = await screen.findByLabelText<HTMLInputElement>("New value for EXA_API_KEY");
		expect(field.type).toBe("password");
		await userEvent.type(field, "sk-new");
		await userEvent.click(screen.getByRole("button", { name: "Add" }));
		expect(host.change).toHaveBeenLastCalledWith({ action: "set", key: "EXA_API_KEY", value: "sk-new" });
		expect(field.value).toBe("");
	});

	it("keeps focus and shows Saved when the saved value comes back changed", async () => {
		const saved = {
			...list,
			settings: list.settings.map((item) =>
				item.key === "GITHUB_API_URL" ? { ...item, value: "https://other.test" } : item,
			),
		};
		const host = { list: vi.fn(async () => list), change: vi.fn(async (_command: ResearchConfigCommand) => saved) };
		render(<ResearchPanel api={host} reloadKey="a" />);
		const field = await screen.findByLabelText<HTMLInputElement>("Value for GITHUB_API_URL");
		await userEvent.clear(field);
		await userEvent.type(field, "https://other.test{Enter}");
		expect(await screen.findByText(/^Saved to your Octocode settings/)).toBeTruthy();
		const after = screen.getByLabelText<HTMLInputElement>("Value for GITHUB_API_URL");
		expect(after).toBe(field);
		expect(document.activeElement).toBe(field);
		expect(after.value).toBe("https://other.test");
	});

	it("keeps the switch enabled and focused while it saves", async () => {
		const host = api();
		render(<ResearchPanel api={host} reloadKey="a" />);
		const toggle = await screen.findByLabelText<HTMLInputElement>("Value for OCTOCODE_ENABLE_LOCAL");
		toggle.focus();
		await userEvent.keyboard(" ");
		expect(await screen.findByText(/^Saved to your Octocode settings/)).toBeTruthy();
		expect(document.activeElement).toBe(screen.getByLabelText("Value for OCTOCODE_ENABLE_LOCAL"));
	});

	it("shows why the settings cannot load", async () => {
		const host = {
			list: vi.fn(async () => Promise.reject(new Error("binary not found. Rebuild: yarn build"))),
			change: vi.fn(),
		};
		render(<ResearchPanel api={host} reloadKey="a" />);
		expect((await screen.findByRole("alert")).textContent).toContain("binary not found. Rebuild: yarn build");
	});

	it("explains itself without an api", () => {
		render(<ResearchPanel reloadKey="a" />);
		expect(screen.getByText(/page the Octocode terminal opens/)).toBeTruthy();
	});
});
