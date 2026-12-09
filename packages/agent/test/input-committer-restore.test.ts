import { describe, expect, it } from "vitest";
import { commitInputBatch, inputCommitter } from "../src/agent-loop/input.ts";
import type { AgentContext, AgentMessage, InputBatch } from "../src/types.ts";

const user = (text: string): AgentMessage => ({ role: "user", content: text, timestamp: 1 });

describe("a listener failing while an input batch commits", () => {
	for (const phase of ["message_start", "message_end"] as const) {
		for (const kind of ["steer", "followUp"] as const) {
			it(`restores the ${kind} message when ${phase} throws`, async () => {
				const message = user("later");
				const context = { systemPrompt: "", messages: [], tools: [] } as unknown as AgentContext;
				const recorded: AgentMessage[] = [];
				const restored: Array<[string, AgentMessage[]]> = [];
				const commit = inputCommitter(context, recorded, async (event) => {
					if (event.type === phase) throw new Error("listener failed");
				});
				const batch = { kind, messages: [message] } as InputBatch;

				await expect(
					commitInputBatch(
						batch,
						[],
						{
							restoreQueuedMessages: (k, messages) => {
								restored.push([k, [...messages]]);
							},
						},
						undefined,
						commit,
					),
				).rejects.toThrow("listener failed");

				expect(restored).toEqual([[kind, [message]]]);
				expect(context.messages).toEqual([]);
				expect(recorded).toEqual([]);
			});
		}
	}
});
