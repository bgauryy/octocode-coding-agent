import type { AgentEvent, AgentLoopConfig, StreamFn } from "@octocodeai/octocode-agent-core";
import {
	type AssistantMessage,
	type AssistantMessageEvent,
	createAssistantMessageEventStream,
	type Model,
} from "@octocodeai/octocode-ai";
import { describe, expect, it } from "vitest";
import { deliverRuntimeEvent } from "../src/core/runtime-agent/event-port.ts";
import { buildRunSpec, RunState } from "../src/core/runtime-agent/index.ts";
import { modelStream, modelStreamChunk } from "../src/core/runtime-agent/turn-ports.ts";

const model = { api: "openai-responses", provider: "fixture", id: "mock" } as Model<"openai-responses">;
const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

/** A provider reply that extends one partial message in place, as providers do: thinking, text, then a tool call. */
function provider(): { streamFn: StreamFn; current: () => AssistantMessage } {
	let current: AssistantMessage | undefined;
	const streamFn: StreamFn = () => {
		const stream = createAssistantMessageEventStream();
		const partial: AssistantMessage = {
			role: "assistant",
			content: [],
			api: model.api,
			provider: model.provider,
			model: model.id,
			usage: {
				input: 3,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 3,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "stop",
			timestamp: 7,
		};
		current = partial;
		// Each event is read before the next is made, so each chunk sees the message at its own point.
		const push = (event: AssistantMessageEvent) => {
			stream.push(event);
			return new Promise((resolve) => setTimeout(resolve, 0));
		};
		queueMicrotask(async () => {
			await push({ type: "start", partial });
			partial.content.push({ type: "thinking", thinking: "" });
			await push({ type: "thinking_start", contentIndex: 0, partial });
			for (const delta of ["hm", "m."]) {
				(partial.content[0] as { thinking: string }).thinking += delta;
				await push({ type: "thinking_delta", contentIndex: 0, delta, partial });
			}
			await push({ type: "thinking_end", contentIndex: 0, content: "hmm.", partial });
			partial.content.push({ type: "text", text: "" });
			await push({ type: "text_start", contentIndex: 1, partial });
			for (const delta of ["Hel", "lo"]) {
				(partial.content[1] as { text: string }).text += delta;
				// The provider counts usage in place as it streams.
				partial.usage.output += 1;
				await push({ type: "text_delta", contentIndex: 1, delta, partial });
			}
			await push({ type: "text_end", contentIndex: 1, content: "Hello", partial });
			partial.content.push({ type: "toolCall", id: "c1", name: "read", arguments: {} });
			await push({ type: "toolcall_start", contentIndex: 2, partial });
			for (const [delta, args] of [
				['{"pa', {}],
				['th":"a"}', { path: "a" }],
			] as const) {
				(partial.content[2] as { arguments: object }).arguments = args;
				await push({ type: "toolcall_delta", contentIndex: 2, delta, partial });
			}
			const toolCall = { type: "toolCall" as const, id: "c1", name: "read", arguments: { path: "a" } };
			await push({ type: "toolcall_end", contentIndex: 2, toolCall, partial });
			partial.stopReason = "toolUse";
			await push({ type: "done", reason: "toolUse", message: partial });
			stream.end(partial);
		});
		return stream;
	};
	return { streamFn, current: () => current! };
}

/** The runtime's side (`stream.rs`): each chunk after `start` becomes a `message_start` or `message_update` event. */
function runtimeEvents(chunks: Array<{ event: Record<string, unknown> }>): AgentEvent[] {
	const out: AgentEvent[] = [];
	for (const { event } of copy(chunks)) {
		if (event.type === "start") out.push({ type: "message_start", message: event.partial } as AgentEvent);
		else if (event.type !== "done" && event.type !== "error")
			out.push({ type: "message_update", assistantMessageEvent: event } as unknown as AgentEvent);
	}
	return out;
}

describe("a streamed delta crosses the host port without the whole message", () => {
	it("sends the partial only on the events that are not deltas", () => {
		const partial = { role: "assistant", content: [] } as unknown as AssistantMessage;
		for (const type of ["text_delta", "thinking_delta", "toolcall_delta"] as const)
			expect(modelStreamChunk({ type, contentIndex: 0, delta: "x", partial }).event).toEqual({
				type,
				contentIndex: 0,
				delta: "x",
			});
		const toolCall = { type: "toolCall", id: "c1", name: "read", arguments: {} };
		expect(modelStreamChunk({ type: "text_start", contentIndex: 0, partial }).event).toEqual({
			type: "text_start",
			contentIndex: 0,
		});
		expect(modelStreamChunk({ type: "text_end", contentIndex: 0, content: "x", partial }).event).toEqual({
			type: "text_end",
			contentIndex: 0,
			content: "x",
		});
		expect(
			modelStreamChunk({ type: "toolcall_end", contentIndex: 0, toolCall, partial } as AssistantMessageEvent).event,
		).toEqual({ type: "toolcall_end", contentIndex: 0, toolCall });
		for (const event of [
			{ type: "start", partial },
			{ type: "thinking_start", contentIndex: 0, partial },
			{ type: "thinking_end", contentIndex: 0, content: "x", partial },
			{ type: "toolcall_start", contentIndex: 0, partial },
		] as AssistantMessageEvent[])
			expect(modelStreamChunk(event).event).toBe(event);
	});

	it("delivers each update with the message as it stood at that delta, though the provider has streamed on", async () => {
		const { streamFn, current } = provider();
		const config: AgentLoopConfig = { model, convertToLlm: (messages) => messages as never };
		const context = { messages: [], tools: [] };
		const delivered: AgentEvent[] = [];
		const run = new RunState(
			buildRunSpec("prompt", "initial", [], context, config),
			[],
			context,
			config,
			streamFn,
			new AbortController().signal,
			(event) => void delivered.push(event),
		);
		const chunks: Array<{ event: Record<string, unknown> }> = [];
		// The message as it stood when each event was forwarded: what its JSON copy carried.
		const atChunk: AssistantMessage[] = [];
		const chunk = (payload: unknown) => {
			// The port serializes each chunk as it is sent.
			chunks.push(copy(payload) as never);
			atChunk.push(copy(current()));
		};
		await modelStream(run, { signal: new AbortController().signal, chunk });
		// Every delta reaches the listeners only after the whole reply streamed: the provider is far ahead.
		for (const event of runtimeEvents(chunks)) await deliverRuntimeEvent(run, { event, ack: true });
		const updates = delivered.filter((event) => event.type === "message_update");
		expect(updates).toHaveLength(atChunk.length - 2);
		// What the listeners saw when every update carried its own JSON copy of the partial. Read after the last update
		// was delivered: a listener that keeps a message sees it unchanged by later deltas.
		const expected = atChunk.slice(1, -1);
		updates.forEach((update, index) => {
			if (update.type !== "message_update") return;
			expect(copy(update.message)).toEqual(expected[index]);
			expect(copy((update.assistantMessageEvent as { partial: unknown }).partial)).toEqual(expected[index]);
		});
		const deltas = chunks.filter((chunk) => String(chunk.event.type).endsWith("_delta"));
		expect(deltas).toHaveLength(6);
		expect(deltas.every((chunk) => !("partial" in chunk.event))).toBe(true);
	});
});

function burst(count: number, rich = false) {
	let providerSignal: AbortSignal | undefined;
	const config: AgentLoopConfig = { model, convertToLlm: () => [] };
	const context = { messages: [], tools: [] };
	const streamFn: StreamFn = (_model, _context, options) => {
		providerSignal = options?.signal;
		const stream = createAssistantMessageEventStream();
		const partial = {
			role: "assistant",
			content: [{ type: "text", text: "x" }],
			timestamp: 1,
			usage: { input: 0, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 1 },
			stopReason: "stop",
		} as AssistantMessage;
		stream.push({ type: "start", partial });
		for (let i = 0; i < count; i++) {
			if (rich && i % 3 === 2) stream.push({ type: "content_update", contentIndex: 0, partial });
			else stream.push({ type: "text_delta", contentIndex: 0, delta: "x", partial });
		}
		stream.push({ type: "done", reason: "stop", message: partial });
		return stream;
	};
	const run = new RunState(
		buildRunSpec("prompt", "initial", [], context, config),
		[],
		context,
		config,
		streamFn,
		new AbortController().signal,
		() => {},
	);
	return { run, signal: () => providerSignal };
}

it("bounds unread snapshots and wakes when the lane reports a skipped prefix", async () => {
	const { run } = burst(12);
	let sent = 0;
	const update = { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "x" } };
	const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
	const done = modelStream(
		run,
		{
			signal: new AbortController().signal,
			chunk: ({ event }) => {
				if ((event as { type: string }).type === "text_delta") sent++;
			},
		},
		4,
	);
	for (const expected of [4, 8, 12]) {
		await tick();
		expect(sent).toBe(expected);
		expect(run.streamingDeltas.length - run.streamingRead).toBe(4);
		await deliverRuntimeEvent(run, { ack: true, event: { ...update, laneSkipped: 3 } });
	}
	await done;
	expect(run.streamingDeltas.length).toBe(0);
});

