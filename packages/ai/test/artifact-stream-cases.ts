import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { anthropicSdkEvents } from "../src/api/ai-sdk/anthropic-events.ts";
import { createUsage } from "../src/utils/assistant-message.ts";
import type { AssistantMessage, Model } from "../src/types.ts";

export function measureArtifactStream(make = anthropicSdkEvents, interrupted = false) {
	const model: Model<"anthropic-messages"> = {
		id: "fixture",
		name: "fixture",
		api: "anthropic-messages",
		provider: "anthropic",
		baseUrl: "",
		reasoning: false,
		input: ["text"],
		contextWindow: 200000,
		maxTokens: 8192,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	};
	const output: AssistantMessage = {
		role: "assistant",
		content: [],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: createUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }),
		stopReason: "stop",
		timestamp: 0,
	};
	const process = make(model, {}, false);
	let updates = 0;
	let renderedChars = 0;
	let ended = "";
	const sink = {
		push: (event: { type: string; content?: string }) => {
			if (event.type === "content_update") {
				updates++;
				const block = output.content[0];
				if (block.type === "text") renderedChars += block.text.length;
			}
			if (event.type === "text_end") ended = event.content ?? "";
		},
	} as unknown as Parameters<typeof process>[2];
	const send = (rawValue: unknown) => process({ type: "raw", rawValue } as never, output, sink);
	send({
		type: "content_block_start",
		index: 0,
		content_block: { type: "server_tool_use", id: "srv", name: "bash", input: {} },
	});
	const input = { command: "file contents\n".repeat(10000) + "final suffix 🙂" };
	const json = JSON.stringify(input);
	const start = performance.now();
	let chunks = 0;
	for (let offset = 0; offset < json.length; offset += 64) {
		send({
			type: "content_block_delta",
			index: 0,
			delta: { type: "input_json_delta", partial_json: json.slice(offset, offset + 64) },
		});
		chunks++;
	}
	if (interrupted) process.finalizeOutput(output);
	else send({ type: "content_block_stop", index: 0 });
	const ms = performance.now() - start;
	const block = output.content[0];
	assert.equal(block.type, "text");
	if (block.type !== "text") throw new Error("Expected provider record");
	const body = block.text.slice(block.text.indexOf("```json\n") + 8, block.text.lastIndexOf("\n```"));
	assert.deepEqual(JSON.parse(body).input, input);
	if (!interrupted) assert.equal(ended, block.text);
	return { chunks, updates, renderedChars, ms, exactFinalInput: true };
}
