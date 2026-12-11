import { describe, expect, it } from "vitest";
import { repairAnthropicSse } from "../src/api/ai-sdk/anthropic-sse.ts";

async function run(text: string): Promise<string> {
	const response = repairAnthropicSse(new Response(text, { status: 200 }));
	return await response.text();
}

/** Joins the data lines of each event with \n, as an SSE client does. */
function events(text: string): unknown[] {
	return text
		.split(/\n\n/)
		.filter((block) => block.trim())
		.map((block) =>
			JSON.parse(
				block
					.split("\n")
					.filter((line) => line.startsWith("data:"))
					.map((line) => line.replace(/^data: ?/, ""))
					.join("\n"),
			),
		);
}

describe("anthropic SSE repair", () => {
	it("joins consecutive data lines of one event before parsing", async () => {
		const out = await run(
			'event: message_delta\ndata: {"type":"message_delta",\ndata: "delta":{"stop_reason":"end_turn"}}\n\n' +
				'event: message_stop\ndata: {"type":"message_stop"}\n\n',
		);
		const [delta] = events(out) as Array<Record<string, unknown>>;
		expect(delta.type).toBe("message_delta");
		expect(delta.delta).toEqual({ stop_reason: "end_turn" });
		expect(delta.usage).toEqual({ output_tokens: 0 });
	});

	it("keeps well-formed single-line events byte for byte", async () => {
		const text = 'event: ping\ndata: {"type":"ping"}\n\n';
		expect(await run(text)).toBe(text);
	});
});
