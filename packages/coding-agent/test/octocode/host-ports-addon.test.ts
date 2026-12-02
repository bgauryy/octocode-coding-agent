import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HostPortRegistry, HostRunScope } from "../../src/core/rust-core/host-ports.ts";
import { loadRustCoreNapi, type NapiPoolHandle } from "../../src/core/rust-core/napi-bridge.ts";
import { routeHostFrame } from "../../src/octocode/subagents/pool/rust-pool-host.ts";
import type { PoolEventFrame } from "../../src/octocode/subagents/pool/rust-pool-types.ts";

const addon = loadRustCoreNapi();
// An addon built before the host channel has no `onEvent`.
const knowsHostChannel = Boolean(addon && "onEvent" in addon.NapiPoolHandle.prototype);

interface Probe {
	chunkCount: number;
	chunks: unknown[];
	result: { ok: true; payload: unknown } | { ok: false; error: { message: string; kind?: string } };
}

describe.runIf(knowsHostChannel)("host port channel through the addon", () => {
	let handle: NapiPoolHandle;
	let registry: HostPortRegistry;
	const runContext = new AsyncLocalStorage<{ tag: string }>();
	const frames: string[] = [];

	const probe = async (runId: string, payload: unknown, collect = true): Promise<Probe> =>
		JSON.parse(await handle.probeHostCall(runId, JSON.stringify(payload), collect)) as Probe;

	beforeEach(() => {
		const Pool = (addon as NonNullable<typeof addon>).NapiPoolHandle;
		handle = new Pool(1, 1);
		registry = new HostPortRegistry();
		frames.length = 0;
		handle.onEvent((line) => {
			if (line === null) return;
			frames.push(line);
			routeHostFrame(registry, JSON.parse(line) as PoolEventFrame, (frame) =>
				handle.sendCommand(JSON.stringify(frame)),
			);
		});
	});
	afterEach(() => handle.shutdown());

	it("answers an echo call with the handler's reply and leaves nothing pending", async () => {
		registry.register("echo", (payload) => ({ echoed: payload }));
		const out = await probe("run-1", { say: "hi" });
		expect(out.result).toEqual({ ok: true, payload: { echoed: { say: "hi" } } });
		expect(handle.pendingHostCalls).toBe(0);
		expect(registry.activeCalls).toBe(0);
		expect(JSON.parse(frames[0] ?? "{}")).toMatchObject({ type: "host_call", runId: "run-1", port: "echo" });
	});

	it("delivers chunks in order before the reply", async () => {
		registry.register("echo", (_payload, ctx) => {
			for (let n = 0; n < 200; n++) ctx.chunk({ n });
			return "done";
		});
		const out = await probe("run-1", null);
		expect(out.result).toEqual({ ok: true, payload: "done" });
		expect(out.chunks).toEqual(Array.from({ length: 200 }, (_, n) => ({ n })));
		expect(out.chunkCount).toBe(200);
	});

	it("turns a thrown error into a failed reply with its message", async () => {
		registry.register("echo", () => {
			throw new Error("handler exploded");
		});
		const out = await probe("run-1", null);
		expect(out.result).toEqual({ ok: false, error: { message: "handler exploded" } });
		expect(handle.pendingHostCalls).toBe(0);
	});

	it("answers a port without a handler with a failed reply", async () => {
		const out = await probe("run-1", null);
		expect(out.result.ok).toBe(false);
		expect(handle.pendingHostCalls).toBe(0);
	});

	it("aborts the handler's signal when the run is cancelled", async () => {
		let started!: () => void;
		const running = new Promise<void>((resolve) => (started = resolve));
		let abortedWith: boolean | undefined;
		registry.register("echo", async (_payload, ctx) => {
			started();
			await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve(), { once: true }));
			abortedWith = ctx.signal.aborted;
			return "late";
		});
		const pending = probe("run-cancel", null);
		await running;
		handle.cancelProbe("run-cancel");
		const out = await pending;
		expect(out.result).toMatchObject({ ok: false, error: { kind: "cancelled" } });
		await expect.poll(() => abortedWith).toBe(true);
		await expect.poll(() => registry.activeCalls).toBe(0);
		expect(handle.pendingHostCalls).toBe(0);
	});

	it("refuses a second onEvent callback instead of splitting the stream", () => {
		expect(() => handle.onEvent(() => {})).toThrow(/already registered/);
	});

	it("keeps run contexts of two scopes apart when they share a run id", async () => {
		registry.register("echo", () => runContext.getStore()?.tag ?? "none");
		const first = new HostRunScope();
		const second = new HostRunScope();
		runContext.run({ tag: "first" }, () => first.begin("same-id"));
		runContext.run({ tag: "second" }, () => second.begin("same-id"));
		const callIn = (scope: HostRunScope) =>
			new Promise<unknown>(
				(resolve) =>
					void registry.dispatch(
						{ type: "host_call", callId: `c-${Math.random()}`, runId: "same-id", port: "echo", payload: null },
						(frame) => (resolve(frame.type === "host_reply" && frame.ok ? frame.payload : "failed"), true),
						scope,
					),
			);
		expect(await callIn(first)).toBe("first");
		// The second scope ending its run must not drop the first scope's context.
		second.end("same-id");
		expect(await callIn(first)).toBe("first");
		expect(await callIn(second)).toBe("none");
		first.end("same-id");
	});

	it("runs a call in the async context captured when its run began", async () => {
		registry.register("echo", () => runContext.getStore()?.tag ?? "none");
		runContext.run({ tag: "run-with-context" }, () => registry.beginRun("run-ctx"));
		expect((await probe("run-ctx", null)).result).toEqual({ ok: true, payload: "run-with-context" });
		// A run that never began has no captured context, and an ended run has dropped it.
		expect((await probe("run-other", null)).result).toEqual({ ok: true, payload: "none" });
		registry.endRun("run-ctx");
		expect((await probe("run-ctx", null)).result).toEqual({ ok: true, payload: "none" });
	});
});

