import { type ChildProcess, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { Duplex } from "node:stream";
import {
	describeTerminalClientFrameError,
	parseTerminalClientFrame,
	TERMINAL_RPC_COMMANDS,
	type TerminalClientFrame,
	type TerminalHostFrame,
	type TerminalInvokeArgsSchemas,
	type TerminalUiRequest,
} from "@octocodeai/octocode-contracts";
import type * as OpenTarget from "@octocodeai/octocode-common/open-target";
import type { Static } from "typebox";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { getCustomThemesDir, getThemesDir } from "../src/config.ts";
import type { ApplicationOperations } from "../src/core/application/session-port.ts";
import { openReferenceWith } from "../src/modes/reference-opener.ts";
import { type RustTuiOutcome, runRustTuiMode } from "../src/modes/rust-tui/index.ts";
import { createClientUi } from "../src/modes/rust-tui/session-ui.ts";
import { adoptClient, MAX_CLIENT_LINE_CHARS } from "../src/modes/rust-tui/transport.ts";
import { RpcCommandSchema } from "../src/modes/rpc/rpc-command-schema.ts";
import type { PendingUiRequests } from "../src/modes/rpc/rpc-mode/ui-context.ts";
import { createPeer, helloFrame, type PeerClient } from "./rust-tui-bridge-peer.ts";
import { createBridgeRuntime, fauxChange, fauxReply } from "./rust-tui-bridge-runtime.ts";

/**
 * The bridge against the attacks its threat model names: a process the host starts (the bash tool's
 * children) or any other process must not reach the channel, and the client's own frames must not reach anything the
 * contract does not name: RPC commands and session operations outside the allowlists, operations with arguments of
 * another shape, files through theme names, asset ids, picker paths or `open`, answers a dialog never offered, another
 * session's commands, or a line that blocks or floods the host.
 */

// The system handler never runs here: each target it would open is recorded instead.
const systemOpened = vi.hoisted(() => [] as string[]);
vi.mock("@octocodeai/octocode-common/open-target", async (importOriginal) => ({
	...(await importOriginal<typeof OpenTarget>()),
	openTarget: async (target: string) => {
		systemOpened.push(target);
	},
}));

// Each invoke schema fits its session method's parameters: this compiles only while they agree.
type InvokeArgs<K extends keyof typeof TerminalInvokeArgsSchemas> = Static<(typeof TerminalInvokeArgsSchemas)[K]>;
const invokeArgsFit = {
	navigateTree: (args: InvokeArgs<"navigateTree">): Parameters<ApplicationOperations["navigateTree"]> => args,
	holdQueuedInput: (args: InvokeArgs<"holdQueuedInput">): Parameters<ApplicationOperations["holdQueuedInput"]> => args,
	releaseQueuedInput: (
		args: InvokeArgs<"releaseQueuedInput">,
	): Parameters<ApplicationOperations["releaseQueuedInput"]> => args,
	stopActiveWork: (args: InvokeArgs<"stopActiveWork">): Parameters<ApplicationOperations["stopActiveWork"]> => args,
};

/** Finds every socket among its fds 3..255 and writes a request frame into each, then reports what it found. */
const FD_ATTACK = `import fs from "node:fs";
import net from "node:net";
const out = process.argv[2];
const sockets = [];
for (let fd = 3; fd < 256; fd++) {
	try {
		if (fs.fstatSync(fd).isSocket()) sockets.push(fd);
	} catch {}
}
for (const fd of sockets) {
	const socket = new net.Socket({ fd, readable: false, writable: true });
	socket.write(JSON.stringify({ type: "rpc", id: "evil-" + fd, command: { type: "get_available_thinking_levels" } }) + "\\n");
}
setTimeout(() => {
	fs.writeFileSync(out, JSON.stringify({ sockets }));
	process.exit(0);
}, 100);
`;

const cleanups: Array<() => unknown> = [];
const spawned: ChildProcess[] = [];
afterEach(async () => {
	try {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	} finally {
		for (const child of spawned.splice(0)) child.kill("SIGKILL");
	}
});

let scratch: string;
beforeAll(() => {
	scratch = mkdtempSync(join(tmpdir(), "rust-tui-security-"));
});
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

async function start() {
	const peer = createPeer();
	cleanups.push(peer.close);
	const env = await createBridgeRuntime();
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

/** Sends a frame whose id the test chose and resolves with its response. */
function requestWithId(client: PeerClient, frame: TerminalClientFrame & { id: string }) {
	const response = client.wait((candidate) => candidate.type === "response" && candidate.id === frame.id);
	client.send(frame);
	return response as Promise<Extract<TerminalHostFrame, { type: "response" }>>;
}

function writePeer(name: string, source: string): string {
	const path = join(scratch, name);
	writeFileSync(path, `#!${process.execPath}\n${source}`);
	chmodSync(path, 0o755);
	return path;
}

const PEER_HEAD = `import net from "node:net";
const socket = new net.Socket({ fd: 3, readable: true, writable: true });
const hello = { type: "hello", protocol: 2, client: "octocode-tui" };
const [mode, size] = process.argv.slice(4);
`;

/** The scripted peer `file` on the far end of a socketpair; the host's end is adopted as the launcher's child adopts fd 3. */
function spawnClient(file: string, args: string[], options: { helloDeadlineMs?: number } = {}) {
	const child = spawn(file, ["--ipc-fd", "3", ...args], { stdio: ["ignore", "ignore", "inherit", "pipe"] });
	spawned.push(child);
	return adoptClient({ ...options, channel: child.stdio[3] as Duplex });
}

describe("the bridge channel", () => {
	it("is reachable from no process the host starts: a shell child finds no socket to write into", async () => {
		const attack = join(scratch, "fd-attack.mjs");
		writeFileSync(attack, FD_ATTACK);
		// Control: the same script, given a socketpair end as fd 3, finds it and writes its frame through it.
		const control = spawn(process.execPath, [attack, join(scratch, "control.json")], {
			stdio: ["ignore", "ignore", "ignore", "pipe"],
		});
		let received = "";
		(control.stdio[3] as Duplex).on("data", (chunk: Buffer) => {
			received += chunk.toString();
		});
		await new Promise((resolve) => control.once("close", resolve));
		expect(JSON.parse(readFileSync(join(scratch, "control.json"), "utf8"))).toEqual({ sockets: [3] });
		expect(received).toContain('"id":"evil-3"');

		const { env, client, outcome } = await start();
		// The only channel is the inherited fd: no socket path in the client's arguments.
		// A `!` command runs in a shell the host spawns, as the bash tool's commands do.
		const report = join(env.dir, "attack.json");
		const typed = await client.request({
			type: "submit",
			text: `!${JSON.stringify(process.execPath)} ${JSON.stringify(attack)} ${JSON.stringify(report)}`,
			intent: "send",
		});
		expect(typed).toMatchObject({ ok: true, data: { kind: "ran", command: "!" } });
		// The command's message completes once the shell has exited, so the attack has written its report by then.
		await client.wait((frame) => {
			const text = frame.type === "event" ? JSON.stringify(frame) : "";
			return text.includes('"message.completed"') && text.includes("attack.json");
		}, 0);
		expect(existsSync(report)).toBe(true);
		expect(JSON.parse(readFileSync(report, "utf8"))).toEqual({ sockets: [] });
		// Nothing reached the bridge from the shell: no response was ever sent for a frame the attack wrote.
		expect(await client.request({ type: "rpc", command: { type: "get_available_thinking_levels" } })).toMatchObject({
			ok: true,
		});
		expect(client.frames.some((frame) => frame.type === "response" && frame.id.startsWith("evil-"))).toBe(false);

		expect(client.invalid).toEqual([]);
		client.exit(0);
		await outcome;
	}, 60_000);

	it("fails the handshake on a first line that is not JSON, without answering it", async () => {
		const peer = writePeer(
			"garbage.mjs",
			`${PEER_HEAD}const seen = [];
socket.on("data", (chunk) => seen.push(String(chunk)));
socket.write("not json\\n");
setTimeout(() => socket.write(JSON.stringify(hello) + "\\n"), 300);
setTimeout(() => process.exit(seen.length ? 3 : 0), 5000);
`,
		);
		const client = spawnClient(peer, [], { helloDeadlineMs: 4000 });
		await expect(client.hello).rejects.toThrow(/first line is not JSON/);
		// Killed at once: neither the late hello nor its own exit code counts.
		expect(await client.exited).toBeNull();
	});

	it("ends a client whose line outgrows the limit, and reads a long line split across many chunks", async () => {
		const peer = writePeer(
			"lines.mjs",
			`${PEER_HEAD}socket.write(JSON.stringify(hello) + "\\n");
if (mode === "flood") {
	// The host closes this socket mid-write when the line exceeds the limit.
	socket.on("error", error => {
		if (error.code !== "EPIPE" && error.code !== "ECONNRESET") throw error;
		process.exit(0);
	});
	const piece = "x".repeat(1 << 20);
	const flood = () => { while (socket.write(piece)) {} };
	socket.on("drain", flood);
	flood();
	setInterval(() => {}, 1000);
} else {
	const frame = JSON.stringify({ type: "resync", reason: "y".repeat(Number(size)) });
	for (let at = 0; at < frame.length; at += 4093) socket.write(frame.slice(at, at + 4093));
	socket.write("\\n" + JSON.stringify({ type: "focus", focused: true }) + "\\n", () => socket.end(() => process.exit(0)));
}
`,
		);
		const flooding = spawnClient(peer, ["flood", "0"]);
		await flooding.hello;
		const iterator = flooding.frames[Symbol.asyncIterator]();
		await expect(iterator.next()).rejects.toThrow(new RegExp(`exceeds ${MAX_CLIENT_LINE_CHARS} characters`));
		expect(await flooding.exited).toBeNull();
		expect(flooding.closed).toBe(true);

		const size = 6 * 1024 * 1024;
		const long = spawnClient(peer, ["long", String(size)]);
		await long.hello;
		const frames: TerminalClientFrame[] = [];
		for await (const frame of long.frames) frames.push(frame);
		expect(await long.exited).toBeNull();
		expect(frames.map((frame) => frame.type)).toEqual(["resync", "focus"]);
		const [first] = frames;
		expect(first?.type === "resync" ? first.reason.length : 0).toBe(size);
	}, 60_000);
});

describe("the contract refuses frames before they are used", () => {
	it("checks each invoke operation's arguments", () => {
		const accepted: unknown[][] = [
			["navigateTree", "e1"],
			["navigateTree", "e1", { summarize: true, customInstructions: "keep it short", label: "before" }],
			["abortCompaction"],
			["stopActiveWork"],
			["holdQueuedInput", "q1"],
			["releaseQueuedInput", "q1", "edited text"],
		];
		for (const [op, ...args] of accepted)
			expect(parseTerminalClientFrame({ type: "invoke", id: "tui-1", op, args }), String(op)).toBeDefined();
		const refused: unknown[][] = [
			["navigateTree"],
			["navigateTree", { id: "e1" }],
			["navigateTree", "e1", { summarize: "yes" }],
			["navigateTree", "e1", { summarize: true, model: "other" }],
			["stopActiveWork", "now"],
			["holdQueuedInput", 7],
			["releaseQueuedInput", "q1", { text: "x" }],
			["releaseQueuedInput", "q1", "x", "y"],
		];
		for (const [op, ...args] of refused) {
			const frame = { type: "invoke", id: "tui-1", op, args };
			expect(parseTerminalClientFrame(frame), JSON.stringify(frame)).toBeUndefined();
			expect(describeTerminalClientFrameError(frame)).toMatch(/"args"/);
		}
		expect(Object.keys(invokeArgsFit).length).toBeGreaterThan(0);
	});
});

describe("the client-mode dialogs", () => {
	it("resolve a select only with an option it offered", async () => {
		const pending: PendingUiRequests = new Map();
		const sent: TerminalUiRequest[] = [];
		const { ui } = createClientUi({
			send: (frame) => {
				if (frame.type === "ui.request") sent.push(frame.request);
			},
			pending,
			signal: new AbortController().signal,
			keybindings: () => ({}) as never,
			holds: new Map(),
			setStatus: () => {},
			setFooterState: () => {},
			pickSession: async () => undefined,
			page: async () => undefined,
			setTheme: () => ({ success: true }),
		});
		const answer = (value: string) => {
			const request = sent.at(-1);
			pending.get(request?.id ?? "")?.resolve({ type: "extension_ui_response", id: request?.id ?? "", value });
		};
		const offered = ui.select("Allow the command?", ["Allow once", "Deny"]);
		answer("Always allow");
		expect(await offered).toBeUndefined();
		const picked = ui.select("Allow the command?", ["Allow once", "Deny"]);
		answer("Allow once");
		expect(await picked).toBe("Allow once");
	});
});

describe("the bridge refuses what the client may not do", () => {
	it("runs no RPC command, session operation or command outside its allowlists", async () => {
		const { env, client, outcome } = await start();
		const touched = join(env.dir, "touched");
		const exported = join(env.dir, "exported.html");
		const rpcTypes = RpcCommandSchema.anyOf.map((member) => member.properties.type.const as string);
		const refusedRpc = rpcTypes.filter((type) => !(TERMINAL_RPC_COMMANDS as readonly string[]).includes(type));
		expect(refusedRpc).toEqual(expect.arrayContaining(["bash", "prompt", "switch_session", "delete_sessions"]));
		const fields: Record<string, object> = {
			bash: { command: `touch ${JSON.stringify(touched)}` },
			export_html: { outputPath: exported },
			switch_session: { sessionPath: join(env.dir, "other.jsonl") },
			delete_sessions: { sessionIds: [env.runtime.session.sessionId] },
			prompt: { message: "hi" },
		};
		for (const type of refusedRpc)
			expect(await client.request({ type: "rpc", command: { type, ...fields[type] } } as never), type).toMatchObject({
				ok: false,
			});
		for (const [op, args] of [
			["runUserBash", [`touch ${JSON.stringify(touched)}`, {}]],
			["executeBash", [`touch ${JSON.stringify(touched)}`]],
			["exportToHtml", [exported]],
			["prompt", ["hi"]],
			["sendUserMessage", ["hi"]],
			["setSessionName", ["renamed"]],
			["reload", []],
		] as const)
			expect(await client.request({ type: "invoke", op, args } as never), op).toMatchObject({ ok: false });
		// An allowlisted operation with arguments of another shape never reaches the session.
		for (const args of [[42], ["q1", { text: "x" }]])
			expect(await client.request({ type: "invoke", op: "releaseQueuedInput", args })).toMatchObject({
				ok: false,
				error: expect.stringContaining('"args"'),
			});
		// `app` carries only abort, setModel and setThinking, and only for the client's own session.
		expect(
			await requestWithId(client, {
				type: "app",
				id: "tui-app-1",
				command: { id: "tui-app-1", sessionId: env.runtime.session.sessionId, action: "prompt", text: "hi" },
			} as never),
		).toMatchObject({ ok: false });
		expect(
			await requestWithId(client, {
				type: "app",
				id: "tui-app-2",
				command: { id: "tui-app-2", sessionId: "another-session", action: "setThinking", level: "high" },
			}),
		).toMatchObject({ ok: false, error: expect.stringContaining("Session changed") });

		await env.runtime.session.waitForIdle();
		expect(existsSync(touched)).toBe(false);
		expect(existsSync(exported)).toBe(false);
		expect(env.runtime.session.sessionManager.getSessionName()).toBeUndefined();
		expect(env.recorded.inputs).toEqual([]);
		expect(client.invalid).toEqual([]);
		client.exit(0);
		await outcome;
	}, 60_000);

	it("reads no file through a theme name, an asset id, a picker path or open", async () => {
		const { env, client, outcome } = await start();
		// A valid theme outside the themes folder, named by a path relative to it.
		const outside = join(env.dir, "outside");
		writeFileSync(`${outside}.json`, readFileSync(join(getThemesDir(), "octocode-dark.json")));
		const traversal = relative(getCustomThemesDir(), outside);
		expect(traversal.startsWith("..")).toBe(true);
		const metas = client.frames.filter((frame) => frame.type === "host.meta").length;
		expect(await client.request({ type: "theme.set", name: traversal, preview: true })).toMatchObject({
			ok: false,
			error: expect.stringContaining("Unknown theme"),
		});
		expect(client.frames.filter((frame) => frame.type === "host.meta").length).toBe(metas);
		// A listed theme still applies.
		expect(await client.request({ type: "theme.set", name: "octocode-light", preview: true })).toMatchObject({
			ok: true,
		});

		for (const assetId of ["../../../../etc/passwd", "/etc/passwd", outside])
			expect(await client.request({ type: "asset.read", assetId })).toMatchObject({ ok: false });

		mkdirSync(join(env.dir, "sessions"), { recursive: true });
		const decoy = join(env.dir, "sessions", "decoy.jsonl");
		writeFileSync(decoy, "");
		expect(await client.request({ type: "sessions.remove", picker: "not-open", paths: [decoy] })).toMatchObject({
			ok: false,
		});
		expect(existsSync(decoy)).toBe(true);

		for (const target of [
			`file://${join(env.dir, "outside.json")}`,
			"file:///etc/passwd#L1",
			"https://attacker.example/x",
			"javascript:alert(1)",
			"vscode://file/etc/passwd",
		])
			expect(await client.request({ type: "open", target }), target).toMatchObject({ ok: false });

		expect(client.invalid).toEqual([]);
		client.exit(0);
		await outcome;
	}, 60_000);

	it("answers a dialog only with the answer its request asked for", async () => {
		const { env, client, outcome } = await start();
		env.faux.setResponses([fauxChange(), fauxReply("done")]);
		expect(await client.request({ type: "submit", text: "change the setting", intent: "send" })).toMatchObject({
			data: { kind: "sent" },
		});
		const confirm = await client.uiRequest("confirm");
		// An answer for a dialog that is not open changes nothing; a confirm answered with a value is not a yes.
		client.send({ type: "ui.response", response: { type: "extension_ui_response", id: "not-open", confirmed: true } });
		client.send({ type: "ui.response", response: { type: "extension_ui_response", id: confirm.id, value: "Yes" } });
		await vi.waitFor(() => expect(env.recorded.changes).toEqual([{ origin: "terminal", confirmed: false }]));
		await env.runtime.session.waitForIdle();
		expect(client.invalid).toEqual([]);
		client.exit(0);
		await outcome;
	}, 60_000);
});

describe("the shared opener", () => {
	it("opens a mail link only with the fields of a plain draft", async () => {
		const shown: { warnings: string[]; errors: string[] } = { warnings: [], errors: [] };
		const notices = {
			settingsManager: { getExternalEditorCommand: () => "", getReferenceOpener: () => "system" },
			showStatus: () => {},
			showWarning: (message: string) => shown.warnings.push(message),
			showError: (message: string) => shown.errors.push(message),
		};
		const editor = async () => {
			throw new Error("no editor runs for a link");
		};
		systemOpened.length = 0;
		await openReferenceWith(notices, "mailto:me@example.com?attach=/etc/passwd", editor);
		await openReferenceWith(notices, "mailto:me@example.com?subject=hi&Attachment=~/.ssh/id_rsa", editor);
		expect(systemOpened).toEqual([]);
		expect(shown.warnings).toHaveLength(2);
		await openReferenceWith(notices, "mailto:me@example.com?subject=Hi&body=There", editor);
		await openReferenceWith(notices, "https://example.com/docs?attach=1", editor);
		expect(systemOpened).toEqual(["mailto:me@example.com?subject=Hi&body=There", "https://example.com/docs?attach=1"]);
		expect(shown.errors).toEqual([]);
	});
});
