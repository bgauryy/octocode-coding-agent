import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type RustTuiOutcome, runRustTuiMode } from "../src/modes/rust-tui/index.ts";
import { runRustTui } from "../src/modes/rust-tui/start.ts";
import { createPeer, helloFrame } from "./rust-tui-bridge-peer.ts";
import { createBridgeRuntime, fauxChange, fauxReply } from "./rust-tui-bridge-runtime.ts";

/**
 * How the host's side of a terminal session ends: with no client, or a failed handshake, nothing was bound or sent and
 * the caller reports why; once the client's channel closes, the open dialogs close and the session is disposed once.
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

describe("the Rust terminal UI host's ends", () => {
	it("exits 1 naming the terminal client and print mode when no client started this process, sending nothing itself", async () => {
		const env = await runtime();
		vi.stubEnv("OCTOCODE_TERMINAL_HOST_FD", "");
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		const exit = vi.spyOn(process, "exit").mockImplementation(((code: number) => {
			throw new Error(`process.exit(${code})`);
		}) as never);
		await expect(runRustTui(env.runtime, { initialMessage: "hello" })).rejects.toThrow("process.exit(1)");
		expect(exit).toHaveBeenCalledWith(1);
		const text = stderr.mock.calls.map(([chunk]) => String(chunk)).join("");
		expect(text).toContain("octocode-tui");
		expect(text).toContain("print mode");
		expect(env.recorded.lifecycle).toEqual([]);
	});

	it("falls back when the handshake fails, before binding anything", async () => {
		const env = await runtime();
		const peer = createPeer();
		cleanups.push(peer.close);
		const outcome = runRustTuiMode(env.runtime, { client: peer.client, consoleLogFile: join(env.dir, "log") });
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

	it("ends cleanly when the client left", async () => {
		const env = await runtime();
		const peer = createPeer();
		cleanups.push(peer.close);
		const outcome = runRustTuiMode(env.runtime, { client: peer.client, consoleLogFile: join(env.dir, "log") });
		const client = await peer.connected;
		cleanups.push(() => client.die("SIGKILL"));
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		client.exit(0);
		expect(await outcome).toEqual({ kind: "exited", code: 0 });
	}, 60_000);

	it("after a crash closes the open dialog and disposes the session once", async () => {
		const env = await runtime();
		const peer = createPeer();
		cleanups.push(peer.close);
		const outcome: Promise<RustTuiOutcome> = runRustTuiMode(env.runtime, {
			client: peer.client,
			consoleLogFile: join(env.dir, "log"),
			initialMessage: "change the setting",
		});
		const client = await peer.connected;
		env.faux.setResponses([fauxChange(), fauxReply("done")]);
		client.send(helloFrame());
		// The startup prompt runs once and its tool asks the client.
		await client.uiRequest("confirm");
		client.exit(3);

		expect(await outcome).toEqual({ kind: "exited", code: 0 });
		expect(env.recorded.changes).toEqual([{ origin: "terminal", confirmed: false }]);
		expect(env.recorded.inputs.map((input) => input.text)).toEqual(["change the setting"]);
		expect(env.recorded.lifecycle.filter((entry) => entry.type === "session_start")).toHaveLength(1);
		expect(client.invalid).toEqual([]);
	}, 60_000);
});
