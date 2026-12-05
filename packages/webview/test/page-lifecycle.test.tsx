/** @vitest-environment jsdom */
import type { Snapshot } from "@octocodeai/octocode-contracts/snapshot";
import { act, fireEvent, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { mountPage } from "../src/page.tsx";

vi.mock("../src/app/live/index.ts", () => ({ live: null }));

it("keeps a cached page interactive on Back and unmounts it on final departure", async () => {
	const snapshot: Snapshot = { repo: "workspace", generatedAt: 1, states: ["todo"], idleMs: 1000, items: [] };
	document.body.innerHTML = '<div id="app"></div><script id="data" type="application/json"></script>';
	document.getElementById("data")!.textContent = JSON.stringify(snapshot);
	history.replaceState(null, "", "#board");
	await act(async () => mountPage());
	const main = screen.getByRole("main");

	await act(async () => {
		window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: true }));
		window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true }));
	});
	expect(screen.getByRole("main")).toBe(main);
	fireEvent.keyDown(document.body, { key: "k", metaKey: true });
	expect(await screen.findByRole("combobox", { name: "Search commands and items" })).toBeInTheDocument();

	await act(async () => {
		window.dispatchEvent(new PageTransitionEvent("pagehide", { persisted: false }));
	});
	expect(screen.queryByRole("main")).toBeNull();
	expect(screen.queryByRole("combobox")).toBeNull();
});
