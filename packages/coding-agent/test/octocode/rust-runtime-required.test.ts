import type * as FsModule from "node:fs";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ChildRun } from "../../src/octocode/subagents/process/run-phase.ts";

// The addon is "not built": its file does not exist for the bridge, whatever is on this machine's disk.
vi.mock("node:fs", async (importOriginal) => {
	const actual = await importOriginal<typeof FsModule>();
	const existsSync = (file: unknown, ...rest: unknown[]): boolean =>
		String(file).endsWith("octocode-core.node")
			? false
			: (actual.existsSync as (...a: unknown[]) => boolean)(file, ...rest);
	return { ...actual, existsSync, default: { ...actual, existsSync } };
});

const { RustRuntimeMissingError, isRustCoreNapiAvailable, requireRustCoreNapi } =
	await import("../../src/core/rust-core/napi-bridge.ts");
const { RustPoolExecutor } = await import("../../src/octocode/subagents/pool/rust-pool.ts");
const { SubagentRouter } = await import("../../src/octocode/subagents/executor.ts");

const STANDARD_CLI = { command: process.execPath, prefix: [path.resolve(process.cwd(), "src/cli.ts")] };
const SCRIPTED_CLI = { command: process.execPath, prefix: ["/tmp/stand-in.mjs"] };

const runOf = (hooks: { onSpawn?: () => void } = {}): ChildRun => ({
	task: "inspect",
	args: [],
	cwd: process.cwd(),
	profile: { name: "researcher", description: "d", prompt: "p", readOnly: true },
	identity: { id: "needs-rust" },
	onProgress: () => undefined,
	...hooks,
});

describe("a missing Rust build is a loud error for subagents", () => {
	it("the bridge reports no addon, and requiring it throws the error that names `yarn build:rust`", () => {
		expect(isRustCoreNapiAvailable()).toBe(false);
		expect(() => requireRustCoreNapi()).toThrow(RustRuntimeMissingError);
		expect(() => requireRustCoreNapi()).toThrow(/yarn build:rust/);
	});

	it("the pool is unavailable and refuses to start a run before anything is booted", async () => {
		const pool = new RustPoolExecutor({
			runHostParent: () => {
				throw new Error("no run host may be created without the runtime");
			},
		});
		expect(pool.available()).toBe(false);
		let spawned = 0;
		await expect(pool.execute(runOf({ onSpawn: () => (spawned += 1) }))).rejects.toThrow(/yarn build:rust/);
		expect(spawned).toBe(0);
	});

	it("the router refuses a run the pool would take, in auto mode, instead of running it as a process", async () => {
		const router = new SubagentRouter({ mode: "auto", env: {} });
		expect(() => router.select(runOf(), STANDARD_CLI)).toThrow(RustRuntimeMissingError);
		await expect(router.execute(runOf())).rejects.toThrow(/yarn build:rust/);
		// A lane probe never throws: the run then fails when it starts.
		expect(router.willDispatchToPool({ name: "r", description: "d", prompt: "p" }, {}, STANDARD_CLI)).toBe(false);
		await router.close();
	});

	it("runs that never go to the pool are not held up by it: scripted CLI children and the `process` engine", async () => {
		const auto = new SubagentRouter({ mode: "auto", env: {} });
		expect(auto.select(runOf(), SCRIPTED_CLI).kind).toBe("process");
		const process_ = new SubagentRouter({ mode: "process", env: {} });
		expect(process_.select(runOf(), STANDARD_CLI).kind).toBe("process");
		await auto.close();
		await process_.close();
	});
});
