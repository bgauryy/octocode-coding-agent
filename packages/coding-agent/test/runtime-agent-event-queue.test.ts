import type { AgentEvent, AgentLoopConfig } from "@octocodeai/octocode-agent-core";
import type { AssistantMessage, Model } from "@octocodeai/octocode-ai";
import { describe, expect, it } from "vitest";
import { deliverRuntimeEvent } from "../src/core/runtime-agent/event-port.ts";
import { buildRunSpec, RunState } from "../src/core/runtime-agent/index.ts";
import { sanitizeJsonSurrogates } from "../src/core/rust-core/shared-runtime.ts";

const model = { api: "openai-responses", provider: "fixture", id: "mock" } as Model<"openai-responses">;
const partial = { role: "assistant", content: [{ type: "text", text: "" }], stopReason: "stop" } as AssistantMessage;

function runWith(emit: (event: AgentEvent) => Promise<void> | void): RunState {
	const config: AgentLoopConfig = { model, convertToLlm: (messages) => messages as never };
	const context = { messages: [], tools: [] };
	return new RunState(
		buildRunSpec("prompt", "initial", [], context, config),
		[],
		context,
		config,
		(() => undefined) as never,
		new AbortController().signal,
		emit,
	);
}

const update = (delta: string): AgentEvent => ({
	type: "message_update",
	message: partial,
	assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta, partial },
});

describe("unacknowledged streaming deltas", () => {
	it("keeps snapshots in order through compaction and releases a skipped tail before tools run", async () => {
		const seen: number[] = [];
		const run = runWith((event) => {
			if (event.type === "message_update" && event.message.role === "assistant") seen.push(event.message.timestamp);
		});
		for (let i = 0; i < 2048; i++) {
			run.streamingDeltas.push({ type: "text_delta", contentIndex: 0, message: { ...partial, timestamp: i } });
		}
		const delta = {
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" },
		};
		await deliverRuntimeEvent(run, { event: { ...delta, laneSkipped: 1023 }, ack: true });
		expect(run.streamingDeltas).toHaveLength(1024);
		await deliverRuntimeEvent(run, { event: delta, ack: true });
		expect(seen).toEqual([1023, 1024]);
		await deliverRuntimeEvent(run, { event: { type: "message_end", message: partial }, ack: true });
		expect(run.streamingDeltas).toHaveLength(0);
		expect(run.streamingRead).toBe(0);
	});

	it("reach a slow listener in order, and an acknowledged event waits behind them", async () => {
		const heard: string[] = [];
		const run = runWith(async (event) => {
			const label =
				event.type === "message_update" ? (event.assistantMessageEvent as { delta: string }).delta : event.type;
			// An earlier event takes longer: only a serial queue keeps the order.
			await new Promise((resolve) => setTimeout(resolve, label === "a" ? 30 : 1));
			heard.push(label);
		});
		for (const delta of ["a", "b", "c"]) await deliverRuntimeEvent(run, { event: update(delta), ack: false });
		// The unacked calls return before any listener finished.
		expect(heard).toEqual([]);
		await deliverRuntimeEvent(run, { event: { type: "message_end", message: partial }, ack: true });
		expect(heard).toEqual(["a", "b", "c", "message_end"]);
		expect(run.listenerFailure).toBeUndefined();
	});

	it("record a listener's failure for the run to throw when it ends, and later deltas still arrive", async () => {
		const heard: string[] = [];
		const run = runWith((event) => {
			const delta = event.type === "message_update" ? (event.assistantMessageEvent as { delta: string }).delta : "";
			if (delta === "b") throw new Error("listener broke");
			heard.push(delta || event.type);
		});
		for (const delta of ["a", "b", "c"]) await deliverRuntimeEvent(run, { event: update(delta), ack: false });
		await deliverRuntimeEvent(run, { event: { type: "agent_end", messages: [] }, ack: true });
		expect(heard).toEqual(["a", "c", "agent_end"]);
		expect(String(run.listenerFailure?.error)).toContain("listener broke");
	});

	it("keeps strict FIFO order when an unacked event arrives while an acked event awaits its listener", async () => {
		const heard: string[] = [];
		const run = runWith(async (event) => {
			const label =
				event.type === "message_update" ? (event.assistantMessageEvent as { delta: string }).delta : event.type;
			await new Promise((resolve) => setTimeout(resolve, label === "acked" ? 25 : 1));
			heard.push(label);
		});
		const acked = deliverRuntimeEvent(run, { event: update("acked"), ack: true });
		// Arrives while `acked` is still awaiting its listener: must wait behind `acked`.
		await deliverRuntimeEvent(run, { event: update("after"), ack: false });
		await acked;
		await run.drainEvents();
		expect(heard).toEqual(["acked", "after"]);
	});

	it("sanitizes lone UTF-16 surrogates in JSON commands while preserving valid pairs and literal escapes", () => {
		const plain = JSON.stringify({ text: "hello world" });
		expect(sanitizeJsonSurrogates(plain)).toBe(plain);
		const pair = JSON.stringify({ text: "ok \uD83D\uDE00" });
		expect(sanitizeJsonSurrogates(pair)).toBe(pair);
		const literal = JSON.stringify({ text: "\\ud800" });
		expect(sanitizeJsonSurrogates(literal)).toBe(literal);
		const loneHigh = JSON.stringify({ text: "a\uD800b" });
		expect(JSON.parse(sanitizeJsonSurrogates(loneHigh))).toEqual({ text: "a\uFFFDb" });
		const loneLow = JSON.stringify({ text: "a\uDC00b" });
		expect(JSON.parse(sanitizeJsonSurrogates(loneLow))).toEqual({ text: "a\uFFFDb" });
	});
});

it("rejects an invalid skipped count without losing the next valid snapshot", async () => {
	const run = runWith(() => {});
	run.streamingDeltas.push({ type: "text_delta", contentIndex: 0, message: partial });
	const event = { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" } };
	for (const laneSkipped of [2, -1, 0.5, 1]) {
		await expect(deliverRuntimeEvent(run, { ack: true, event: { ...event, laneSkipped } })).rejects.toThrow(
			/did not stream/,
		);
		expect(run.streamingRead).toBe(0);
		expect(run.streamingDeltas).toHaveLength(1);
	}
	await deliverRuntimeEvent(run, { ack: true, event });
	expect(run.streamingDeltas).toHaveLength(0);
});

it("retains the first streaming failure when reporting the run failure also throws", async () => {
	const first = new Error("delta listener");
	const run = runWith((event) => {
		throw event.type === "message_update" ? first : new Error("failure reporter");
	});
	await deliverRuntimeEvent(run, { event: update("delta"), ack: false });
	await expect(deliverRuntimeEvent(run, { event: { type: "agent_end", messages: [] }, ack: true })).rejects.toThrow(
		"failure reporter",
	);
	expect(run.listenerFailure?.error).toBe(first);
});
