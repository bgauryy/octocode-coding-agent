import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import type { Member } from "@octocodeai/octocode-contracts/team";
import { afterEach, describe, expect, it, vi } from "vitest";
import { selectSession } from "../src/cli/session-picker.ts";
import { SettingsManager } from "../src/core/settings-manager.ts";
import { SessionManager } from "../src/core/session-manager.ts";
import { copyToClipboard } from "../src/utils/clipboard.ts";
import { fakeClient } from "./helpers/fake-terminal-client.ts";
import type { FeatureSetup } from "../src/core/features/index.ts";
import { type RustTuiOutcome, runRustTuiMode } from "../src/modes/rust-tui/index.ts";
import { registerBacklog } from "../src/octocode/backlog/index.ts";
import { registerDesignCommand } from "../src/octocode/design/command.ts";
import { registerPhaseLine } from "../src/octocode/ui/phase-line.ts";
import { sessionPhaseOf, type SessionPhaseStore } from "../src/octocode/shared/session-phase.ts";
import { registerTerminal } from "../src/octocode/terminal/register.ts";
import { registerHarnessCommand } from "../src/octocode/harness/command.ts";
import type { HooksView } from "../src/octocode/hooks/register/types.ts";
import { Subcommands } from "../src/octocode/shared/commands.ts";
import { AgentsView } from "../src/octocode/team/panel.ts";
import type { Team } from "../src/octocode/team/session.ts";
import type { RpcExtensionUIResponse } from "../src/modes/rpc/rpc-types.ts";
import { createPeer, helloFrame, type PeerClient } from "./rust-tui-bridge-peer.ts";
import { createBridgeRuntime, fauxReply } from "./rust-tui-bridge-runtime.ts";

/** The clipboard is the host's port: a copy that succeeds reaches it, and nothing touches the real clipboard. */
vi.mock("../src/utils/clipboard.ts", () => ({ copyToClipboard: vi.fn(async () => {}) }));
/** The pre-session screen is served over a scripted client instead of a spawned binary. */
const startup = vi.hoisted(() => ({ rig: undefined as undefined | { client: unknown } }));
vi.mock("../src/cli/startup-screen.ts", () => ({
	onStartupScreen: async (settings: unknown, cwd: string, fn: (screen: unknown) => Promise<unknown>) =>
		startup.rig ? { value: await servePreSessionFor(startup.rig.client, settings, cwd, fn) } : undefined,
	closeStartupScreen: async () => {},
}));
async function servePreSessionFor(
	client: unknown,
	settings: unknown,
	cwd: string,
	fn: (screen: unknown) => Promise<unknown>,
) {
	const { servePreSession: serve } = await import("../src/modes/rust-tui/pre-session.ts");
	return serve(client as never, { settings: settings as never, cwd }, fn as never);
}

/**
 * One Rust-path test per feature the Rust terminal UI serves: each line is submitted through the
 * real bridge transport (a scripted peer in place of the Rust binary) and the outcome is read from the frames the
 * client receives or from what the host launched.
 */

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	vi.restoreAllMocks();
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(feature?: (api: FeatureSetup) => void) {
	const peer = createPeer();
	cleanups.push(peer.close);
	const env = await createBridgeRuntime(feature ? { feature } : {});
	cleanups.push(env.cleanup);
	const outcome: Promise<RustTuiOutcome> = runRustTuiMode(env.runtime, {
		client: peer.client,
		consoleLogFile: join(env.dir, "console.log"),
	});
	const client = await peer.connected;
	client.send(helloFrame());
	await client.wait((frame) => frame.type === "snapshot");
	return { env, client, outcome };
}

type Frame<T extends TerminalHostFrame["type"]> = Extract<TerminalHostFrame, { type: T }>;

const noticeFrom = (client: PeerClient, text: string, since: number) =>
	client.wait(
		(frame) =>
			frame.type === "ui.request" &&
			frame.request.method === "notify" &&
			(frame.request as unknown as { message: string }).message.includes(text),
		since,
	);

async function finish(client: PeerClient, outcome: Promise<RustTuiOutcome>) {
	expect(client.invalid).toEqual([]);
	client.exit(0);
	expect(await outcome).toMatchObject({ kind: "exited" });
}

