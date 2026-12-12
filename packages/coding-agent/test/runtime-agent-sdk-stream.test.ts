import { setImmediate as tick } from "node:timers/promises";
import type { AgentLoopConfig, StreamFn } from "@octocodeai/octocode-agent-core";
import { createAssistantMessageEventStream, lazyStream, type Model } from "@octocodeai/octocode-ai";
import { createPendingAssistantMessage } from "@octocodeai/octocode-ai/utils/assistant-message";
import { getBuiltinModel } from "@octocodeai/octocode-ai/providers/all";
import { describe, expect, it } from "vitest";
import { streamSimple } from "../../ai/src/api/openai-completions.ts";
import { withRequestTrace } from "../src/core/agent-session/request-trace.ts";
import { ModelRuntime } from "../src/core/model-runtime.ts";
import { deliverRuntimeEvent } from "../src/core/runtime-agent/event-port.ts";
import { buildRunSpec, RunState } from "../src/core/runtime-agent/index.ts";
import { modelStream } from "../src/core/runtime-agent/turn-ports.ts";

const model = { ...getBuiltinModel("openai", "gpt-4o-mini"), api: "openai-completions" } as Model<"openai-completions">;
const config: AgentLoopConfig = { model, convertToLlm: () => [{ role: "user", content: "hello", timestamp: 1 }] };
const context = { messages: [], tools: [] };
const encoder = new TextEncoder();
const count = 1024;
const limit = 32;

async function replay(mode: "drain" | "abort" | "drop") {
	let pulls = 0;
	let cancelled = 0;
	let sent = 0;
	let delivered = 0;
	let expected = "";
	let wrong = 0;
	const fetch: typeof globalThis.fetch = async () =>
		new Response(
			new ReadableStream({
				pull(controller) {
					const more = pulls < count;
					const delta = more ? { content: `chunk${++pulls}.` } : {};
					const data = { choices: [{ index: 0, delta, finish_reason: more ? null : "stop" }] };
					controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
					if (!more) controller.close();
				},
				cancel() {
					cancelled++;
				},
			}),
			{ headers: { "content-type": "text/event-stream" } },
		);
	const streamFn: StreamFn = (_, input, options) =>
		withRequestTrace({ ...options, apiKey: "fixture", fetch }, (opts) =>
			lazyStream(model, async () => streamSimple(model, input, opts), {}, opts.signal),
		);
	const controller = new AbortController();
	const run = new RunState(
		buildRunSpec("prompt", "initial", [], context, config),
		[],
		context,
		config,
		streamFn,
		controller.signal,
		(event) => {
			if (event.type !== "message_update" || event.assistantMessageEvent.type !== "text_delta") return;
			expected += `chunk${++delivered}.`;
			const block = event.message.role === "assistant" ? event.message.content[0] : undefined;
			if (block?.type !== "text" || block.text !== expected) wrong++;
		},
	);
	const paused: Array<() => void> = [];
	let hold = true;
	const full = Promise.withResolvers<void>();
	const done = modelStream(
		run,
		{
			signal: controller.signal,
			chunk: ({ event }) => {
				const type = (event as { type: string }).type;
				if (type === "start" || type === "done" || type === "error") return;
				if (++sent === limit) full.resolve();
				if (mode === "drop" && sent > limit) return false;
				const echo = () => {
					void deliverRuntimeEvent(run, {
						event: { type: "message_update", assistantMessageEvent: event },
						ack: false,
					});
				};
				if (hold) paused.push(echo);
				else setImmediate(echo);
			},
		},
		limit,
	);
	try {
		await Promise.race([done, full.promise]);
		await tick();
		await tick();
		expect(sent).toBe(limit);
		expect(pulls).toBeLessThan(count / 2);
		hold = false;
		if (mode === "abort") controller.abort();
		else for (const echo of paused) echo();
		const reply = await done;
		await tick();
		await run.drainEvents();
		if (mode === "drain") {
			expect(reply.normalized.text).toBe(expected);
			expect(delivered).toBe(count);
			expect(wrong).toBe(0);
			expect(cancelled).toBe(0);
		} else {
			expect(reply.message).toMatchObject({ stopReason: "aborted" });
			expect(cancelled).toBe(1);
			expect(pulls).toBeLessThan(count);
			expect(run.signal.aborted).toBe(mode === "abort");
		}
	} finally {
		controller.abort();
		await done;
	}
}

describe("runtime SDK stream delivery", () => {
	it("pauses the HTTP source through tracing and lazy forwarding and restores each exact prefix", () =>
		replay("drain"));
	it("cancels a paused HTTP source on user abort", () => replay("abort"));
	it("stops reading when the port drops a chunk without aborting the run", () => replay("drop"));
	it("releases buffered and future events for a completion that only reads the result", async () => {
		const stream = createAssistantMessageEventStream();
		const partial = createPendingAssistantMessage(model);
		stream.push({ type: "start", partial });
		const runtime = { streamSimple: () => stream } as unknown as ModelRuntime;
		const done = ModelRuntime.prototype.completeSimple.call(runtime, model, context);
		stream.push({ type: "text_delta", delta: "abc", partial, contentIndex: 0 });
		partial.stopReason = "stop";
		stream.push({ type: "done", reason: "stop", message: partial });
		expect(await done).toBe(partial);
		expect((await stream[Symbol.asyncIterator]().next()).done).toBe(true);
	});
});
