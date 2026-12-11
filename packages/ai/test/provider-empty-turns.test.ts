import { describe, expect, it, vi } from "vitest";
import { stream as anthropic } from "../src/api/anthropic-messages.ts";
import { stream as bedrock } from "../src/api/bedrock-converse-stream.ts";
import { stream as mistral } from "../src/api/mistral-conversations.ts";
import { stream as completions } from "../src/api/openai-completions.ts";
import { stream as responses } from "../src/api/openai-responses.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { Message } from "../src/types.ts";
import { createPendingAssistantMessage } from "../src/utils/assistant-message.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

type Case = { name: string; model: any; run: any; list: (body: any) => any[] };
const cases: Case[] = [
	{
		name: "anthropic-messages",
		model: getBuiltinModel("anthropic", "claude-haiku-4-5"),
		run: anthropic,
		list: (body) => body.messages,
	},
	{ name: "openai-completions", model: getBuiltinModel("zai", "glm-5.2"), run: completions, list: (b) => b.messages },
	{ name: "openai-responses", model: getBuiltinModel("openai", "gpt-5-mini"), run: responses, list: (b) => b.input },
	{
		name: "mistral",
		model: getBuiltinModel("mistral", "mistral-large-latest"),
		run: mistral,
		list: (b) => b.messages,
	},
	{
		name: "bedrock-converse",
		model: getBuiltinModel("amazon-bedrock", "global.anthropic.claude-sonnet-4-5-20250929-v1:0"),
		run: bedrock,
		list: (b) => b.messages,
	},
];

describe.each(cases)("$name replays no empty turn and no orphan tool result", ({ model, run, list }) => {
	const assistant = (content: any, foreign = false): Message =>
		({
			...createPendingAssistantMessage(model),
			...(foreign ? { provider: "google", api: "google-generative-ai", model: "gemini" } : {}),
			content,
			stopReason: "stop",
		}) as Message;
	async function body(messages: Message[]) {
		const fetch = vi.fn<typeof globalThis.fetch>(
			async () => new Response("{}", { status: 400, headers: { "content-type": "application/json" } }),
		);
		await run(model, normalizeContext({ messages }), { apiKey: "k", fetch }).result();
		return JSON.parse(String(fetch.mock.calls[0][1]!.body));
	}
	const isEmpty = (entry: any) => {
		if (entry.role !== "user" && entry.role !== "assistant") return false;
		if (entry.tool_calls?.length) return false;
		const content = entry.content;
		return (
			content == null ||
			content === "" ||
			(Array.isArray(content) &&
				content.every((part: any) => (part.text ?? part.input_text ?? part.output_text ?? "") === "" && !part.toolUse))
		);
	};

	it("drops empty user and assistant turns", async () => {
		const sent = list(
			await body([
				{ role: "user", content: "a", timestamp: 0 },
				assistant([{ type: "text", text: "" }]),
				{ role: "user", content: "b", timestamp: 0 },
				assistant([{ type: "thinking", thinking: "x", thinkingSignature: "s" }], true),
				{ role: "user", content: [], timestamp: 0 },
				assistant([]),
				{ role: "user", content: "", timestamp: 0 },
			]),
		);
		expect(sent.filter(isEmpty)).toEqual([]);
		expect(JSON.stringify(sent)).toContain('"a"');
	});
});
