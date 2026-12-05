import type { AssistantMessageEvent } from "@octocodeai/octocode-ai";
import { createAssistantMessageEventStream } from "@octocodeai/octocode-ai/utils/event-stream";
import { describe, expect, it } from "vitest";
import { Segment } from "../../src/octocode/cli-models/segment.ts";
import { routeModel } from "../../src/octocode/cli-models/route.ts";

function open() {
	const stream = createAssistantMessageEventStream();
	const events: AssistantMessageEvent[] = [];
	const push = stream.push.bind(stream);
	stream.push = (event) => {
		events.push(event);
		push(event);
	};
	const segment = new Segment(stream, routeModel("codex-cli", "default", "default"));
	return { segment, events };
}

describe("cli route segment thinking", () => {
	it("orders thinking, text and tool blocks in one message with start/delta/end events", () => {
		const { segment, events } = open();
		segment.thought("plan ");
		segment.thought("it");
		segment.delta("answer");
		segment.thought("again");
		segment.toolCall({ type: "toolCall", id: "c1", name: "read", arguments: {} });
		segment.done("toolUse", segment.message.usage, "s1");
		const blocks = segment.message.content.map((b) => b.type);
		expect(blocks).toEqual(["thinking", "text", "thinking", "toolCall"]);
		expect(segment.message.content[0]).toMatchObject({ type: "thinking", thinking: "plan it" });
		expect(segment.message.content[0]).not.toHaveProperty("thinkingSignature");
		expect(events.map((e) => e.type)).toEqual([
			"start",
			"thinking_start",
			"thinking_delta",
			"thinking_delta",
			"thinking_end",
			"text_start",
			"text_delta",
			"text_end",
			"thinking_start",
			"thinking_delta",
			"thinking_end",
			"toolcall_start",
			"toolcall_end",
			"done",
		]);
	});

	it("claims reasoning only for a runner that sends thoughts", () => {
		expect(routeModel("codex-cli", "m", "m").reasoning).toBe(false);
		expect(routeModel("codex-cli", "m", "m", { reasoning: true }).reasoning).toBe(true);
	});
});
