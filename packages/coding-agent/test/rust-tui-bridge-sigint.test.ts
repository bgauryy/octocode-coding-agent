import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RustTuiOutcome, runRustTuiMode } from "../src/modes/rust-tui/index.ts";
import { createPeer, helloFrame } from "./rust-tui-bridge-peer.ts";
import { createBridgeRuntime } from "./rust-tui-bridge-runtime.ts";

/**
 * Ctrl+C is a key the terminal client reads in raw mode; the host runs in a process group of its own, so a terminal's
 * SIGINT never reaches it. A SIGINT sent to the host alone (a supervisor, `kill -INT`) ends the session like SIGTERM.
 */

const cleanups: Array<() => unknown> = [];

beforeEach(() => {
	// A client that dies by a signal makes the host reset the line discipline; never the terminal running the tests.
	const own = Object.getOwnPropertyDescriptor(process.stdin, "isTTY");
	Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
	cleanups.push(() =>
		own ? Object.defineProperty(process.stdin, "isTTY", own) : Reflect.deleteProperty(process.stdin, "isTTY"),
	);
});
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start(exits: number[]) {
	const peer = createPeer();
	cleanups.push(peer.close);
	const env = await createBridgeRuntime({});
	cleanups.push(env.cleanup);
	const outcome: Promise<RustTuiOutcome> = runRustTuiMode(env.runtime, {
		client: peer.client,
		consoleLogFile: join(env.dir, "console.log"),
		exit: (code) => void exits.push(code),
	});
	const client = await peer.connected;
	cleanups.push(async () => {
		client.die("SIGKILL");
		await Promise.race([outcome.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 5000))]);
	});
	client.send(helloFrame());
	await client.wait((frame) => frame.type === "snapshot");
	return { env, client, outcome };
}

describe("the Rust terminal UI host on SIGINT", () => {
	it("disposes the session and exits with 130 on a SIGINT sent to the host", async () => {
		const exits: number[] = [];
		const { env, outcome } = await start(exits);
		process.emit("SIGINT");
		const ended = await outcome;
		expect(ended.kind).toBe("exited");
		expect(exits).toEqual([130]);
		expect(env.recorded.lifecycle.at(-1)).toMatchObject({ type: "session_shutdown" });
	}, 60_000);
});
