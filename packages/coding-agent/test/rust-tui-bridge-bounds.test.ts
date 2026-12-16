import { join } from "node:path";
import type { TerminalHostFrame } from "@octocodeai/octocode-contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Bridge } from "../src/modes/rust-tui/bridge.ts";
import { BridgeFooter } from "../src/modes/rust-tui/footer.ts";
import { type RustTuiOutcome, runRustTuiMode } from "../src/modes/rust-tui/index.ts";
import { createPeer, helloFrame } from "./rust-tui-bridge-peer.ts";
import { createBridgeRuntime, fauxReply } from "./rust-tui-bridge-runtime.ts";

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
		client: peer.client,
		consoleLogFile: join(env.dir, "console.log"),
		createFolderTrustAsker: () => async () => ({ ok: true }),
	});
	const client = await peer.connected;
	cleanups.push(async () => {
		client.die("SIGKILL");
		await Promise.race([outcome.catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 5000))]);
	});
	return { client, outcome, env };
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

	it("reads host.meta's startup facts once: a resend after the first reply says the same", async () => {
		const { client, outcome, env } = await start();
		client.send(helloFrame());
		await client.wait((frame) => frame.type === "snapshot");
		const first = client.frames.find((frame) => frame.type === "host.meta");
		expect(first).toMatchObject({ startup: { hasMessages: false }, cwd: env.runtime.cwd });
		env.faux.setResponses([fauxReply("hi")]);
		await client.request({ type: "submit", text: "hello", intent: "send" });
		await env.runtime.session.waitForIdle();
		expect(env.runtime.session.messages.length).toBeGreaterThan(0);
		const since = client.frames.length;
		await client.request({ type: "settings.set", key: "terminal.imageWidthCells", value: 40 });
		const next = client.frames.slice(since).filter((frame) => frame.type === "host.meta");
		expect(next.at(-1)).toMatchObject({ startup: { hasMessages: false } });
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
			outputs: { count: 4.9, last: "r.md" },
			sources: { web: -1, files: 2.7, mcp: 2 ** 40 },
			agents: { live: 1.9, done: -2, failed: 0, mergeReady: 3.3 },
			changes: { added: 1.4, modified: 2 ** 40, deleted: -1, plus: 2 ** 70, minus: 3.8 },
		});
		const state = (published.at(-1) as Extract<TerminalHostFrame, { type: "host.footer" }>).state;
		expect(state.context).toEqual({ percent: 12.5, window: 200000, compactAt: 160000 });
		expect(state.usage).toMatchObject({ input: 10, cacheRead: 0, output: Number.MAX_SAFE_INTEGER });
		expect(state.planBilled?.replies).toBe(3);
		expect(state.compactions).toBe(2);
		expect(state.outputs).toEqual({ count: 4, last: "r.md" });
		expect(state.sources).toEqual({ web: 0, files: 2, mcp: 0xffffffff });
		expect(state.agents).toEqual({ live: 1, done: 0, failed: 0, mergeReady: 3 });
		expect(state.changes).toEqual({
			added: 1,
			modified: 0xffffffff,
			deleted: 0,
			plus: Number.MAX_SAFE_INTEGER,
			minus: 3,
		});
	});

	it("sends the footer values the client draws: alarm point, cached share, Σ runs and the chip's short form", () => {
		const footer = new BridgeFooter(process.cwd(), () => {});
		cleanups.push(() => footer.dispose());
		footer.setState({
			usage: { input: 120000, cacheRead: 80000, output: 9000, cost: 1.24, unpriced: false },
			context: { percent: 34, window: 200000, compactAt: 100000 },
			planBilled: { replies: 1, cost: 3.1 },
			chip: { icon: "⏵⏵", mode: "full", counters: "", key: "shift+tab" },
		});
		const state = footer.frame().state;
		expect(state.contextAlarmAt).toBeCloseTo(45);
		expect(state.cachedPercent).toBe(67);
		expect(state.sigma?.map((run) => run.text).join("")).toBe("Σ ~$3.10 plan");
		expect(state.chip).toMatchObject({ short: "⏵⏵ full", tone: "warning" });
	});

	it("keeps the default alarm point for a model with no window", () => {
		const footer = new BridgeFooter(process.cwd(), () => {});
		cleanups.push(() => footer.dispose());
		footer.setState({
			usage: { input: 0, cacheRead: 0, output: 0, cost: 0, unpriced: false },
			context: { percent: 10, window: 0, compactAt: 100000 },
		});
		expect(footer.frame().state.contextAlarmAt).toBe(81);
	});

	it("turns non-finite token totals into valid counts", () => {
		const footer = new BridgeFooter(process.cwd(), () => {});
		cleanups.push(() => footer.dispose());
		footer.setState({
			usage: { input: Number.POSITIVE_INFINITY, cacheRead: Number.NaN, output: 1, cost: 0, unpriced: false },
		});
		expect(footer.frame().state.usage).toMatchObject({ input: Number.MAX_SAFE_INTEGER, cacheRead: 0, output: 1 });
	});

	it("throws under test on a footer state the schema refuses", () => {
		const footer = new BridgeFooter(process.cwd(), () => {});
		cleanups.push(() => footer.dispose());
		expect(() => footer.setState({ usage: "none" })).toThrow();
	});

	it("keeps the folder, home, name and activity out of the footer state: host.meta owns them", () => {
		const published: TerminalHostFrame[] = [];
		const names: Array<string | undefined> = [];
		const footer = new BridgeFooter(
			process.cwd(),
			(frame) => published.push(frame),
			(name) => names.push(name),
		);
		cleanups.push(() => footer.dispose());
		footer.setState({
			usage: { input: 1, cacheRead: 0, output: 1, cost: 0, unpriced: false },
			cwd: "/x",
			home: "/h",
			sessionName: "named",
			running: true,
			activity: { tone: "working", state: "running", label: "working" },
			activitySince: 5,
		});
		const state = (published.at(-1) as Extract<TerminalHostFrame, { type: "host.footer" }>).state;
		expect(Object.keys(state)).toEqual(["usage"]);
		expect(names).toEqual(["named"]);
		expect(Object.isFrozen(state)).toBe(true);
	});

	it("publishes nothing for a new session until its feature publishes: never an empty footer", () => {
		const published: TerminalHostFrame[] = [];
		const footer = new BridgeFooter(process.cwd(), (frame) => published.push(frame));
		cleanups.push(() => footer.dispose());
		footer.setState({ usage: { input: 9, cacheRead: 0, output: 1, cost: 0, unpriced: false } });
		// Even if a caller passes SessionTally.state(cwd) with changes.only, BridgeFooter strips it before schema check.
		expect(() =>
			footer.setState({
				usage: { input: 9, cacheRead: 0, output: 1, cost: 0, unpriced: false },
				changes: { added: 1, modified: 0, deleted: 0, plus: 4, minus: 1, only: { path: "a.ts", plus: 4, minus: 1 } },
			}),
		).not.toThrow();
		const before = published.length;
		footer.data.clearFeatureStatuses();
		footer.data.setFeatureStatus("a", "one");
		const marker = published.length;
		expect(marker).toBeGreaterThanOrEqual(before);
		// A rebind swaps the state to the empty one, but no frame carries it.
		footer.rebind({ scopedModels: [], modelRuntime: { getAvailableSnapshot: () => [] } } as never, process.cwd());
		footer.data.setFeatureStatus("b", "two");
		expect(published.length).toBe(marker);
		footer.setState({ usage: { input: 2, cacheRead: 0, output: 1, cost: 0, unpriced: false } });
		expect(published.length).toBe(marker + 1);
	});

	it("recovers an invalid frame written to the client: reported at the boundary, not thrown, the next frame goes out", async () => {
		const env = await createBridgeRuntime();
		cleanups.push(env.cleanup);
		const sent: TerminalHostFrame[] = [];
		const client = {
			send: async (frame: TerminalHostFrame) => void sent.push(frame),
			frames: (async function* () {})(),
			hello: Promise.resolve(helloFrame()),
			exited: new Promise<number | null>(() => {}),
			closed: false,
			signal: new AbortController().signal,
			kill: () => {},
			releaseFrames: () => {},
		};
		const bridge = new Bridge(env.runtime, client, helloFrame());
		cleanups.push(() => bridge.close());
		const report = vi.spyOn(bridge.recovery, "report").mockImplementation(() => {});
		expect(() => bridge.send({ type: "notify", sequence: "" })).not.toThrow();
		expect(report).toHaveBeenCalledWith(
			"host frame",
			expect.objectContaining({ message: expect.stringContaining("Invalid notify frame") }),
		);
		expect(sent).toEqual([]);
		bridge.send({ type: "notify", sequence: "\u0007" });
		expect(sent).toEqual([{ type: "notify", sequence: "\u0007" }]);
	});
});