// Measurement, off by default: HOST_PORT_BENCH=1 npx vitest --run --config vitest.octocode.config.ts test/octocode/host-ports-addon.test.ts
describe.runIf(knowsHostChannel && process.env.HOST_PORT_BENCH === "1")("host port channel cost", () => {
	it("times 10,000 round trips and 10,000 chunks", async () => {
		const handle = new (addon as NonNullable<typeof addon>).NapiPoolHandle(1, 1);
		const registry = new HostPortRegistry();
		handle.onEvent((line) => {
			if (line === null) return;
			routeHostFrame(registry, JSON.parse(line) as PoolEventFrame, (frame) =>
				handle.sendCommand(JSON.stringify(frame)),
			);
		});
		registry.register("echo", (payload, ctx) => {
			const count = (payload as { chunks?: number }).chunks ?? 0;
			for (let n = 0; n < count; n++) ctx.chunk(n);
			return payload;
		});
		const trips = 10_000;
		const started = performance.now();
		for (let n = 0; n < trips; n++) await handle.probeHostCall("bench", JSON.stringify({ n }), false);
		const tripsMs = performance.now() - started;
		const chunkStart = performance.now();
		const out = JSON.parse(await handle.probeHostCall("bench", JSON.stringify({ chunks: 10_000 }), false)) as Probe;
		const chunksMs = performance.now() - chunkStart;
		expect(out.chunkCount).toBe(10_000);
		console.info(
			`host-port bench: ${trips} round trips ${tripsMs.toFixed(0)} ms (${((tripsMs * 1000) / trips).toFixed(1)} us each); ` +
				`10000 chunks on one call ${chunksMs.toFixed(0)} ms (${((chunksMs * 1000) / 10_000).toFixed(1)} us each)`,
		);
		handle.shutdown();
	}, 120_000);
});