/** Submits `text` and waits for the panel it opens; closes it with Esc and expects the client told to close it. */
async function panelOf(client: PeerClient, text: string) {
	const since = client.frames.length;
	expect(await client.request({ type: "submit", text, intent: "send" })).toMatchObject({
		ok: true,
		data: { kind: "ran" },
	});
	const open = (await client.wait((frame) => frame.type === "panel.open", since)) as Frame<"panel.open">;
	return { open, close: () => client.send({ type: "panel.key", id: open.id, data: "\x1b" }) };
}

const hooks = new Proxy({} as HooksView, { get: () => () => "" });

describe("Node-component screens open as panels on the Rust path", () => {
	it("/design opens the component gallery", async () => {
		const { client, outcome } = await start((api) => {
			const commands = new Subcommands();
			registerDesignCommand(commands);
			commands.register(api);
		});
		const { open, close } = await panelOf(client, "/design");
		expect(open.lines.length).toBeGreaterThan(0);
		const since = client.frames.length;
		close();
		await client.wait((frame) => frame.type === "panel.close" && frame.id === open.id, since);
		await finish(client, outcome);
	}, 30_000);

	it("/harness opens the harness picker", async () => {
		const { client, outcome } = await start((api) => {
			const commands = new Subcommands();
			registerHarnessCommand(commands, hooks, api);
			commands.register(api);
		});
		const { open, close } = await panelOf(client, "/harness");
		expect(open.lines.join("\n")).toMatch(/\S/);
		close();
		await finish(client, outcome);
	}, 30_000);

	it("/backlog tui opens the board panel", async () => {
		const db = join(process.env.TMPDIR ?? "/tmp", `parity-backlog-${process.pid}-${Date.now()}`, "octocode.db");
		const { client, outcome } = await start((api) => {
			const commands = new Subcommands();
			registerBacklog(api, { commands, isSubagent: false, env: { ...process.env, OCTOCODE_AGENT_DB: db } });
			commands.register(api);
		});
		const { open, close } = await panelOf(client, "/backlog tui");
		expect(open.lines.join("\n")).toContain("Backlog");
		close();
		await finish(client, outcome);
	}, 30_000);
});

