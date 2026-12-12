import { AsyncLocalStorage } from "node:async_hooks";
import { describe, expect, it, vi } from "vitest";

// A fake addon pool: records the commands the runtime sends and lets the test emit events.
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

const { createRustRuntime } = await import("../../src/core/runtime-agent/rust-runtime.ts");
const { SharedRuntime } = await import("../../src/core/rust-core/shared-runtime.ts");
const { withChildRun } = await import("../../src/core/rust-core/child-run.ts");

const settled = (runId: string) => ({
	type: "run_settled",
	runId,
	text: "done",
	usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	requests: 1,
	exposed: false,
	cancelled: false,
});

const SPEC = {
	mode: "prompt" as const,
	inputKind: "initial" as const,
	promptCount: 1,
	toolExecution: "parallel" as const,
	earlyStart: false,
	model: { api: "anthropic-messages", provider: "faux", id: "faux-1" },
	thinkingLevel: "off",
	input: [],
	tools: [],
	cwd: process.cwd(),
};

/** The handlers of a run's ports; `poll` serves `turn.poll`, the port these tests call. */
const handlersWith = (poll: (signal: AbortSignal) => Promise<object>) => {
	const answer = async () => ({});
	return {
		"turn.prepare": answer,
		"turn.begin": answer,
		"model.stream": answer,
		"tool.prepare": answer,
		"tool.execute": answer,
		"turn.finish": answer,
		event: answer,
		"turn.poll": (_request: unknown, context: { signal: AbortSignal }) => poll(context.signal),
	} as never;
};

const pollCall = (runId: string, callId: string) =>
	JSON.stringify({ type: "host_call", callId, runId, port: "turn.poll", payload: { turn: 1, hasMore: false } });

/** Starts a run on a runtime of its own and waits for its `start_run`; the run id is the one the command names. */
async function startRun(
	run: (runtime: InstanceType<typeof SharedRuntime>) => Promise<unknown>,
): Promise<{ runId: string; outcome: Promise<unknown>; runtime: InstanceType<typeof SharedRuntime> }> {
	fake.state.sent.length = 0;
	const runtime = new SharedRuntime(() => ({ maxConcurrency: 2, shellConcurrency: 2 }));
	const started = new Promise<string>((resolve) => {
		fake.state.onCommand = (cmd) => cmd.type === "start_run" && resolve((cmd.run as { runId: string }).runId);
	});
	const outcome = run(runtime);
	return { runId: await started, outcome, runtime };
}

