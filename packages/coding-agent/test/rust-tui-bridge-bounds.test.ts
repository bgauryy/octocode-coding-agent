import { join } from "node:path";
import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { afterEach, describe, expect, it } from "vitest";
import { Bridge } from "../src/modes/rust-tui/bridge.ts";
import { BridgeFooter } from "../src/modes/rust-tui/footer.ts";
import { type RustTuiOutcome, runRustTuiMode } from "../src/modes/rust-tui/index.ts";
import { createPeer, helloFrame } from "./rust-tui-bridge-peer.ts";
import { createBridgeRuntime } from "./rust-tui-bridge-runtime.ts";

/** Numbers the client decodes into Rust unsigned integers stay in range whatever the user's settings say. */

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function start() {
	const peer = createPeer();
	cleanups.push(peer.close);
	const env = await createBridgeRuntime();
	cleanups.push(env.cleanup);
	const outcome: Promise<RustTuiOutcome> = runRustTuiMode(env.runtime, {
		binary: peer.binary,
		consoleLogFile: join(env.dir, "console.log"),
		createFolderTrustAsker: () => async () => ({ ok: true }),
	});
	const client = await peer.connected;
	cleanups.push(async () => {
		client.die("SIGKILL");
		await Promise.race([outcome.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 5000))]);
	});
	return { client, outcome };
}

describe("bounded wire numbers", () => {
	it("clamps terminal.imageWidthCells: 70000 into a host.meta the client can decode", async () => {
		const { client, outcome } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		const since = client.frames.length;
		const reply = await client.request({ type: "settings.set", key: "terminal.imageWidthCells", value: 70000 });
		expect(reply).toMatchObject({ ok: true });
		const next = client.frames.slice(since).filter((frame) => frame.type === "host.meta");
		expect(next.at(-1)).toMatchObject({ settings: { imageWidthCells: 65535 } });
		expect(client.invalid).toEqual([]);
		client.exit(0);
		expect(await outcome).toMatchObject({ kind: "exited" });
	}, 60_000);

	it("rounds and clamps footer numbers before they leave", () => {
		const published: TerminalHostFrame[] = [];
		const footer = new BridgeFooter(process.cwd(), (frame) => published.push(frame));
		cleanups.push(() => footer.dispose());
		footer.setState({
			usage: { input: 10.7, cacheRead: -3, output: 2 ** 70, cost: 0.5, unpriced: false },
			context: { percent: 12.5, window: 200000.9, compactAt: 160000.4 },
			planBilled: { replies: 3.2, cost: 1 },
			compactions: 2.5,
			cwd: "/x",
		});
		const state = footer.current;
		expect(state.context).toEqual({ percent: 12.5, window: 200000, compactAt: 160000 });
		expect(state.usage).toMatchObject({ input: 10, cacheRead: 0, output: Number.MAX_SAFE_INTEGER });
		expect(state.planBilled?.replies).toBe(3);
		expect(state.compactions).toBe(2);
	});

	it("turns non-finite token totals into valid counts", () => {
		const footer = new BridgeFooter(process.cwd(), () => {});
		cleanups.push(() => footer.dispose());
		footer.setState({
			usage: { input: Number.POSITIVE_INFINITY, cacheRead: Number.NaN, output: 1, cost: 0, unpriced: false },
			cwd: "/x",
		});
		expect(footer.current.usage).toMatchObject({ input: Number.MAX_SAFE_INTEGER, cacheRead: 0, output: 1 });
	});

	it("throws under test on a footer state the schema refuses", () => {
		const footer = new BridgeFooter(process.cwd(), () => {});
		cleanups.push(() => footer.dispose());
		expect(() => footer.setState({ usage: "none", cwd: "/x" })).toThrow();
	});

	it("throws under test on an invalid frame written to the client", async () => {
		const env = await createBridgeRuntime();
		cleanups.push(env.cleanup);
		const sent: TerminalHostFrame[] = [];
		const client = {
			send: async (frame: TerminalHostFrame) => void sent.push(frame),
			frames: (async function* () {})(),
			hello: Promise.resolve(helloFrame()),
			exited: new Promise<number | null>(() => {}),
			closed: false,
			kill: () => {},
		};
		const bridge = new Bridge(env.runtime, client, helloFrame());
		cleanups.push(() => bridge.close());
		expect(() => bridge.send({ type: "notify", sequence: "" })).toThrow();
		expect(sent).toEqual([]);
		bridge.send({ type: "notify", sequence: "\u0007" });
		expect(sent).toEqual([{ type: "notify", sequence: "\u0007" }]);
	});
});