describe("/fork pane on the Rust path", () => {
	it("opens the fork in a new tmux pane and says which", async () => {
		const bin = join(process.env.TMPDIR ?? "/tmp", `parity-tmux-${process.pid}-${Date.now()}`);
		mkdirSync(bin, { recursive: true });
		const log = join(bin, "tmux.log");
		writeFileSync(join(bin, "tmux"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\necho %9\n`);
		chmodSync(join(bin, "tmux"), 0o755);
		vi.stubEnv("PATH", `${bin}:${process.env.PATH ?? ""}`);
		vi.stubEnv("TMUX", `${bin}/sock,1,0`);
		vi.stubEnv("TMUX_PANE", "%1");
		const { env, client, outcome } = await start();
		// A session file exists once the session has a reply.
		env.faux.setResponses([fauxReply("hello")]);
		await client.request({ type: "submit", text: "hi", intent: "send" });
		await env.runtime.session.waitForIdle();
		const file = env.runtime.session.sessionManager.getSessionFile();
		expect(file && existsSync(file)).toBe(true);

		const since = client.frames.length;
		expect(await client.request({ type: "submit", text: "/fork pane down", intent: "send" })).toMatchObject({
			data: { kind: "ran", command: "fork" },
		});
		await noticeFrom(client, "Opened fork in tmux pane %9", since);
		const launched = readFileSync(log, "utf8");
		expect(launched).toContain("split-window");
		expect(launched).toContain("-v");
		expect(launched).toContain("--fork");
		expect(launched).toContain(file ?? "");
		await finish(client, outcome);
	}, 60_000);
});

describe("/diff --editor on the Rust path", () => {
	const runForeground = (client: PeerClient, since: number) =>
		client.wait((frame) => frame.type === "ui.request" && frame.request.method === "run_foreground", since) as Promise<
			Frame<"ui.request">
		>;

	it("hands a terminal editor to the client as run_foreground, with the files resolved", async () => {
		const { env, client, outcome } = await start();
		vi.spyOn(env.runtime.session.settingsManager, "getReferenceOpener").mockReturnValue("editor");
		vi.spyOn(env.runtime.session.settingsManager, "getExternalEditorCommand").mockReturnValue("nvim");
		const since = client.frames.length;
		await client.request({ type: "submit", text: "/diff --editor a.txt b.txt", intent: "send" });
		const frame = await runForeground(client, since);
		expect(frame.request).toMatchObject({
			method: "run_foreground",
			command: "nvim",
			args: ["-d", join(env.dir, "a.txt"), join(env.dir, "b.txt")],
		});
		await noticeFrom(client, "Diff editor returned", since);
		await finish(client, outcome);
	}, 30_000);

	it("starts a Code-family opener beside the session, without taking the terminal", async () => {
		const bin = join(process.env.TMPDIR ?? "/tmp", `parity-code-${process.pid}-${Date.now()}`);
		mkdirSync(bin, { recursive: true });
		const log = join(bin, "code.log");
		const program = join(bin, "code");
		writeFileSync(program, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${log}'\n`);
		chmodSync(program, 0o755);
		const { env, client, outcome } = await start();
		vi.spyOn(env.runtime.session.settingsManager, "getReferenceOpener").mockReturnValue(program);
		const since = client.frames.length;
		await client.request({ type: "submit", text: "/diff --editor a.txt b.txt", intent: "send" });
		await noticeFrom(client, "Diff opened in code", since);
		await vi.waitFor(() => expect(readFileSync(log, "utf8")).toContain("--diff"));
		expect(readFileSync(log, "utf8")).toContain(join(env.dir, "b.txt"));
		expect(
			client.frames.slice(since).some((f) => f.type === "ui.request" && f.request.method === "run_foreground"),
		).toBe(false);
		await finish(client, outcome);
	}, 30_000);
});

describe("the agents panel on the Rust path", () => {
	const member = (id: string, extra: Partial<Member>): Member => ({
		id,
		role: id.replace(/-[0-9a-f]{4}$/, ""),
		pid: process.pid,
		status: "idle",
		joinedAt: Date.now() - 600_000,
		updatedAt: Date.now(),
		toolCalls: 12,
		input: 1000,
		cacheRead: 9000,
		model: "anthropic/claude-sonnet-4-5",
		output: 500,
		cost: 0.5,
		unpriced: false,
		...extra,
	});

	it("lists the team with each agent's state, and a click toggles the agent's detail", async () => {
		// A fresh heartbeat on every read: the panel drops agents whose heartbeat went stale.
		const roster = () => [
			member("main-0001", { status: "working" }),
			member("worker-aaaa", { parentId: "main-0001", status: "working", activity: "reading files" }),
			member("checker-bbbb", { parentId: "main-0001", status: "idle" }),
		];
		const team = {
			id: "main-0001",
			get view() {
				return { members: roster(), traffic: [], error: undefined, retrying: false };
			},
			watch: (listener: () => void) => {
				queueMicrotask(listener);
				return () => {};
			},
			poll: () => {},
			approvals: undefined,
		} as unknown as Team;
		const view = new AgentsView(team);
		const { client, outcome } = await start((api) => {
			api.bus.on("session_start", (_event, ctx) => view.start(ctx));
			api.bus.on("session_shutdown", (_event, ctx) => view.stop(ctx));
		});
		// The panel is bounded by a third of the terminal height: give it room for the detail beside the activity.
		client.send({ type: "terminal.size", columns: 160, rows: 45 });
		const widgetFrames = () =>
			client.frames.flatMap((frame) =>
				frame.type === "ui.request" &&
				frame.request.method === "setWidget" &&
				frame.request.widgetKey === "octocode-agents"
					? [frame.request.widgetLines ?? []]
					: [],
			);
		await vi.waitFor(() => expect(widgetFrames().length).toBeGreaterThan(0), { timeout: 30_000 });
		const listed = widgetFrames().at(-1) ?? [];
		const rowOf = (name: string) => listed.findIndex((line) => line.includes(name));
		expect(rowOf("worker-aaaa")).toBeGreaterThan(-1);
		expect(rowOf("checker-bbbb")).toBeGreaterThan(-1);
		// Working and idle agents are drawn with different marks.
		const mark = (name: string) => listed[rowOf(name)]?.replace(/\x1b\[[0-9;]*m/g, "").match(/[⏺○●◌·]/u)?.[0];
		expect(mark("worker-aaaa")).toBeDefined();
		expect(mark("worker-aaaa")).not.toBe(mark("checker-bbbb"));

		const shown = () => (widgetFrames().at(-1) ?? []).join("\n").replace(/\x1b\[[0-9;]*m/g, "");
		expect(shown()).not.toContain("12 tool calls");
		client.send({ type: "widget.click", key: "octocode-agents", line: rowOf("worker-aaaa") });
		await vi.waitFor(() => expect(shown()).toContain("12 tool calls"), { timeout: 30_000 });
		client.send({ type: "widget.click", key: "octocode-agents", line: rowOf("worker-aaaa") });
		await vi.waitFor(() => expect(shown()).not.toContain("12 tool calls"), { timeout: 30_000 });
		await finish(client, outcome);
	}, 30_000);

	it("shows the phase line above the editor while the session waits", async () => {
		let store: SessionPhaseStore | undefined;
		const { client, outcome } = await start((api) => {
			registerPhaseLine(api);
			store = sessionPhaseOf(api);
		});
		const phaseWidgets = () =>
			client.frames.flatMap((frame) =>
				frame.type === "ui.request" &&
				frame.request.method === "setWidget" &&
				frame.request.widgetKey === "octocode-phase"
					? [frame.request.widgetLines]
					: [],
			);
		store?.setWork({ agents: 1, queued: 0, bash: 0, external: 0, timers: [] });
		await vi.waitFor(() => expect(phaseWidgets().some((lines) => lines?.length)).toBe(true), { timeout: 30_000 });
		await finish(client, outcome);
	}, 30_000);

	it("watches the editor for shell completion and ghost text", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "terminal-agent-"));
		cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));
		const { client, outcome } = await start((api) => registerTerminal(api, { agentDir }));
		await vi.waitFor(() =>
			expect(client.frames).toContainEqual({ type: "editor.watch", change: true, complete: true }),
		);
		await finish(client, outcome);
	}, 30_000);
});

