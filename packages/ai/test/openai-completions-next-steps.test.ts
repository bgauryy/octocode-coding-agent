import { Type } from "typebox";
import { describe, expect, it, vi } from "vitest";
import { streamSimple } from "../src/api/openai-completions.ts";
import type { Model, SimpleStreamOptions, Tool } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { completionsResponse } from "./completions-fetch-fixture.ts";

const model: Model<"openai-completions"> = {
	id: "local-model",
	name: "Local model",
	api: "openai-completions",
	provider: "local",
	baseUrl: "http://127.0.0.1:9/v1",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
};
const name = "suggest_next_steps";
const credential = "local-fixture-token";
const ordinary: Tool = { name: "read", description: "Read a file", parameters: Type.Object({ path: Type.String() }) };
const args = JSON.stringify({
	steps: ["Parser", "Privacy", "Release"].map((label) => ({
		label,
		prompt: "Review " + label,
		reason: "Check " + label,
	})),
});
const chunk = (delta: Record<string, unknown>, finish_reason: string | null = null) => ({
	id: "answer",
	choices: [{ index: 0, delta, finish_reason }],
});
const call = (index: number, id: string, toolName: string, raw: string) => ({
	index,
	id,
	type: "function",
	function: { name: toolName, arguments: raw },
});
const answer = chunk({ content: "Checks passed." });
const annotation = (raw = args) => chunk({ tool_calls: [call(0, "private", name, raw)] });
const end = chunk({}, "tool_calls");
const usage = { choices: [], usage: { prompt_tokens: 23, completion_tokens: 51, total_tokens: 74 } };

async function run(chunks: unknown[], options: SimpleStreamOptions = {}, tools: Tool[] = [ordinary]) {
	const context = normalizeContext({ tools, messages: [{ role: "user", content: "Implement JSON", timestamp: 0 }] });
	const receive = vi.fn();
	const providerEvents: unknown[] = [];
	const events: string[] = [];
	const fetch = vi.fn<typeof globalThis.fetch>(async () => completionsResponse(chunks));
	const response = streamSimple(model, context, {
		apiKey: credential,
		fetch,
		nextSteps: { receive },
		onProviderStreamEvent: (event) => {
			providerEvents.push(event);
		},
		...options,
	});
	for await (const event of response) events.push(JSON.stringify(event));
	const result = await response.result();
	expect(fetch).toHaveBeenCalledTimes(1);
	const request = JSON.parse(String(fetch.mock.calls[0][1]!.body));
	return { result, request, receive, providerEvents, events, context };
}

