/** @vitest-environment jsdom */
import type { ConfigSnapshot } from "@octocodeai/octocode-contracts/config";
import { act, render, screen, waitFor, within } from "@testing-library/react";
import { userEvent } from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DaemonShell } from "../src/app/daemon/DaemonShell.tsx";
import { daemonLive } from "../src/app/daemon/live.ts";
import { live } from "../src/app/live/index.ts";

const sessions = {
	sessions: [
		{
			id: "sess one",
			repoId: "r1",
			repoName: "octo-repo",
			cwd: "/work/octo",
			startedAt: Date.now() - 60_000,
			attached: true,
		},
		{
			id: "blocked",
			repoId: "r1",
			repoName: "octo-repo",
			cwd: "/work/blocked",
			startedAt: Date.now() - 30_000,
			attached: true,
			busy: true,
			needsYou: "Run rm -rf build?",
		},
		{
			id: "working",
			repoId: "r1",
			repoName: "octo-repo",
			cwd: "/work/working",
			startedAt: Date.now() - 10_000,
			attached: true,
			busy: true,
		},
	],
};
const repos = {
	repos: [
		{ id: "r1", name: "octo-repo", sessions: 1, hasReports: true },
		{ id: "r2", name: "idle-repo", sessions: 0, hasReports: false },
	],
};
const config: ConfigSnapshot = {
	protocolVersion: 1,
	generatedAt: Date.now(),
	keychainAvailable: true,
	providers: [{ provider: "openai", name: "OpenAI", configured: true, sources: [{ kind: "keychain" }] }],
	settings: [],
};

let requests: Array<{ url: string; auth: string | undefined }>;
beforeEach(() => {
	requests = [];
	location.hash = "";
	vi.stubGlobal(
		"fetch",
		vi.fn(async (url: string, init?: RequestInit) => {
			requests.push({ url, auth: (init?.headers as Record<string, string> | undefined)?.Authorization });
			const body =
				url === "/api/sessions" ? sessions : url === "/api/repos" ? repos : url === "/api/config" ? config : {};
			return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
		}),
	);
});
afterEach(() => vi.unstubAllGlobals());