type DialogAnswer =
	| Omit<Extract<RpcExtensionUIResponse, { value: string }>, "type" | "id">
	| { confirmed: boolean }
	| { cancelled: true };

const answer = (client: PeerClient, request: { id: string }, response: DialogAnswer) =>
	client.send({ type: "ui.response", response: { type: "extension_ui_response", id: request.id, ...response } });

const reply = (text: string) => fauxReply(text);

describe("/links and /copy on the Rust path", () => {
	it("/copy code puts the fenced block on the clipboard and says so", async () => {
		const { env, client, outcome } = await start();
		env.faux.setResponses([reply("Here:\n\n```ts\nconst answer = 42;\n```\n")]);
		await client.request({ type: "submit", text: "show code", intent: "send" });
		await env.runtime.session.waitForIdle();
		vi.mocked(copyToClipboard).mockClear();
		const since = client.frames.length;
		expect(await client.request({ type: "submit", text: "/copy code", intent: "send" })).toMatchObject({
			data: { kind: "ran", command: "copy" },
		});
		await noticeFrom(client, "Copied code", since);
		expect(vi.mocked(copyToClipboard).mock.calls).toEqual([["const answer = 42;"]]);
		await finish(client, outcome);
	}, 60_000);

	it("/links all lists the session's references and copies the chosen destination", async () => {
		const { env, client, outcome } = await start();
		env.faux.setResponses([
			reply("Read [the guide](https://example.com/guide) and [the API](https://example.com/api)."),
		]);
		await client.request({ type: "submit", text: "links please", intent: "send" });
		await env.runtime.session.waitForIdle();
		vi.mocked(copyToClipboard).mockClear();
		const since = client.frames.length;
		expect(await client.request({ type: "submit", text: "/links all", intent: "send" })).toMatchObject({
			data: { kind: "ran", command: "links" },
		});
		const list = (await client.uiRequest("select")) as unknown as { options: string[] };
		expect(list.options).toEqual([
			"1. the guide \u2014 https://example.com/guide",
			"2. the API \u2014 https://example.com/api",
		]);
		answer(client, list as never, { value: list.options[1] });
		const actions = (await client.uiRequest("select")) as unknown as { options: string[] };
		expect(actions.options).toEqual(expect.arrayContaining(["Open", "Copy destination", "Copy Markdown link"]));
		answer(client, actions as never, { value: "Copy destination" });
		await noticeFrom(client, "Copied destination", since);
		expect(vi.mocked(copyToClipboard).mock.calls).toEqual([["https://example.com/api"]]);
		await finish(client, outcome);
	}, 60_000);
});

