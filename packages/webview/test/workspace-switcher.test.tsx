/** @vitest-environment jsdom */
import type { DaemonRepo } from "@octocodeai/octocode-contracts/daemon";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandPalette } from "../src/app/features/CommandPalette.tsx";
import {
	useWorkspaceSwitch,
	WorkspaceSwitcher,
	WorkspaceSwitchProvider,
} from "../src/app/features/WorkspaceSwitcher.tsx";
import { workspaceSections } from "../src/app/features/workspace-list.ts";

const repo = (id: string, name: string, extra: Partial<DaemonRepo> = {}): DaemonRepo => ({
	id,
	name,
	sessions: 0,
	hasReports: false,
	...extra,
});
const repos: DaemonRepo[] = [
	repo("ws-main", "octo", { sessions: 2, group: "ws-main" }),
	repo("ws-wt", "feature", { group: "ws-main", worktree: true }),
	repo("ws-beta", "beta", { sessions: 1 }),
	repo("ws-pin", "pinned-one"),
	repo("ws-cur", "current"),
];
const prefs = { recent: ["ws-beta", "ws-cur"], pinned: ["ws-pin"] };

function LoadProblem() {
	return <output aria-label="Workspace loading problem">{useWorkspaceSwitch()?.problem}</output>;
}

describe("workspaceSections", () => {
	it("lists pinned, then recent, then the rest with worktrees under their main checkout", () => {
		const sections = workspaceSections(repos, prefs, "");
		expect(sections.map((section) => [section.title, section.rows.map((row) => [row.label, row.nested])])).toEqual([
			["Pinned", [["pinned-one", false]]],
			[
				"Recent",
				[
					["beta", false],
					["current", false],
				],
			],
			[
				"All workspaces",
				[
					["octo", false],
					["octo › feature", true],
				],
			],
		]);
	});

	it("drops remembered ids the daemon no longer lists, and keeps a worktree whose main is elsewhere", () => {
		const sections = workspaceSections(repos, { recent: ["gone", "ws-main"], pinned: ["gone"] }, "");
		expect(sections.map((section) => [section.title, section.rows.map((row) => row.label)])).toEqual([
			["Recent", ["octo"]],
			["All workspaces", ["octo › feature", "beta", "pinned-one", "current"]],
		]);
	});

	it("searches by fuzzy name, worktrees by their main checkout too", () => {
		const labels = (query: string) =>
			workspaceSections(repos, prefs, query).flatMap((section) => section.rows.map((row) => row.label));
		expect(labels("bta")).toEqual(["beta"]);
		expect(labels("FEAT")).toEqual(["octo › feature"]);
		expect(labels("octo")).toEqual(["octo", "octo › feature"]);
		expect(labels("zzz")).toEqual([]);
	});
});

const fetchMock = vi.fn<typeof fetch>();
let saved: { recent?: string[]; pinned?: string[] }[] = [];
function daemon({ writable = true } = {}) {
	let stored = { ...prefs };
	saved = [];
	fetchMock.mockImplementation(async (input, init) => {
		const url = String(input);
		if (url === "/api/access") return Response.json({ writable });
		if (url === "/api/repos") return Response.json({ repos });
		if (url === "/api/web-prefs" && init?.method === "POST") {
			const body = JSON.parse(String(init.body)) as { workspaces: { recent?: string[]; pinned?: string[] } };
			saved.push(body.workspaces);
			stored = { ...stored, ...body.workspaces };
			return Response.json({ sound: false, workspaces: stored });
		}
		if (url === "/api/web-prefs") return Response.json({ sound: false, workspaces: stored });
		return Response.json({ error: "Not found" }, { status: 404 });
	});
}
const mount = (children = <WorkspaceSwitcher name="current" />) =>
	render(
		<WorkspaceSwitchProvider access="tok" current="ws-cur">
			<input aria-label="Elsewhere" />
			{children}
		</WorkspaceSwitchProvider>,
	);
const press = (key: string, init: KeyboardEventInit = {}) =>
	fireEvent.keyDown(document.activeElement ?? document.body, { key, ...init });
const optionNames = () => screen.getAllByRole("option").map((option) => option.dataset.label);

beforeEach(() => {
	fetchMock.mockReset();
	vi.stubGlobal("fetch", fetchMock);
	history.replaceState(null, "", "/w/ws-cur/#table?state=todo");
});
afterEach(() => {
	vi.unstubAllGlobals();
	history.replaceState(null, "", "/");
});