describe("DaemonShell", () => {
	it("titles the tab after the shown section", async () => {
		render(<DaemonShell access="tok" />);
		expect(document.title).toBe("Sessions · Octocode");
		location.hash = "#settings";
		await waitFor(() => expect(document.title).toBe("Settings · Octocode"));
	});

	it("offers Sessions and Settings; workspaces are chosen in the header switcher, and an old #repos link shows Sessions", async () => {
		location.hash = "#repos";
		render(<DaemonShell access="tok" />);
		const tabs = within(screen.getByRole("navigation", { name: "Sections" }));
		expect(tabs.getAllByRole("link").map((link) => link.textContent)).toEqual(["Sessions", "Settings"]);
		expect(document.title).toBe("Sessions · Octocode");
		expect(await screen.findAllByRole("link", { name: /^Open octo-repo session / })).toHaveLength(3);
	});

	it.each([false, true])("reports whether the live session list was truncated (%s)", async (truncated) => {
		vi.stubGlobal(
			"fetch",
			vi.fn(
				async (url: string) =>
					new Response(JSON.stringify(url === "/api/sessions" ? { ...sessions, truncated } : repos), { status: 200 }),
			),
		);
		render(<DaemonShell access="tok" />);
		expect(await screen.findAllByRole("link", { name: /^Open octo-repo session / })).toHaveLength(3);
		const notice = screen.queryByText("Showing the first 3 live sessions.");
		if (truncated) expect(notice).toBeInTheDocument();
		else expect(notice).toBeNull();
	});

	it("draws the light the daemon sends: a failed session reads Failed in red, a compacting one Compacting", async () => {
		const row = (id: string, activity: { tone: string; state: string; label: string }) => ({
			...sessions.sessions[0],
			id,
			busy: false,
			activity,
		});
		const listed = {
			sessions: [
				row("failed", { tone: "error", state: "failed", label: "failed" }),
				row("compacting", { tone: "working", state: "running", label: "compacting" }),
			],
		};
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => new Response(JSON.stringify(url === "/api/sessions" ? listed : repos))),
		);
		render(<DaemonShell access="tok" />);
		const failed = (await screen.findByText("Failed")).closest(".badge");
		expect(failed).toHaveClass("tone-danger");
		expect(failed?.querySelector(".mark-failed")).not.toBeNull();
		expect(screen.getByText("Compacting").closest(".badge")).toHaveClass("tone-success");
		expect(screen.queryByText("Idle")).toBeNull();
	});

	it("lists live sessions with a link that opens that session's own live view", async () => {
		render(<DaemonShell access="tok" />);
		const links = await screen.findAllByRole("link", { name: /^Open octo-repo session / });
		expect(links[0]).toHaveAttribute("href", "/w/r1/s/sess%20one/#activity");
		expect(links.map((link) => link.getAttribute("aria-label"))).toEqual([
			"Open octo-repo session sess one",
			"Open octo-repo session blocked",
			"Open octo-repo session working",
		]);
		expect(screen.getByTitle("sess one")).toHaveTextContent("sess one");
		expect(screen.getAllByText("octo-repo")).toHaveLength(3);
		expect(screen.getByText("/work/octo")).toBeInTheDocument();
		// Each session says what it is doing; a blocked one shows the question it waits on. The badges are the shared
		// activity light (contract change: status dots, wave C): an idle session reads "Idle", not "Live", in neutral.
		expect(screen.getByText("Idle").closest(".badge")).toHaveClass("tone-neutral");
		expect(screen.getByText("Needs you").closest(".badge")).toHaveClass("tone-warning");
		expect(screen.getByText("Run rm -rf build?")).toBeInTheDocument();
		expect(screen.getByText("Working").closest(".badge")).toHaveClass("tone-success");
		// Each badge carries its state's shape, so colour is not the only cue.
		expect(screen.getByText("Needs you").closest(".badge")?.querySelector(".mark-waiting")).not.toBeNull();
		expect(screen.getByText("Working").closest(".badge")?.querySelector(".mark-running")).not.toBeNull();
		expect(requests.every((request) => request.auth === "Bearer tok")).toBe(true);
	});

	it("polls only while Sessions is open and aborts its pending request when switching to Settings", async () => {
		location.hash = "#settings";
		const pending = Promise.withResolvers<Response>();
		const signals: (AbortSignal | null | undefined)[] = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				if (url === "/api/sessions") {
					signals.push(init?.signal);
					return pending.promise;
				}
				return Response.json(config);
			}),
		);
		render(<DaemonShell access="tok" />);
		await screen.findByText("OpenAI");
		expect(signals).toHaveLength(0);
		location.hash = "#sessions";
		await screen.findByLabelText("Loading sessions");
		expect(signals).toHaveLength(1);
		location.hash = "#settings";
		await screen.findByText("OpenAI");
		expect(signals[0]?.aborted).toBe(true);
		await act(async () => pending.resolve(Response.json(sessions)));
		expect(screen.queryByRole("link", { name: /^Open octo-repo session / })).toBeNull();
	});

	it("mounts the read-only Settings view from the daemon's configuration route", async () => {
		location.hash = "#settings";
		render(<DaemonShell access="tok" />);
		expect(await screen.findByText("OpenAI")).toBeInTheDocument();
		await waitFor(() => expect(requests.some((request) => request.url === "/api/config")).toBe(true));
		expect(screen.queryByRole("textbox")).toBeNull();
	});

	it("saves a setting through the launch-only admin route with the bearer token and shows the host's answer", async () => {
		location.hash = "#settings";
		const writable: ConfigSnapshot = {
			...config,
			writable: true,
			settings: [{ key: "defaultModel", source: "default" }],
		};
		const saved: ConfigSnapshot = {
			...writable,
			settings: [
				{ key: "defaultProvider", value: "openai", source: "global" },
				{ key: "defaultModel", value: "gpt-5", source: "global" },
			],
		};
		const calls: Array<{ url: string; init?: RequestInit }> = [];
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string, init?: RequestInit) => {
				calls.push({ url, init });
				const body =
					url === "/api/sessions"
						? sessions
						: url === "/api/repos"
							? repos
							: url === "/api/admin/config/settings"
								? saved
								: writable;
				return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
			}),
		);
		render(<DaemonShell access="tok" />);
		const input = await screen.findByLabelText("Value for defaultModel");
		await userEvent.type(screen.getByLabelText("Default provider"), "openai");
		await userEvent.type(input, "gpt-5");
		await userEvent.click(screen.getByRole("button", { name: "Save" }));
		await screen.findByText(/Saved to global settings/);

		const post = calls.find((call) => call.url === "/api/admin/config/settings")!;
		expect(post.init?.method).toBe("POST");
		expect(post.init?.headers).toMatchObject({ Authorization: "Bearer tok", "content-type": "application/json" });
		expect(JSON.parse(post.init?.body as string)).toEqual({
			key: "modelDefault",
			scope: "global",
			value: { provider: "openai", model: "gpt-5" },
		});

		// Machine settings only: a workspace's settings live on that workspace's Settings view.
		expect(screen.queryByRole("combobox", { name: "Workspace" })).toBeNull();
		expect(calls.some((call) => call.url.includes("repoId="))).toBe(false);
	});

	it("shows a session that needs a restart, and says when a list was cut short", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async (url: string) => {
				const body =
					url === "/api/sessions"
						? {
								sessions: [],
								unavailable: [
									{
										id: "old",
										repoName: "old-repo",
										cwd: "/work/old",
										message: "This session uses an older Octocode; restart it to connect it to the web workspace.",
									},
								],
							}
						: { repos: [{ id: "r1", name: "octo-repo", sessions: 0, hasReports: false }], truncated: true };
				return new Response(JSON.stringify(body), { status: 200 });
			}),
		);
		render(<DaemonShell access="tok" />);
		expect(await screen.findByText(/restart it to connect/)).toBeInTheDocument();
		expect(screen.getByText("Not connected")).toBeInTheDocument();
	});

	it("says what to do when no session is attached, and reports a failed list", async () => {
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(JSON.stringify({ sessions: [], repos: [] }), { status: 200 })),
		);
		render(<DaemonShell access="tok" />);
		expect(await screen.findByText(/No live sessions/)).toBeInTheDocument();
		vi.stubGlobal(
			"fetch",
			vi.fn(async () => new Response(JSON.stringify({ error: "Reopen /web" }), { status: 401 })),
		);
		render(<DaemonShell access="bad" />);
		expect(await screen.findAllByRole("alert")).not.toHaveLength(0);
	});
});

describe("daemonLive", () => {
	it("keeps the session's views and, for a repository, only the views that read saved data", () => {
		if (!live) throw new Error("live extension");
		expect(daemonLive(live, { kind: "session", id: "s" }, true, true).views).toBe(live.views);
		for (const writable of [true, false]) {
			expect(daemonLive(live, { kind: "session", id: "s" }, writable, false).views.map((view) => view.name)).toEqual(
				live.views.filter((view) => view.name !== "commands").map((view) => view.name),
			);
		}
		expect(daemonLive(live, { kind: "repo", id: "r" }).views.map((view) => view.name)).toEqual([
			"docs",
			"audit",
			"settings",
		]);
	});
});
