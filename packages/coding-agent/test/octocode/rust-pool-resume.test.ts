import fs from "node:fs";
import { fauxAssistantMessage, type TranscriptContext } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it } from "vitest";
import { writeForkedSession } from "../../src/octocode/subagents/context-fork.ts";
import { type ChildSession, childSession } from "../../src/octocode/subagents/process/session.ts";
import { hostRuns, type PooledChild, pooledChild } from "./run-host/pool-harness.ts";

const open: PooledChild[] = [];
afterEach(async () => {
	for (const each of open.splice(0)) {
		await each.pool.close();
		each.prepared.cleanup();
	}
});

const FAUX = {
	api: "anthropic-messages" as const,
	provider: "faux",
	model: "faux-1",
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
};

/** A child whose saved conversation is prepared by `before`, and the request its model got first. */
async function resumed(before: (session: ChildSession, cwd: string) => void) {
	const child = await pooledChild("implementer");
	open.push(child);
	before(childSession(child.run.identity), child.run.cwd);
	let context: TranscriptContext | undefined;
	child.faux.setResponses([(seen) => ((context = seen), fauxAssistantMessage("Done: resumed"))]);
	const outcome = await child.execute();
	return { child, outcome, context: context! };
}

const textOf = (message: { content: unknown }): string =>
	typeof message.content === "string" ? message.content : JSON.stringify(message.content);

describe.runIf(hostRuns)("a pooled child resumed from a saved conversation", () => {
	it("sends the model the saved conversation as it was, images and signed thinking included, then the new task last", async () => {
		const earlier = [
			{
				role: "user" as const,
				content: [
					{ type: "text" as const, text: "first task" },
					{ type: "image" as const, data: "AAAA", mimeType: "image/png" },
				],
				timestamp: 1_764_590_400_000,
			},
			{
				role: "assistant" as const,
				content: [
					{ type: "thinking" as const, thinking: "hm", thinkingSignature: "SIGNED" },
					{ type: "text" as const, text: "first answer" },
				],
				...FAUX,
				stopReason: "stop" as const,
				timestamp: 1_764_590_401_000,
			},
		];
		const { outcome, context } = await resumed((session, cwd) => {
			writeForkedSession(session, cwd, "parent-1", earlier);
		});
		expect(outcome.error).toBeUndefined();
		const conversation = context.messages.filter((message) => message.role !== "system");
		expect(conversation.map((message) => message.role)).toEqual(["user", "assistant", "user"]);
		expect(textOf(conversation[0])).toContain("first task");
		expect(JSON.stringify(conversation[0])).toContain('"type":"image"');
		expect(JSON.stringify(conversation[1])).toContain("SIGNED");
		expect(textOf(conversation[1])).toContain("first answer");
		expect(textOf(conversation[2])).toContain("t1");
	}, 120_000);

	it("sends a compaction summary as a user turn the model can read", async () => {
		const { context } = await resumed((session, cwd) => {
			const file = writeForkedSession(session, cwd, "parent-1", [
				{ role: "user", content: "old task", timestamp: 1_764_590_400_000 },
			]);
			const first = JSON.parse(fs.readFileSync(file, "utf8").trim().split("\n")[1] ?? "{}") as { id: string };
			fs.appendFileSync(
				file,
				`${JSON.stringify({
					type: "compaction",
					id: "cmp00001",
					parentId: first.id,
					timestamp: new Date(1_764_590_500_000).toISOString(),
					summary: "SUMMARY-OF-EARLIER-WORK",
					firstKeptEntryId: first.id,
					tokensBefore: 1000,
				})}\n`,
			);
		});
		const conversation = context.messages.filter((message) => message.role !== "system");
		expect(conversation.every((message) => ["user", "assistant", "toolResult"].includes(message.role))).toBe(true);
		expect(JSON.stringify(conversation)).toContain("SUMMARY-OF-EARLIER-WORK");
	}, 120_000);
});
