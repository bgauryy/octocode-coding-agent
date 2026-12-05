/** @vitest-environment jsdom */
import type { Snapshot } from "@octocodeai/octocode-contracts/snapshot";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { App } from "../src/app/App.tsx";
import { createBacklogStore, type LiveExtension } from "../src/app/extension.ts";
import { live } from "../src/app/live/index.ts";

const snapshot: Snapshot = {
	repo: "workspace",
	generatedAt: 0,
	idleMs: 1000,
	states: ["backlog", "todo", "ongoing", "done"],
	items: [],
};

afterEach(() => vi.restoreAllMocks());

it("keeps navigation available when a view fails, supports retry, and clears failure when changing views", async () => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	let broken = true;
	function FragileView() {
		if (broken) throw new Error("Could not render this snapshot");
		return <h2>Recovered view</h2>;
	}
	if (!live) throw new Error("Expected live extension");
	const extension: LiveExtension = {
		...live,
		Provider: ({ children }) => children,
		ConnectionStatus: () => null,
		Notifications: () => null,
		SessionNotices: undefined,
		themePrefs: { read: async () => "system", save: async () => {} },
		useNeedsYou: () => undefined,
		views: [{ name: "fragile", label: "Fragile", Icon: () => null, Component: FragileView }],
	};
	history.replaceState(null, "", "#fragile");
	render(<App backlog={createBacklogStore(snapshot)} live={extension} />);
	expect(screen.getByRole("alert")).toHaveTextContent("Fragile view could not be displayed");
	expect(screen.getByRole("navigation", { name: "Views" })).toBeInTheDocument();
	broken = false;
	fireEvent.click(screen.getByRole("button", { name: "Try again" }));
	expect(screen.getByRole("heading", { name: "Recovered view" })).toBeInTheDocument();
	await act(async () => {
		location.hash = "#table";
		window.dispatchEvent(new HashChangeEvent("hashchange"));
	});
	expect(screen.queryByRole("alert")).toBeNull();
	expect(screen.getByRole("link", { name: "Table", current: "page" })).toBeInTheDocument();
	broken = true;
	await act(async () => {
		location.hash = "#fragile";
		window.dispatchEvent(new HashChangeEvent("hashchange"));
	});
	expect(screen.getByRole("alert")).toBeInTheDocument();
	await act(async () => {
		location.hash = "#tree";
		window.dispatchEvent(new HashChangeEvent("hashchange"));
	});
	expect(screen.queryByRole("alert")).toBeNull();
	expect(screen.getByRole("link", { name: "Tree", current: "page" })).toBeInTheDocument();
});

it("opens the design gallery while the backlog snapshot is still loading", () => {
	history.replaceState(null, "", "#design");
	render(<App backlog={createBacklogStore(snapshot, false)} live={null} />);
	expect(screen.getByRole("navigation", { name: "Components" })).toBeInTheDocument();
	expect(screen.queryByLabelText("Loading board")).toBeNull();
});
