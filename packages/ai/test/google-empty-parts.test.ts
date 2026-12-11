import { describe, expect, it, vi } from "vitest";
import { stream } from "../src/api/google-generative-ai.ts";
import { getBuiltinModel } from "../src/providers/all.ts";
import type { AssistantMessage, Message } from "../src/types.ts";
import { createPendingAssistantMessage } from "../src/utils/assistant-message.ts";
import { normalizeContext } from "../src/utils/transcript.ts";

const model = getBuiltinModel("google", "gemini-2.5-flash");

async function send(messages: Message[], systemPrompt?: string) {
	const fetch = vi.fn<typeof globalThis.fetch>(
		async () =>
			new Response(
				`data: ${JSON.stringify({ candidates: [{ index: 0, content: { role: "model", parts: [{ text: "ok" }] }, finishReason: "STOP" }] })}\n\n`,
				{ headers: { "content-type": "text/event-stream" } },
			),
	);
	await stream(model, normalizeContext({ systemPrompt, messages }), { apiKey: "test", fetch }).result();
	return JSON.parse(fetch.mock.calls[0][1]!.body as string) as {
		contents: { role: string; parts: unknown[] }[];
		systemInstruction?: { parts?: unknown[] };
	};
}

function assistant(content: AssistantMessage["content"], other = false): AssistantMessage {
	return {
		...createPendingAssistantMessage(model),
		...(other ? { provider: "anthropic", api: "anthropic-messages", model: "claude" } : {}),
		content,
		stopReason: "stop",
	} as AssistantMessage;
}

function expectNoEmptyParts(body: Awaited<ReturnType<typeof send>>) {
	for (const content of body.contents) expect(content.parts.length).toBeGreaterThan(0);
	if (body.systemInstruction) expect(body.systemInstruction.parts?.length ?? 0).toBeGreaterThan(0);
}

const user = (
	content: Extract<Message, { role: "user" }>["content"],
): Message => ({
	role: "user",
	content,
	timestamp: 0,
});

describe("Gemini request never carries empty parts", () => {
	it("drops an assistant turn with only empty text", async () => {
		const body = await send([user("a"), assistant([{ type: "text", text: "" }]), user("b")]);
		expectNoEmptyParts(body);
	});
	it("drops a thinking-only assistant turn from another provider", async () => {
		const body = await send([
			user("a"),
			assistant([{ type: "thinking", thinking: "hmm", thinkingSignature: "sig" }], true),
			user("b"),
		]);
		expectNoEmptyParts(body);
	});
	it("drops an assistant turn with no content", async () => {
		const body = await send([user("a"), assistant([]), user("b")]);
		expectNoEmptyParts(body);
	});
	it("drops a user turn that is empty after dropping an image", async () => {
		const body = await send([user("a"), assistant([{ type: "text", text: "x" }]), user([]), user("")]);
		expectNoEmptyParts(body);
		expect(body.contents.length).toBeGreaterThan(0);
	});
	it("sends no systemInstruction for an empty system prompt", async () => {
		const body = await send([user("a")], "");
		expectNoEmptyParts(body);
		expect(body.systemInstruction).toBeUndefined();
	});
	it("keeps tool call and result pairing", async () => {
		const body = await send([
			user("a"),
			assistant([{ type: "toolCall", id: "c1", name: "t", arguments: {} }]),
			{ role: "toolResult", toolCallId: "c1", toolName: "t", content: [], isError: false, timestamp: 0 },
		]);
		expectNoEmptyParts(body);
		expect(JSON.stringify(body.contents)).toContain("functionCall");
		expect(JSON.stringify(body.contents)).toContain("functionResponse");
	});
});
