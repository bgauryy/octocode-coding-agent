import path from "node:path";
import { fauxAssistantMessage } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadRustCoreNapi } from "../../src/core/rust-core/napi-bridge.ts";
import { processRuntime, SharedRuntime } from "../../src/core/rust-core/shared-runtime.ts";
import {
	machineShellConcurrency,
	maxPoolSubagents,
	maxShellConcurrency,
} from "../../src/octocode/subagents/concurrency.ts";
import { SubagentRouter } from "../../src/octocode/subagents/executor.ts";
import { RustPoolExecutor } from "../../src/octocode/subagents/pool/rust-pool.ts";
import type { ChildRun } from "../../src/octocode/subagents/process/run-phase.ts";
import { setCurrentSession } from "../../src/storage/runtime-paths.ts";
import { prepareChild, type PreparedChild } from "./agent-context/capture.ts";
import { childRunOf, fauxModel, hostParentOf } from "./run-host/harness.ts";
import { hostRuns } from "./run-host/pool-harness.ts";

const STANDARD_CLI = { command: process.execPath, prefix: [path.resolve(process.cwd(), "src/cli.ts")] };
const prepared: PreparedChild[] = [];
const pools: RustPoolExecutor[] = [];
afterEach(async () => {
	for (const pool of pools.splice(0)) await pool.close();
	for (const each of prepared.splice(0)) each.cleanup();
});

