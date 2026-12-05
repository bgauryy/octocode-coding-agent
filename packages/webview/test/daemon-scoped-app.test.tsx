/** @vitest-environment jsdom */
import type { Snapshot } from "@octocodeai/octocode-contracts/snapshot";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonShell } from "../src/app/daemon/DaemonShell.tsx";
import { DaemonPage, DaemonScopedApp } from "../src/app/daemon/ScopedApp.tsx";
import { pushPath } from "../src/app/hooks.ts";
import { daemonLive } from "../src/app/daemon/live.ts";
import { createBacklogStore } from "../src/app/extension.ts";
import { live } from "../src/app/live/index.ts";
import { FakeSocket, snapshotItem } from "./helpers.ts";

const snapshot: Snapshot = {
	repo: "repo",
	generatedAt: 1000,
	states: ["backlog", "todo", "ongoing", "done"],
	idleMs: 100_000,
	items: [snapshotItem("B1", { title: "Fix the save bug", state: "todo", goal: "Saving works" })],
};
const fetchMock = vi.fn<typeof fetch>();
const answerAccess = (reply: () => Response | Promise<Response>) =>
	fetchMock.mockImplementation(async (input) =>
		String(input).endsWith("/api/access") ? reply() : new Response("{}", { status: 200 }),
	);
const page = (kind: "repo" | "session", access = "tok") => {
	if (!live) throw new Error("live extension");
	return (
		<DaemonScopedApp backlog={createBacklogStore(snapshot)} live={live} scope={{ kind, id: "x" }} access={access} />
	);
};

beforeEach(() => {
	FakeSocket.instances = [];
	fetchMock.mockReset();
	vi.stubGlobal("WebSocket", FakeSocket);
	vi.stubGlobal("fetch", fetchMock);
	history.replaceState(null, "", "#board");
});
afterEach(() => vi.unstubAllGlobals());

describe("daemon page access", () => {
	it("hides edit controls until the daemon says the token may write, then offers them", async () => {
		answerAccess(() => Response.json({ writable: true }));
		render(page("repo"));
		expect(screen.queryByRole("button", { name: /New item/ })).toBeNull();
		expect(await screen.findByRole("button", { name: /New item/ })).toBeInTheDocument();
		expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/access")).toBe(true);
	});

	it("clears the previous link's controls as soon as the access changes", async () => {
		answerAccess(() => Response.json({ writable: true }));
		const view = render(page("repo"));
		await screen.findByRole("button", { name: /New item/ });
		const pending = Promise.withResolvers<Response>();
		answerAccess(() => pending.promise);
		view.rerender(page("repo", "view"));
		expect(screen.queryByRole("button", { name: /New item/ })).toBeNull();
		await act(async () => pending.resolve(Response.json({ error: "expired" }, { status: 401 })));
		expect(screen.queryByRole("button", { name: /New item/ })).toBeNull();
	});

	it("keeps a view token's page read-only", async () => {
		answerAccess(() => Response.json({ writable: false }));
		render(page("repo"));
		await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/access")).toBe(true));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(screen.queryByRole("button", { name: /New item/ })).toBeNull();
	});

	it("stays read-only when the daemon cannot answer (an older daemon has no such route)", async () => {
		answerAccess(() => Response.json({ error: "Not found" }, { status: 404 }));
		render(page("session"));
		await new Promise((resolve) => setTimeout(resolve, 20));
		expect(screen.queryByRole("button", { name: /New item/ })).toBeNull();
	});
});

