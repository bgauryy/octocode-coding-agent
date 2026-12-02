import { AsyncLocalStorage } from "node:async_hooks";
import type * as HostedRunModule from "../../src/octocode/subagents/pool/hosted-run.ts";
import { describe, expect, it, vi } from "vitest";
import { HostPortRegistry } from "../../src/core/rust-core/host-ports.ts";

// A fake addon pool: records the commands the executor sends and lets the test emit events.
const fake = vi.hoisted(() => {
	const state = {
		emit: undefined as ((line: string | null) => void) | undefined,
		sent: [] as Array<Record<string, unknown>>,
		onCommand: undefined as ((cmd: Record<string, unknown>) => void) | undefined,
	};
	class FakePool {
		onEvent(callback: (line: string | null) => void): void {
			state.emit = callback;
		}
		sendCommand(json: string): boolean {
			const cmd = JSON.parse(json) as Record<string, unknown>;
			state.sent.push(cmd);
			state.onCommand?.(cmd);
			return true;
		}
		shutdown(): void {}
	}
	return { state, FakePool };
});

const addon = { NapiPoolHandle: fake.FakePool, listProcessDescendants: async () => [] };
vi.mock("../../src/core/rust-core/napi-bridge.ts", () => ({
	isRustCoreNapiAvailable: () => true,
	loadRustCoreNapi: () => addon,
	requireRustCoreNapi: () => addon,
}));

// The run host is its own subject (`run-host/`); here a run only needs a start request to send.
vi.mock("../../src/octocode/subagents/pool/hosted-run.ts", async (importOriginal) => {
	const actual = await importOriginal<typeof HostedRunModule>();
	class FakeHostedRuns {
		async open(_run: unknown, runId: string) {
			return { cost: new actual.CostMeter(), request: { runId } };
		}
		async close(): Promise<void> {}
		async dispose(): Promise<void> {}
	}
	return { ...actual, HostedRuns: FakeHostedRuns };
});

const { RustPoolExecutor } = await import("../../src/octocode/subagents/pool/rust-pool.ts");

const settled = (runId: string) => ({
	type: "run_settled",
	runId,
	text: "done",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	requests: 1,
	exposed: false,
	cancelled: false,
});

const runOf = (extra: Record<string, unknown> = {}) =>
	({
		...extra,
		task: "t",
		args: [],
		cwd: process.cwd(),
		profile: { name: "r", description: "d", source: "built-in", prompt: "p", readOnly: true, lean: true },
		identity: { id: "agent", runId: "wire-run", role: "r", goal: "g", scratch: "/tmp/scratch" },
	}) as never;

const executor = (registry: HostPortRegistry) =>
	new RustPoolExecutor({ hostPorts: registry, runHostParent: () => ({}) as never });

const hostCall = (runId: string, callId: string) =>
	JSON.stringify({ type: "host_call", callId, runId, port: "echo", payload: null });

describe("RustPoolExecutor host channel wiring", () => {
	it("runs a host call in the context active at execute(), replies through the pool, and drops the context at settle", async () => {
		const als = new AsyncLocalStorage<string>();
		const registry = new HostPortRegistry();
		registry.register("echo", () => als.getStore() ?? "none");
		fake.state.sent.length = 0;
		const pool = executor(registry);
		const replies = (): Array<Record<string, unknown>> => fake.state.sent.filter((c) => c.type === "host_reply");

		const started = new Promise<void>((resolve) => {
			fake.state.onCommand = (cmd) => cmd.type === "start_run" && resolve();
		});
		const outcome = als.run("ctx-at-start", () => pool.execute(runOf()));
		await started;

		fake.state.emit?.(hostCall("wire-run-1", "c1"));
		await expect.poll(replies).toHaveLength(1);
		expect(replies()[0]).toMatchObject({ callId: "c1", ok: true, payload: "ctx-at-start" });

		fake.state.emit?.(JSON.stringify(settled("wire-run-1")));
		await outcome;
		fake.state.emit?.(hostCall("wire-run-1", "c2"));
		await expect.poll(replies).toHaveLength(2);
		expect(replies()[1]).toMatchObject({ callId: "c2", ok: true, payload: "none" });
		await pool.close();
	});

	it("aborts a call on host_cancel and ends run contexts when the pool shuts down", async () => {
		const als = new AsyncLocalStorage<string>();
		const registry = new HostPortRegistry();
		let aborted = false;
		registry.register("echo", (_p, ctx) => {
			return new Promise<string>((resolve) =>
				ctx.signal.addEventListener("abort", () => {
					aborted = true;
					resolve("late");
				}),
			);
		});
		fake.state.sent.length = 0;
		const pool = executor(registry);
		const started = new Promise<void>((resolve) => {
			fake.state.onCommand = (cmd) => cmd.type === "start_run" && resolve();
		});
		const outcome = als.run("x", () => pool.execute(runOf()));
		const rejected = expect(outcome).rejects.toThrow(/shut down/);
		await started;
		fake.state.emit?.(hostCall("wire-run-1", "c1"));
		await expect.poll(() => registry.activeCalls).toBe(1);
		fake.state.emit?.(JSON.stringify({ type: "host_cancel", callId: "c1" }));
		await expect.poll(() => aborted).toBe(true);
		// The shutdown signal (null) rejects the active run.
		fake.state.emit?.(null);
		await rejected;
		expect(fake.state.sent.filter((c) => c.type === "host_reply")).toHaveLength(0);
	});

	it("rejects active runs when a frame handler throws inside the onEvent callback", async () => {
		const registry = new HostPortRegistry();
		fake.state.sent.length = 0;
		const pool = executor(registry);
		const started = new Promise<void>((resolve) => {
			fake.state.onCommand = (cmd) => cmd.type === "start_run" && resolve();
		});
		const outcome = pool.execute(runOf());
		const rejected = expect(outcome).rejects.toThrow("clock failed");
		await started;
		// Handling a progress frame throws (it stamps the run's activity time first).
		const now = vi.spyOn(Date, "now").mockImplementationOnce(() => {
			throw new Error("clock failed");
		});
		fake.state.emit?.(JSON.stringify({ type: "progress", runId: "wire-run-1", phase: "responding" }));
		now.mockRestore();
		await rejected;
	});
});
