import { fauxAssistantMessage, fauxToolCall } from "@octocodeai/octocode-ai";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import type { FeatureRegister } from "../../src/core/features/types.ts";
import { hostRuns, type PooledChild, pooledChild, sessionLines } from "./run-host/pool-harness.ts";

const open: PooledChild[] = [];
afterEach(async () => {
	for (const each of open.splice(0)) {
		await each.pool.close();
		each.prepared.cleanup();
	}
});

/**
 * A tool whose calls finish only once `parties` of them are running at the same time, and that records how many ran at once.
 * Run one after the other they would wait for each other until the limit and fail.
 */
function meeting(parties: number, waitMs: number) {
	const state = { running: 0, peak: 0 };
	let release: () => void = () => undefined;
	const together = new Promise<void>((resolve) => (release = resolve));
	const feature: FeatureRegister = (api) => {
		api.tools.register({
			name: "meet",
			label: "Meet",
			description: "Waits until its sibling calls are running too",
			parameters: Type.Object({ n: Type.Number() }),
			execute: async () => {
				state.peak = Math.max(state.peak, (state.running += 1));
				if (state.running >= parties) release();
				const timeout = new Promise<never>((_, reject) =>
					setTimeout(() => reject(new Error("the sibling calls never ran with this one")), waitMs),
				);
				try {
					await Promise.race([together, timeout]);
					return { content: [{ type: "text", text: "met" }], details: {} };
				} finally {
					state.running -= 1;
				}
			},
		});
	};
	return { state, feature };
}

describe.runIf(hostRuns)("tools of a pooled child run in parallel batches, as the main session's do", () => {
	it("runs the tool calls of one reply at the same time", async () => {
		const { state, feature } = meeting(3, 8_000);
		const child = await pooledChild("implementer", { features: [feature] });
		open.push(child);
		// The child's tool list names what it may use: this child may use the meeting tool too.
		child.run.args = child.run.args.map((arg, at, all) => (all[at - 1] === "--tools" ? `${arg},+meet` : arg));
		child.faux.setResponses([
			fauxAssistantMessage(
				[1, 2, 3].map((n) => fauxToolCall("meet", { n })),
				{ stopReason: "toolUse" },
			),
			fauxAssistantMessage("Done: all three met"),
		]);
		const outcome = await child.execute();
		expect(outcome.error).toBeUndefined();
		expect(outcome.text).toContain("all three met");
		expect(state.peak).toBe(3);
		const results = sessionLines(child.sessionFile()!).flatMap((line) =>
			line.type === "message" && line.message.role === "toolResult" ? [line.message] : [],
		);
		expect(results).toHaveLength(3);
		expect(results.every((result) => result.isError !== true)).toBe(true);
		// The results are recorded in the order of the calls, as the model asked for them.
		const asked = sessionLines(child.sessionFile()!).flatMap((line) =>
			line.type === "message" && line.message.role === "assistant"
				? line.message.content.flatMap((part: { type: string; id?: string }) =>
						part.type === "toolCall" ? [part.id] : [],
					)
				: [],
		);
		expect(results.map((result) => result.toolCallId)).toEqual(asked);
	}, 120_000);
});