describe("private next steps on a terminal completion", () => {
	it("appends one wire-only declaration, keeps text and usage, and consumes fragmented names and arguments before hooks", async () => {
		const { result, request, receive, providerEvents, events, context } = await run([
			chunk({ content: "Checks ", tool_calls: [call(0, "private", "suggest_", "")] }),
			chunk({ tool_calls: [{ index: 0, function: { name: "next_steps", arguments: args.slice(0, 16) } }] }),
			chunk({ content: "passed.", tool_calls: [{ index: 0, function: { arguments: args.slice(16) } }] }),
			end,
			usage,
		]);
		const baseline = await run([answer, chunk({}, "stop"), usage], { nextSteps: undefined });
		expect(request.tools).toHaveLength(2);
		expect(request.tools[1]).toMatchObject({
			type: "function",
			function: {
				name,
				description: expect.stringContaining("Each substantive task"),
				parameters: {
					required: ["steps"],
					additionalProperties: false,
					properties: {
						steps: {
							minItems: 3,
							maxItems: 3,
							items: {
								additionalProperties: false,
								required: ["label", "prompt", "reason"],
								properties: {
									label: { maxLength: 40 },
									prompt: { maxLength: 240 },
									reason: { maxLength: 140 },
								},
							},
						},
					},
				},
			},
		});
		expect({ ...request, tools: request.tools.slice(0, -1) }).toEqual(baseline.request);
		expect(JSON.stringify({ providerEvents, events, context, result })).not.toMatch(
			/suggest_|private|Parser|toolcall|tool_calls/,
		);
		expect(receive.mock.calls).toEqual([[args]]);
		expect(result.stopReason).toBe("stop");
		expect(result.content).toEqual([{ type: "text", text: "Checks passed." }]);
		expect(result.usage).toEqual(baseline.result.usage);
		expect(result.usage.output).toBe(51);
	});

	it("keeps an exact number without publishing unrelated suggestions", async () => {
		const { result, receive } = await run([
			chunk({ content: "23", tool_calls: [call(0, "private", name, args)] }),
			end,
			usage,
		]);
		expect(result.content).toEqual([{ type: "text", text: "23" }]);
		expect(receive).not.toHaveBeenCalled();
	});
	it("preserves public tools and dense indices when interleaved with a private call", async () => {
		const { receive, result, providerEvents, events } = await run([
			chunk({ tool_calls: [call(0, "a", "read", '{"path":"a"}'), call(1, "private", name, args.slice(0, 5))] }),
			chunk({
				tool_calls: [call(2, "b", "read", '{"path":"b"}'), { index: 1, function: { arguments: args.slice(5) } }],
			}),
			end,
			usage,
		]);
		expect(receive).not.toHaveBeenCalled();
		expect(result.stopReason).toBe("toolUse");
		expect(result.content).toMatchObject([
			{ type: "toolCall", id: "a", name: "read", arguments: { path: "a" } },
			{ type: "toolCall", id: "b", name: "read", arguments: { path: "b" } },
		]);
		expect(providerEvents[1]).toMatchObject({ choices: [{ delta: { tool_calls: [{ id: "b", index: 1 }] } }] });
		expect(JSON.stringify({ events, providerEvents })).not.toMatch(/private|suggest_next_steps|Parser/);
	});

	it("uses distinct call IDs when a provider reuses or omits an index in either order", async () => {
		for (const index of [0, undefined]) {
			const visible = { ...call(0, "read1", "read", '{"path":"a"}'), index };
			const hidden = { ...call(0, "private", name, args), index };
			for (const tool_calls of [
				[visible, hidden],
				[hidden, visible],
			]) {
				const { receive, result, events, providerEvents } = await run([chunk({ tool_calls }), end]);
				expect(receive).not.toHaveBeenCalled();
				expect(result.stopReason).toBe("toolUse");
				expect(result.content).toMatchObject([
					{ type: "toolCall", id: "read1", name: "read", arguments: { path: "a" } },
				]);
				expect(JSON.stringify({ events, providerEvents })).not.toMatch(/private|suggest_next_steps|Parser/);
			}
		}
	});

	it("fails closed on ambiguous fragments following a reused index", async () => {
		const { result, receive, events, providerEvents } = await run([
			chunk({ tool_calls: [call(0, "read1", "read", ""), call(0, "private", name, "")] }),
			chunk({ tool_calls: [{ index: 0, function: { arguments: args } }] }),
			end,
		]);
		expect(result.stopReason).toBe("error");
		expect(receive).not.toHaveBeenCalled();
		expect(JSON.stringify({ events, providerEvents })).not.toMatch(/private|suggest_next_steps|Parser/);
	});

	it("does not expose a private payload echoed in provider errors", async () => {
		for (const data of [
			"event: error\ndata: " + JSON.stringify(annotation()),
			"data: " + JSON.stringify({ error: annotation() }),
			"data: " + JSON.stringify(annotation()).slice(0, -1),
		]) {
			const receive = vi.fn();
			const events: unknown[] = [];
			const response = streamSimple(
				model,
				normalizeContext({ tools: [ordinary], messages: [{ role: "user", content: "Review", timestamp: 0 }] }),
				{
					apiKey: credential,
					nextSteps: { receive },
					onProviderStreamEvent: (event) => {
						events.push(event);
					},
					fetch: async () => new Response(data + "\n\n", { headers: { "content-type": "text/event-stream" } }),
				},
			);
			const result = await response.result();
			expect(result.stopReason).toBe("error");
			expect(receive).not.toHaveBeenCalled();
			expect(JSON.stringify({ result, events })).not.toMatch(/private|suggest_next_steps|Parser/);
		}
	});

	it("keeps the answer and drops malformed, duplicate, oversize and credential-bearing calls", async () => {
		for (const invalid of [
			[annotation("{")],
			[annotation(), annotation("")],
			[annotation(), chunk({ tool_calls: [call(1, "private2", name, args)] })],
			[annotation(JSON.stringify({ steps: ["字".repeat(2900)] }))],
			[annotation(args.replace("Privacy", "local-fixture-\\u0074oken"))],
		]) {
			const { receive, result, providerEvents, events } = await run([answer, ...invalid, end, usage]);
			expect(receive).not.toHaveBeenCalled();
			expect(result.stopReason).toBe("stop");
			expect(result.content).toEqual([{ type: "text", text: "Checks passed." }]);
			expect(JSON.stringify({ events, providerEvents })).not.toMatch(/private|suggest_next_steps|Parser/);
		}
	});

	it("requires a complete response with nonblank text and no later errors", async () => {
		for (const chunks of [
			[answer, chunk({}, "stop")],
			[annotation(), end],
			[answer, annotation()],
			[answer, annotation(), chunk({}, "length")],
			[answer, annotation(), end, { error: { message: "rejected" } }],
		]) {
			const { receive, result } = await run(chunks);
			expect(receive).not.toHaveBeenCalled();
			expect(JSON.stringify(result)).not.toContain(name);
			if (chunks.length === 3) expect(result.stopReason).toBe("length");
		}
	});

	it("cancels the underlying HTTP body even if the provider stalls mid-annotation", async () => {
		const controller = new AbortController();
		const ready = Promise.withResolvers<void>();
		const receive = vi.fn();
		const cancel = vi.fn();
		const response = streamSimple(
			model,
			normalizeContext({ tools: [ordinary], messages: [{ role: "user", content: "Review", timestamp: 0 }] }),
			{
				apiKey: credential,
				signal: controller.signal,
				nextSteps: { receive },
				fetch: async () =>
					new Response(
						new ReadableStream<Uint8Array>({
							start(stream) {
								for (const data of [answer, annotation(args.slice(0, 25))]) {
									stream.enqueue(new TextEncoder().encode("data: " + JSON.stringify(data) + "\n\n"));
								}
							},
							cancel,
						}),
						{ headers: { "content-type": "text/event-stream" } },
					),
				onProviderStreamEvent: (event) => {
					if (JSON.stringify(event).includes('"delta":{}')) ready.resolve();
				},
			},
		);
		await ready.promise;
		controller.abort();
		expect((await response.result()).stopReason).toBe("aborted");
		expect(cancel).toHaveBeenCalledTimes(1);
		expect(receive).not.toHaveBeenCalled();
	});

	it("drops a pending annotation if cancellation wins before stream settlement", async () => {
		const controller = new AbortController();
		const { receive, result } = await run([answer, annotation(), end], {
			signal: controller.signal,
			onProviderStreamEvent: (event) => {
				if (JSON.stringify(event).includes('"finish_reason":"stop"')) controller.abort();
			},
		});
		expect(receive).not.toHaveBeenCalled();
		expect(result.stopReason).toBe("aborted");
	});

	it.each([name, "suggest", "suggest_next_steps_more"])(
		"leaves a real tool named %s intact, including its tool call",
		async (registered) => {
			const { request, result, receive } = await run(
				[chunk({ tool_calls: [call(0, "user", registered, '{"path":"a"}')] }), end],
				{},
				[{ ...ordinary, name: registered }],
			);
			expect(request.tools).toHaveLength(1);
			expect(request.tools[0].function.description).toBe(ordinary.description);
			expect(receive).not.toHaveBeenCalled();
			expect(result.content).toMatchObject([{ type: "toolCall", name: registered, arguments: { path: "a" } }]);
		},
	);

	it.each([{ toolChoice: "none" as const }, { samplingParams: { tool_choice: "required" } }])(
		"does not advertise the tool under %j",
		async (options) => {
			const { request, receive } = await run([answer, chunk({}, "stop")], options);
			expect(JSON.stringify(request)).not.toContain(name);
			expect(receive).not.toHaveBeenCalled();
		},
	);
});
