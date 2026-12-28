import type { WorkspaceSnapshot } from "@octocodeai/octocode-contracts/workspace";
import { within } from "@testing-library/dom";
import { JSDOM } from "jsdom";
import { afterEach, expect, it, vi } from "vitest";
import { renderBacklogHtml } from "../src/index.ts";
import { WEB_PREFS_ROUTE } from "../src/service-worker.ts";

// These tests execute the generated page bundle exactly as the host serves it. React commits after the event that
// caused an update, so assertions that follow navigation, socket frames or clicks wait for the DOM to settle.
const pages: JSDOM[] = [];
afterEach(() => {
	for (const page of pages.splice(0)) page.window.close();
});
const STATES = ["backlog", "todo", "ongoing", "done"] as const;
const workspace: WorkspaceSnapshot = {
	sessionId: "session",
	agents: [
		{
			id: "worker",
			role: "reviewer",
			pid: 1,
			status: "working",
			joinedAt: 0,
			updatedAt: 0,
			toolCalls: 0,
			input: 0,
			cacheRead: 0,
			output: 0,
			cost: 0,
			unpriced: false,
		},
	],
	traffic: [],
	receipts: [],
	events: [
		{
			id: 1,
			at: 0,
			type: "message",
			text: "## Result\n\n```typescript\nconst answer = 42;\n```\n<img src=x onerror=alert(1)>\n\n[bad](javascript:alert(1))",
		},
	],
};

/** The profiler routes the page reads: one profiled agent, no requests, no events. */
function profilerBody(url: string): unknown {
	const path = url.split("?")[0];
	if (path.endsWith("/timeline")) return { sessionId: "session", events: [], messages: [], until: 0, hasMore: false };
	if (path.endsWith("/insights")) return { sessionId: "session", findings: [], generatedAt: 0 };
	if (path.includes("/agents/")) return { agentId: "worker", requests: [], hasMore: false };
	return {
		sessionId: "session",
		generatedAt: Date.now(),
		agents: [
			{
				id: "worker",
				role: "reviewer",
				status: "working",
				requests: 0,
				totals: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
				profiled: true,
			},
		],
	};
}

/** Set a form control's value the way typing does, so React's change tracking sees it. */
function type(element: HTMLInputElement | HTMLTextAreaElement, value: string) {
	const window = element.ownerDocument.defaultView!;
	const prototype =
		element instanceof window.HTMLTextAreaElement
			? window.HTMLTextAreaElement.prototype
			: window.HTMLInputElement.prototype;
	Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(element, value);
	element.dispatchEvent(new window.Event("input", { bubbles: true }));
}

async function page(fragment = "access=test") {
	let socket!: { onmessage?: (event: { data: string }) => void; onopen?: () => void };
	const fetch = vi.fn(
		async (url?: string, init?: RequestInit): Promise<{ ok: boolean; json: () => Promise<unknown> }> => {
			if (url === WEB_PREFS_ROUTE) return { ok: true, json: async () => ({ sound: false, theme: "system" }) };
			if (url?.startsWith("/api/profiler")) return { ok: true, json: async () => profilerBody(url) };
			const command = JSON.parse(String(init?.body));
			return {
				ok: true,
				json: async () => ({
					receipt: {
						id: command.id,
						action: command.action,
						backlogId: command.backlogId,
						status: "accepted",
						message: "Queued",
						at: 0,
					},
				}),
			};
		},
	);
	const dom = new JSDOM(
		renderBacklogHtml({ repo: "test", generatedAt: 0, states: STATES, idleMs: 1000, items: [] }, true),
		{
			url: `http://localhost/#${fragment}`,
			runScripts: "dangerously",
			pretendToBeVisual: true,
			beforeParse(window) {
				Object.defineProperty(window, "WebSocket", {
					value: class {
						static OPEN = 1;
						readyState = 1;
						onmessage?: (event: { data: string }) => void;
						constructor() {
							// oxlint-disable-next-line typescript/no-this-alias -- the fake records the socket the page constructs.
							socket = this;
						}
						send() {}
						close() {}
					},
				});
				Object.defineProperty(window, "fetch", { value: fetch });
				window.scrollTo = () => {};
			},
		},
	);
	pages.push(dom);
	const document = dom.window.document;
	const screen = within(document.body);
	await vi.waitFor(() => expect(socket).toBeDefined());
	const emit = (data: WorkspaceSnapshot) => socket.onmessage?.({ data: JSON.stringify({ type: "workspace", data }) });
	const navigate = (name: string) => {
		dom.window.history.replaceState(null, "", `#${name}`);
		dom.window.dispatchEvent(new dom.window.HashChangeEvent("hashchange"));
	};
	const button = (name: string) =>
		[...document.querySelectorAll("button")].find((element) => element.textContent === name);
	const findButton = (name: string) => vi.waitFor(() => button(name) ?? Promise.reject(new Error(`No button ${name}`)));
	emit(workspace);
	return {
		dom,
		document,
		screen,
		emit,
		navigate,
		button,
		findButton,
		fetch,
		/** The command requests the page sent (they carry a body); preference and profiler reads are counted apart. */
		commands: () => fetch.mock.calls.filter(([url, init]) => url !== WEB_PREFS_ROUTE && init?.body !== undefined),
		prefsReads: () => fetch.mock.calls.filter(([url]) => url === WEB_PREFS_ROUTE),
		application: (frame: unknown) => socket.onmessage?.({ data: JSON.stringify({ type: "application", data: frame }) }),
		backlogs: (data: unknown) => socket.onmessage?.({ data: JSON.stringify({ type: "snapshot", data }) }),
	};
}

