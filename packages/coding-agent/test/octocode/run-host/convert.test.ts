import { describe, expect, it } from "vitest";
import type { AssistantMessage } from "@octocodeai/octocode-ai";
import { parseHostReplyPayload } from "@octocodeai/octocode-contracts/host-ports";
import { normalizeAssistant, toHostToolResult } from "../../../src/octocode/subagents/run-host/convert.ts";

const message = (over: Partial<AssistantMessage> = {}): AssistantMessage =>
	({
		role: "assistant",
		content: [
			{ type: "thinking", thinking: "plan", thinkingSignature: "sig" },
			{ type: "text", text: "one " },
			{ type: "text", text: "two" },
			{ type: "toolCall", id: "c1", name: "file", arguments: { a: 1 } },
		],
		api: "anthropic-messages",
		provider: "faux",
		model: "faux-1",
		usage: {
			input: 10,
			output: 5,
			cacheRead: 100,
			cacheWrite: 20,
			cost: { input: 0.01, output: 0.02, cacheRead: 0.003, cacheWrite: 0.004, total: 0.037 },
		},
		stopReason: "toolUse",
		timestamp: 1,
		...over,
	}) as AssistantMessage;

describe("what the runtime decides on", () => {
	it("normalizes a reply: text, tool calls, stop reason, usage with cost", () => {
		const normalized = normalizeAssistant(message());
		expect(normalized).toEqual({
			text: "one two",
			toolCalls: [{ id: "c1", name: "file", arguments: { a: 1 } }],
			stopReason: "toolUse",
			usage: { input: 10, output: 5, cacheRead: 100, cacheWrite: 20, totalTokens: 135, cost: 0.037 },
		});
		expect(parseHostReplyPayload("model.stream", { message: message(), normalized }).ok).toBe(true);
	});

	it("carries a failure's kind, text and the delay the provider asked for", () => {
		const normalized = normalizeAssistant(
			message({
				stopReason: "error",
				errorMessage: "rate limited",
				errorKind: "rate_limit" as never,
				retryAfterMs: 1500,
			}),
		);
		expect(normalized).toMatchObject({
			stopReason: "error",
			errorMessage: "rate limited",
			errorKind: "rate_limit",
			retryAfterMs: 1500,
		});
	});

	it("makes a tool result plain JSON that the port accepts, with its error flag and termination", () => {
		const result = toHostToolResult(
			{
				content: [{ type: "text", text: "done" }],
				details: { run: () => 1, kept: [1, 2] },
				isError: false,
				terminate: true,
				progress: { done: 1, total: 2 } as never,
			},
			true,
		);
		expect(result).toEqual({
			content: [{ type: "text", text: "done" }],
			details: { kept: [1, 2] },
			isError: true,
			terminate: true,
			progress: { done: 1, total: 2 },
		});
		expect(parseHostReplyPayload("tool.execute", result).ok).toBe(true);
	});
});
