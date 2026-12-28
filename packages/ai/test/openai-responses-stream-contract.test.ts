import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { stream as streamAzure } from "../src/api/azure-openai-responses.ts";
import { stream as streamOpenAI } from "../src/api/openai-responses.ts";
import { responsesMessages } from "../src/api/ai-sdk/responses-messages.ts";
import { isRetryableAssistantError } from "../src/utils/retry-classes.ts";
import type { AssistantMessage, AssistantMessageEvent, Model, Tool, ToolCall } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";
import { replayedResponsesInput } from "./capture-responses-payload.ts";

type Wire = Record<string, unknown>;

const model: Model<"openai-responses"> = {
	id: "gpt-5.4",
	name: "GPT-5.4",
	api: "openai-responses",
	provider: "openai",
	baseUrl: "https://api.openai.com/v1",
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 400000,
	maxTokens: 128000,
};
const azureModel: Model<"azure-openai-responses"> = {
	...model,
	api: "azure-openai-responses",
	provider: "azure",
	baseUrl: "https://example.invalid/openai/v1",
};
const grammarModel: Model<"openai-responses"> = { ...model, compat: { supportsOpenAIGrammarTools: true } };
const grammarTool: Tool = {
	name: "query",
	description: "Query",
	parameters: Type.Object({ input: Type.String() }, { additionalProperties: false }),
	constrainedSampling: { type: "grammar", variants: { openai_regex: "[a-z]+" } },
};
const userContext = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] });

