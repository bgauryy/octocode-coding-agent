import { describe, expect, it } from "vitest";
import { stream as anthropic } from "../src/api/anthropic-messages.ts";
import { stream as google } from "../src/api/google-generative-ai.ts";
import { stream as completions } from "../src/api/openai-completions.ts";
import { stream as responses } from "../src/api/openai-responses.ts";
import type { Api, AssistantMessageEventStream, Model } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

/**
 * Each adapter reads a provider's SSE body that arrives one event every 20 ms, and the text deltas it emits must come
 * out as the events arrive, not together when the body ends.
 */
const WORDS = 25;
const GAP_MS = 20;

const model = <T extends Api>(api: T, provider: string): Model<T> => ({
	api,
	provider,
	baseUrl: "https://proxy.invalid/v1",
	id: "test-model",
	name: "Test",
	reasoning: false,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 10000,
	maxTokens: 1000,
});
const context = normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: 0 }] });
const word = (index: number) => `w${index} `;

/** A response whose events arrive `GAP_MS` apart. */
function paced(events: unknown[]): Response {
	const encoder = new TextEncoder();
	let next = 0;
	return new Response(
		new ReadableStream<Uint8Array>({
			async pull(controller) {
				if (next >= events.length) return controller.close();
				if (next > 0) await new Promise((resolve) => setTimeout(resolve, GAP_MS));
				controller.enqueue(encoder.encode(`data: ${JSON.stringify(events[next++])}\n\n`));
			},
		}),
		{ headers: { "content-type": "text/event-stream" } },
	);
}

const range = Array.from({ length: WORDS }, (_, index) => index);
const usage = { input_tokens: 10, output_tokens: 2, total_tokens: 12 };

const anthropicEvents = [
	{
		type: "message_start",
		message: {
			id: "m",
			type: "message",
			role: "assistant",
			model: "test-model",
			content: [],
			stop_reason: null,
			stop_sequence: null,
			usage: { input_tokens: 10, output_tokens: 0 },
		},
	},
	{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
	...range.map((index) => ({
		type: "content_block_delta",
		index: 0,
		delta: { type: "text_delta", text: word(index) },
	})),
	{ type: "content_block_stop", index: 0 },
	{ type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 2 } },
	{ type: "message_stop" },
];

const all = range.map(word).join("");
const item = {
	type: "message",
	id: "msg_1",
	role: "assistant",
	status: "completed",
	content: [{ type: "output_text", text: all, annotations: [] }],
};
const responsesEvents = [
	{ type: "response.created", response: { id: "r", created_at: 1, model: "test-model" } },
	{ type: "response.output_item.added", output_index: 0, item: { ...item, status: "in_progress", content: [] } },
	...range.map((index) => ({
		type: "response.output_text.delta",
		item_id: "msg_1",
		output_index: 0,
		content_index: 0,
		delta: word(index),
	})),
	{ type: "response.output_item.done", output_index: 0, item },
	{
		type: "response.completed",
		response: { id: "r", created_at: 1, model: "test-model", status: "completed", output: [item], usage },
	},
];

const completionsEvents = [
	...range.map((index) => ({ id: "c", choices: [{ delta: { content: word(index) }, finish_reason: null }] })),
	{ id: "c", choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 10, completion_tokens: 2 } },
];

const googleEvents = [
	...range.map((index) => ({ candidates: [{ content: { role: "model", parts: [{ text: word(index) }] }, index: 0 }] })),
	{
		candidates: [{ content: { role: "model", parts: [{ text: "" }] }, finishReason: "STOP", index: 0 }],
		usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 2, totalTokenCount: 12 },
	},
];

/** When each text delta of `stream` arrived, in ms since the call. */
async function arrivals(stream: AssistantMessageEventStream, begin: number) {
	const times: number[] = [];
	let text = "";
	for await (const event of stream) {
		if (event.type === "text_delta") {
			times.push(performance.now() - begin);
			text += event.delta;
		}
		if (event.type === "error") throw new Error(event.error.errorMessage);
	}
	return { times, text };
}

describe("provider adapters emit text deltas as the provider's events arrive", () => {
	const cases: Array<[string, (fetch: typeof globalThis.fetch) => AssistantMessageEventStream]> = [
		[
			"anthropic-messages",
			(fetch) =>
				anthropic(model("anthropic-messages", "anthropic"), context, { apiKey: "k", cacheRetention: "none", fetch }),
		],
		["openai-responses", (fetch) => responses(model("openai-responses", "openai"), context, { apiKey: "k", fetch })],
		[
			"openai-completions",
			(fetch) => completions(model("openai-completions", "openai"), context, { apiKey: "k", fetch }),
		],
		[
			"google-generative-ai",
			(fetch) => google(model("google-generative-ai", "google"), context, { apiKey: "k", fetch }),
		],
	];
	const events: Record<string, unknown[]> = {
		"anthropic-messages": anthropicEvents,
		"openai-responses": responsesEvents,
		"openai-completions": completionsEvents,
		"google-generative-ai": googleEvents,
	};
	it.each(cases)(
		"%s",
		async (name, start) => {
			const begin = performance.now();
			const { times, text } = await arrivals(
				start(async () => paced(events[name])),
				begin,
			);
			const span = times.at(-1)! - times[0];
			// 25 events 20 ms apart last about 480 ms; buffering would put every delta at the end.
			expect(text).toBe(all);
			expect(times.length).toBeGreaterThanOrEqual(WORDS);
			expect(span).toBeGreaterThan((WORDS - 1) * GAP_MS * 0.8);
		},
		20_000,
	);
});