describe("the runtime's host channel for one run", () => {
	it("cancels only the affected run when a host reply cannot cross the wire", async () => {
		const cycle: unknown[] = [];
		cycle.push(cycle);
		const { runId, outcome, runtime } = await startRun((rt) =>
			createRustRuntime({ runtime: rt }).run(
				SPEC,
				handlersWith(async () => ({ steering: cycle })),
				new AbortController().signal,
			),
		);
		const rejected = expect(outcome).rejects.toThrow("refused host_reply for c1");
		try {
			fake.state.emit?.(pollCall(runId, "c1"));
			await rejected;
			expect(fake.state.sent.at(-1)).toMatchObject({ type: "cancel_run", runId });
			expect(runtime.handle).toBeDefined();
		} finally {
			fake.state.emit?.(null);
		}
	}, 2000);

	it("cannot displace an active owner before its last callback", () => {
		const runtime = new SharedRuntime(() => ({ maxConcurrency: 2, shellConcurrency: 2 }));
		runtime.ensure();
		const first = { frame: vi.fn(), closed: vi.fn() };
		const release = runtime.claim("same", first);
		expect(() => runtime.claim("same", { frame: vi.fn(), closed: vi.fn() })).toThrow(/already has an owner/);
		fake.state.emit!(JSON.stringify({ type: "run_settled", runId: "same" }));
		expect(first.frame).toHaveBeenCalledTimes(1);
		release();
		runtime.shutdown();
	});

	it("keeps a replacement pool alive when the previous pool emits late frames and closes", () => {
		const runtime = new SharedRuntime(() => ({ maxConcurrency: 2, shellConcurrency: 2 }));
		runtime.ensure();
		const oldEvents = fake.state.emit!;
		const oldOwner = { frame: vi.fn(), closed: vi.fn() };
		runtime.claim("old", oldOwner);
		runtime.shutdown();
		const replacement = runtime.ensure();
		const newEvents = fake.state.emit!;
		const newOwner = { frame: vi.fn(), closed: vi.fn() };
		runtime.claim("new", newOwner);
		oldEvents(JSON.stringify({ type: "host_cancel", callId: "stale-call" }));
		oldEvents(JSON.stringify({ type: "run_settled", runId: "new" }));
		oldEvents(null);
		expect(oldOwner.frame).toHaveBeenCalledTimes(1);
		expect(oldOwner.closed).toHaveBeenCalledTimes(1);
		expect(newOwner.frame).not.toHaveBeenCalled();
		expect(newOwner.closed).not.toHaveBeenCalled();
		expect(runtime.handle).toBe(replacement);
		newEvents(JSON.stringify({ type: "run_settled", runId: "new" }));
		expect(newOwner.frame).toHaveBeenCalledTimes(1);
		runtime.shutdown();
		newEvents(null);
		expect(newOwner.closed).toHaveBeenCalledTimes(1);
	});

	it("runs a host call in the context active when the run started, replies through the pool, and drops the context at settle", async () => {
		const als = new AsyncLocalStorage<string>();
		const replies = (): Array<Record<string, unknown>> => fake.state.sent.filter((c) => c.type === "host_reply");
		const seen: string[] = [];
		const { runId, outcome, runtime } = await startRun((rt) =>
			als.run("ctx-at-start", () =>
				createRustRuntime({ runtime: rt }).run(
					SPEC,
					handlersWith(async () => (seen.push(als.getStore() ?? "none"), {})),
					new AbortController().signal,
				),
			),
		);
		fake.state.emit?.(pollCall(runId, "c1"));
		await expect.poll(replies).toHaveLength(1);
		expect(JSON.stringify(replies()[0])).toContain('"ok":true');
		expect(seen).toEqual(["ctx-at-start"]);

		fake.state.emit?.(JSON.stringify(settled(runId)));
		await outcome;
		// The run is over: a late call of it is not served.
		fake.state.emit?.(pollCall(runId, "c2"));
		await new Promise((resolve) => setTimeout(resolve, 50));
		expect(replies()).toHaveLength(1);
		runtime.shutdown();
	});

	it("aborts a call on host_cancel, and a pool that shuts down fails the run", async () => {
		let aborted = false;
		const { runId, outcome } = await startRun((rt) =>
			createRustRuntime({ runtime: rt }).run(
				SPEC,
				handlersWith(
					(signal) =>
						new Promise((resolve) =>
							signal.addEventListener("abort", () => {
								aborted = true;
								resolve({});
							}),
						),
				),
				new AbortController().signal,
			),
		);
		const rejected = expect(outcome).rejects.toThrow(/shut down/);
		fake.state.emit?.(pollCall(runId, "c1"));
		await new Promise((resolve) => setTimeout(resolve, 20));
		fake.state.emit?.(JSON.stringify({ type: "host_cancel", callId: "c1" }));
		await expect.poll(() => aborted).toBe(true);
		fake.state.emit?.(null);
		await rejected;
	});

	it("does not deliver a delayed host reply to a replacement pool that reuses hc-1", async () => {
		const deferred = Promise.withResolvers<object>();
		let serviceSignal: AbortSignal | undefined;
		const { runId, outcome, runtime } = await startRun((rt) =>
			createRustRuntime({ runtime: rt }).run(
				SPEC,
				handlersWith((signal) => {
					serviceSignal = signal;
					return deferred.promise;
				}),
				new AbortController().signal,
			),
		);
		const rejected = expect(outcome).rejects.toThrow(/shut down/);
		const previous = fake.state.emit!;
		previous(pollCall(runId, "hc-1"));
		expect(serviceSignal?.aborted).toBe(false);
		runtime.shutdown();
		runtime.ensure();
		deferred.resolve({});
		await new Promise<void>((resolve) => setImmediate(resolve));
		previous(null);
		await rejected;
		runtime.shutdown();
		expect(fake.state.sent.filter((c) => c.type === "host_reply")).toEqual([]);
	});

	it("cancels an outstanding service when the pool closes without sending a cancellation frame", async () => {
		let serviceSignal: AbortSignal | undefined;
		const deferred = Promise.withResolvers<object>();
		const { runId, outcome } = await startRun((rt) =>
			createRustRuntime({ runtime: rt }).run(
				SPEC,
				handlersWith((signal) => {
					serviceSignal = signal;
					return deferred.promise;
				}),
				new AbortController().signal,
			),
		);
		const rejected = expect(outcome).rejects.toThrow(/shut down/);
		fake.state.emit!(pollCall(runId, "hc-1"));
		fake.state.emit!(null);
		await rejected;
		deferred.resolve({});
		expect(serviceSignal?.aborted).toBe(true);
	});

	it("logs a frame it cannot parse instead of dropping it silently", async () => {
		const error = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
		try {
			const { outcome } = await startRun((rt) =>
				createRustRuntime({ runtime: rt }).run(
					SPEC,
					handlersWith(async () => ({})),
					new AbortController().signal,
				),
			);
			fake.state.emit?.("{not json");
			expect(error).toHaveBeenCalledOnce();
			fake.state.emit?.(null);
			await outcome.catch(() => undefined);
		} finally {
			error.mockRestore();
		}
	});

	it("fails the active runs when a frame handler throws inside the onEvent callback", async () => {
		const { runId, outcome } = await startRun((rt) =>
			createRustRuntime({ runtime: rt }).run(
				SPEC,
				handlersWith(async () => ({})),
				new AbortController().signal,
			),
		);
		const rejected = expect(outcome).rejects.toThrow("frame failed");
		// A frame whose settled report cannot be read throws in the owner's handler.
		const frame = settled(runId);
		Object.defineProperty(frame, "text", {
			enumerable: true,
			get: () => {
				throw new Error("frame failed");
			},
		});
		const parse = vi.spyOn(JSON, "parse").mockImplementationOnce(() => frame);
		fake.state.emit?.("{}");
		parse.mockRestore();
		await rejected;
	});

	it("starts a child's run in its binding's runtime and lane, with the facts the binding gives, and reports what the runtime settled", async () => {
		fake.state.sent.length = 0;
		const runtime = new SharedRuntime(() => ({ maxConcurrency: 2, shellConcurrency: 2 }));
		const ended: Array<{ runId: string; text?: string }> = [];
		const binding = {
			runtime,
			start: () => ({
				lane: "subagent" as const,
				agentId: "child-1",
				promptCacheKey: "shard-1",
				cache: { lifetimeMs: 300_000 },
				prefixStagger: { ttlMs: 300_000, maxWaitMs: 1_000 },
			}),
			claimed: vi.fn(),
			ended: (runId: string, result: { text: string } | undefined) => ended.push({ runId, text: result?.text }),
		};
		const started = new Promise<Record<string, any>>((resolve) => {
			fake.state.onCommand = (cmd) => cmd.type === "start_run" && resolve(cmd.run as Record<string, any>);
		});
		// The agent's own runtime is the process's: only the binding sends the run elsewhere.
		const result = withChildRun(binding, () =>
			createRustRuntime().run(
				SPEC,
				handlersWith(async () => ({})),
				new AbortController().signal,
			),
		);
		const run = await started;
		expect(run.lane).toBeUndefined();
		expect(run.lease.agentId).toBe("child-1");
		expect(run.endpoint.promptCacheKey).toBe("shard-1");
		expect(run.cache).toEqual({ lifetimeMs: 300_000 });
		expect(run.prefixStagger).toEqual({ ttlMs: 300_000, maxWaitMs: 1_000 });
		expect(binding.claimed).toHaveBeenCalledWith(run.runId);
		fake.state.emit?.(JSON.stringify({ ...settled(run.runId), text: "Done: x" }));
		expect(await result).toMatchObject({ text: "Done: x", cancelled: false });
		expect(ended).toEqual([{ runId: run.runId, text: "Done: x" }]);
		runtime.shutdown();
	});
});