describe("workspace scope from the path", () => {
	const board = (workspaceId: string, title: string): Snapshot => ({
		...snapshot,
		workspaceId,
		items: [snapshotItem("B1", { title, state: "todo" })],
	});
	const daemonPage = () => {
		if (!live) throw new Error("live extension");
		return <DaemonPage live={live} access="tok" snapshot={{ ...snapshot, items: [] }} home={<p>Machine home</p>} />;
	};
	afterEach(() => history.replaceState(null, "", "/"));

	it("binds /w/<id>/ to that workspace's routes and socket", async () => {
		answerAccess(() => Response.json({ writable: false }));
		history.replaceState(null, "", "/w/ws-a/#board");
		render(daemonPage());
		await waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
		expect(FakeSocket.instances[0].url).toMatch(/\/r\/ws-a\/api\/backlogs\/live$/);
		act(() => FakeSocket.instances[0].receive("snapshot", board("ws-a", "Alpha task")));
		expect(await screen.findByText("Alpha task")).toBeInTheDocument();
	});

	it("remounts on a switch, so a late snapshot of the old workspace never shows", async () => {
		answerAccess(() => Response.json({ writable: false }));
		history.replaceState(null, "", "/w/ws-a/#board");
		render(daemonPage());
		await waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
		const first = FakeSocket.instances[0];
		act(() => first.receive("snapshot", board("ws-a", "Alpha task")));
		expect(await screen.findByText("Alpha task")).toBeInTheDocument();

		act(() => pushPath("/w/ws-b/#board"));
		await waitFor(() => expect(FakeSocket.instances).toHaveLength(2));
		const second = FakeSocket.instances[1];
		expect(second.url).toMatch(/\/r\/ws-b\/api\/backlogs\/live$/);
		expect(first.readyState).toBe(3);
		expect(screen.queryByText("Alpha task")).toBeNull();
		act(() => first.receive("snapshot", board("ws-a", "Late alpha")));
		act(() => second.receive("snapshot", board("ws-a", "Foreign alpha")));
		act(() => second.receive("snapshot", board("ws-b", "Beta task")));
		expect(await screen.findByText("Beta task")).toBeInTheDocument();
		expect(screen.queryByText("Late alpha")).toBeNull();
		expect(screen.queryByText("Foreign alpha")).toBeNull();
	});

	it("follows back and forward between workspaces and the machine home", async () => {
		answerAccess(() => Response.json({ writable: false }));
		history.replaceState(null, "", "/w/ws-a/#board");
		render(daemonPage());
		await waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
		act(() => {
			history.replaceState(null, "", "/w/ws-b/#board");
			window.dispatchEvent(new PopStateEvent("popstate"));
		});
		await waitFor(() => expect(FakeSocket.instances).toHaveLength(2));
		expect(FakeSocket.instances[1].url).toMatch(/\/r\/ws-b\//);
		act(() => {
			history.replaceState(null, "", "/");
			window.dispatchEvent(new PopStateEvent("popstate"));
		});
		expect(await screen.findByText("Machine home")).toBeInTheDocument();
		expect(FakeSocket.instances[1].readyState).toBe(3);
	});
});

describe("the page-load board and the launch scope", () => {
	const embedded: Snapshot = {
		...snapshot,
		workspaceId: "ws-a",
		items: [snapshotItem("B7", { title: "Embedded alpha", state: "todo" })],
	};
	const daemonPage = (seed: Snapshot = embedded) => {
		if (!live) throw new Error("live extension");
		return <DaemonPage live={live} access="tok" snapshot={seed} home={<p>Machine home</p>} />;
	};
	const paletteItems = async () => {
		fireEvent.keyDown(document.body, { key: "k", metaKey: true });
		await screen.findByRole("combobox", { name: "Search commands and items" });
		const labels = screen.getAllByRole("option").map((option) => option.textContent ?? "");
		fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
		return labels;
	};
	const saved: unknown[] = [];
	const daemon = (recent: string[]) => {
		saved.length = 0;
		fetchMock.mockImplementation(async (input, init) => {
			const url = String(input);
			if (url === "/api/access") return Response.json({ writable: true });
			if (url === "/api/repos") return Response.json({ repos: [] });
			if (url === "/api/web-prefs" && init?.method === "POST") {
				const body = JSON.parse(String(init.body)) as { workspaces: unknown };
				saved.push(body.workspaces);
				return Response.json({ sound: false, workspaces: { recent, pinned: [], ...(body.workspaces as object) } });
			}
			if (url === "/api/web-prefs") return Response.json({ sound: false, workspaces: { recent, pinned: [] } });
			return new Response("{}", { status: 200 });
		});
	};
	afterEach(() => history.replaceState(null, "", "/"));

	it("shows the embedded board in the workspace it names, never in the next one", async () => {
		daemon([]);
		history.replaceState(null, "", "/w/ws-a/#board");
		render(daemonPage());
		expect((await paletteItems()).some((label) => label.includes("Embedded alpha"))).toBe(true);
		act(() => pushPath("/w/ws-b/#board"));
		await waitFor(() => expect(FakeSocket.instances).toHaveLength(2));
		expect((await paletteItems()).some((label) => label.includes("Embedded alpha"))).toBe(false);
	});

	it("seeds the page-load board only on the first mount: back on the launch workspace, it waits for the live board", async () => {
		daemon([]);
		history.replaceState(null, "", "/w/ws-a/#board");
		render(daemonPage());
		expect((await paletteItems()).some((label) => label.includes("Embedded alpha"))).toBe(true);
		act(() => pushPath("/w/ws-b/#board"));
		await waitFor(() => expect(FakeSocket.instances).toHaveLength(2));
		act(() => pushPath("/w/ws-a/#board"));
		await waitFor(() => expect(FakeSocket.instances).toHaveLength(3));
		expect((await paletteItems()).some((label) => label.includes("Embedded alpha"))).toBe(false);
		act(() =>
			FakeSocket.instances[2].receive("snapshot", {
				...embedded,
				items: [snapshotItem("B8", { title: "Live alpha", state: "todo" })],
			}),
		);
		expect(await screen.findByText("Live alpha")).toBeInTheDocument();
		expect(screen.queryByText("Embedded alpha")).toBeNull();
	});

	it("seeds an unnamed page-load board only into the launch scope", async () => {
		daemon([]);
		history.replaceState(null, "", "/w/ws-a/#board");
		render(daemonPage({ ...embedded, workspaceId: undefined }));
		expect((await paletteItems()).some((label) => label.includes("Embedded alpha"))).toBe(true);
		act(() => pushPath("/w/ws-b/#board"));
		await waitFor(() => expect(FakeSocket.instances).toHaveLength(2));
		expect((await paletteItems()).some((label) => label.includes("Embedded alpha"))).toBe(false);
	});

	for (const launch of ["/?s=sess-1#board", "/w/ws-launch/?s=sess-1#board"]) {
		it(`opens the launching session's scope at ${launch.split("#")[0]}, not the last workspace viewed`, async () => {
			daemon(["ws-other"]);
			const [path] = launch.split("#");
			history.replaceState(null, "", launch);
			render(daemonPage({ ...snapshot, items: [] }));
			await waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
			expect(FakeSocket.instances[0].url).toMatch(/\/s\/sess-1\/api\/backlogs\/live$/);
			act(() =>
				FakeSocket.instances[0].receive("snapshot", {
					...snapshot,
					workspaceId: "ws-launch",
					items: [snapshotItem("B1", { title: "Launch task", state: "todo" })],
				}),
			);
			expect(await screen.findByText("Launch task")).toBeInTheDocument();
			// The launch workspace becomes the most recent; the remembered one never takes over the page.
			await waitFor(() => expect(saved).toContainEqual({ recent: ["ws-launch", "ws-other"] }));
			expect(`${location.pathname}${location.search}`).toBe(path);
			expect(FakeSocket.instances).toHaveLength(1);
		});
	}
});

describe("merged pages", () => {
	const daemonPage = (home: React.ReactNode = <p>Machine home</p>) => {
		if (!live) throw new Error("live extension");
		return <DaemonPage live={live} access="tok" snapshot={{ ...snapshot, items: [] }} home={home} />;
	};
	const urls: string[] = [];
	const answer = (rights: { writable: boolean; terminalCommands?: boolean }) => {
		urls.length = 0;
		fetchMock.mockImplementation(async (input) => {
			const url = String(input);
			urls.push(url);
			if (url.endsWith("/api/access")) return Response.json(rights);
			if (url === "/api/repos") return Response.json({ repos: [{ id: "ws-a", name: "alpha", sessions: 0 }] });
			if (url === "/api/web-prefs") return Response.json({ sound: false, workspaces: { recent: [], pinned: [] } });
			if (url.endsWith("/api/admin/session/commands")) return Response.json({ sessionId: "sess-1", commands: [] });
			if (url.includes("/api/config"))
				return Response.json({
					protocolVersion: 1,
					generatedAt: 1,
					keychainAvailable: true,
					providers: [],
					settings: [],
				});
			return new Response("{}", { status: 200 });
		});
	};
	const tabNames = () =>
		within(screen.getByRole("navigation", { name: "Views" }))
			.getAllByRole("link")
			.map((link) => link.textContent?.replace(/\s*\d+$/, ""));
	afterEach(() => history.replaceState(null, "", "/"));

	it("drops the RFC, Research, Attention and Commands tabs; Terminal commands opens from ⌘K", async () => {
		answer({ writable: true, terminalCommands: true });
		history.replaceState(null, "", "/w/ws-a/s/sess-1/#board");
		render(daemonPage());
		await waitFor(() => expect(screen.getByRole("button", { name: "New item" })).toBeInTheDocument());
		const names = tabNames();
		for (const gone of ["RFC", "Research", "Attention", "Commands"]) expect(names).not.toContain(gone);
		expect(names).toEqual(expect.arrayContaining(["Board", "Docs", "Activity", "Settings"]));
		fireEvent.keyDown(document.body, { key: "k", metaKey: true });
		fireEvent.click(await screen.findByRole("option", { name: /Go to Terminal commands/ }));
		await waitFor(() => expect(location.hash).toBe("#commands"));
		expect(await screen.findByRole("heading", { level: 2, name: /command/i })).toBeInTheDocument();
	});

	it("shows Docs and Settings on a workspace without a session; its Settings read that workspace", async () => {
		answer({ writable: false });
		history.replaceState(null, "", "/w/ws-a/#settings");
		render(daemonPage());
		await waitFor(() =>
			expect(tabNames()).toEqual(["Board", "Backlog", "Table", "Tree", "Design", "Docs", "Audit", "Settings"]),
		);
		await waitFor(() => expect(urls).toContain("/api/config?repoId=ws-a"));
		expect(screen.queryByRole("combobox", { name: "Workspace" })).toBeNull();
	});

	it("reads a session's own workspace settings without a chooser", async () => {
		answer({ writable: true });
		history.replaceState(null, "", "/w/ws-a/s/sess-1/#settings");
		render(daemonPage());
		await waitFor(() => expect(urls).toContain("/s/sess-1/api/config?repoId=session"));
		expect(screen.queryByRole("combobox", { name: "Workspace" })).toBeNull();
	});

	it("clears the session's observed workspace on return to the machine home", async () => {
		answer({ writable: false });
		history.replaceState(null, "", "/w/ws-a/s/sess-1/#board");
		render(daemonPage(<DaemonShell access="tok" />));
		await waitFor(() => expect(FakeSocket.instances).toHaveLength(1));
		act(() => FakeSocket.instances[0].receive("snapshot", { ...snapshot, workspaceId: "ws-a" }));
		await screen.findByRole("button", { name: "Switch workspace, current: alpha" });
		act(() => pushPath("/#sessions"));
		await screen.findByRole("button", { name: "Switch workspace, current: Web workspace" });
		fireEvent.click(screen.getByRole("button", { name: /^Switch workspace/ }));
		fireEvent.click(await screen.findByRole("option", { name: /alpha/ }));
		await waitFor(() => expect(location.pathname).toBe("/w/ws-a/"));
	});

	it("puts the workspace switcher on the machine home", async () => {
		answer({ writable: true });
		history.replaceState(null, "", "/#sessions");
		render(daemonPage(<DaemonShell access="tok" />));
		fireEvent.click(await screen.findByRole("button", { name: /^Switch workspace/ }));
		fireEvent.click(await screen.findByRole("option", { name: /alpha/ }));
		await waitFor(() => expect(location.pathname).toBe("/w/ws-a/"));
		expect(location.hash).toBe("#board");
	});
});

describe("daemonLive access", () => {
	it("derives read-only from the daemon's answer, and from the scope when it is unknown", () => {
		if (!live) throw new Error("live extension");
		expect(daemonLive(live, { kind: "repo", id: "r" }, true).readOnly).toBeUndefined();
		expect(daemonLive(live, { kind: "repo", id: "r" }, false).readOnly).toBe(true);
		expect(daemonLive(live, { kind: "repo", id: "r" }).readOnly).toBe(true);
		expect(daemonLive(live, { kind: "session", id: "s" }, false).readOnly).toBe(true);
		expect(daemonLive(live, { kind: "session", id: "s" }).readOnly).toBeUndefined();
		expect(daemonLive(live, { kind: "repo", id: "r" }, true).views.map((view) => view.name)).toEqual([
			"docs",
			"audit",
			"settings",
		]);
	});
});
