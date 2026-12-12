import { setImmediate as tick } from "node:timers/promises";
import { streamWithDeltas } from "../src/providers/faux/stream.ts";
import { getEventListeners } from "node:events";
import { describe, expect, it } from "vitest";
import type { AssistantMessage, AssistantMessageEvent, TextContent } from "../src/types.ts";
import { createEmptyUsage } from "../src/utils/assistant-message.ts";
import { AssistantMessageEventStream } from "../src/utils/event-stream.ts";
import { copyAssistantSnapshot, StreamDelivery } from "../src/utils/stream-delivery.ts";

function message(): AssistantMessage {
	return {
		role: "assistant",
		api: "openai-completions",
		provider: "openai",
		model: "fixture",
		timestamp: 0,
		content: [],
		usage: createEmptyUsage(),
		stopReason: "stop",
	};
}

function capture(delivery: StreamDelivery, event: AssistantMessageEvent) {
	const published = delivery.publish(event);
	delivery.receive(published);
	if (!("partial" in published)) throw new Error("Expected partial");
	return copyAssistantSnapshot(published.partial);
}

describe("stream delivery", () => {
	it("counts each forwarded snapshot once, allows a held start and wakes pending reads on abort", async () => {
		const controller = new AbortController();
		const delivery = new StreamDelivery(1, controller.signal);
		const partial = message();
		const start = delivery.publish({ type: "start", partial });
		expect(delivery.pending).toBeUndefined();
		const stream = new AssistantMessageEventStream(delivery);
		partial.content.push({ type: "text", text: "a" });
		stream.push({ type: "text_start", contentIndex: 0, partial });
		const paused = delivery.pending;
		expect(paused).toBeDefined();
		expect(delivery.receive(start)).toBe(false);
		const event = (await stream[Symbol.asyncIterator]().next()).value;
		expect(delivery.receive({ ...event })).toBe(true);
		expect(delivery.receive(event)).toBe(false);
		await paused;
		expect(delivery.pending).toBeUndefined();
		stream.push({ type: "text_delta", contentIndex: 0, delta: "a", partial });
		const waiting = delivery.pending;
		expect(waiting).toBeDefined();
		controller.abort();
		await waiting;
		expect(delivery.pending).toBeUndefined();
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	});

	it("preserves each offline prefix for a delayed runtime reader across block boundaries", async () => {
		const { signal } = new AbortController();
		const delivery = new StreamDelivery(256, signal);
		const stream = new AssistantMessageEventStream(delivery);
		const target = message();
		target.content = Array.from({ length: 40 }, () => ({ type: "text", text: "abcdefgh" }));
		await streamWithDeltas(stream, target, 1, 1, undefined, signal);
		let deltas = 0;
		for await (const event of stream) {
			delivery.receive(event);
			if (event.type === "start") expect(event.partial.content).toEqual([]);
			if (event.type !== "text_delta") continue;
			expect(event.partial.content).toHaveLength(event.contentIndex + 1);
			expect(event.partial.content.at(-1)).toEqual({ type: "text", text: deltas++ % 2 === 0 ? "abcd" : "abcdefgh" });
		}
		delivery.close();
		expect(deltas).toBe(80);
	});

	it("allows cancellation during an unpaced offline burst without a runtime window", async () => {
		const controller = new AbortController();
		const stream = new AssistantMessageEventStream();
		const target = message();
		target.content = [{ type: "text", text: "abcd".repeat(4096) }];
		const abort = setImmediate(() => controller.abort());
		try {
			await streamWithDeltas(stream, target, 1, 1, undefined, controller.signal);
			const result = await stream.result();
			expect(result.stopReason).toBe("aborted");
			const block = result.content[0];
			expect(block?.type === "text" && block.text.length).toBeLessThan(4096 * 4);
		} finally {
			clearImmediate(abort);
		}
	});

	it("pauses the offline provider without prebuilding chunks and aborts its pacing timer", async () => {
		const controller = new AbortController();
		const delivery = new StreamDelivery(1, controller.signal);
		const stream = new AssistantMessageEventStream(delivery);
		const target = message();
		target.content = [{ type: "text", text: "abcdefgh" }];
		const done = streamWithDeltas(stream, target, 1, 1, 0.01, controller.signal);
		const iterator = stream[Symbol.asyncIterator]();
		expect((await iterator.next()).value.type).toBe("start");
		const first = (await iterator.next()).value;
		expect(first.type).toBe("text_start");
		expect(delivery.pending).toBeDefined();
		expect(delivery.receive(first)).toBe(true);
		await tick();
		controller.abort();
		await done;
		expect((await stream.result()).stopReason).toBe("aborted");
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
	});

	it("does not recopy the full prefix on append, echo, or interleaved updates", () => {
		const controller = new AbortController();
		const delivery = new StreamDelivery(4, controller.signal);
		const partial = message();
		const n = 4096;
		let reads = 0;
		const retained: AssistantMessage[] = [];
		for (let i = 0; i < n; i++) {
			partial.content.push({
				type: "text",
				get text() {
					reads++;
					return String(i);
				},
			});
			const event = capture(delivery, { type: "text_start", contentIndex: i, partial });
			if ([0, 31, 32, 1023, 1024, n - 1].includes(i)) retained.push(event);
		}
		for (let i = 0; i < n; i += 2) {
			partial.content[i] = { type: "text", text: "edited" };
			capture(delivery, { type: "content_update", contentIndex: i, partial });
		}
		const current = capture(delivery, { type: "text_delta", contentIndex: 1, delta: "1", partial });
		delivery.close();
		expect(getEventListeners(controller.signal, "abort")).toHaveLength(0);
		expect(reads).toBeLessThan(3 * n);
		expect(retained.map((m) => m.content.length)).toEqual([1, 32, 33, 1024, 1025, n]);
		expect(retained.at(-1)?.content).toEqual(Array.from({ length: n }, (_, i) => ({ type: "text", text: String(i) })));
		expect(current.content).toEqual(partial.content);
		expect(current.content).toBe(current.content);
		current.content[1] = { type: "text", text: "listener edit" };
		expect(retained.at(-1)?.content[1]).toEqual({ type: "text", text: "1" });
	});

	it("preserves earlier usage, tool arguments and annotations across late metadata and producer reuse", () => {
		const delivery = new StreamDelivery(2, new AbortController().signal);
		const partial = message();
		const text: TextContent = { type: "text", text: "cited", annotations: [] };
		const tool = { type: "toolCall" as const, id: "call", name: "example", arguments: { step: 1 } };
		partial.content = [text, tool, ...Array.from({ length: 10 }, () => ({ type: "text" as const, text: "" }))];
		const before = capture(delivery, { type: "toolcall_delta", delta: "1", contentIndex: 1, partial });
		text.annotations!.push({ type: "url_citation", url: "https://example.test" });
		delivery.invalidateContent();
		partial.usage.cost.total = 9;
		tool.arguments = { step: 2 };
		const updated = capture(delivery, { type: "toolcall_end", toolCall: tool, contentIndex: 1, partial });
		tool.arguments = { step: 3 };
		text.annotations!.length = 0;
		expect(before.usage.cost.total).toBe(0);
		expect(before.content[0]).toMatchObject({ annotations: [] });
		expect(before.content[1]).toMatchObject({ arguments: { step: 1 } });
		expect(updated.content[0]).toMatchObject({ annotations: [{ url: "https://example.test" }] });
		expect(updated.content[1]).toMatchObject({ arguments: { step: 2 } });
		const replacement = message();
		replacement.content = Array.from({ length: 12 }, () => ({ type: "text", text: "new" }));
		const fresh = capture(delivery, { type: "text_delta", contentIndex: 3, partial: replacement, delta: "new" });
		expect(fresh.content).toEqual(replacement.content);
		delivery.close();
	});
});
