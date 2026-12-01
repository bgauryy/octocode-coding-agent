/** @vitest-environment jsdom */
import type { WarningEntry } from "@octocodeai/octocode-contracts";
import { act, render, screen } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { createStore, type StoreApi } from "zustand/vanilla";
import { WarningsView } from "../src/app/live/WarningsView.tsx";
import { indexBacklog } from "../src/app/model/backlog.ts";

const { warnings, live } = vi.hoisted(() => {
	const warnings = vi.fn();
	const live: { api: { warnings: typeof warnings }; session: unknown } = { api: { warnings }, session: undefined };
	return { warnings, live };
});
vi.mock("../src/app/live/session.tsx", () => ({ useLive: () => live }));
const index = indexBacklog({ repo: "r", generatedAt: 0, states: [], idleMs: 1, items: [] });
const entry = (id: string, extra: Partial<WarningEntry> = {}): WarningEntry => ({
	id,
	source: "mcp",
	severity: "warning",
	title: `Title ${id}`,
	detail: [],
	firstSeen: 1,
	lastSeen: 1,
	count: 1,
	...extra,
});
const application = (revision: number) => ({
	sessionId: "s1",
	activities: [{ id: "warnings", kind: "warnings", at: revision, text: "", source: "live", data: { revision } }],
});
let store: StoreApi<{ application: unknown }>;
beforeEach(() => {
	warnings.mockReset();
	store = createStore<{ application: unknown }>(() => ({ application: application(1) }));
	live.session = store;
});
const view = () => render(<WarningsView index={index} params={{}} setParams={() => {}} />);

it("groups entries by severity with detail and a copyable fix, and hides resolved ones", async () => {
	warnings.mockResolvedValue({
		revision: 1,
		warnings: [
			entry("w", { detail: ["line one"], fix: { command: "/mcp" } }),
			entry("e", { severity: "error", fix: { url: "https://example.test/fix" } }),
			entry("gone", { resolved: true }),
		],
	});
	view();
	expect(await screen.findByText(/Title w/)).toBeInTheDocument();
	expect(screen.getByRole("region", { name: "Errors" })).toHaveTextContent("Title e");
	expect(screen.getByRole("region", { name: "Warnings" })).toHaveTextContent("line one");
	expect(screen.getByText("/mcp")).toBeInTheDocument();
	expect(screen.getByRole("button", { name: "Copy /mcp" })).toBeInTheDocument();
	expect(screen.getByRole("link", { name: "https://example.test/fix" })).toHaveAttribute(
		"href",
		"https://example.test/fix",
	);
	expect(screen.queryByText(/Title gone/)).not.toBeInTheDocument();
	expect(screen.getByText(/Show\s+resolved \(1\)/)).toBeInTheDocument();
});

it("reads the list again when the session announces a new revision", async () => {
	warnings.mockResolvedValueOnce({ revision: 1, warnings: [entry("a")] });
	warnings.mockResolvedValueOnce({ revision: 2, warnings: [entry("a"), entry("b")] });
	view();
	await screen.findByText(/Title a/);
	act(() => store.setState({ application: application(2) }));
	expect(await screen.findByText(/Title b/)).toBeInTheDocument();
	expect(warnings).toHaveBeenCalledTimes(2);
});

it("shows an empty state", async () => {
	warnings.mockResolvedValue({ revision: 0, warnings: [] });
	view();
	expect(await screen.findByText("No warnings")).toBeInTheDocument();
});
