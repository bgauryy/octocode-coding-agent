/** @vitest-environment jsdom */
import {
	CONFIG_PROTOCOL_VERSION,
	type ConfigProviderCommand,
	type ConfigSnapshot,
} from "@octocodeai/octocode-contracts/config";
import { cleanup, render, screen } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConfigView } from "../src/app/config/ConfigView.tsx";

afterEach(cleanup);

const snapshot: ConfigSnapshot = {
	protocolVersion: CONFIG_PROTOCOL_VERSION,
	generatedAt: Date.UTC(2026, 10, 22),
	keychainAvailable: true,
	providers: [
		{
			provider: "gateway",
			name: "My gateway",
			configured: true,
			sources: [{ kind: "keychain" }],
			models: ["m1", "m2", "m3"],
			modelChoice: { ids: ["m1", "m2", "m3"], hidden: ["m3", "gone"] },
		},
	],
	settings: [],
	writable: true,
};

describe("provider model checkboxes", () => {
	it("saves a preferred model separately from the default provider", async () => {
		const saveProvider = vi.fn(async (_command: ConfigProviderCommand) => snapshot);
		render(<ConfigView load={async () => snapshot} saveProvider={saveProvider} />);
		await userEvent.click(await screen.findByRole("button", { name: "Choose models of My gateway" }));
		const select = screen.getByRole("combobox", { name: "Preferred model" });
		const options = [...(select as HTMLSelectElement).options].map((option) => option.value);
		expect(options).toHaveLength(3);
		await userEvent.selectOptions(select, options[1]);
		await userEvent.click(screen.getByRole("button", { name: "Save preference" }));
		expect(saveProvider.mock.calls[0]?.[0]).toEqual({
			action: "set-provider-model",
			provider: "gateway",
			model: options[1],
		});
		await userEvent.click(screen.getByRole("button", { name: "Set as default provider" }));
		expect(saveProvider.mock.calls[1]?.[0]).toEqual({ action: "set-default-provider", provider: "gateway" });
	});

	it("can clear a saved preference after its model is hidden", async () => {
		const row = snapshot.providers[0];
		const data = { ...snapshot, providers: [{ ...row, modelChoice: { ...row.modelChoice!, preferred: "m3" } }] };
		const saveProvider = vi.fn(async (_command: ConfigProviderCommand) => snapshot);
		render(<ConfigView load={async () => data} saveProvider={saveProvider} />);
		await userEvent.click(await screen.findByRole("button", { name: "Choose models of My gateway" }));
		const select = screen.getByRole("combobox", { name: "Preferred model" });
		expect(select).toHaveValue("m3");
		expect(screen.getByRole("option", { name: "m3 (unavailable)" })).toBeDisabled();
		await userEvent.selectOptions(select, "");
		await userEvent.click(screen.getByRole("button", { name: "Save preference" }));
		expect(saveProvider.mock.calls[0]?.[0]).toEqual({ action: "set-provider-model", provider: "gateway", model: null });
	});

	it("ticks what is not hidden and saves the unticked ids with the unlisted hidden ones", async () => {
		const saveProvider = vi.fn(async (_command: ConfigProviderCommand) => snapshot);
		render(<ConfigView load={async () => snapshot} saveProvider={saveProvider} />);
		expect(await screen.findByText("2 of 3 shown")).toBeInTheDocument();
		await userEvent.click(screen.getByRole("button", { name: "Choose models of My gateway" }));
		const boxes = screen.getAllByRole("checkbox");
		expect(boxes.map((box) => (box as HTMLInputElement).checked)).toEqual([true, true, false]);
		await userEvent.click(boxes[0]);
		await userEvent.click(screen.getByRole("button", { name: "Save models" }));
		expect(saveProvider.mock.calls[0]?.[0]).toEqual({
			action: "set-models",
			provider: "gateway",
			hidden: ["gone", "m1", "m3"],
		});
	});

	it("searches the list", async () => {
		render(<ConfigView load={async () => snapshot} saveProvider={vi.fn()} />);
		await userEvent.click(await screen.findByRole("button", { name: "Choose models of My gateway" }));
		await userEvent.type(screen.getByLabelText("Search models of My gateway"), "m2");
		expect(screen.getAllByRole("checkbox")).toHaveLength(1);
	});

	it("tells which pinned default model setting the default provider replaced, as the terminal does", async () => {
		const row = snapshot.providers[0];
		const pinned = {
			...snapshot,
			providers: [{ ...row, modelChoice: { ...row.modelChoice!, preferred: "m2" } }],
			settings: [
				{ key: "defaultProvider", value: "openai", source: "global" as const },
				{ key: "defaultModel", value: "gpt-a", source: "global" as const },
			],
		};
		const after: ConfigSnapshot = {
			...pinned,
			providers: [
				{ ...pinned.providers[0], modelChoice: { ...pinned.providers[0].modelChoice, defaultProvider: true } },
			],
			settings: [
				{ key: "defaultProvider", value: "gateway", source: "global" },
				{ key: "defaultModel", source: "default" },
			],
		};
		const saveProvider = vi.fn(async (_command: ConfigProviderCommand) => after);
		render(<ConfigView load={async () => pinned} saveProvider={saveProvider} />);
		await userEvent.click(await screen.findByRole("button", { name: "Choose models of My gateway" }));
		await userEvent.click(screen.getByRole("button", { name: "Set as default provider" }));
		expect(await screen.findByRole("status")).toHaveTextContent(
			"Saved global default provider: My gateway. New chats use its preferred model. It replaced the pinned default model openai/gpt-a.",
		);
	});

	it("says nothing about a replaced model when none was pinned", async () => {
		const after = { ...snapshot, settings: [{ key: "defaultProvider", value: "gateway", source: "global" as const }] };
		const saveProvider = vi.fn(async (_command: ConfigProviderCommand) => after);
		render(<ConfigView load={async () => snapshot} saveProvider={saveProvider} />);
		await userEvent.click(await screen.findByRole("button", { name: "Choose models of My gateway" }));
		await userEvent.click(screen.getByRole("button", { name: "Set as default provider" }));
		await vi.waitFor(() => expect(saveProvider).toHaveBeenCalled());
		expect(screen.queryByText(/replaced the pinned/)).toBeNull();
	});
});
