import { isDeepStrictEqual } from "node:util";
import type { AgentContext, AgentEvent, AgentLoopConfig, AgentMessage } from "@octocodeai/octocode-agent-core";
import { describe, expect, it, vi } from "vitest";
import { deliverRuntimeEvent, equalAsJson } from "../../src/core/runtime-agent/event-port.ts";
import { RunState } from "../../src/core/runtime-agent/run-state.ts";
import type { RuntimeFrame, RuntimeRunOwner } from "../../src/core/rust-core/shared-runtime.ts";

function makeRunState(emitted: AgentEvent[]): RunState {
	const context: AgentContext = { messages: [] };
	const config = {} as AgentLoopConfig;
	const controller = new AbortController();
	const streamFn = (() => {
		throw new Error("unused");
	}) as never;
	return new RunState(
		{ runId: "run-1", inputKind: "initial" } as never,
		[],
		context,
		config,
		streamFn,
		controller.signal,
		async (event) => {
			emitted.push(event);
		},
	);
}

describe("equalAsJson", () => {
	it("matches JSON.parse(JSON.stringify(held)) deep strict equality across edge cases", () => {
		const iso = "2026-12-06T00:00:00.000Z";
		const cases: Array<[unknown, unknown]> = [
			[{ a: 1, b: undefined }, { a: 1 }],
			[
				{ a: 1, b: undefined },
				{ a: 1, b: null },
			],
			[{ a: 1, fn: () => {}, sym: Symbol("x") }, { a: 1 }],
			[
				{ a: NaN, b: Infinity, c: -Infinity },
				{ a: null, b: null, c: null },
			],
			[{ a: -0 }, { a: 0 }],
			[
				{ nested: { x: 1, drop: undefined, arr: [1, undefined, NaN, Infinity, () => {}, "ok"] } },
				{ nested: { x: 1, arr: [1, null, null, null, null, "ok"] } },
			],
			[{ nested: { x: 1, arr: [1, 2] } }, { nested: { x: 1, arr: [1, 2, 3] } }],
			[{ when: new Date(iso) }, { when: iso }],
			[{ a: 1, b: 2 }, { a: 1 }],
			[{ a: 1 }, { a: 1, b: 2 }],
			[
				{ a: true, b: false, c: null, d: "str", e: 42 },
				{ a: true, b: false, c: null, d: "str", e: 42 },
			],
			[{ a: true }, { a: 1 }],
			[[1, 2, 3], { 0: 1, 1: 2, 2: 3 }],
			[null, {}],
			[null, null],
		];

		for (const [held, wire] of cases) {
			const expected = isDeepStrictEqual(JSON.parse(JSON.stringify(held)), wire);
			expect(equalAsJson(held, wire)).toBe(expected);
		}
	});

	it("deduplicates run.announced on message_start and splices on message_end", async () => {
		const emitted: AgentEvent[] = [];
		const run = makeRunState(emitted);
		const held = {
			role: "user",
			content: "hello",
			timestamp: 1000,
			extra: undefined,
		} as unknown as AgentMessage;
		run.announced.push(held);

		const wireCopy = { role: "user", content: "hello", timestamp: 1000 } as unknown as AgentMessage;

		await deliverRuntimeEvent(run, {
			event: { type: "message_start", message: wireCopy },
			ack: true,
		});
		expect(emitted).toHaveLength(0);
		expect(run.announced).toHaveLength(1);

		await deliverRuntimeEvent(run, {
			event: { type: "message_end", message: wireCopy },
			ack: true,
		});
		expect(emitted).toHaveLength(0);
		expect(run.announced).toHaveLength(0);
	});

	it("avoids multi-second JSON.stringify stalls on multi-MB announced messages", async () => {
		const emitted: AgentEvent[] = [];
		const run = makeRunState(emitted);
		const big = "x".repeat(5 * 1024 * 1024);
		const timestamp = 1_700_000_000_000;

		for (let i = 0; i < 10; i++) {
			run.announced.push({
				role: "user",
				timestamp,
				seq: i,
				content: big,
				extra: undefined,
			} as unknown as AgentMessage);
		}

		const matchingWire = {
			role: "user",
			timestamp,
			seq: 9,
			content: big,
		} as unknown as AgentMessage;
		const mismatchingWire = {
			role: "user",
			timestamp,
			seq: 999,
			content: big,
		} as unknown as AgentMessage;

		const stringify = vi.spyOn(JSON, "stringify");
		for (let i = 0; i < 50; i++) {
			const msg = i % 2 === 0 ? matchingWire : mismatchingWire;
			await deliverRuntimeEvent(run, {
				event: { type: "message_start", message: msg },
				ack: true,
			});
		}
		// The deduplicated path never re-serializes the multi-MB announced messages: a regression back to
		// JSON.parse(JSON.stringify(...)) would stringify `big` on every delivery and stall for seconds.
		expect(stringify).not.toHaveBeenCalled();
		// 25 matching messages deduplicated, 25 mismatching messages emitted.
		expect(emitted).toHaveLength(25);
	});
});