it("keeps Markdown inspection controls and focused code in place when new events arrive", async () => {
	const app = await page();
	app.navigate("activity");
	const { document } = app;
	await vi.waitFor(() => expect(document.querySelector(".markdown-body h2")?.textContent).toBe("Result"));
	expect(document.querySelector(".markdown-body img, .markdown-body script, .markdown-body [onerror]")).toBeNull();
	expect(document.querySelector(".markdown-body a")?.hasAttribute("href")).toBe(false);
	expect(document.querySelector(".hljs-keyword")).not.toBeNull();
	(await app.findButton("Wrap code")).click();
	const wrap = await app.findButton("Wrap code");
	await vi.waitFor(() => expect(wrap.getAttribute("aria-pressed")).toBe("true"));
	wrap.focus();
	app.emit({ ...workspace, events: [...workspace.events, { id: 2, at: 1, type: "session", text: "Updated" }] });
	await vi.waitFor(() => expect(document.body.textContent).toContain("Updated"));
	expect(app.button("Wrap code")).toBe(wrap);
	expect(wrap.getAttribute("aria-pressed")).toBe("true");
	expect(document.activeElement).toBe(wrap);
	(await app.findButton("View source")).click();
	app.emit({ ...workspace, events: [...workspace.events, { id: 3, at: 2, type: "session", text: "Updated again" }] });
	await vi.waitFor(() => expect(document.body.textContent).toContain("Updated again"));
	expect(app.button("View Markdown")).toBeDefined();
});

/** The message form lives in the agent drawer: open the Profiler's Overview and pick the agent. */
async function openWorker(app: Awaited<ReturnType<typeof page>>) {
	app.navigate("profiler?panel=overview");
	const row = await vi.waitFor(() => {
		const found = [...app.document.querySelectorAll<HTMLElement>('[role="button"]')].find((element) =>
			element.getAttribute("aria-label")?.startsWith("worker,"),
		);
		return found ?? Promise.reject(new Error("No agent row"));
	});
	row.click();
}

it("restores message drafts across navigation and only clears them after acceptance", async () => {
	const app = await page();
	await openWorker(app);
	const text = await app.screen.findByLabelText<HTMLTextAreaElement>("Message");
	type(text, "Please check the tests");
	app.navigate("activity");
	await app.findButton("Pause feed");
	await openWorker(app);
	const restored = await app.screen.findByLabelText<HTMLTextAreaElement>("Message");
	expect(restored.value).toBe("Please check the tests");
	expect(app.screen.getByLabelText<HTMLSelectElement>("Recipient").required).toBe(true);
	// A definitive failure keeps the text; the retry is a new request, since the host keeps the failure under its id.
	app.fetch.mockImplementationOnce(async (_url, init) => ({
		ok: true,
		json: async () => ({
			receipt: { ...JSON.parse(String(init?.body)), at: 0, status: "failed", message: "Agent no longer available" },
		}),
	}));
	restored.closest("form")!.requestSubmit();
	await vi.waitFor(() => expect(app.commands()).toHaveLength(1));
	await vi.waitFor(() => expect(app.document.body.textContent).toContain("Agent no longer available"));
	expect(restored.value).toBe("Please check the tests");
	const failedId = JSON.parse(String(app.commands()[0][1]?.body)).id;
	app.fetch.mockImplementationOnce(async (_url, init) => {
		const command = JSON.parse(String(init?.body));
		const receipt = { id: command.id, action: command.action, status: "accepted" as const, at: 1, message: "Queued" };
		app.emit({
			...workspace,
			receipts: [receipt],
		});
		return { ok: true, json: async () => ({ receipt }) };
	});
	restored.closest("form")!.requestSubmit();
	await vi.waitFor(() => expect(app.commands()).toHaveLength(2));
	expect(JSON.parse(String(app.commands()[1][1]?.body)).id).not.toBe(failedId);
	await vi.waitFor(() => expect(restored.value).toBe(""));
	expect(restored.isConnected).toBe(true);
	app.navigate("activity");
	await app.findButton("Pause feed");
	await openWorker(app);
	await vi.waitFor(() => expect(app.screen.getByLabelText<HTMLTextAreaElement>("Message").value).toBe(""));
});

