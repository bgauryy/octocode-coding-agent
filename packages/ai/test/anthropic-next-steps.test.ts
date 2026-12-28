import { Type } from "typebox";
import { expect, it, vi } from "vitest";
import { AnthropicNextSteps } from "../src/api/ai-sdk/anthropic-next-steps.ts";
import { hasNextStepsAnswer } from "../src/api/ai-sdk/next-steps.ts";
import { streamSimple } from "../src/api/anthropic-messages.ts";
import type { Model, SimpleStreamOptions } from "../src/types.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model: Model<"anthropic-messages"> = {
	id: "claude-opus-5-6",
	name: "Test",
	api: "anthropic-messages",
	provider: "custom",
	baseUrl: "http://127.0.0.1:9",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 100000,
	maxTokens: 4096,
};
const name = "suggest_next_steps";
const raw = JSON.stringify({
	steps: ["Parse", "Review", "Migrate"].map((label) => ({
		label,
		reason: "Because " + label,
		prompt: "Please " + label,
	})),
});
const text = [
	{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
	{ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Checks passed." } },
	{ type: "content_block_stop", index: 0 },
];
function call(index: number, value = raw, tool = name) {
	return [
		{
			type: "content_block_start",
			index,
			content_block: { type: "tool_use", name: tool, id: "call_" + index, input: {} },
		},
		...[value.slice(0, 10), value.slice(10)].map((partial_json) => ({
			type: "content_block_delta",
			index,
			delta: { type: "input_json_delta", partial_json },
		})),
		{ type: "content_block_stop", index },
	];
}
async function run(frames: unknown[], stop = "tool_use", options: SimpleStreamOptions = {}, toolName = "read") {
	const receive = vi.fn();
	const observed: unknown[] = [];
	const data = [
		{
			type: "message_start",
			message: {
				id: "msg_1",
				model: model.id,
				role: "assistant",
				type: "message",
				content: [],
				usage: { input_tokens: 13, output_tokens: 0 },
			},
		},
		...frames,
		{ type: "message_delta", delta: { stop_reason: stop }, usage: { output_tokens: 56 } },
		{ type: "message_stop" },
	]
		.map((frame) => "event: " + (frame as { type: string }).type + "\ndata: " + JSON.stringify(frame) + "\n\n")
		.join("");
	const fetch = vi.fn<typeof globalThis.fetch>(
		async () => new Response(data, { headers: { "content-type": "text/event-stream" } }),
	);
	const context = normalizeContext({
		systemPrompt: "Keep this system message.",
		tools: [{ name: toolName, description: "Read", parameters: Type.Object({ path: Type.String() }) }],
		messages: [{ role: "user", content: "Review", timestamp: 0 }],
	});
	const history = structuredClone(context.messages);
	const stream = streamSimple(model, context, {
		apiKey: "fixture-key",
		nextSteps: { receive },
		fetch,
		onProviderStreamEvent(event) {
			observed.push(event);
		},
		...options,
	});
	for await (const event of stream) observed.push(event);
	const output = await stream.result();
	expect(fetch).toHaveBeenCalledTimes(1);
	expect(context.messages).toEqual(history);
	const payload = JSON.parse(String(fetch.mock.calls[0][1]?.body)) as {
		tools: { name: string; description: string }[];
		system: { text: string }[];
		messages: unknown[];
	};
	return {
		output,
		receive,
		observed: JSON.stringify(observed),
		tools: payload.tools,
		system: payload.system,
		messages: payload.messages,
	};
}
it("places one terminal reminder after the cached user text even with a trailing effort update", () => {
	const content = [{ type: "text", text: "Review", cache_control: { type: "ephemeral" } }];
	const update = { role: "system", content: [] };
	const body = {
		tools: [{ name: "read" }],
		messages: [{ role: "user", content }, { role: "assistant", content: [] }, { role: "user", content }, update],
	};
	const options = { nextSteps: { receive: vi.fn() } };
	expect(AnthropicNextSteps.attach(body, options, [])).toBeDefined();
	expect(AnthropicNextSteps.attach(body, options, [])).toBeUndefined();
	expect(body.messages).toEqual([
		{ role: "user", content },
		{ role: "assistant", content: [] },
		{ role: "user", content: [...content, { type: "text", text: expect.stringContaining(name) }] },
		update,
	]);
	expect(content).toHaveLength(1);
});
it("leaves text-only replies alone without retrying for suggestions", async () => {
	const result = await run(text, "end_turn");
	expect(result.receive).not.toHaveBeenCalled();
	expect(result.output.content).toMatchObject([{ type: "text", text: "Checks passed." }]);
	expect(result.system.at(-1)?.text).toContain("Each substantive task");
	expect(JSON.stringify(result.messages)).toContain(name);
});
it("ignores reasoning when measuring a one-word reply and combines split text", () => {
	expect(
		hasNextStepsAnswer({
			content: [
				{ type: "thinking", thinking: "A long internal reasoning block" },
				{ type: "text", text: "   READY   " },
			],
		}),
	).toBe(false);
	expect(
		hasNextStepsAnswer({
			content: [
				{ type: "text", text: "Checks " },
				{ type: "text", text: "passed." },
			],
		}),
	).toBe(true);
});
it("suppresses an unsolicited call after an acknowledgement", async () => {
	const result = await run([
		text[0],
		{ ...text[1], delta: { type: "text_delta", text: "READY" } },
		text[2],
		...call(1),
	]);
	expect(result.receive).not.toHaveBeenCalled();
	expect(result.output.content).toMatchObject([{ type: "text", text: "READY" }]);
});
it("isolates fragmented private blocks ahead of raw events and leaves only a completed answer", async () => {
	const result = await run([...text, ...call(1)]);
	expect(result.tools.map((t) => t.name)).toEqual(["read", name]);
	expect(result.system.map((part) => part.text)).toEqual(["Keep this system message.", expect.stringContaining(name)]);
	expect(result.receive).toHaveBeenCalledExactlyOnceWith(raw);
	expect(result.output.stopReason).toBe("stop");
	expect(result.output.usage.output).toBe(56);
	expect(result.output.content).toMatchObject([{ type: "text", text: "Checks passed." }]);
	expect(result.observed).not.toContain(name);
	expect(result.observed).not.toContain("Please Parse");
});
it("keeps only the real tool when the private block precedes it", async () => {
	const { output, receive, observed } = await run([...text, ...call(1), ...call(2, '{"path":"a.txt"}', "read")]);
	expect(output.stopReason).toBe("toolUse");
	expect(output.content).toMatchObject([
		{ type: "text" },
		{ type: "toolCall", name: "read", id: "call_2", arguments: { path: "a.txt" } },
	]);
	expect(receive).not.toHaveBeenCalled();
	expect(observed).not.toContain(name);
});
it("does not advertise on standalone, forced-choice or name-collision requests", async () => {
	for (const options of [{ nextSteps: undefined }, { toolChoice: "none" as const }]) {
		const result = await run(text, "end_turn", options);
		expect(result.tools.some((tool) => tool.name === name)).toBe(false);
		expect(result.system.map((part) => part.text)).toEqual(["Keep this system message."]);
		expect(JSON.stringify(result.messages)).not.toContain(name);
	}
	const collision = await run(text, "end_turn", {}, name);
	expect(collision.tools).toMatchObject([{ name, description: "Read" }]);
});
it.each([
	["duplicate", [...text, ...call(1), ...call(2)], "tool_use"],
	["incomplete", [...text, ...call(1).slice(0, -1)], "tool_use"],
	["truncated", [...text, ...call(1)], "max_tokens"],
	["invalid", [...text, ...call(1, "{")], "tool_use"],
	["overflow", [...text, ...call(1, JSON.stringify({ value: "界".repeat(4000) }))], "tool_use"],
	["secret", [...text, ...call(1, JSON.stringify({ value: "fixture-key" }))], "tool_use"],
	["no answer", call(0), "tool_use"],
] as const)("suppresses %s annotations", async (_label, frames, stop) => {
	const result = await run([...frames], stop);
	expect(result.receive).not.toHaveBeenCalled();
	expect(result.observed).not.toContain(name);
	if (stop === "max_tokens") expect(result.output.stopReason).toBe("length");
});
