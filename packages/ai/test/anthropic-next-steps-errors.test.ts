import { expect, it } from "vitest";
import { AnthropicNextSteps } from "../src/api/ai-sdk/anthropic-next-steps.ts";
import { repairAnthropicSse } from "../src/api/ai-sdk/anthropic-sse.ts";

const start =
	'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","name":"suggest_next_steps"}}\n\n';
const echoed = '{"error":{"message":"echo private_marker"}}';
const sanitized = "The provider reported a stream error while returning a tool call.";

it.each([
	["untyped error", "event: error\ndata: " + echoed + "\n\n"],
	["error field", "data: " + echoed + "\n\n"],
	["multiline error", 'event:error\r\ndata: {"message":\r\ndata: "echo private_marker"}\r\n\r\n'],
	["trailing event field", 'data: {"message":"echo private_marker"}\nevent: error'],
	["typed error", 'data: {"type":"error","message":"echo private_marker"}\n\n'],
])("hides a private block echoed in an Anthropic %s", async (_kind, frame) => {
	const stream = repairAnthropicSse(new Response(start + frame), new AnthropicNextSteps());
	await expect(stream.text()).rejects.toThrow(new Error(sanitized));
});

it("hides a reserved tool echoed by an SSE error before the first block", async () => {
	const frame = 'event: error\ndata: {"message":"suggest_next_steps echo private_marker"}\n\n';
	await expect(repairAnthropicSse(new Response(frame), new AnthropicNextSteps()).text()).rejects.toThrow(
		new Error(sanitized),
	);
});

it.each(["event: error\ndata: echo private_marker", "data: private_marker"])(
	"does not expose syntax error excerpts for %s",
	async (frame) => {
		const stream = repairAnthropicSse(new Response(start + frame), new AnthropicNextSteps());
		const result = stream.text();
		await expect(result).rejects.toThrow(new Error("Could not parse Anthropic SSE event"));
		await expect(result).rejects.not.toHaveProperty("cause");
	},
);

it("preserves ordinary errors before a private block and on unmodified streams", async () => {
	const frame = 'event: error\ndata: {"error":{"message":"Overloaded"}}\n\n';
	await expect(repairAnthropicSse(new Response(frame), new AnthropicNextSteps()).text()).resolves.toBe(frame);
	await expect(repairAnthropicSse(new Response(start + frame)).text()).resolves.toBe(start + frame);
});