describe("WorkspaceSwitcher", () => {
	it("opens with w into a search box listing pinned, recent, then the rest", async () => {
		daemon();
		mount();
		await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/repos")).toBe(true));
		const trigger = screen.getByRole("button", { name: /Switch workspace/ });
		expect(trigger).toHaveTextContent("current");
		act(() => {
			document.body.focus();
		});
		press("w");
		const search = await screen.findByRole("combobox", { name: "Search workspaces" });
		expect(search).toHaveFocus();
		// The page records its own workspace as most recent on load.
		await waitFor(() => expect(optionNames()).toEqual(["pinned-one", "current", "beta", "octo", "octo › feature"]));
		expect(screen.getByRole("option", { name: /current/ })).toHaveAttribute("aria-current", "true");
		fireEvent.change(search, { target: { value: "bta" } });
		expect(optionNames()).toEqual(["beta"]);
		press("Escape");
		expect(screen.queryByRole("combobox", { name: "Search workspaces" })).toBeNull();
		expect(trigger).toHaveFocus();
	});

	it("does not open on w typed into a field", async () => {
		daemon();
		mount();
		screen.getByRole("textbox", { name: "Elsewhere" }).focus();
		press("w");
		expect(screen.queryByRole("combobox", { name: "Search workspaces" })).toBeNull();
	});

	it("moves with the arrows and switches in place with Enter, keeping the view", async () => {
		daemon();
		mount();
		const popstate = vi.fn();
		window.addEventListener("popstate", popstate);
		fireEvent.click(screen.getByRole("button", { name: /Switch workspace/ }));
		await waitFor(() => expect(optionNames()[2]).toBe("beta"));
		expect(screen.getAllByRole("option")[0]).toHaveAttribute("aria-selected", "true");
		press("ArrowDown");
		expect(screen.getAllByRole("option")[1]).toHaveAttribute("aria-selected", "true");
		press("ArrowUp");
		press("ArrowUp");
		expect(screen.getAllByRole("option")[4]).toHaveAttribute("aria-selected", "true");
		press("ArrowDown");
		press("ArrowDown");
		press("ArrowDown");
		expect(screen.getAllByRole("option")[2]).toHaveAttribute("data-label", "beta");
		press("Enter");
		expect(location.pathname).toBe("/w/ws-beta/");
		expect(location.hash).toBe("#table");
		expect(popstate).toHaveBeenCalled();
		expect(screen.queryByRole("combobox", { name: "Search workspaces" })).toBeNull();
		window.removeEventListener("popstate", popstate);
	});

	it("opens the highlighted workspace in a new tab with ⌘Enter", async () => {
		daemon();
		const open = vi.fn(() => ({ opener: window }) as unknown as Window);
		vi.stubGlobal("open", open);
		mount();
		fireEvent.click(screen.getByRole("button", { name: /Switch workspace/ }));
		await waitFor(() => expect(optionNames()).toHaveLength(5));
		await waitFor(() => expect(optionNames()[2]).toBe("beta"));
		press("ArrowDown");
		press("ArrowDown");
		press("Enter", { metaKey: true });
		expect(open).toHaveBeenCalledWith("/w/ws-beta/#table", "_blank");
		expect(location.pathname).toBe("/w/ws-cur/");
	});

	it("pins and unpins a workspace from its row", async () => {
		daemon();
		mount();
		fireEvent.click(screen.getByRole("button", { name: /Switch workspace/ }));
		await waitFor(() => expect(optionNames()).toHaveLength(5));
		fireEvent.click(screen.getByRole("button", { name: "Pin beta" }));
		await waitFor(() => expect(saved.at(-1)).toEqual({ pinned: ["ws-beta", "ws-pin"] }));
		await waitFor(() => expect(optionNames().slice(0, 2)).toEqual(["beta", "pinned-one"]));
		const pinned = screen.getByRole("group", { name: "Pinned" });
		expect(within(pinned).getByRole("button", { name: "Unpin beta" })).toHaveAttribute("aria-pressed", "true");
	});

	it("records the current workspace as most recent once the token may save", async () => {
		daemon();
		mount();
		await waitFor(() => expect(saved).toEqual([{ recent: ["ws-cur", "ws-beta"] }]));
	});

	it("recovers the initial workspace load on reopening and restores saved preferences", async () => {
		daemon();
		fetchMock.mockRejectedValueOnce(new Error("Workspace list unavailable"));
		mount(
			<>
				<WorkspaceSwitcher name="current" />
				<LoadProblem />
			</>,
		);
		await waitFor(() =>
			expect(screen.getByLabelText("Workspace loading problem")).toHaveTextContent("Workspace list unavailable"),
		);
		fireEvent.click(screen.getByRole("button", { name: /Switch workspace/ }));
		await waitFor(() => expect(optionNames()).toEqual(["pinned-one", "current", "beta", "octo", "octo › feature"]));
		expect(screen.getByLabelText("Workspace loading problem")).toBeEmptyDOMElement();
		await waitFor(() => expect(saved).toEqual([{ recent: ["ws-cur", "ws-beta"] }]));
	});

	it("preserves visit-only pins and their save warning when the workspace list refreshes", async () => {
		daemon({ writable: false });
		mount();
		fireEvent.click(screen.getByRole("button", { name: /Switch workspace/ }));
		await waitFor(() => expect(optionNames()).toHaveLength(5));
		fireEvent.click(screen.getByRole("button", { name: "Pin beta" }));
		expect(screen.getByText("This link cannot save pins; they last until the page closes.")).toBeInTheDocument();
		press("Escape");
		fireEvent.click(screen.getByRole("button", { name: /Switch workspace/ }));
		await waitFor(() => expect(screen.getByRole("button", { name: "Unpin beta" })).toBeInTheDocument());
		expect(screen.getByText("This link cannot save pins; they last until the page closes.")).toBeInTheDocument();
		expect(saved).toEqual([]);
	});

	it("retries an unavailable access check instead of remembering it as a read-only link", async () => {
		daemon();
		const handler = fetchMock.getMockImplementation()!;
		let attempts = 0;
		fetchMock.mockImplementation((input, init) => {
			if (String(input) === "/api/access" && ++attempts === 1)
				return Promise.resolve(Response.json({ error: "Access temporarily unavailable" }, { status: 503 }));
			return handler(input, init);
		});
		mount(
			<>
				<WorkspaceSwitcher name="current" />
				<LoadProblem />
			</>,
		);
		await waitFor(() =>
			expect(screen.getByLabelText("Workspace loading problem")).toHaveTextContent("Access temporarily unavailable"),
		);
		fireEvent.click(screen.getByRole("button", { name: /Switch workspace/ }));
		await waitFor(() => expect(saved).toEqual([{ recent: ["ws-cur", "ws-beta"] }]));
		expect(attempts).toBe(2);
		expect(screen.getByLabelText("Workspace loading problem")).toBeEmptyDOMElement();
	});

	it("saves rapid pin edits in order without replacing the newer selection with an older reply", async () => {
		daemon();
		mount();
		await waitFor(() => expect(saved).toHaveLength(1));
		fireEvent.click(screen.getByRole("button", { name: /Switch workspace/ }));
		await waitFor(() => expect(optionNames()).toHaveLength(5));
		const handler = fetchMock.getMockImplementation()!;
		let finish!: () => void;
		const held = new Promise<void>((resolve) => {
			finish = resolve;
		});
		fetchMock.mockImplementationOnce(async (input, init) => {
			await held;
			return handler(input, init);
		});
		fireEvent.click(screen.getByRole("button", { name: "Pin beta" }));
		const writes = () => fetchMock.mock.calls.filter(([, init]) => init?.method === "POST");
		await waitFor(() => expect(writes()).toHaveLength(2));
		fireEvent.click(screen.getByRole("button", { name: "Pin octo" }));
		expect(screen.getByRole("button", { name: "Unpin beta" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Unpin octo" })).toBeInTheDocument();
		expect(writes()).toHaveLength(2);
		await act(async () => finish());
		await waitFor(() => expect(saved.at(-1)).toEqual({ pinned: ["ws-main", "ws-beta", "ws-pin"] }));
		expect(screen.getByRole("button", { name: "Unpin beta" })).toBeInTheDocument();
		expect(screen.getByRole("button", { name: "Unpin octo" })).toBeInTheDocument();
	});

	it("records nothing with a read-only token", async () => {
		daemon({ writable: false });
		mount();
		await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/web-prefs")).toBe(true));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(saved).toEqual([]);
	});

	it("lists the workspaces in ⌘K, and switches from there", async () => {
		daemon();
		const close = vi.fn();
		mount(<CommandPalette commands={[]} onClose={close} />);
		const entry = await screen.findByRole("option", { name: /Switch to beta/ });
		expect(screen.queryByRole("option", { name: /Switch to current/ })).toBeNull();
		fireEvent.click(entry);
		expect(close).toHaveBeenCalled();
		expect(location.pathname).toBe("/w/ws-beta/");
	});
});