describe("the --resume picker before a session exists", () => {
	const saved = (cwd: string, dir: string, text: string) => {
		const manager = SessionManager.create(cwd, dir);
		manager.appendMessage({ role: "user", content: text, timestamp: Date.now() });
		manager.appendMessage({
			role: "assistant",
			content: [{ type: "text", text: "ok" }],
			api: "anthropic-messages",
			provider: "anthropic",
			model: "m",
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: Date.now(),
		});
		return manager.getSessionFile() as string;
	};

	it("asks the client to pick, lists the saved sessions, and returns the one answered", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "parity-resume-")));
		const sessionDir = join(dir, "sessions");
		const first = saved(dir, sessionDir, "first question");
		const second = saved(dir, sessionDir, "second question");
		const rig = fakeClient();
		startup.rig = rig;
		cleanups.push(() => {
			startup.rig = undefined;
			rig.hangUp();
		});
		const picked = selectSession(
			(onProgress, signal) => SessionManager.list(dir, sessionDir, onProgress, signal),
			(onProgress, signal) => SessionManager.listAll(sessionDir, onProgress, signal),
			undefined,
			{ settings: SettingsManager.inMemory(), cwd: dir, sessionDir },
		);
		const request = await vi.waitFor(
			() => {
				const found = rig.requests().find((candidate) => candidate.method === "pickSession");
				expect(found).toBeDefined();
				return found as { id: string };
			},
			{ timeout: 30_000 },
		);
		rig.say({ type: "sessions.list", id: "l1", picker: request.id, scope: "current" } as never);
		const listed = await vi.waitFor(
			() => {
				const found = rig.sent.find((frame) => frame.type === "response" && frame.id === "l1");
				expect(found).toBeDefined();
				return found as { ok: boolean; data: { sessions: Array<{ path: string; firstMessage?: string }> } };
			},
			{ timeout: 30_000 },
		);
		expect(listed.ok).toBe(true);
		expect(listed.data.sessions.map((row) => row.path).sort()).toEqual([first, second].sort());
		rig.say({
			type: "ui.response",
			response: { type: "extension_ui_response", id: request.id, value: second },
		});
		expect(await picked).toBe(second);
	}, 60_000);

	it("returns null when the picker is cancelled", async () => {
		const dir = realpathSync(mkdtempSync(join(tmpdir(), "parity-resume-")));
		const sessionDir = join(dir, "sessions");
		saved(dir, sessionDir, "only question");
		const rig = fakeClient();
		startup.rig = rig;
		cleanups.push(() => {
			startup.rig = undefined;
			rig.hangUp();
		});
		const picked = selectSession(
			(onProgress, signal) => SessionManager.list(dir, sessionDir, onProgress, signal),
			(onProgress, signal) => SessionManager.listAll(sessionDir, onProgress, signal),
			undefined,
			{ settings: SettingsManager.inMemory(), cwd: dir, sessionDir },
		);
		const request = await vi.waitFor(
			() => {
				const found = rig.requests().find((candidate) => candidate.method === "pickSession");
				expect(found).toBeDefined();
				return found as { id: string };
			},
			{ timeout: 30_000 },
		);
		rig.say({ type: "ui.response", response: { type: "extension_ui_response", id: request.id, cancelled: true } });
		expect(await picked).toBeNull();
	}, 60_000);
});
