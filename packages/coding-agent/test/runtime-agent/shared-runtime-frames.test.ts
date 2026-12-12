import { afterEach, describe, expect, it, vi } from "vitest";

const events: Array<(line: string | null) => void> = [];
const poolArgs: Array<{ maxConcurrency: number; shellConcurrency: number; maxPending?: number }> = [];

vi.mock("../../src/core/rust-core/napi-bridge.ts", () => ({
	requireRustCoreNapi: () => ({
		NapiPoolHandle: class {
			constructor(maxConcurrency: number, shellConcurrency: number, maxPending?: number) {
				poolArgs.push({ maxConcurrency, shellConcurrency, maxPending });
			}
			onEvent(listener: (line: string | null) => void) {
				events.push(listener);
			}
			shutdown() {}
			sendCommand() {
				return true;
			}
		},
	}),
}));

afterEach(() => {
	events.length = 0;
	poolArgs.length = 0;
	vi.restoreAllMocks();
});

describe("SharedRuntime frames", () => {
	it("notifies every owner once even if one shutdown callback fails", async () => {
		const { SharedRuntime } = await import("../../src/core/rust-core/shared-runtime.ts");
		const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		const runtime = new SharedRuntime(() => ({ maxConcurrency: 100, shellConcurrency: 1 }));
		runtime.ensure();
		const owners = Array.from({ length: 100 }, (_, i) => {
			const owner = { frame: vi.fn(), closed: vi.fn() };
			runtime.claim(String(i), owner);
			return owner;
		});
		runtime.claim("alias", owners[1]);
		owners[0].closed.mockImplementation(() => {
			throw new Error("failed cleanup");
		});
		events[0](null);
		events[0](null);
		for (const owner of owners) expect(owner.closed).toHaveBeenCalledTimes(1);
		expect(write).toHaveBeenCalledWith(expect.stringContaining("failed cleanup"));
	});

	it("logs a frame that is not JSON instead of dropping it silently", async () => {
		const { SharedRuntime } = await import("../../src/core/rust-core/shared-runtime.ts");
		const write = vi.spyOn(process.stderr, "write").mockReturnValue(true);
		const runtime = new SharedRuntime(() => ({ maxConcurrency: 1, shellConcurrency: 1 }));
		runtime.ensure();
		events[0]("{not json");
		expect(write).toHaveBeenCalledWith(expect.stringContaining("not JSON"));
		runtime.shutdown();
	});

	it("honors OCTOCODE_SHELL_CONCURRENCY and host CPU/RAM caps in defaultRuntimeLimits and processRuntime", async () => {
		const prev = process.env.OCTOCODE_SHELL_CONCURRENCY;
		try {
			const { defaultRuntimeLimits } = await import("../../src/core/rust-core/shared-runtime.ts");
			const GIB = 1024 ** 3;
			expect(defaultRuntimeLimits({ OCTOCODE_MAX_POOL_SUBAGENTS: "100" }, 16, 64 * GIB)).toEqual({
				maxConcurrency: 100,
				shellConcurrency: 8,
			});
			expect(defaultRuntimeLimits({ OCTOCODE_MAX_POOL_SUBAGENTS: "3" }, 16, 64 * GIB)).toEqual({
				maxConcurrency: 3,
				shellConcurrency: 3,
			});
			// Host cap: min(8, max(1, cores), max(2, floor(mem / 4 GiB)))
			expect(defaultRuntimeLimits({}, 16, 64 * GIB)).toEqual({ maxConcurrency: 64, shellConcurrency: 8 });
			expect(defaultRuntimeLimits({}, 16, 16 * GIB)).toEqual({ maxConcurrency: 64, shellConcurrency: 4 });
			expect(defaultRuntimeLimits({}, 16, 4 * GIB)).toEqual({ maxConcurrency: 64, shellConcurrency: 2 });
			expect(defaultRuntimeLimits({}, 1, 64 * GIB)).toEqual({ maxConcurrency: 64, shellConcurrency: 1 });
			// Positive integer override via env wins; non-positive / invalid falls back to host cap.
			expect(defaultRuntimeLimits({ OCTOCODE_SHELL_CONCURRENCY: "12" }, 4, 8 * GIB).shellConcurrency).toBe(12);
			expect(defaultRuntimeLimits({ OCTOCODE_SHELL_CONCURRENCY: "0" }, 16, 16 * GIB).shellConcurrency).toBe(4);
			expect(defaultRuntimeLimits({ OCTOCODE_SHELL_CONCURRENCY: "nope" }, 16, 16 * GIB).shellConcurrency).toBe(4);

			process.env.OCTOCODE_SHELL_CONCURRENCY = "11";
			vi.resetModules();
			const fresh = await import("../../src/core/rust-core/shared-runtime.ts");
			const runtime = fresh.processRuntime();
			expect(runtime.limits.shellConcurrency).toBe(11);
			runtime.ensure();
			expect(poolArgs.at(-1)?.shellConcurrency).toBe(11);
			runtime.shutdown();
		} finally {
			if (prev === undefined) delete process.env.OCTOCODE_SHELL_CONCURRENCY;
			else process.env.OCTOCODE_SHELL_CONCURRENCY = prev;
		}
	});
});
