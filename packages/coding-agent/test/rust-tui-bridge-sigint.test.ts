import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type RustTuiOutcome, runRustTuiMode } from "../src/modes/rust-tui/index.ts";
import { holdTerminalForChild } from "../src/utils/foreground-child.ts";
import { createPeer, helloFrame } from "./rust-tui-bridge-peer.ts";
import { createBridgeRuntime } from "./rust-tui-bridge-runtime.ts";

/**
 * Ctrl+C reaches the host as a SIGINT only while the terminal is in cooked mode: the client runs `$EDITOR` or an
 * editor for a clicked file, or the host hands the terminal to a child. That Ctrl+C belongs to the program on the
 * terminal, so the session goes on; a SIGINT sent to the host alone is handed to the client, which ends the session
 * unless it holds the terminal.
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
		binary: peer.binary,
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

const settle = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("the Rust terminal UI host on SIGINT", () => {
	it("keeps the session while a child the host started owns the terminal", async () => {
		const exits: number[] = [];
		const { env, client, outcome } = await start(exits);
		const release = holdTerminalForChild();
		cleanups.push(release);
		process.emit("SIGINT");
		await settle(300);
		expect(exits).toEqual([]);
		release();
		client.exit(0);
		expect(await outcome).toEqual({ kind: "exited", code: 0 });
		expect(exits).toEqual([]);
		expect(env.recorded.lifecycle.at(-1)).toMatchObject({ type: "session_shutdown" });
	}, 60_000);

	it("keeps the session while the client's editor owns the terminal and the client ignores the SIGINT", async () => {
		const exits: number[] = [];
		const { client, outcome } = await start(exits);
		client.ignoreInterrupt();
		await settle(200);
		process.emit("SIGINT");
		await settle(300);
		expect(exits).toEqual([]);
		client.exit(0);
		expect(await outcome).toEqual({ kind: "exited", code: 0 });
		expect(exits).toEqual([]);
	}, 60_000);

	it("hands a SIGINT to the client, and exits with 130 when the client ends by it", async () => {
		const exits: number[] = [];
		const { env, outcome } = await start(exits);
		process.emit("SIGINT");
		const ended = await outcome;
		expect(ended.kind).toBe("exited");
		expect(exits).toEqual([130]);
		expect(env.recorded.lifecycle.at(-1)).toMatchObject({ type: "session_shutdown" });
	}, 60_000);
});
