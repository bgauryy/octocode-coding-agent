import { basename, join } from "node:path";
import type * as StallGuard from "../src/utils/stall-guard.ts";
import { afterEach, describe, expect, it, vi } from "vitest";

const watch = vi.hoisted(() => ({ stop: vi.fn(), start: vi.fn() }));
vi.mock("../src/utils/stall-guard.ts", async (importOriginal) => {
	const original = await importOriginal<typeof StallGuard>();
	watch.start.mockImplementation(() => watch.stop);
	return { ...original, watchMainThread: watch.start };
});

import { runRustTuiMode } from "../src/modes/rust-tui/index.ts";
import { createPeer, helloFrame } from "./rust-tui-bridge-peer.ts";
import { createBridgeRuntime } from "./rust-tui-bridge-runtime.ts";

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	watch.start.mockClear();
	watch.stop.mockClear();
});

describe("the Rust terminal UI host's stall watch", () => {
	it("watches the main thread while the session runs, writing the stall log, and stops when it ends", async () => {
		const env = await createBridgeRuntime();
		cleanups.push(env.cleanup);
		const peer = createPeer();
		cleanups.push(peer.close);
		const outcome = runRustTuiMode(env.runtime, { client: peer.client, consoleLogFile: join(env.dir, "log") });
		const client = await peer.connected;
		cleanups.push(() => client.die("SIGKILL"));
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		expect(watch.start).toHaveBeenCalledTimes(1);
		expect(basename(watch.start.mock.calls[0][0].notePath)).toBe("main-thread-stalls.jsonl");
		expect(watch.stop).not.toHaveBeenCalled();
		client.exit(0);
		await outcome;
		expect(watch.stop).toHaveBeenCalledTimes(1);
	}, 60_000);
});
