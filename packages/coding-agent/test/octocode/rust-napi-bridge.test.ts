import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { isRustCoreNapiAvailable, loadRustCoreNapi } from "../../src/core/rust-core/napi-bridge.ts";

const addon = loadRustCoreNapi();
describe("rust napi bridge loading", () => {
	it("caches the addon and agrees with availability", () => {
		expect(loadRustCoreNapi()).toBe(addon);
		expect(isRustCoreNapiAvailable()).toBe(addon !== undefined);
	});
});

describe.runIf(Boolean(addon))("rust napi addon in-process", () => {
	let dir: string;
	beforeEach(() => {
		dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "napi-bridge-")));
	});
	afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

	it("reports a version", () => {
		expect(addon?.version()).toMatch(/^\d+\.\d+\.\d+/);
	});

	it("FileGuardHandle enforces read-before-write", () => {
		const file = path.join(dir, "a.txt");
		fs.writeFileSync(file, "hello\n");
		const guard = new (addon?.FileGuardHandle ?? Object)(dir) as NonNullable<
			typeof addon
		>["FileGuardHandle"]["prototype"];
		expect(guard.check(file, "write", "a.txt")).toMatch(/was not read in this session/);
		guard.record(file);
		expect(guard.check(file, "write", "a.txt") ?? undefined).toBeUndefined();
		const inspection = guard.inspect(file, "write", "a.txt");
		expect(inspection.refusal).toBeUndefined();
		expect(inspection.current).toBeDefined();
		fs.writeFileSync(file, "changed content\n");
		expect(guard.check(file, "write", "a.txt")).toMatch(/changed on disk/);
		expect(guard.inspect(path.join(dir, "new.txt"), "write", "new.txt").current).toBeUndefined();
		const badMode: unknown = "bogus";
		expect(() => (guard.check as (p: string, m: unknown, d: string) => unknown)(file, badMode, "a.txt")).toThrow(
			/unknown mutation mode/,
		);
	});

	it("SqliteMuxHandle writes, queries and closes", () => {
		const mux = new (addon?.SqliteMuxHandle ?? Object)(path.join(dir, "mux.db")) as NonNullable<
			typeof addon
		>["SqliteMuxHandle"]["prototype"];
		const row = (agentId: string, tokens: number) => ({
			agentId,
			runId: "r1",
			role: "worker",
			status: "running",
			phase: "requesting",
			requests: 2,
			totalTokens: tokens,
			updatedAtMs: 1000,
		});
		mux.write([row("b", 5), row("a", 7)], [{ runId: "r1", agentId: "a", kind: "start", detail: "", createdAtMs: 1 }]);
		mux.write([row("a", 9)]);
		const rows = mux.listPresence();
		expect(rows.map((r: { agentId: string; totalTokens: number }) => [r.agentId, r.totalTokens])).toEqual([
			["a", 9],
			["b", 5],
		]);
		mux.close();
		expect(() => mux.listPresence()).toThrow(/closed/);
	});

	it("NapiPoolHandle answers ping and shuts down", () => {
		const pool = new (addon?.NapiPoolHandle ?? Object)(4, 2) as NonNullable<
			typeof addon
		>["NapiPoolHandle"]["prototype"];
		expect(pool.maxConcurrency).toBe(4);
		expect(pool.sendCommand(JSON.stringify({ type: "ping", id: "p1" }))).toBe(true);
		const events = pool.drainEvents().map((e: string) => JSON.parse(e));
		expect(events).toEqual([{ type: "pong", id: "p1", activeRuns: 0 }]);
		pool.shutdown();
		expect(pool.sendCommand(JSON.stringify({ type: "shutdown" }))).toBe(false);
	});

	it("NapiPoolHandle refuses a start request without host turns, before any model request", () => {
		const pool = new (addon?.NapiPoolHandle ?? Object)(2, 1) as NonNullable<
			typeof addon
		>["NapiPoolHandle"]["prototype"];
		const start = (runId: string, model: string) =>
			pool.sendCommand(
				JSON.stringify({
					type: "start_run",
					run: {
						runId,
						lease: { runId, agentId: "a", cwd: dir, hooks: "off" },
						// Nothing listens here: a run that got past the refusal would fail to connect, not settle as refused.
						endpoint: { api: "anthropic-messages", url: "http://127.0.0.1:9/v1/messages", model, provider: "p" },
						hostModel: { provider: "p", id: model, api: "anthropic-messages" },
					},
				}),
			);
		expect(start("first", "m")).toBe(true);
		expect(start("second", "n")).toBe(true);
		const settled = pool
			.drainEvents()
			.map((e: string) => JSON.parse(e))
			.filter((e: { type: string }) => e.type === "run_settled");
		expect(settled.map((e: { runId: string }) => e.runId)).toEqual(["first", "second"]);
		for (const event of settled) {
			expect(event.error).toMatch(/refused/);
			expect(event.requests).toBe(0);
			expect(event.cancelled).toBe(false);
		}
		expect(pool.activeRuns).toBe(0);
		pool.shutdown();
	});

	it("NapiPoolHandle refuses a child past its running and pending limits as overloaded, never the main lane", () => {
		const pool = new (addon?.NapiPoolHandle ?? Object)(1, 1, 0) as NonNullable<
			typeof addon
		>["NapiPoolHandle"]["prototype"];
		expect(pool.maxPending).toBe(0);
		const start = (runId: string, lane?: "main") =>
			pool.startRun(
				JSON.stringify({
					runId,
					lease: { runId, agentId: "a", cwd: dir, hooks: "off" },
					endpoint: { model: "m", provider: "faux" },
					hostModel: { provider: "faux", id: "m", api: "faux" },
					hostTurns: { input: [] },
					...(lane ? { lane } : {}),
				}),
			);
		start("first");
		start("second");
		start("main", "main");
		const settled = pool
			.drainEvents()
			.map((e: string) => JSON.parse(e))
			.filter((e: { type: string }) => e.type === "run_settled");
		expect(settled).toHaveLength(1);
		expect(settled[0]).toMatchObject({ runId: "second", overloaded: true, requests: 0, cancelled: false });
		expect(settled[0].error).toMatch(/pool is full/);
		expect(pool.admittedChildren).toBe(1);
		pool.shutdown();
	});
});