it("restores an unsaved item draft and lets the user explicitly discard it", async () => {
	const app = await page();
	(await app.findButton("New item")).click();
	const title = await app.screen.findByLabelText<HTMLInputElement>("Title");
	type(title, "Keep this task");
	app.navigate("agents");
	await vi.waitFor(() => expect(app.document.querySelector("#drawer")).toBeNull());
	(await app.findButton("New item")).click();
	await vi.waitFor(() => expect(app.screen.getByLabelText<HTMLInputElement>("Title").value).toBe("Keep this task"));
	(await app.findButton("Discard draft")).click();
	await vi.waitFor(() => expect(app.document.querySelector("#drawer")).toBeNull());
	(await app.findButton("New item")).click();
	await vi.waitFor(() => expect(app.screen.getByLabelText<HTMLInputElement>("Title").value).toBe(""));
});

it("renders an offline export without opening a socket or making a request", async () => {
	const network = vi.fn(() => {
		throw new Error("Offline export attempted network access");
	});
	const dom = new JSDOM(
		renderBacklogHtml({ repo: "offline-repo", generatedAt: 0, states: STATES, idleMs: 1000, items: [] }),
		{
			url: "file:///export.html",
			runScripts: "dangerously",
			beforeParse(window) {
				Object.defineProperty(window, "WebSocket", { value: network });
				Object.defineProperty(window, "fetch", { value: network });
			},
		},
	);
	pages.push(dom);
	await vi.waitFor(() => expect(dom.window.document.querySelector("h1")?.textContent).toBe("offline-repo"));
	expect(dom.window.document.querySelectorAll(".column")).toHaveLength(5);
	expect(network).not.toHaveBeenCalled();
});

it("renders assistant deltas before completion and exposes scoped session commands", async () => {
	const app = await page();
	app.navigate("activity");
	const { document } = app;
	const emit = (sequence: number, body: object) =>
		app.application({
			protocolVersion: 1,
			cursor: { sessionId: "session", epoch: "epoch-live", sequence },
			at: sequence,
			...body,
		});
	emit(0, {
		type: "snapshot",
		snapshot: {
			sessionId: "session",
			messages: [],
			streaming: true,
			runId: "run-live",
			steering: [],
			followUp: [],
			receipts: [],
			capabilities: ["prompt", "steer", "followUp", "abort"],
		},
	});
	emit(1, {
		type: "event",
		event: { type: "message.started", message: { id: "message-live", role: "assistant", text: "", complete: false } },
	});
	emit(2, { type: "event", event: { type: "message.delta", messageId: "message-live", delta: "## Partial answer" } });
	await vi.waitFor(() => expect(document.body.textContent).toContain("Partial answer"));
	expect(document.body.textContent).toContain("streaming");
	emit(3, {
		type: "event",
		event: {
			type: "message.completed",
			message: { id: "message-live", role: "assistant", text: "## Finished answer", complete: true },
		},
	});
	await vi.waitFor(() => expect(document.body.textContent).toContain("Finished answer"));
	expect(document.querySelectorAll(".markdown-body h2")).toHaveLength(2);
	expect(document.body.textContent).not.toContain("Partial answer");
	app.fetch.mockImplementationOnce(async (_url, init) => ({
		ok: true,
		json: async () => ({ receipt: { id: JSON.parse(String(init?.body)).id, status: "accepted", message: "Stopping" } }),
	}));
	(await app.findButton("Stop current run")).click();
	await vi.waitFor(() => expect(app.commands()).toHaveLength(1));
	const body = JSON.parse(String(app.commands()[0][1]?.body));
	// The theme preference is read once on load, not again per command.
	expect(app.prefsReads()).toHaveLength(1);
	expect(body).toMatchObject({ action: "abort", sessionId: "session", runId: "run-live" });
	emit(4, {
		type: "event",
		event: { type: "command.receipt", receipt: { id: body.id, status: "completed", message: "Run stopped" } },
	});
	await vi.waitFor(() =>
		expect(document.querySelector('[aria-label="Recent session requests"]')?.textContent).toContain(
			"HandledRun stopped",
		),
	);
	// The next run gets a working Stop button with its own request id: an id belongs to one command.
	emit(5, { type: "event", event: { type: "run.settled", runId: "run-live", aborted: true } });
	emit(6, { type: "event", event: { type: "run.started", runId: "run-next" } });
	app.fetch.mockImplementationOnce(async (_url, init) => ({
		ok: true,
		json: async () => ({ receipt: { id: JSON.parse(String(init?.body)).id, status: "accepted", message: "Stopping" } }),
	}));
	const nextStop = await app.findButton("Stop current run");
	await vi.waitFor(() => expect(nextStop.hasAttribute("disabled")).toBe(false));
	nextStop.click();
	await vi.waitFor(() => expect(app.commands()).toHaveLength(2));
	const next = JSON.parse(String(app.commands()[1][1]?.body));
	expect(next).toMatchObject({ action: "abort", runId: "run-next" });
	expect(next.id).not.toBe(body.id);
	app.navigate("agents");
	await vi.waitFor(() => expect(document.querySelector('[aria-label="Recent session requests"]')).toBeNull());
	app.navigate("activity");
	await vi.waitFor(() =>
		expect(document.querySelector('[aria-label="Recent session requests"]')?.textContent).toContain(
			"HandledRun stopped",
		),
	);
});

