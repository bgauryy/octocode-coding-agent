import type { AgentLoopConfig, StreamFn } from "@octocodeai/octocode-agent-core";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@octocodeai/octocode-ai";
import { describe, expect, it } from "vitest";
import { withInputOrigin } from "../src/core/input-origin.ts";
import { buildRunSpec, RunState } from "../src/core/runtime-agent/index.ts";
import type { NextStepsSlot } from "../src/core/runtime-agent/next-steps.ts";
import { modelStream, turnFinish, turnPoll } from "../src/core/runtime-agent/turn-ports.ts";

const answer =
	"Persist the webhook in a Postgres inbox before returning success.\nUse a unique event key to avoid applying a redelivery twice.";
const finish = { turn: 1, toolCallIds: [] };

function fixture() {
	const model = { api: "anthropic-messages", provider: "fixture", id: "mock" } as Model<"anthropic-messages">;
	const config: AgentLoopConfig = { model, convertToLlm: () => [] };
	const context = { messages: [], tools: [] };
	const message = {
		role: "assistant",
		content: [
			{ type: "text", text: answer.slice(0, 60) },
			{ type: "thinking", thinking: "private".repeat(30) },
			{ type: "text", text: answer.slice(60) },
		],
		usage: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, totalTokens: 2 },
		stopReason: "stop",
		timestamp: 1,
	} as AssistantMessage;
	const state = { raw: undefined as string | undefined, active: true };
	const slot: NextStepsSlot = { active: () => state.active };
	const streamFn: StreamFn = (_model, _context, options) => {
		const stream = createAssistantMessageEventStream();
		if (state.raw !== undefined) options?.nextSteps?.receive(state.raw);
		stream.push({ type: "start", partial: message });
		stream.push({ type: "done", reason: "stop", message });
		return stream;
	};
	const controller = new AbortController();
	const run = new RunState(
		buildRunSpec("prompt", "initial", [], context, config),
		[],
		context,
		config,
		streamFn,
		controller.signal,
		() => {},
	);
	run.nextSteps = slot;
	run.lastAssistant = message;
	const send = () => modelStream(run, { signal: controller.signal, chunk: () => {} });
	return { run, slot, message, state, send, controller };
}

describe("terminal fallback candidate", () => {
	it("retains only visible text locally through a successful turn with no annotation", async () => {
		const { run, slot, send } = fixture();
		const reply = await send();
		expect(Object.keys(reply).sort()).toEqual(["message", "normalized"]);
		await turnFinish(run, finish);
		await turnPoll(run, { turn: 1, hasMore: false });
		expect(slot.fallbackAnswer).toBe(answer);
	});

	it("never replaces a received annotation even if Rust rejects it", async () => {
		const { slot, state, send } = fixture();
		await send();
		state.raw = "{}";
		expect((await send()).nextStepsRaw).toBe("{}");
		expect(slot.fallbackAnswer).toBeUndefined();
	});

	it("clears the previous candidate on ineligible retries and a change of origin", async () => {
		const { slot, state, run, send } = fixture();
		for (const change of [
			() => {
				run.requestUpdate = { toolChoice: "none" };
			},
			() => {
				run.requestUpdate = undefined;
				run.config.samplingParams = { tool_choice: "required" };
			},
			() => {
				run.config.samplingParams = undefined;
				state.active = false;
			},
		]) {
			slot.fallbackAnswer = answer;
			change();
			await send();
			expect(slot.fallbackAnswer).toBeUndefined();
		}
		state.active = true;
		await withInputOrigin("rpc", send);
		expect(slot.fallbackAnswer).toBeUndefined();
	});

	it("excludes tool calls, truncation, errors and short visible replies", async () => {
		const { slot, message, send } = fixture();
		message.content.push({ type: "toolCall", id: "call", name: "read", arguments: {} });
		await send();
		expect(slot.fallbackAnswer).toBeUndefined();
		message.content.pop();
		message.stopReason = "length";
		await send();
		expect(slot.fallbackAnswer).toBeUndefined();
		message.stopReason = "stop";
		message.errorMessage = "Failed";
		await send();
		expect(slot.fallbackAnswer).toBeUndefined();
		delete message.errorMessage;
		message.content = [
			{ type: "thinking", thinking: answer },
			{ type: "text", text: "💡".repeat(119) },
		];
		await send();
		expect(slot.fallbackAnswer).toBeUndefined();
	});

	it.each(["abort", "continue", "steer", "followUp"])("retires a completed candidate on %s", async (next) => {
		const { run, slot, send, controller } = fixture();
		await send();
		expect(slot.fallbackAnswer).toBe(answer);
		if (next === "abort") controller.abort();
		if (next === "continue") run.config.finishTurn = () => ({ action: "continue" });
		await turnFinish(run, finish);
		const queue = async () => [{ role: "user" as const, content: "new request", timestamp: 2 }];
		if (next === "steer") run.config.getSteeringMessages = queue;
		if (next === "followUp") run.config.getFollowUpMessages = queue;
		await turnPoll(run, { turn: 1, hasMore: false });
		expect(slot.fallbackAnswer).toBeUndefined();
	});
});