describe.runIf(hostRuns)("the one limit of hosted runs", () => {
	it("closing a shared executor cancels its active child and leaves the parent runtime running", async () => {
		const child = await prepareChild("lean", "lean");
		prepared.push(child);
		const { faux, feature } = fauxModel();
		const runtime = new SharedRuntime(() => ({ maxConcurrency: 1, shellConcurrency: 1 }));
		const release = runtime.acquire();
		const pool = new RustPoolExecutor({ runtime, runHostParent: () => hostParentOf(child, feature) });
		pools.push(pool);
		setCurrentSession("parent-session-example", child.fx.cwd);
		const end = Promise.withResolvers<void>();
		const started = Promise.withResolvers<AbortSignal>();
		faux.setResponses([
			async (_context, options) => {
				const signal = options?.signal;
				if (!signal) throw new Error("Missing child cancellation signal");
				started.resolve(signal);
				signal.addEventListener("abort", () => end.resolve(), { once: true });
				await end.promise;
				return fauxAssistantMessage("Done: late");
			},
		]);
		const outcome = pool.execute(childRunOf(child));
		const finished = Promise.allSettled([outcome]);
		try {
			const signal = await Promise.race([
				started.promise,
				outcome.then(() => {
					throw new Error("Child finished before provider start");
				}),
			]);
			const handle = runtime.handle;
			await pool.close();
			await end.promise;
			expect(signal.aborted).toBe(true);
			await expect(outcome).rejects.toThrow(/cancelled/i);
			expect(runtime.handle).toBe(handle);
			await expect.poll(() => pool.runtime()).toMatchObject({ running: 0, active: 0 });
		} finally {
			end.resolve();
			await finished;
			release();
		}
	}, 30_000);

	it("30 children started at once with the limit at 10 never have more than 10 running, and all 30 finish", async () => {
		const { faux, feature } = fauxModel();
		const children: Array<{ prepared: PreparedChild; run: ChildRun }> = [];
		for (let n = 0; n < 30; n++) {
			const one = await prepareChild("lean", "lean", undefined, { id: `child-example-${n}` });
			prepared.push(one);
			children.push({ prepared: one, run: childRunOf(one) });
		}
		const owners = new WeakMap<ChildRun, PreparedChild>();
		for (const child of children) owners.set(child.run, child.prepared);
		const pool = new RustPoolExecutor({
			maxConcurrency: 10,
			runHostParent: (run) => hostParentOf(owners.get(run)!, feature),
		});
		pools.push(pool);
		setCurrentSession("parent-session-example", children[0].prepared.fx.cwd);
		// Host startup is bounded separately. Hold the first requests until the Rust queue is
		// occupied, even on machines where preparing the next host takes longer than a reply.
		const release = Promise.withResolvers<void>();
		let highest = 0;
		faux.setResponses(
			Array.from({ length: 30 }, () => async () => {
				highest = Math.max(highest, pool.runtime()?.running ?? 0);
				await release.promise;
				return fauxAssistantMessage("Done: finished");
			}),
		);
		const runs = children.map((child) => pool.execute(child.run));
		const finished = Promise.allSettled(runs);
		try {
			await vi.waitFor(
				() => {
					const counts = pool.runtime();
					expect(counts?.running).toBe(10);
					expect(counts?.active).toBeGreaterThan(10);
				},
				{ timeout: 60_000 },
			);
		} finally {
			release.resolve();
			await finished;
		}
		const outcomes = await Promise.all(runs);
		expect(outcomes).toHaveLength(30);
		expect(outcomes.every((outcome) => outcome.error === undefined && outcome.text.includes("finished"))).toBe(true);
		// The runtime started with the limit, and never ran more at once; the rest waited in it.
		expect(pool.runtime()?.maxConcurrency).toBe(10);
		expect(highest).toBeGreaterThan(1);
		expect(highest).toBeLessThanOrEqual(10);
		expect(pool.runtime()).toMatchObject({ running: 0, active: 0 });
	}, 300_000);

	it("bounds default shellConcurrency by host capacity and respects overrides", () => {
		const parent = () => ({}) as never;
		const hostCap = maxShellConcurrency({});
		expect(hostCap).toBeGreaterThanOrEqual(1);
		expect(hostCap).toBeLessThanOrEqual(8);
		expect(new RustPoolExecutor({ runHostParent: parent, env: {}, maxConcurrency: 64 }).limits()).toEqual({
			maxConcurrency: 64,
			shellConcurrency: hostCap,
		});
		expect(new RustPoolExecutor({ runHostParent: parent, env: {}, maxConcurrency: 4 }).limits()).toEqual({
			maxConcurrency: 4,
			shellConcurrency: Math.min(4, hostCap),
		});
		expect(
			new RustPoolExecutor({
				runHostParent: parent,
				maxConcurrency: () => 9,
				shellConcurrency: 3,
			}).limits(),
		).toEqual({ maxConcurrency: 9, shellConcurrency: 3 });
	});

	it.runIf(Boolean(loadRustCoreNapi()))(
		"the product router starts its runtime with the number the slot lane waits on and host-bounded shellConcurrency",
		async () => {
			const router = new SubagentRouter({ env: {} });
			let limit = 7;
			router.configureSession(undefined, () => limit);
			const probe = await prepareChild("lean", "lean");
			prepared.push(probe);
			const pool = router.select(childRunOf(probe), STANDARD_CLI);
			expect(pool).toBeInstanceOf(RustPoolExecutor);
			// Read when the runtime starts: the lane's live number, not a copy taken earlier.
			limit = 11;
			const hostCap = maxShellConcurrency({});
			expect((pool as RustPoolExecutor).limits().maxConcurrency).toBe(11);
			expect((pool as RustPoolExecutor).limits().shellConcurrency).toBe(Math.min(11, hostCap));
			limit = 4;
			expect((pool as RustPoolExecutor).limits().shellConcurrency).toBe(Math.min(4, hostCap));
			await router.close();

			const envRouter = new SubagentRouter({ env: { OCTOCODE_SHELL_CONCURRENCY: "5" } });
			envRouter.configureSession(undefined, () => 11);
			const envPool = envRouter.select(childRunOf(probe), STANDARD_CLI);
			expect(envPool).toBeInstanceOf(RustPoolExecutor);
			expect((envPool as RustPoolExecutor).limits()).toEqual({
				maxConcurrency: 11,
				shellConcurrency: 5,
			});
			await envRouter.close();
		},
	);

	it.runIf(Boolean(loadRustCoreNapi()))(
		"default SubagentRouter shares processRuntime while custom-option routers stay isolated",
		async () => {
			const shared = new SubagentRouter();
			const isolated = new SubagentRouter({ env: {} });
			const probe = await prepareChild("lean", "lean");
			prepared.push(probe);
			const sharedPool = shared.select(childRunOf(probe), STANDARD_CLI);
			const isolatedPool = isolated.select(childRunOf(probe), STANDARD_CLI);
			expect(sharedPool).toBeInstanceOf(RustPoolExecutor);
			expect(isolatedPool).toBeInstanceOf(RustPoolExecutor);
			const release = processRuntime().acquire();
			try {
				processRuntime().ensure();
				expect((sharedPool as RustPoolExecutor).runtime()).toBeDefined();
				expect((isolatedPool as RustPoolExecutor).runtime()).toBeUndefined();
			} finally {
				release();
				await shared.close();
				await isolated.close();
			}
		},
	);

	it("computes host-bounded shellConcurrency and lets OCTOCODE_SHELL_CONCURRENCY override it", () => {
		const GIB = 1024 ** 3;
		expect(machineShellConcurrency(12, 32 * GIB)).toBe(8);
		expect(machineShellConcurrency(12, 16 * GIB)).toBe(4);
		expect(machineShellConcurrency(4, 32 * GIB)).toBe(4);
		expect(machineShellConcurrency(12, 2 * GIB)).toBe(2);
		expect(machineShellConcurrency(0, 0)).toBe(1);
		expect(maxShellConcurrency({}, 6)).toBe(6);
		expect(maxShellConcurrency({ OCTOCODE_SHELL_CONCURRENCY: "5" }, 6)).toBe(5);
		expect(maxShellConcurrency({ OCTOCODE_SHELL_CONCURRENCY: "0" }, 6)).toBe(6);
		expect(maxShellConcurrency({ OCTOCODE_SHELL_CONCURRENCY: "999" }, 6)).toBe(256);
	});

	it("is the subagents.maxPool setting, and the environment overrides it", () => {
		expect(maxPoolSubagents({}, 10)).toBe(10);
		expect(maxPoolSubagents({ OCTOCODE_MAX_POOL_SUBAGENTS: "3" }, 10)).toBe(3);
	});
});