it("navigates every offline view and renders hostile item content as literal text", async () => {
	const title = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
	const item = {
		ref: "B1",
		title,
		goal: "",
		body: "",
		paths: [],
		why: "",
		evidence: [],
		plan: "",
		state: "backlog" as const,
		priority: "p2",
		tags: [],
		createdBy: "author",
		createdAt: 0,
		updatedAt: 0,
		version: 1,
		derived: [],
		notes: [],
	};
	const dom = new JSDOM(
		renderBacklogHtml({ repo: "offline", generatedAt: 0, states: STATES, idleMs: 1000, items: [item] }),
		{
			url: "file:///export.html",
			runScripts: "dangerously",
		},
	);
	pages.push(dom);
	const document = dom.window.document;
	// The retired Attention view lands on the board's attention filter.
	for (const [hash, name] of [
		["#table", "table"],
		["#tree", "tree"],
		["#attention", "board"],
		["#board", "board"],
	]) {
		dom.window.location.hash = hash;
		dom.window.dispatchEvent(new dom.window.HashChangeEvent("hashchange"));
		await vi.waitFor(() =>
			expect(document.querySelector("nav a[aria-current=page]")?.getAttribute("href")).toContain(`#${name}`),
		);
		expect(document.querySelector("main")?.childElementCount).toBe(1);
	}
	dom.window.location.hash = "#B1";
	dom.window.dispatchEvent(new dom.window.HashChangeEvent("hashchange"));
	await vi.waitFor(() => expect(document.querySelector("#drawer")?.hasAttribute("hidden")).toBe(false));
	expect(document.querySelector("#item-title")?.textContent).toBe(title);
	expect(document.activeElement?.id).toBe("item-title");
	expect(document.querySelector("#drawer img, #drawer script")).toBeNull();
});

it.each([
	["activity", "activity"],
	["board", "board"],
	["unknown", "board"],
])("opens the requested SPA view %s and removes the access token", async (requested, expected) => {
	const app = await page(`access=test&view=${requested}`);
	expect(app.dom.window.location.hash).toBe(`#${expected}`);
	expect(app.dom.window.sessionStorage.getItem("backlog-access")).toBe("test");
	await vi.waitFor(() =>
		expect(app.document.querySelector("nav.tabs a.active")?.getAttribute("href")).toBe(`#${expected}`),
	);
	app.navigate(expected === "activity" ? "board" : "activity");
	expect(app.dom.window.location.hash).not.toContain("access");
});

