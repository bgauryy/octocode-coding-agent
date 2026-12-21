import { fauxAssistantMessage } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it } from "vitest";
import { JOB_TYPE } from "../../src/octocode/shared/messages.ts";
import { createHarness, type Harness } from "../suite/harness.ts";

describe("subagent post-compaction background job exit continuation", () => {
	const harnesses: Harness[] = [];

	afterEach(() => {
		while (harnesses.length > 0) harnesses.pop()?.cleanup();
	});

	it("flushes pending custom messages before agent_before_settle so an unread job report continues the run", async () => {
		let turn = 0;
		const seenBeforeSettle: Array<readonly { role: string; customType?: string }[]> = [];
		const harness = await createHarness({
			models: [{ id: "m", contextWindow: 100_000 }],
			tools: [],
			builtinCompactionFactories: [
				(api) => {
					api.bus.on("turn_end", async () => {
						// Simulate a background bash job exiting during the turn or during threshold compaction:
						// for a subagent, bash-jobs sends the report with triggerTurn: false, so it is held in
						// pendingCustomMessages while the run is active.
						if (turn === 1) {
							await harness.session.sendCustomMessage(
								{ customType: JOB_TYPE, content: "Background bash bash-4 finished (exit 0).", display: true },
								{ triggerTurn: false },
							);
						}
					});
					api.bus.on("agent_before_settle", async (event) => {
						const messages = event.context.contextMessages as readonly { role: string; customType?: string }[];
						seenBeforeSettle.push(messages);
						const answered = messages.findLastIndex((m) => m.role === "assistant");
						const unreadJob = messages
							.slice(answered + 1)
							.some((m) => m.role === "custom" && m.customType === JOB_TYPE);
						if (unreadJob) return { continue: true };
						return undefined;
					});
				},
			],
		});
		harnesses.push(harness);
		harness.setResponses([
			() => {
				turn += 1;
				// Subagent ends turn silently while waiting for its background job.
				return fauxAssistantMessage("");
			},
			() => {
				turn += 1;
				return fauxAssistantMessage("done. Final report after reading bash-4 output.");
			},
		]);

		await harness.session.prompt("Start background build and report when done.");

		expect(turn).toBe(2);
		expect(seenBeforeSettle.length).toBeGreaterThanOrEqual(2);
		expect(seenBeforeSettle[0].some((m) => m.role === "custom" && m.customType === JOB_TYPE)).toBe(true);
		const lastAssistant = harness.session.state.messages.findLast((m) => m.role === "assistant");
		expect(lastAssistant?.role).toBe("assistant");
		expect(JSON.stringify(lastAssistant?.content)).toContain("Final report after reading bash-4 output.");
	});
});