it("cancelling just the port wakes a stalled producer and still returns the provider result", async () => {
	const { run, signal } = burst(100);
	const controller = new AbortController();
	let sent = 0;
	const done = modelStream(
		run,
		{
			signal: controller.signal,
			chunk: () => {
				sent++;
			},
		},
		4,
	);
	await new Promise<void>((resolve) => setImmediate(resolve));
	controller.abort();
	const reply = await done;
	expect(signal()?.aborted).toBe(true);
	expect(run.signal.aborted).toBe(false);
	expect(sent).toBe(5);
	expect(reply.normalized.text).toBe("x");
});

it("counts full content updates in the same window as lane skips without retaining another message", async () => {
	const { run } = burst(9, true);
	let sent = 0;
	let full: unknown;
	const done = modelStream(
		run,
		{
			signal: new AbortController().signal,
			chunk: ({ event }) => {
				const type = (event as { type: string }).type;
				if (type === "text_delta" || type === "content_update") sent++;
				if (type === "content_update") full = event;
			},
		},
		3,
	);
	for (const expected of [3, 6, 9]) {
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(sent).toBe(expected);
		expect(run.streamingDeltas.at(-1)).toEqual({ type: "content_update", contentIndex: 0 });
		await deliverRuntimeEvent(run, {
			ack: true,
			event: { type: "message_update", assistantMessageEvent: full, laneSkipped: 2 },
		});
	}
	await done;
	expect(run.streamingDeltas).toHaveLength(0);
});
