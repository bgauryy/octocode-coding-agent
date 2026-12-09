import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getThemesDir } from "../src/config.ts";
import type { FeatureSetup } from "../src/core/features/index.ts";
import { Bridge } from "../src/modes/rust-tui/bridge.ts";
import { type RustTuiOptions, type RustTuiOutcome, runRustTuiMode } from "../src/modes/rust-tui/index.ts";
import { type TerminalClient, TransportClosedError } from "../src/modes/rust-tui/transport.ts";
import { createPeer, helloFrame, lastQueue, type PeerClient } from "./rust-tui-bridge-peer.ts";
import { createBridgeRuntime, fauxChange, fauxReply } from "./rust-tui-bridge-runtime.ts";

/**
 * The bridge's lifecycle on the paths a client leaves by: a resync is always answered with a snapshot, a crash stops
 * the startup inputs, a termination signal stops the client and the session in order, a client that hangs is killed,
 * and the terminal is put back after a client that died by a signal.
 */

const cleanups: Array<() => unknown> = [];
const signalListeners = process.listenerCount("SIGTERM");

/** Sets `stream.isTTY` for this test. */
function stubTty(stream: NodeJS.ReadStream | NodeJS.WriteStream, value: boolean): void {
	const own = Object.getOwnPropertyDescriptor(stream, "isTTY");
	Object.defineProperty(stream, "isTTY", { value, configurable: true });
	cleanups.push(() => (own ? Object.defineProperty(stream, "isTTY", own) : Reflect.deleteProperty(stream, "isTTY")));
}

beforeEach(() => {
	// A client that dies by a signal makes the host reset the line discipline; never the terminal running the tests.
	stubTty(process.stdin, false);
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});

async function start(
	options: Partial<RustTuiOptions> = {},
	runtime: Parameters<typeof createBridgeRuntime>[0] = {},
	prepare?: (env: Awaited<ReturnType<typeof createBridgeRuntime>>) => void,
) {
	const peer = createPeer();
	cleanups.push(peer.close);
	const env = await createBridgeRuntime(runtime);
	cleanups.push(env.cleanup);
	prepare?.(env);
	const outcome: Promise<RustTuiOutcome> = runRustTuiMode(env.runtime, {
		binary: peer.binary,
		consoleLogFile: join(env.dir, "console.log"),
		...options,
	});
	const client = await peer.connected;
	// A test that failed half way leaves no client, and no bridge holding the signals, behind.
	cleanups.push(async () => {
		client.die("SIGKILL");
		await Promise.race([outcome.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 5000))]);
	});
	return { env, client, outcome };
}

interface Notice {
	message: string;
	notifyType?: string;
	owner?: string;
}

/** The notices the client was sent after frame `since`, in order. */
const noticesSince = (client: PeerClient, since = 0): Notice[] =>
	client.frames
		.slice(since)
		.flatMap((frame) =>
			frame.type === "ui.request" && frame.request.method === "notify" ? [frame.request as unknown as Notice] : [],
		);

/** The first notice after frame `since` whose text contains `text`. */
const noticeWith = async (client: PeerClient, text: string, since = 0): Promise<Notice> =>
	(
		(await client.wait(
			(frame) =>
				frame.type === "ui.request" &&
				frame.request.method === "notify" &&
				(frame.request as unknown as Notice).message.includes(text),
			since,
		)) as Extract<TerminalHostFrame, { type: "ui.request" }>
	).request as unknown as Notice;

const isApplication = (frame: TerminalHostFrame) =>
	frame.type === "snapshot" || frame.type === "event" || frame.type === "resumed" || frame.type === "resync";

const ofType = <T extends TerminalHostFrame["type"]>(client: PeerClient, type: T) =>
	client.frames.filter((frame): frame is Extract<TerminalHostFrame, { type: T }> => frame.type === type);

/** The first application frame after `since` that is not an event. */
const nextStreamStart = (client: PeerClient, since: number) =>
	client.wait((frame) => isApplication(frame) && frame.type !== "event", since);

