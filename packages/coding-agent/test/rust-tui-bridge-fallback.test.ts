import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HOST_ENDED_EXIT_CODE, type RustTuiOutcome, runRustTuiMode } from "../src/modes/rust-tui/index.ts";
import { resolveRustTuiBinary, rustTuiUnavailable } from "../src/modes/rust-tui/binary.ts";
import { runChosenRustTui } from "../src/modes/rust-tui/start.ts";
import { createPeer, helloFrame } from "./rust-tui-bridge-peer.ts";
import { createBridgeRuntime, fauxChange, fauxReply } from "./rust-tui-bridge-runtime.ts";

/**
 * When the Rust client cannot serve the session, the Node UI starts on the same runtime: before the handshake nothing
 * was bound or sent; after a crash the open dialogs close, nothing is sent again, and the features are torn down as a
 * reload does, so the Node UI's binding is the fresh runner's only `session_start`.
 */

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	vi.restoreAllMocks();
});

async function runtime() {
	const env = await createBridgeRuntime();
	cleanups.push(env.cleanup);
	return env;
}

describe("the Rust terminal UI fallback", () => {
	it("starts the Node UI with one warning when the binary is missing, sending nothing itself", async () => {
		const env = await runtime();
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const inputs = { initialMessage: "hello", initialMessages: ["again"] };
		const started = await runChosenRustTui(env.runtime, undefined, inputs);
		// The Node UI gets every input, and the reason as its one startup warning: it repaints the screen and the
		// scrollback as it starts, so a line printed before it would be gone.
		expect(started).toMatchObject(inputs);
		expect(started.startupDiagnostics).toHaveLength(1);
		expect(started.startupDiagnostics?.[0]?.type).toBe("warning");
		expect(stderr.mock.calls.filter(([text]) => String(text).startsWith("Warning:"))).toEqual([]);
		expect(env.recorded.lifecycle).toEqual([]);
		// The other reasons the Node UI starts instead, decided before anything is spawned.
		expect(rustTuiUnavailable({ platform: "win32", binary: "/bin/x" })).toMatch(/Unix/);
		// No model is no reason: the client opens the provider page.
		expect(rustTuiUnavailable({ platform: "darwin", binary: "/bin/x" })).toBeUndefined();
		expect(rustTuiUnavailable({ platform: "linux", binary: "/bin/x" })).toBeUndefined();
	});

	it("starts the Rust client in regular mode, drawing on the main screen (--inline), not the Node UI", async () => {
		const env = await runtime();
		const peer = createPeer();
		cleanups.push(peer.close);
		// The process ends when the client exits on its own: stop there instead.
		const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => {
			throw new Error(`process.exit(${code})`);
		}) as never);
		const started = runChosenRustTui(env.runtime, peer.binary, {}, { tuiMode: "regular" });
		const client = await peer.connected;
		cleanups.push(() => client.die("SIGKILL"));
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		// The peer reports its arguments by the time the session is up.
		expect(client.argv).toContain("--inline");
		client.exit(0);
		// The client ran the session and exited: the process ends, and the Node UI never starts.
		await expect(started).rejects.toThrow("process.exit(0)");
		expect(exit).toHaveBeenCalledWith(0);
	}, 60_000);

	it("keeps the full screen when the mode is fullscreen", async () => {
		const env = await runtime();
		const peer = createPeer();
		cleanups.push(peer.close);
		const outcome = runRustTuiMode(env.runtime, {
			binary: peer.binary,
			consoleLogFile: join(env.dir, "log"),
			tuiMode: "fullscreen",
		});
		const client = await peer.connected;
		cleanups.push(() => client.die("SIGKILL"));
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		expect(client.argv).toContain("--ipc-fd");
		expect(client.argv).not.toContain("--inline");
		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	}, 60_000);

	it("does not fall back to the checkout's build when OCTOCODE_RUST_TUI_BIN names a missing file", async () => {
		const env = await runtime();
		const missing = join(env.dir, "no-such-client");
		const named = { OCTOCODE_RUST_TUI_BIN: missing };
		expect(resolveRustTuiBinary(named)).toBeUndefined();
		const reason = rustTuiUnavailable({ platform: "darwin", binary: undefined, named: missing });
		expect(reason).toContain(missing);
		// A named file that exists is used as it is.
		const present = join(env.dir, "client");
		writeFileSync(present, "");
		expect(resolveRustTuiBinary({ OCTOCODE_RUST_TUI_BIN: present })).toBe(present);
	});

	it("falls back when the binary cannot start or the handshake fails, before binding anything", async () => {
		const env = await runtime();
		expect(
			await runRustTuiMode(env.runtime, {
				binary: join(env.dir, "no-such-binary"),
				consoleLogFile: join(env.dir, "log"),
			}),
		).toMatchObject({ kind: "fallback", started: false, reason: expect.stringContaining("ENOENT") });

		const peer = createPeer();
		cleanups.push(peer.close);
		const outcome = runRustTuiMode(env.runtime, { binary: peer.binary, consoleLogFile: join(env.dir, "log") });
		const client = await peer.connected;
		client.send({ ...helloFrame(), protocol: 1 } as never);
		expect(await outcome).toMatchObject({
			kind: "fallback",
			started: false,
			reason: expect.stringContaining("protocol 1"),
		});
		expect(client.frames).toEqual([]);
		expect(env.recorded.lifecycle).toEqual([]);
	}, 30_000);

	it("does not start the Node UI when the client left because the host closed its channel", async () => {
		const env = await runtime();
		const peer = createPeer();
		cleanups.push(peer.close);
		const outcome = runRustTuiMode(env.runtime, { binary: peer.binary, consoleLogFile: join(env.dir, "log") });
		const client = await peer.connected;
		cleanups.push(() => client.die("SIGKILL"));
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		client.exit(HOST_ENDED_EXIT_CODE);
		expect(await outcome).toEqual({ kind: "exited", code: 1 });
	}, 60_000);

	it("after a crash closes the open dialog and leaves one session start for the Node UI's runner", async () => {
		const env = await runtime();
		const peer = createPeer();
		cleanups.push(peer.close);
		const outcome: Promise<RustTuiOutcome> = runRustTuiMode(env.runtime, {
			binary: peer.binary,
			consoleLogFile: join(env.dir, "log"),
			initialMessage: "change the setting",
		});
		const client = await peer.connected;
		env.faux.setResponses([fauxChange(), fauxReply("done")]);
		client.send(helloFrame());
		// The startup prompt runs once and its tool asks the client.
		await client.uiRequest("confirm");
		client.exit(3);

		expect(await outcome).toEqual({
			kind: "fallback",
			started: true,
			reason: "The Rust terminal UI exited with code 3.",
			// The initial message ran: the Node UI sends nothing again.
			inputs: {},
		});
		expect(env.recorded.changes).toEqual([{ origin: "terminal", confirmed: false }]);
		expect(env.recorded.inputs.map((input) => input.text)).toEqual(["change the setting"]);
		expect(env.recorded.lifecycle).toEqual([
			{ type: "session_start", runner: 1, reason: "startup" },
			{ type: "session_shutdown", runner: 1, reason: "reload" },
		]);

		// What the Node UI does next: one binding, one start of the fresh runner.
		await env.runtime.session.bindFeatures({ mode: "tui" });
		expect(env.recorded.lifecycle.filter((entry) => entry.type === "session_start")).toEqual([
			{ type: "session_start", runner: 1, reason: "startup" },
			{ type: "session_start", runner: 2, reason: "startup" },
		]);
		expect(client.invalid).toEqual([]);
	}, 60_000);
});