it("opens the terminal view from the header and follows a run from thinking to a finished tool call", async () => {
	const app = await page();
	const { document } = app;
	const emit = (sequence: number, body: object) =>
		app.application({
			protocolVersion: 1,
			cursor: { sessionId: "session", epoch: "epoch-t", sequence },
			at: sequence * 1000,
			...body,
		});
	emit(0, {
		type: "snapshot",
		snapshot: {
			sessionId: "session",
			messages: [{ id: "u1", role: "user", text: "Run the tests", complete: true }],
			streaming: true,
			runId: "run-t",
			steering: [],
			followUp: [],
			receipts: [],
			capabilities: ["prompt", "steer", "followUp", "abort"],
		},
	});
	(await app.findButton("Terminal")).click();
	await vi.waitFor(() => expect(app.dom.window.location.hash).toBe("#activity?mode=terminal"));
	await vi.waitFor(() => expect(document.querySelector(".run-indicator")?.textContent).toContain("Working"));
	expect(app.screen.getByText("No commands yet")).toBeTruthy();
	// The host sends no text with tool.started; progress carries partial output and completion the final output.
	emit(1, { type: "event", event: { type: "tool.started", toolCallId: "t1", toolName: "bash" } });
	const transcript = await app.screen.findByRole("log", { name: "Terminal transcript" });
	await vi.waitFor(() => expect(transcript.textContent).toContain("bash"));
	expect(transcript.textContent).toContain("running");
	expect(document.querySelector(".run-indicator")?.textContent).toContain("Running bash");
	emit(2, {
		type: "event",
		event: { type: "tool.progress", toolCallId: "t1", toolName: "bash", text: "Running 3 tests" },
	});
	await vi.waitFor(() => expect(transcript.querySelector(".status-running")?.textContent).toContain("Running 3 tests"));
	emit(3, { type: "event", event: { type: "tool.completed", toolCallId: "t1", toolName: "bash", text: "3 passed" } });
	await vi.waitFor(() => expect(transcript.querySelector(".status-done")?.textContent).toContain("3 passed"));
	emit(4, {
		type: "event",
		event: { type: "message.started", message: { id: "a1", role: "assistant", text: "", complete: false } },
	});
	emit(5, { type: "event", event: { type: "message.delta", messageId: "a1", delta: "All tests pass." } });
	await vi.waitFor(() => expect(document.querySelector(".run-indicator")?.textContent).toContain("Writing response"));
	(await app.findButton("Feed")).click();
	// Thinking lasts until the first visible text (the delta at 5s), not until the empty message opened.
	await vi.waitFor(() => expect(document.body.textContent).toContain("First response in 5s"));
	expect(app.dom.window.location.hash).toBe("#activity");
});

it("shows the board loading until the live page receives its first backlog snapshot", async () => {
	const app = await page("access=test&view=board");
	const { document } = app;
	await vi.waitFor(() => expect(document.querySelector('[aria-label="Loading board"]')).not.toBeNull());
	expect(document.getElementById("app")?.textContent).not.toContain("Your next idea starts here");
	app.backlogs({
		repo: "test",
		generatedAt: 0,
		states: ["backlog", "todo", "ongoing", "done"],
		idleMs: 1000,
		items: [],
	});
	await vi.waitFor(() => expect(document.querySelectorAll(".column")).toHaveLength(5));
	expect(document.querySelector('[aria-label="Loading board"]')).toBeNull();
});

it("keeps an older audit page of a previous filter out of the next one", async () => {
	const app = await page();
	const event = (id: number, backlogId: string) => ({
		id,
		backlogId,
		at: 0,
		actor: { id: "agent" },
		action: "update",
		entity: "item",
		before: {},
		after: {},
	});
	const ok = (body: unknown) => ({ ok: true, json: async () => body });
	let releaseOlder: (() => void) | undefined;
	app.fetch.mockImplementation((async (url?: string) => {
		const query = new URL(String(url), "http://localhost").searchParams;
		if (!String(url).includes("audit")) return ok({ receipt: { status: "accepted", message: "Queued" } });
		if (query.get("before"))
			return new Promise((resolve) => {
				releaseOlder = () => resolve(ok({ events: [event(1, "OLD-1")] }));
			});
		if (query.get("backlogId")) return ok({ events: [event(3, "NEW-1")] });
		return ok({ events: [event(2, "ALL-2")], before: 2 });
	}) as never);
	const refs = () => [...app.document.querySelectorAll(".audit-rows .ref")].map((element) => element.textContent);
	app.navigate("audit");
	(await app.findButton("Load older events")).click();
	await vi.waitFor(() => expect(releaseOlder).toBeDefined());
	app.navigate("audit?backlogId=NEW-1");
	await vi.waitFor(() => expect(refs()).toEqual(["NEW-1"]));
	releaseOlder!();
	await new Promise((resolve) => setTimeout(resolve, 50));
	expect(refs()).toEqual(["NEW-1"]);
});