describe("the Rust terminal UI bridge lifecycle", () => {
	it("answers a client resync and an application resync with a fresh snapshot", async () => {
		const { env, client, outcome } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");

		// The client drops its cursor when it asks; a resume from the host's last cursor would leave it waiting.
		let since = client.frames.length;
		client.send({ type: "resync", reason: "a frame did not decode" });
		expect((await nextStreamStart(client, since)).type).toBe("snapshot");

		// Moving back in the tree replaces the context: the stream says so, and the client gets the new state.
		env.faux.setResponses([fauxReply("first answer")]);
		expect(await client.request({ type: "submit", text: "first question", intent: "send" })).toMatchObject({
			data: { kind: "sent" },
		});
		await vi.waitFor(() =>
			expect(env.runtime.session.messages.some((message) => message.role === "assistant")).toBe(true),
		);
		await env.runtime.session.waitForIdle();
		const question = env.runtime.session.sessionManager.getBranch().find((entry) => entry.type === "message");
		since = client.frames.length;
		expect(await client.request({ type: "invoke", op: "navigateTree", args: [question?.id] })).toMatchObject({
			ok: true,
		});
		const resync = await client.wait((frame) => frame.type === "resync", since);
		const after = await nextStreamStart(client, client.frames.indexOf(resync) + 1);
		expect(after.type).toBe("snapshot");
		// The question and its answer are off the branch now.
		const shown =
			after.type === "snapshot" ? after.snapshot.messages.filter((message) => message.display !== false) : [];
		expect(shown).toEqual([]);

		expect(client.invalid).toEqual([]);
		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	}, 60_000);

	it("carries the outgoing session's queue over /new and sends it on an empty Enter", async () => {
		const { env, client, outcome } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		// The first reply runs until the session is replaced.
		env.faux.setResponses([
			(_context, options) =>
				new Promise((resolve) =>
					options?.signal?.addEventListener("abort", () => resolve(fauxReply("stopped")), { once: true }),
				),
			fauxReply("answered in the new session"),
		]);
		expect(await client.request({ type: "submit", text: "start a run", intent: "send" })).toMatchObject({
			data: { kind: "sent" },
		});
		await vi.waitFor(() => expect(env.runtime.session.isStreaming).toBe(true));
		expect(await client.request({ type: "submit", text: "and then this", intent: "followUp" })).toMatchObject({
			data: { kind: "queued", mode: "followUp" },
		});

		expect(await client.request({ type: "submit", text: "/new", intent: "send" })).toMatchObject({
			data: { kind: "ran", command: "new" },
		});
		const queue = lastQueue(client);
		expect(queue).toMatchObject({ held: [{ text: "and then this", mode: "followUp", carried: true }] });

		// Nothing sends it by itself; Enter in an empty editor sends it to the new session.
		const userTexts = () =>
			env.runtime.session.messages.flatMap((message) =>
				message.role === "user"
					? [typeof message.content === "string" ? message.content : JSON.stringify(message.content)]
					: [],
			);
		expect(userTexts()).toEqual([]);
		expect(await client.request({ type: "submit", text: "", intent: "send" })).toMatchObject({
			data: { kind: "sent" },
		});
		await vi.waitFor(() => expect(userTexts().join("")).toContain("and then this"));
		expect(lastQueue(client)).toMatchObject({ held: [] });

		expect(client.invalid).toEqual([]);
		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	}, 60_000);

	it("clears what the features drew before a reload, and the reloaded features draw again", async () => {
		const { env, client, outcome } = await start();
		client.send(helloFrame());
		const hasStatus = (frame: TerminalHostFrame) =>
			frame.type === "host.footer" && frame.statuses.some((status) => status.key === "bridge-test");
		await client.wait(hasStatus, 0);
		const since = client.frames.length;
		expect(await client.request({ type: "submit", text: "/reload", intent: "send" })).toMatchObject({
			data: { kind: "ran", command: "reload" },
		});
		const cleared = await client.wait((frame) => frame.type === "host.footer" && !hasStatus(frame), since);
		expect(
			client.frames
				.slice(since)
				.some(
					(frame) =>
						frame.type === "ui.request" &&
						frame.request.method === "setWorkingMessage" &&
						!("message" in frame.request),
				),
		).toBe(true);
		await client.wait(hasStatus, client.frames.indexOf(cleared));
		expect(env.recorded.lifecycle.filter((entry) => entry.type === "session_start")).toHaveLength(2);

		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	}, 60_000);

	it("stops the startup inputs when the client crashes and hands the rest to the fallback", async () => {
		const { env, client, outcome } = await start({
			initialMessage: "change the setting",
			initialMessages: ["then this"],
		});
		env.faux.setResponses([fauxChange(), fauxReply("kept"), fauxReply("never")]);
		client.send(helloFrame());
		await client.uiRequest("confirm");
		client.exit(3);

		expect(await outcome).toEqual({
			kind: "fallback",
			started: true,
			reason: "The Rust terminal UI exited with code 3.",
			inputs: { initialMessages: ["then this"] },
		});
		// The first prompt ran once; the second waits for the fallback.
		expect(env.recorded.inputs.map((input) => input.text)).toEqual(["change the setting"]);
	}, 60_000);

	it("on a termination signal stops the client, closes its dialogs, disposes the session and exits", async () => {
		const exits: number[] = [];
		const bothExits = Promise.withResolvers<void>();
		const { env, client, outcome } = await start({
			exit: (code) => {
				exits.push(code);
				if (exits.length === 2) bothExits.resolve();
			},
		});
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		env.faux.setResponses([fauxChange(), fauxReply("done")]);
		await client.request({ type: "submit", text: "change the setting", intent: "send" });
		await client.uiRequest("confirm");

		process.emit("SIGTERM");
		// A second signal while the first shutdown waits exits at once.
		process.emit("SIGINT");
		expect(exits).toEqual([130]);
		await bothExits.promise;
		expect(exits).toEqual([130, 143]);
		await outcome;
		expect(env.recorded.changes).toEqual([{ origin: "terminal", confirmed: false }]);
		expect(env.recorded.lifecycle.at(-1)).toMatchObject({ type: "session_shutdown", runner: 1 });
		// The client is gone: signals are the process's again.
		expect(process.listenerCount("SIGTERM")).toBe(signalListeners);
	}, 60_000);

	it("on a signal during the handshake binds nothing, starts no fallback and exits", async () => {
		const exits: number[] = [];
		const { env, outcome } = await start({ exit: (code) => void exits.push(code) });
		process.emit("SIGHUP");
		expect(await outcome).toEqual({ kind: "exited", code: 1 });
		expect(exits).toEqual([129]);
		expect(env.recorded.lifecycle.filter((entry) => entry.type === "session_start")).toEqual([]);
	}, 60_000);

	it("kills a client that never says hello and ignores SIGTERM, resets the terminal and falls back", async () => {
		stubTty(process.stdout, true);
		const written: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			written.push(String(chunk));
			return true;
		});
		const { env, client, outcome } = await start({
			// Long enough for the peer to start under load and be told to hang before the deadline.
			spawn: { helloDeadlineMs: 3000 },
			exitGraceMs: 300,
			initialMessage: "kept for the fallback",
		});
		client.ignoreTerm();
		expect(await outcome).toEqual({
			kind: "fallback",
			started: false,
			reason: expect.stringContaining("no hello within 3000 ms"),
			inputs: { initialMessage: "kept for the fallback" },
		});
		// It died by SIGKILL, restoring nothing: the host leaves the alternate screen and the modes for the fallback.
		expect(written.join("")).toContain("\x1b[?1049l");
		expect(env.recorded.lifecycle).toEqual([]);
	}, 30_000);

	it("keeps console output off the screen until the client exits, and stops one that hangs after closing", async () => {
		const { env, client, outcome } = await start({ exitGraceMs: 1500 });
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		client.closeChannel();
		// The screen is the client's for as long as its process runs, whether or not its channel is open yet.
		console.error("written while the client restores the terminal");
		expect(readFileSync(join(env.dir, "console.log"), "utf8")).toContain(
			"written while the client restores the terminal",
		);
		// It never exits by itself: the host stops it and the fallback takes over.
		expect(await outcome).toMatchObject({ kind: "fallback", started: true, reason: expect.stringContaining("signal") });
		expect(env.recorded.lifecycle.filter((entry) => entry.type === "session_start")).toHaveLength(1);
	}, 30_000);

	it("resolves a theme the session's resources bring, as the session registers them", async () => {
		const themes = mkdtempSync(join(tmpdir(), "rust-tui-theme-"));
		cleanups.push(() => rmSync(themes, { recursive: true, force: true }));
		const builtIn = JSON.parse(readFileSync(join(getThemesDir(), "octocode-dark.json"), "utf8")) as { name: string };
		const file = join(themes, "bridge-test.json");
		writeFileSync(file, JSON.stringify({ ...builtIn, name: "bridge-test" }));
		const { env, client, outcome } = await start({}, { themePaths: [file] });
		env.runtime.session.settingsManager.setTheme("bridge-test");
		client.send(helloFrame());
		expect(await client.wait((frame) => frame.type === "host.meta")).toMatchObject({ theme: { name: "bridge-test" } });
		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	}, 60_000);

	it("falls back when the spawn is refused at once", async () => {
		const env = await createBridgeRuntime();
		cleanups.push(env.cleanup);
		expect(
			await runRustTuiMode(env.runtime, {
				binary: "octocode-tui\0",
				consoleLogFile: join(env.dir, "console.log"),
				initialMessage: "for the fallback",
			}),
		).toMatchObject({ kind: "fallback", started: false, inputs: { initialMessage: "for the fallback" } });
		expect(env.recorded.lifecycle).toEqual([]);
	});

	it("drops a frame the channel refuses before the transport marks it closed", async () => {
		const env = await createBridgeRuntime();
		cleanups.push(env.cleanup);
		const refusing: TerminalClient = {
			closed: false,
			signal: new AbortController().signal,
			send: () => {
				throw new TransportClosedError();
			},
			frames: { [Symbol.asyncIterator]: () => ({ next: async () => ({ done: true, value: undefined }) }) },
			hello: Promise.resolve(helloFrame()),
			exited: Promise.resolve(0),
			kill: () => {},
		};
		const bridge = new Bridge(env.runtime, refusing, helloFrame());
		cleanups.push(() => bridge.close());
		expect(() => bridge.notice("the client has just gone")).not.toThrow();
		expect(() => bridge.send(bridge.footer.frame())).not.toThrow();
		expect(bridge.faults).toEqual([]);
	});

	it("holds a line typed while startup is idle, replaces it on a second Enter, and sends it after", async () => {
		const admitted = Promise.withResolvers<void>();
		const startupDone = Promise.withResolvers<void>();
		const { env, client, outcome } = await start(
			{ initialMessage: "the startup prompt" },
			{
				// The startup prompt waits in an input handler: startup has not finished, and no run has started yet.
				feature: (api) =>
					api.bus.on("input", async (event) => {
						if (event.text === "the startup prompt") await admitted.promise;
						return { action: "continue" as const };
					}),
			},
		);
		env.faux.setResponses([
			() => startupDone.promise.then(() => fauxReply("startup answer")),
			fauxReply("the steering line's answer"),
			fauxReply("the held line's answer"),
		]);
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		await vi.waitFor(() => expect(env.recorded.inputs.map((input) => input.text)).toEqual(["the startup prompt"]));
		expect(env.runtime.session.isStreaming).toBe(false);
		const submit = (text: string) => client.request({ type: "submit", text, intent: "send" });

		const since = client.frames.length;
		expect(await submit("typed early")).toMatchObject({ data: { kind: "held" } });
		expect(await submit("typed again")).toMatchObject({ data: { kind: "held" } });
		expect(await submit("")).toMatchObject({ data: { kind: "editor", text: "" } });
		expect(noticesSince(client, since).map(({ message, owner }) => ({ message, owner }))).toEqual([
			{ message: "Sends when startup finishes · esc cancels", owner: "status" },
			{ message: "Sends when startup finishes · esc cancels", owner: "status" },
			{ message: "Startup is still in progress", owner: "status" },
		]);
		expect(lastQueue(client)?.held).toEqual([{ text: "typed again", mode: "steer", carried: false }]);

		// The startup prompt runs: a line typed now steers it, as in a plain session, and the held line keeps waiting.
		admitted.resolve();
		await vi.waitFor(() => expect(env.runtime.session.isStreaming).toBe(true));
		expect(await submit("typed while it runs")).toMatchObject({ data: { kind: "queued", mode: "steer" } });
		expect(lastQueue(client)?.held).toEqual([{ text: "typed again", mode: "steer", carried: false }]);

		// The startup prompt ends: the held line goes, once, after it.
		startupDone.resolve();
		await vi.waitFor(() =>
			expect(env.recorded.inputs.map((input) => input.text)).toEqual([
				"the startup prompt",
				"typed while it runs",
				"typed again",
			]),
		);
		expect(lastQueue(client)?.held).toEqual([]);
		// Startup is over: a line now is a prompt of its own.
		await env.runtime.session.waitForIdle();
		env.faux.setResponses([fauxReply("later")]);
		expect(await submit("after startup")).toMatchObject({ data: { kind: "sent" } });

		expect(client.invalid).toEqual([]);
		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	}, 60_000);

	it("keeps a line Esc took back during startup in the editor and never sends it", async () => {
		const admitted = Promise.withResolvers<void>();
		const { env, client, outcome } = await start(
			{ initialMessage: "the startup prompt" },
			{
				feature: (api) =>
					api.bus.on("input", async (event) => {
						if (event.text === "the startup prompt") await admitted.promise;
						return { action: "continue" as const };
					}),
			},
		);
		env.faux.setResponses([fauxReply("startup answer")]);
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		await vi.waitFor(() => expect(env.recorded.inputs.map((input) => input.text)).toEqual(["the startup prompt"]));

		expect(await client.request({ type: "submit", text: "changed my mind", intent: "send" })).toMatchObject({
			data: { kind: "held" },
		});
		// Esc with queued lines: the client puts them back in the editor and clears the queue.
		const since = client.frames.length;
		expect(await client.request({ type: "rpc", command: { type: "clear_queue" } })).toMatchObject({
			data: { steering: ["changed my mind"] },
		});
		expect(await noticeWith(client, "Not sent", since)).toMatchObject({
			message: "Not sent: the prompt stays in the editor",
			owner: "status",
		});
		admitted.resolve();
		await vi.waitFor(() =>
			expect(env.runtime.session.messages.some((message) => message.role === "assistant")).toBe(true),
		);
		await env.runtime.session.waitForIdle();
		expect(env.recorded.inputs.map((input) => input.text)).toEqual(["the startup prompt"]);

		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	}, 60_000);

	it("says at startup which session it resumed, which keybindings it skipped and which theme did not load", async () => {
		const agentDir = mkdtempSync(join(tmpdir(), "rust-tui-keys-"));
		cleanups.push(() => rmSync(agentDir, { recursive: true, force: true }));
		const keybindings = join(agentDir, "keybindings.json");
		writeFileSync(keybindings, JSON.stringify({ "app.not-an-action": "ctrl+q" }));
		vi.stubEnv("OCTOCODE_CODING_AGENT_DIR", agentDir);
		cleanups.push(() => vi.unstubAllEnvs());
		const { client, outcome } = await start({}, {}, (env) => {
			const manager = env.runtime.session.sessionManager;
			manager.appendMessage({ role: "user", content: "an earlier question", timestamp: Date.now() });
			env.runtime.session.settingsManager.setTheme("no-such-theme");
		});
		client.send(helloFrame());
		const snapshot = await client.wait((frame) => frame.type === "snapshot");
		const after = client.frames.indexOf(snapshot);

		const resumed = await noticeWith(client, "Resumed ", after);
		expect(resumed).toMatchObject({ owner: "status" });
		expect(resumed.message).toMatch(/^Resumed \w{8} · 1 message · last active just now$/);
		const skipped = await noticeWith(client, "keybindings.json", after);
		expect(skipped).toMatchObject({ notifyType: "warning" });
		expect(skipped.message).toContain("1 entry ignored (unknown action app.not-an-action)");
		const theme = await noticeWith(client, "no-such-theme", after);
		expect(theme).toMatchObject({ notifyType: "error" });
		expect(theme.message).toMatch(/^Failed to load theme "no-such-theme": [\s\S]*\nFell back to the system theme\.$/);
		expect(ofType(client, "host.meta").at(-1)?.theme.name).toBe("system");

		// A reload reads the keybindings again and says what it skipped again; the theme failure was said already.
		const since = client.frames.length;
		expect(await client.request({ type: "submit", text: "/reload", intent: "send" })).toMatchObject({
			data: { kind: "ran", command: "reload" },
		});
		expect(noticesSince(client, since).filter((notice) => notice.message.includes("keybindings.json"))).toHaveLength(1);
		expect(noticesSince(client, since).some((notice) => notice.message.includes("no-such-theme"))).toBe(false);

		expect(client.invalid).toEqual([]);
		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	}, 60_000);

	it("answers a dialog a feature asks as it starts, and closes it when the client goes", async () => {
		const answers: boolean[] = [];
		const ask = (api: FeatureSetup) =>
			api.bus.on("session_start", async (_event, ctx) => {
				answers.push(await ctx.ui.confirm("Start?", "A question as the feature starts"));
			});
		const { client, outcome } = await start({}, { feature: ask });
		client.send(helloFrame());
		const confirm = await client.uiRequest("confirm");
		client.send({ type: "ui.response", response: { type: "extension_ui_response", id: confirm.id, confirmed: true } });
		await client.wait((frame) => frame.type === "snapshot", 0);
		expect(answers).toEqual([true]);
		client.exit(0);
		expect(await outcome).toEqual({ kind: "exited", code: 0 });

		// A client that dies with the question open: the feature hears the default, and the session goes to the fallback.
		const second = await start({}, { feature: ask });
		second.client.send(helloFrame());
		await second.client.uiRequest("confirm");
		second.client.die("SIGKILL");
		expect(await second.outcome).toMatchObject({ kind: "fallback", started: true });
		expect(answers).toEqual([true, false]);
	}, 60_000);

	it("hands the session to the fallback and leaves the terminal clean when the client is killed after a reply", async () => {
		const { env, client, outcome } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		env.faux.setResponses([fauxReply("answered before the kill")]);
		await client.request({ type: "submit", text: "a question", intent: "send" });
		await vi.waitFor(() =>
			expect(env.runtime.session.messages.some((message) => message.role === "assistant")).toBe(true),
		);
		stubTty(process.stdout, true);
		const written: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
			written.push(String(chunk));
			return true;
		});

		client.die("SIGKILL");
		expect(await outcome).toEqual({
			kind: "fallback",
			started: true,
			reason: "The Rust terminal UI exited with a signal.",
			inputs: {},
		});
		// Nothing restored the terminal for the client: the host left the alternate screen and the client's modes.
		expect(written.join("")).toContain("\x1b[?1049l");
		// The features were torn down for the fallback, which starts them once.
		expect(env.recorded.lifecycle.at(-1)).toMatchObject({ type: "session_shutdown", runner: 1 });
	}, 60_000);
});
