import type { AgentTool } from "@octocodeai/octocode-agent-core";
import { fauxAssistantMessage, fauxToolCall } from "@octocodeai/octocode-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FeatureContext, FeatureSetup } from "../src/core/features/index.ts";
import type { AgentSettledEvent } from "../src/core/features/types.ts";
import { testFeatures } from "./helpers/features.ts";
import { createHarness, type Harness } from "./suite/harness.ts";

describe("AgentSession held-queue pending state, settle continuation flag, and user_input tool activation", () => {
	const harnesses: Harness[] = [];
	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("reports hasPendingMessages false when the only queued entry is held, and willContinue false on settle", async () => {
		let releaseTool!: () => void;
		const waitGate = new Promise<void>((resolve) => {
			releaseTool = resolve;
		});
		let liveCtx: FeatureContext | undefined;
		const settledEvents: AgentSettledEvent[] = [];
		const waitTool: AgentTool = {
			name: "wait",
			label: "Wait",
			description: "Wait",
			parameters: Type.Object({}),
			execute: async () => {
				await waitGate;
				return { content: [{ type: "text", text: "released" }], details: {} };
			},
		};
		const harness = await createHarness({
			tools: [waitTool],
			features: testFeatures([
				(api: FeatureSetup) => {
					api.bus.on("agent_start", (_event, ctx) => {
						liveCtx = ctx;
					});
					api.bus.on("agent_settled", (event) => {
						settledEvents.push(event);
					});
				},
			]),
		});
		harnesses.push(harness);
		await harness.session.bindFeatures({});
		harness.setResponses([
			fauxAssistantMessage(fauxToolCall("wait", {}), { stopReason: "toolUse" }),
			fauxAssistantMessage("done"),
		]);

		const started = new Promise<void>((resolve) => {
			const unsub = harness.session.subscribe((event) => {
				if (event.type === "tool_execution_start") {
					unsub();
					resolve();
				}
			});
		});
		const runPromise = harness.session.prompt("go");
		await started;

		await harness.session.followUp("edit me");
		expect(harness.session.pendingMessageCount).toBe(1);
		expect(liveCtx?.hasPendingMessages()).toBe(true);

		const [queued] = harness.session.getQueuedInputs();
		if (!queued) throw new Error("expected queued input");
		expect(harness.session.holdQueuedInput(queued.id)).toMatchObject({ held: true });
		// Held entries stay listed in pendingMessageCount for UI/abort, but are NOT deliverable pending messages.
		expect(harness.session.pendingMessageCount).toBe(1);
		expect(liveCtx?.hasPendingMessages()).toBe(false);

		releaseTool();
		await runPromise;

		expect(settledEvents).toHaveLength(1);
		expect(settledEvents[0]?.willContinue).toBe(false);
	});

	it("emits willContinue: false on agent_settled when a run fails with an uncaught error while follow-ups wait", async () => {
		const settledSnapshots: Array<{ event: AgentSettledEvent; hadQueued: boolean }> = [];
		let queuedFollowUp = false;
		const harness = await createHarness({
			features: testFeatures([
				(api: FeatureSetup) => {
					api.bus.on("agent_end", async () => {
						if (!queuedFollowUp) {
							queuedFollowUp = true;
							await harness.session.followUp("queued follow-up");
						}
					});
					api.bus.on("agent_settled", (event) => {
						settledSnapshots.push({
							event,
							hadQueued: harness.session.agent.hasQueuedMessages(),
						});
					});
				},
			]),
			settings: { retry: { enabled: false } },
		});
		harnesses.push(harness);
		await harness.session.bindFeatures({});
		harness.setResponses([fauxAssistantMessage("first reply"), fauxAssistantMessage("follow-up reply")]);

		// Fail the post-run continuation inside _startRun while the follow-up queued in agent_end still waits.
		vi.spyOn(harness.session.agent, "continue").mockRejectedValueOnce(new Error("uncaught boundary crash"));

		await expect(harness.session.prompt("start")).rejects.toThrow("uncaught boundary crash");
		expect(settledSnapshots[0]?.hadQueued).toBe(true);
		expect(settledSnapshots[0]?.event.aborted).toBe(false);
		expect(settledSnapshots[0]?.event.willContinue).toBe(false);
		await harness.session.settled();
	});

	it("declares and executes tools activated by a user_input handler on turn 0", async () => {
		const seenProviderTools: string[][] = [];
		const harness = await createHarness({
			features: testFeatures([
				(api: FeatureSetup) => {
					api.tools.register({
						name: "on_input_tool",
						label: "On Input Tool",
						description: "Activated from user_input",
						promptSnippet: "Use on_input_tool when requested.",
						parameters: Type.Object({ value: Type.String() }),
						defaultActive: false,
						execute: async (_id, params) => ({
							content: [{ type: "text", text: `handled:${params.value}` }],
							details: {},
						}),
					});
					api.bus.on("user_input", (event) => {
						if (event.text.includes("enable-tool")) {
							api.tools.setActive([...api.tools.getActive(), "on_input_tool"]);
						}
						return undefined;
					});
				},
			]),
		});
		harnesses.push(harness);
		await harness.session.bindFeatures({});

		harness.setResponses([
			(context) => {
				seenProviderTools.push(
					context.messages.flatMap((m) => (m.role === "system" ? (m.toolsAdded ?? []).map((t) => t.name) : [])),
				);
				return fauxAssistantMessage(fauxToolCall("on_input_tool", { value: "turn0" }), { stopReason: "toolUse" });
			},
			fauxAssistantMessage("finished"),
		]);

		await harness.session.prompt("please enable-tool now");

		expect(seenProviderTools[0]).toContain("on_input_tool");
		const toolResults = harness.session.messages.filter((m) => m.role === "toolResult");
		expect(toolResults).toHaveLength(1);
		expect(toolResults[0]?.isError).toBe(false);
	});
});