function sse(events: readonly Wire[]): Response {
	return new Response(events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

async function run(
	events: readonly Wire[],
	target: Model<"openai-responses"> | Model<"azure-openai-responses"> = model,
	context = userContext,
): Promise<{ result: AssistantMessage; seen: AssistantMessageEvent[] }> {
	const options = { apiKey: "sk-test", fetch: async () => sse(events) };
	const stream =
		target.api === "azure-openai-responses"
			? streamAzure(target, context, options)
			: streamOpenAI(target, context, options);
	const seen: AssistantMessageEvent[] = [];
	for await (const event of stream) seen.push(event);
	return { result: await stream.result(), seen };
}

const functionCall = (extra: Wire = {}, args = '{"value":"hello"}') => ({
	type: "function_call",
	id: "fc_test",
	call_id: "call_test",
	name: "lookup",
	arguments: args,
	status: "completed",
	...extra,
});

const completed = (response: Wire = {}): Wire => ({
	type: "response.completed",
	response: { id: "resp_test", status: "completed", ...response },
});

function toolCallOf(result: AssistantMessage): ToolCall {
	const block = result.content[0];
	if (!block || block.type !== "toolCall") throw new Error("Expected toolCall block");
	return block;
}

describe("Responses stream: tool-call namespaces", () => {
	it("round-trips a function namespace received only on output_item.done", async () => {
		const { result } = await run([
			{ type: "response.output_item.added", output_index: 0, item: functionCall({}, "") },
			{ type: "response.output_item.done", output_index: 0, item: functionCall({ namespace: "dynamic_tools" }) },
			completed(),
		]);
		expect(result.errorMessage).toBeUndefined();
		expect(toolCallOf(result)).toMatchObject({
			id: "call_test|fc_test",
			name: "lookup",
			arguments: { value: "hello" },
			namespace: "dynamic_tools",
		});
		const replayed = (await replayedResponsesInput(model, normalizeContext({ messages: [result] }))).find(
			(item) => item.type === "function_call",
		);
		expect(replayed).toMatchObject({
			type: "function_call",
			id: "fc_test",
			call_id: "call_test",
			name: "lookup",
			arguments: '{"value":"hello"}',
			namespace: "dynamic_tools",
		});
	});

	it("round-trips a custom-tool namespace received only on output_item.done", async () => {
		const custom = (extra: Wire = {}, input = "hello") => ({
			type: "custom_tool_call",
			id: "ctc_test",
			call_id: "call_test",
			name: "query",
			input,
			status: "completed",
			...extra,
		});
		const context = normalizeContext({
			messages: [{ role: "user", content: "hi", timestamp: 0 }],
			tools: [grammarTool],
		});
		const { result } = await run(
			[
				{ type: "response.output_item.added", output_index: 0, item: custom({}, "") },
				{ type: "response.output_item.done", output_index: 0, item: custom({ namespace: "dynamic_tools" }) },
				completed(),
			],
			grammarModel,
			context,
		);
		expect(result.errorMessage).toBeUndefined();
		expect(toolCallOf(result)).toMatchObject({
			id: "call_test|ctc_test",
			name: "query",
			arguments: { input: "hello" },
			namespace: "dynamic_tools",
		});
		const replayed = (
			await replayedResponsesInput(grammarModel, normalizeContext({ messages: [result], tools: [grammarTool] }))
		).find((item) => item.type === "custom_tool_call");
		expect(replayed).toMatchObject({
			type: "custom_tool_call",
			id: "ctc_test",
			call_id: "call_test",
			name: "query",
			input: "hello",
			namespace: "dynamic_tools",
		});
	});

	it("drops namespaces when the target cannot replay their load items, and adds none to plain calls", async () => {
		const output = {
			...(await run([completed()])).result,
			content: [
				{ type: "toolCall", id: "call_function|fc_test", name: "lookup", arguments: {}, namespace: "dynamic_tools" },
				{
					type: "toolCall",
					id: "call_custom|ctc_test",
					name: "query",
					arguments: { input: "x" },
					namespace: "dynamic_tools",
				},
			],
		} as AssistantMessage;
		for (const target of [
			{ ...grammarModel, id: "gpt-5.2" },
			{ ...grammarModel, provider: "azure" },
		]) {
			const replayed = await replayedResponsesInput(
				target,
				normalizeContext({ messages: [output], tools: [grammarTool] }),
			);
			for (const type of ["function_call", "custom_tool_call"]) {
				const item = replayed.find((entry) => entry.type === type);
				expect(item).toBeDefined();
				expect(item).not.toHaveProperty("namespace");
			}
		}
		const plain = await run([
			{ type: "response.output_item.done", output_index: 0, item: functionCall() },
			completed(),
		]);
		expect(toolCallOf(plain.result)).not.toHaveProperty("namespace");
		expect(plain.result).not.toHaveProperty("errorMessage");
	});
});

describe("Responses stream: reasoning replay (Azure)", () => {
	const reasoning = (extra: Wire = {}) => ({ type: "reasoning", id: "rs_done", summary: [], ...extra });
	const events = (done: Wire, final: Wire): Wire[] => [
		{ type: "response.output_item.added", output_index: 0, item: reasoning({ id: String(done.id) }) },
		{ type: "response.output_item.done", output_index: 0, item: done },
		completed({ output: [final] }),
	];
	function replayedReasoning(result: AssistantMessage) {
		const context = normalizeContext({
			messages: [
				{ role: "user", content: "first", timestamp: 1 },
				result,
				{ role: "user", content: "follow-up", timestamp: 2 },
			],
		});
		const parts = responsesMessages(azureModel, context, {}).messages.flatMap((message) =>
			message.role === "assistant" && Array.isArray(message.content) ? message.content : [],
		);
		return parts.find((item) => item.type === "reasoning")?.providerOptions?.openai;
	}

	it("preserves existing encrypted_content from output_item.done", async () => {
		const { result } = await run(
			events(reasoning({ encrypted_content: "from-done" }), reasoning({ encrypted_content: "from-completed" })),
			azureModel,
		);
		expect(replayedReasoning(result)).toMatchObject({ itemId: "rs_done", reasoningEncryptedContent: "from-done" });
	});

	it("fills encrypted_content when output_item.done omitted it", async () => {
		const { result } = await run(
			events(reasoning({ id: "rs_missing" }), reasoning({ id: "rs_missing", encrypted_content: "from-completed" })),
			azureModel,
		);
		expect(replayedReasoning(result)).toMatchObject({
			itemId: "rs_missing",
			reasoningEncryptedContent: "from-completed",
		});
	});
});

describe("Responses stream: tool-call arguments", () => {
	const callEvents = (args: string): Wire[] => [
		{ type: "response.output_item.added", output_index: 0, item: functionCall({ name: "edit" }, "") },
		{
			type: "response.function_call_arguments.delta",
			item_id: "fc_test",
			output_index: 0,
			delta: '{"path":"README.md"',
		},
		{
			type: "response.function_call_arguments.delta",
			item_id: "fc_test",
			output_index: 0,
			delta: ',"content":"updated"}',
		},
		{ type: "response.function_call_arguments.done", item_id: "fc_test", output_index: 0, arguments: args },
		{ type: "response.output_item.done", output_index: 0, item: functionCall({ name: "edit" }, args) },
		completed(),
	];

	it("persists a tool call without partialJson", async () => {
		const { result, seen } = await run(callEvents('{"path":"README.md","content":"updated"}'));
		const call = toolCallOf(result);
		expect(result.content).toHaveLength(1);
		expect(call.arguments).toEqual({ path: "README.md", content: "updated" });
		expect("partialJson" in call).toBe(false);
		const end = seen.find((event) => event.type === "toolcall_end");
		if (!end || end.type !== "toolcall_end") throw new Error("Expected toolcall_end");
		expect("partialJson" in end.toolCall).toBe(false);
		expect(end.toolCall).toMatchObject({ arguments: call.arguments });
	});

	it("marks malformed final arguments instead of keeping the parsed prefix", async () => {
		const bad = '{"path":"README.md","content":"updated","mode":.5}';
		const { result } = await run(callEvents(bad));
		const call = toolCallOf(result);
		expect(call.arguments).toEqual({});
		expect(call.argumentsError?.endsWith(`Received arguments:\n${bad}`)).toBe(true);
	});
});

describe("Responses stream: terminal events", () => {
	const message = (phase: string, status = "completed") => ({
		type: "message",
		id: "msg_phase",
		role: "assistant",
		status,
		content: status === "completed" ? [{ type: "output_text", text: "answer", annotations: [] }] : [],
		phase,
	});
	const incomplete = (reason: string, usage?: Wire): Wire => ({
		type: "response.incomplete",
		response: {
			id: "resp_incomplete",
			status: "incomplete",
			incomplete_details: { reason },
			...(usage ? { usage } : {}),
		},
	});

	it("rejects a stream that ends before a terminal response event", async () => {
		const { result, seen } = await run([
			{ type: "response.created", response: { id: "resp_early" } },
			{ type: "response.output_item.added", output_index: 0, item: { type: "reasoning", id: "rs_1", summary: [] } },
			{
				type: "response.reasoning_text.delta",
				output_index: 0,
				content_index: 0,
				item_id: "rs_1",
				delta: "partial reasoning",
			},
		]);
		expect(seen.at(-1)?.type).toBe("error");
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe("OpenAI Responses stream ended before a terminal response event");
	});

	it("rejects a completed stream whose tool call never received output_item.done", async () => {
		const { result } = await run([
			{
				type: "response.output_item.added",
				output_index: 0,
				item: { ...functionCall({ id: "fc_1", call_id: "call_1", name: "bash" }, "") },
			},
			{
				type: "response.function_call_arguments.delta",
				output_index: 0,
				item_id: "fc_1",
				delta: '{"command":"rm -rf /tmp/build',
			},
			completed(),
		]);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe(
			"OpenAI Responses stream completed with an unfinished tool call: bash (call_1|fc_1)",
		);
	});

	// llama.cpp omits output_index from every event and sends both done events after all deltas.
	it("rejects parallel tool calls without output_index instead of running mixed-up calls", async () => {
		const call = (n: string, args = "") => functionCall({ id: `fc_${n}`, call_id: `call_${n}`, name: "bash" }, args);
		const { result } = await run([
			{ type: "response.output_item.added", item: call("a") },
			{ type: "response.function_call_arguments.delta", item_id: "fc_a", delta: '{"command":"echo a"}' },
			{ type: "response.output_item.added", item: call("b") },
			{ type: "response.function_call_arguments.delta", item_id: "fc_b", delta: '{"command":"echo b"}' },
			{ type: "response.output_item.done", item: call("a", '{"command":"echo a"}') },
			{ type: "response.output_item.done", item: call("b", '{"command":"echo b"}') },
			completed(),
		]);
		// The SDK's event schema requires output_index, so the stream is rejected before any call can run.
		expect(result.stopReason).toBe("error");
		expect(result.content.filter((block) => block.type === "toolCall")).toHaveLength(0);
	});

	// The live path publishes no provisional stop (partials are one mutable object): the terminal event decides.
	it.each([
		{ phases: ["commentary", "commentary"], status: "completed", expected: "stop" },
		{ phases: ["final_answer", "final_answer"], status: "completed", expected: "stop" },
		{ phases: ["commentary", "final_answer"], status: "completed", expected: "stop" },
		{ phases: ["final_answer", "final_answer"], status: "incomplete", expected: "length" },
	] as const)(
		"settles the stop reason $expected from the terminal event for phases $phases ($status)",
		async ({ phases, status, expected }) => {
			const { result, seen } = await run([
				{ type: "response.output_item.added", output_index: 0, item: message(phases[0], "in_progress") },
				{ type: "response.output_item.done", output_index: 0, item: message(phases[1]) },
				status === "completed" ? completed() : incomplete("max_output_tokens"),
			]);
			expect(seen.at(-1)?.type).toBe("done");
			expect(result.stopReason).toBe(expected);
		},
	);

	it("finalizes completed as stop with cache read and write usage", async () => {
		const { result } = await run([
			completed({
				usage: {
					input_tokens: 20,
					output_tokens: 7,
					total_tokens: 27,
					input_tokens_details: { cached_tokens: 2, cache_write_tokens: 3 },
				},
			}),
		]);
		expect(result).toMatchObject({ responseId: "resp_test", stopReason: "stop", rawStopReason: "completed" });
		expect(result.usage).toMatchObject({ input: 15, output: 7, cacheRead: 2, cacheWrite: 3, totalTokens: 27 });
	});

	it("finalizes incomplete as a length stop", async () => {
		const { result } = await run([
			incomplete("max_output_tokens", {
				input_tokens: 30,
				output_tokens: 12,
				total_tokens: 42,
				input_tokens_details: { cached_tokens: 5 },
			}),
		]);
		expect(result).toMatchObject({
			responseId: "resp_incomplete",
			stopReason: "length",
			rawStopReason: "incomplete.max_output_tokens",
		});
		expect(result.usage).toMatchObject({ input: 25, output: 12, cacheRead: 5, cacheWrite: 0, totalTokens: 42 });
	});

	it.each(["content_filter", "max_time_limit"])("finalizes incomplete %s as a non-retryable error", async (reason) => {
		const { result } = await run([incomplete(reason)]);
		expect(result.stopReason).toBe("error");
		expect(result.rawStopReason).toBe(`incomplete.${reason}`);
		expect(result.errorMessage).toContain(reason);
		expect(isRetryableAssistantError(result)).toBe(false);
	});

	it("rejects a failed response with the provider error and keeps its usage", async () => {
		const priced = { ...model, cost: { input: 1, output: 2, cacheRead: 0.5, cacheWrite: 0 } };
		const { result } = await run(
			[
				{ type: "response.created", response: { id: "resp_failed" } },
				{
					type: "response.failed",
					response: {
						id: "resp_failed",
						status: "failed",
						error: { code: "server_error", message: "boom" },
						usage: {
							input_tokens: 30,
							output_tokens: 12,
							total_tokens: 42,
							input_tokens_details: { cached_tokens: 5 },
							output_tokens_details: { reasoning_tokens: 4 },
						},
					},
				},
			],
			priced,
		);
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("server_error: boom");
		expect(result.rawStopReason).toBe("failed");
		expect(result.usage).toMatchObject({ input: 25, output: 12, cacheRead: 5, reasoning: 4, totalTokens: 42 });
		expect(result.usage.lowerBound).toBeUndefined();
		expect(result.usage.cost.total).toBeGreaterThan(0);
	});
});

describe("Responses stream: rich output", () => {
	const items = [
		{
			type: "message",
			id: "m1",
			role: "assistant",
			status: "completed",
			content: [
				{ type: "output_text", text: "Prefix ", annotations: [] },
				{
					type: "output_text",
					text: "source",
					annotations: [
						{
							type: "url_citation",
							url: "https://example.invalid/source",
							title: "Source",
							start_index: 0,
							end_index: 6,
						},
					],
				},
			],
		},
		{ type: "image_generation_call", id: "image1", result: "aW1hZ2U=", output_format: "webp", status: "completed" },
		{ type: "web_search_call", id: "search1", status: "completed", action: { type: "search", query: "source" } },
	];

	it("preserves ordered citations, generated images, and native search output", async () => {
		const wire: Wire[] = items.flatMap((item, output_index) => [
			{ type: "response.output_item.added", output_index, item },
			{ type: "response.output_item.done", output_index, item },
		]);
		const { result, seen } = await run([...wire, completed({ output: items })]);
		expect(result.errorMessage).toBeUndefined();
		expect(result.content).toMatchObject([
			{
				type: "text",
				text: "Prefix source",
				annotations: [{ url: "https://example.invalid/source", startIndex: 7, endIndex: 13 }],
			},
			{ type: "image", data: "aW1hZ2U=", mimeType: "image/webp" },
			{ type: "text", text: expect.stringContaining('"query": "source"') },
		]);
		expect(seen.some((frame) => frame.type === "content_update" && frame.contentIndex === 1)).toBe(true);
		expect(JSON.parse(JSON.stringify(result)).content).toEqual(result.content);
	});

	it("retains image results supplied only in the terminal response", async () => {
		const item = { type: "image_generation_call", id: "image2", result: "cG5n", status: "completed" };
		const { result } = await run([completed({ output: [item] })]);
		expect(result.content).toEqual([{ type: "image", data: "cG5n", mimeType: "image/png" }]);
	});
});

describe("Responses stream: usage of a dropped stream", () => {
	it("is a lower bound when the connection drops before the terminal event", async () => {
		const encoder = new TextEncoder();
		const body = new ReadableStream<Uint8Array>({
			start(controller) {
				controller.enqueue(
					encoder.encode(`data: ${JSON.stringify({ type: "response.created", response: { id: "r1" } })}\n\n`),
				);
				controller.error(new Error("terminated"));
			},
		});
		const stream = streamOpenAI(model, userContext, {
			apiKey: "sk-test",
			fetch: async () => new Response(body, { headers: { "content-type": "text/event-stream" } }),
		});
		const result = await stream.result();
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toContain("terminated");
		expect(result.usage.lowerBound).toBe(true);
	});

	it("is complete after the terminal event", async () => {
		const { result } = await run([
			{ type: "response.created", response: { id: "r1" } },
			completed({ output: [], usage: { input_tokens: 10, output_tokens: 5, total_tokens: 15 } }),
		]);
		expect(result.usage.output).toBe(5);
		expect(result.usage.lowerBound).toBeUndefined();
	});
});
