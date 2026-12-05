import {
	type AssistantContent,
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Model,
} from "@octocodeai/octocode-ai";
import { expect, it, vi } from "vitest";
import type { AgentEvent, StreamFn } from "../src/types.ts";
import { makeAgent } from "./utils/agent-factory.ts";

it("publishes artifacts and annotations before the provider finishes the response", async () => {
	const model = { id: "fixture", provider: "openai", api: "openai-responses" } as Model<"openai-responses">;
	const partial: AssistantMessage = {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		content: [],
		stopReason: "pending",
		timestamp: 0,
		usage: {
			input: 0,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 0,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	const response = createAssistantMessageEventStream();
	const streamFn: StreamFn = () => response;
	const agent = makeAgent({
		streamFn,
		convertToLlm: (messages) => messages.filter((message) => message.role === "user"),
		initialState: { model },
	});
	const events: AgentEvent[] = [];
	agent.subscribe((event) => void events.push(structuredClone(event)));
	const pending = agent.prompt("go");
	try {
		response.push({ type: "start", partial });
		await vi.waitFor(() =>
			expect(events.some((event) => event.type === "message_start" && event.message.role === "assistant")).toBe(true),
		);
		const updates: AssistantContent[] = [
			{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
			{ type: "text", text: "Source", annotations: [{ type: "citation", url: "https://example.invalid/source" }] },
		];
		for (const [contentIndex, content] of updates.entries()) {
			partial.content.push(content);
			response.push({ type: "content_update", contentIndex, partial });
			await vi.waitFor(() => {
				const latest = events.at(-1);
				expect(latest?.type === "message_update" && latest.assistantMessageEvent).toMatchObject({
					type: "content_update",
					contentIndex,
				});
			});
			const latest = events.at(-1);
			expect(latest?.type).toBe("message_update");
			if (latest?.type !== "message_update") throw new Error("Missing live content update");
			if (latest.message.role !== "assistant") throw new Error("Expected an assistant message");
			expect(latest.assistantMessageEvent).toMatchObject({ type: "content_update", contentIndex });
			expect(latest.message.content).toEqual(updates.slice(0, contentIndex + 1));
			expect(events.some((event) => event.type === "message_end" && event.message.role === "assistant")).toBe(false);
		}
	} finally {
		partial.stopReason = "stop";
		response.push({ type: "done", reason: "stop", message: partial });
		response.end();
		await pending;
	}
	expect(agent.state.messages.at(-1)).toEqual(partial);
	expect(events.filter((event) => event.type === "message_update")).toHaveLength(2);
	expect(events.at(-1)?.type).toBe("agent_end");
});
