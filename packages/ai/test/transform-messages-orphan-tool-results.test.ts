import { describe, expect, it } from "vitest";
import { transformMessages } from "../src/api/transform-messages.ts";
import type { Api, Message, Model, ToolResultMessage } from "../src/types.ts";

const apis: Array<[Api, string]> = [
	["anthropic-messages", "anthropic"],
	["openai-responses", "openai"],
	["openai-completions", "openai"],
	["mistral-conversations", "mistral"],
	["google-generative-ai", "google"],
];

function modelFor(api: Api, provider: string): Model<Api> {
	return {
		id: "m",
		name: "m",
		api,
		provider,
		baseUrl: "https://example.test",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1000,
		maxTokens: 100,
	} as Model<Api>;
}

const result = (id: string): ToolResultMessage => ({
	role: "toolResult",
	toolCallId: id,
	toolName: "read",
	content: [{ type: "text", text: "ok" }],
	isError: false,
	timestamp: 1,
});
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 1 });

describe("orphan tool results", () => {
	for (const [api, provider] of apis) {
		const model = modelFor(api, provider);
		const assistant = (id: string): Message => ({
			role: "assistant",
			content: [{ type: "toolCall", id, name: "read", arguments: {} }],
			api,
			provider,
			model: model.id,
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 1,
		});

		it(`drops a result whose call is not in the transcript (${api})`, () => {
			const out = transformMessages([user("a"), result("ghost"), user("b")], model);
			expect(out.map((m) => m.role)).toEqual(["user", "user"]);
		});

		it(`drops a result that precedes its call (${api})`, () => {
			const out = transformMessages([user("a"), result("t1"), assistant("t1"), user("b")], model);
			expect(out.filter((m) => m.role === "toolResult" && m.isError === false)).toEqual([]);
		});

		it(`keeps a result with its call (${api})`, () => {
			const out = transformMessages([user("a"), assistant("t1"), result("t1"), user("b")], model);
			expect(out.map((m) => m.role)).toEqual(["user", "assistant", "toolResult", "user"]);
		});
	}
});
