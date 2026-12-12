import { fauxAssistantMessage, fauxToolCall } from "@octocodeai/octocode-ai";
import { Type } from "typebox";
import { describe, expect, it, onTestFinished } from "vitest";
import {
	MAX_LENGTH_CONTINUATIONS,
	MAX_TRUNCATED_TOOL_TURNS,
	TRUNCATED_TOOL_TURNS_MESSAGE,
} from "../../src/core/agent-session/length-continuation.ts";
import { testFeatures } from "../helpers/features.ts";
import { createHarness } from "./harness.ts";

const noopTool = {
	name: "t",
	label: "t",
	description: "t",
	parameters: Type.Object({}),
	execute: async () => ({ content: [{ type: "text" as const, text: "ok" }], details: {} }),
};

describe("replies cut off at the output limit", () => {
	it("stops at the text continuation budget even when the next response would complete", async () => {
		const harness = await createHarness({ models: [{ id: "tiny-output", maxTokens: 1 }] });
		onTestFinished(() => harness.cleanup());
		harness.setResponses(
			["a", "b", "c"]
				.map((text) => fauxAssistantMessage(text, { stopReason: "length" }))
				.concat(fauxAssistantMessage("unexpected")),
		);
		await harness.session.prompt("write");
		await harness.session.settled();
		expect(harness.faux.state.callCount).toBe(MAX_LENGTH_CONTINUATIONS + 1);
		expect(harness.session.lastRunOutcome?.status).toBe("truncated");
	});

	it.each([
		["turn_end", "tool"],
		["agent_before_settle", "tool"],
		["turn_end", "text"],
		["agent_before_settle", "text"],
	] as const)("does not let %s restart repeatedly truncated %s replies", async (event, kind) => {
		let requests = 0;
		const harness = await createHarness({
			tools: [noopTool],
			models: [{ id: "tiny", maxTokens: 1 }],
			features: testFeatures([
				(api) => {
					const more = () => {
						if (++requests <= 3)
							return {
								continue: true,
								entries: [
									{ type: "custom_message" as const, customType: "recover", content: "continue", display: false },
								],
							};
					};
					if (event === "turn_end") api.bus.on("turn_end", more);
					else api.bus.on("agent_before_settle", more);
				},
			]),
		});
		onTestFinished(() => harness.cleanup());
		const cut = () =>
			fauxAssistantMessage(kind === "tool" ? [fauxToolCall("t", {})] : "partial", { stopReason: "length" });
		harness.setResponses([cut(), cut(), cut(), fauxAssistantMessage("unexpected")]);
		await harness.session.prompt("start");
		await harness.session.settled();
		expect(harness.faux.state.callCount).toBe(
			kind === "tool" ? MAX_TRUNCATED_TOOL_TURNS : MAX_LENGTH_CONTINUATIONS + 1,
		);
		expect(harness.session.lastRunOutcome?.status).toBe("truncated");
		if (kind === "tool") expect(harness.session.lastRunOutcome?.errorMessage).toBe(TRUNCATED_TOOL_TURNS_MESSAGE);
	});

	it("delivers fresh queued input once after a stopped tool loop", async () => {
		let turns = 0;
		const harness = await createHarness({
			tools: [noopTool],
			features: testFeatures([
				(api) => {
					api.bus.on("turn_end", () => {
						if (++turns === MAX_TRUNCATED_TOOL_TURNS)
							api.session.sendUserMessage("new request", { deliverAs: "followUp" });
					});
				},
			]),
		});
		onTestFinished(() => harness.cleanup());
		const cut = () => fauxAssistantMessage([fauxToolCall("t", {})], { stopReason: "length" });
		harness.setResponses([cut(), cut(), cut(), fauxAssistantMessage("new response")]);
		await harness.session.prompt("start");
		await harness.session.settled();
		expect(harness.faux.state.callCount).toBe(4);
		expect(harness.session.messages.filter((message) => message.role === "user")).toHaveLength(2);
		expect(harness.session.lastRunOutcome?.status).toBe("completed");
	});

	it("ends the run after consecutive truncated tool-call turns and says why", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: false } }, tools: [noopTool] });
		const settled: unknown[] = [];
		harness.session.subscribe((event) => {
			if (event.type === "agent_settled") settled.push(event.outcome);
		});
		const cut = () => fauxAssistantMessage([fauxToolCall("t", {})], { stopReason: "length" });
		harness.setResponses([cut(), cut(), cut(), fauxAssistantMessage("never requested")]);
		await harness.session.prompt("go");
		await harness.session.settled();

		const outcome = harness.session.lastRunOutcome;
		expect(MAX_TRUNCATED_TOOL_TURNS).toBe(3);
		expect(outcome?.status).toBe("truncated");
		expect(outcome?.errorMessage).toBe(TRUNCATED_TOOL_TURNS_MESSAGE);
		expect(settled.at(-1)).toEqual(outcome);
		expect(harness.getPendingResponseCount()).toBe(1);
		harness.cleanup();
	});

	it("a turn that is not cut resets the count", async () => {
		const harness = await createHarness({ settings: { retry: { enabled: false } }, tools: [noopTool] });
		const cut = () => fauxAssistantMessage([fauxToolCall("t", {})], { stopReason: "length" });
		harness.setResponses([
			cut(),
			cut(),
			fauxAssistantMessage([fauxToolCall("t", {})], { stopReason: "toolUse" }),
			cut(),
			cut(),
			fauxAssistantMessage("done"),
		]);
		await harness.session.prompt("go");
		await harness.session.settled();
		expect(harness.session.lastRunOutcome?.status).toBe("completed");
		expect(harness.getPendingResponseCount()).toBe(0);
		harness.cleanup();
	});

	it("continues a text reply that filled the output limit, up to the continuation budget", async () => {
		// A one-token limit: any estimated reply fills it, so the stop reads as a full output, not a full context.
		const harness = await createHarness({
			settings: { retry: { enabled: false } },
			models: [{ id: "tiny-output", maxTokens: 1 }],
		});
		const full = (text: string) => fauxAssistantMessage(text, { stopReason: "length" });
		harness.setResponses([full("a"), full("b"), fauxAssistantMessage("c")]);
		await harness.session.prompt("write");
		await harness.session.settled();
		expect(MAX_LENGTH_CONTINUATIONS).toBe(2);
		expect(harness.session.lastRunOutcome?.status).toBe("completed");
		expect(harness.getPendingResponseCount()).toBe(0);
		const users = harness.session.messages.filter((m) => m.role === "user");
		expect(users).toHaveLength(3);
		harness.cleanup();
	});
});