describe("SharedRuntime onEvents batching & setLimits", () => {
	it("uses onEvents when available, dispatches batches in order, and handles null shutdown", async () => {
		let batchListener: ((lines: string[] | null) => void) | undefined;
		let singleCalled = false;

		vi.resetModules();
		vi.doMock("../../src/core/rust-core/napi-bridge.ts", () => ({
			requireRustCoreNapi: () => ({
				NapiPoolHandle: class {
					onEvent() {
						singleCalled = true;
					}
					onEvents(cb: (lines: string[] | null) => void) {
						batchListener = cb;
					}
					shutdown() {}
					sendCommand() {
						return true;
					}
				},
			}),
		}));

		try {
			const { SharedRuntime: MockedSharedRuntime } = await import("../../src/core/rust-core/shared-runtime.ts");
			const stderrWrite = vi.spyOn(process.stderr, "write").mockReturnValue(true);

			const runtime = new MockedSharedRuntime(() => ({ maxConcurrency: 4, shellConcurrency: 2 }));
			runtime.setLimits(() => ({ maxConcurrency: 16, shellConcurrency: 6 }));
			expect(runtime.limits).toEqual({ maxConcurrency: 16, shellConcurrency: 6 });

			runtime.ensure();
			expect(singleCalled).toBe(false);
			expect(batchListener).toBeTypeOf("function");

			const framesA: RuntimeFrame[] = [];
			const framesB: RuntimeFrame[] = [];
			const closedA: Error[] = [];
			const closedB: Error[] = [];

			const ownerA: RuntimeRunOwner = {
				frame: (f) => framesA.push(f),
				closed: (e) => closedA.push(e),
			};
			const ownerB: RuntimeRunOwner = {
				frame: (f) => framesB.push(f),
				closed: (e) => closedB.push(e),
			};

			runtime.claim("run-a", ownerA);
			runtime.claim("run-b", ownerB);

			batchListener!([
				JSON.stringify({ type: "delta", runId: "run-a", seq: 1 }),
				"{not valid json",
				JSON.stringify({ type: "delta", runId: "run-b", seq: 2 }),
				JSON.stringify({ type: "host_cancel", callId: "hc-1" }),
				JSON.stringify({ type: "delta", runId: "run-a", seq: 3 }),
			]);

			expect(stderrWrite).toHaveBeenCalledWith(expect.stringContaining("not JSON"));
			expect(framesA.map((f) => f.type)).toEqual(["delta", "host_cancel", "delta"]);
			expect(framesA[0].seq).toBe(1);
			expect(framesA[2].seq).toBe(3);
			expect(framesB.map((f) => f.type)).toEqual(["delta", "host_cancel"]);
			expect(framesB[0].seq).toBe(2);

			batchListener!(null);
			expect(runtime.handle).toBeUndefined();
			expect(closedA).toHaveLength(1);
			expect(closedB).toHaveLength(1);

			stderrWrite.mockRestore();
		} finally {
			vi.doUnmock("../../src/core/rust-core/napi-bridge.ts");
		}
	});
});
