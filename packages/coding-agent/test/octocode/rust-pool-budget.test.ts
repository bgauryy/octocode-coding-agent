import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it } from "vitest";
import {
	finalMessage,
	hardLimit,
	RequestBudget,
	RunningBudgets,
	steerMessage,
} from "../../src/octocode/subagents/budget.ts";
import type { RelayHost } from "../../src/octocode/subagents/relay.ts";
import {
	callThenSay,
	hostRuns,
	inside,
	type PooledChild,
	pooledChild,
	turns,
	writeInput,
} from "./run-host/pool-harness.ts";

const open: PooledChild[] = [];
afterEach(async () => {
	for (const each of open.splice(0)) {
		await each.pool.close();
		each.prepared.cleanup();
	}
});

/** A parent that only holds the budgets of its running children, as `registerAgentTool` does. */
const parentWith = (budgets: RunningBudgets): RelayHost => ({
	permission: { relayNote: () => undefined } as never,
	budgets,
});

const carried = (context: TranscriptContext): string => JSON.stringify(context.messages);

/** A child whose every reply asks for one more tool call, each to a file of its own, until `answer` says to stop. */
async function endlessChild(soft: number, budgets: RunningBudgets) {
	const child = await pooledChild("implementer", {
		identity: { maxRequests: soft },
		relayHost: parentWith(budgets),
	});
	open.push(child);
	const requests: Array<{ context: TranscriptContext; toolChoice: unknown }> = [];
	return { child, requests };
}

describe.runIf(hostRuns)("a hosted run's request budget", () => {
	it("at the hard limit the child makes one request without tools, the last one, and the run settles as a stopped child's does", async () => {
		const soft = 3;
		const budgets = new RunningBudgets();
		const { child, requests } = await endlessChild(soft, budgets);
		child.faux.setResponses(
			Array.from(
				{ length: hardLimit(soft) + 4 },
				() => (context: TranscriptContext, options?: { toolChoice?: unknown }) => {
					requests.push({ context, toolChoice: options?.toolChoice });
					// A provider that honours the choice answers in text; any other request asks for another tool call.
					if (options?.toolChoice === "none") return fauxAssistantMessage("Stopping here: the report so far.");
					const file = inside(child.prepared, `loop-${requests.length}.txt`);
					return fauxAssistantMessage([fauxToolCall("file", writeInput(file, "x\n"))], { stopReason: "toolUse" });
				},
			),
		);
		const outcome = await child.execute();
		expect(outcome.error).toBeUndefined();
		const withoutTools = requests.filter((request) => request.toolChoice === "none");
		// Exactly one request without tools, and it is the last: the run ends with its answer.
		expect(withoutTools).toHaveLength(1);
		expect(requests.at(-1)?.toolChoice).toBe("none");
		expect(carried(requests.at(-1)!.context)).toContain(JSON.stringify(finalMessage(hardLimit(soft))).slice(1, -1));
		// The decision is made from the reply that reached the hard limit; the request already under way when it is made still
		// has its tools, so at most one more request than the limit has them.
		const withTools = requests.length - 1;
		expect(withTools).toBeGreaterThanOrEqual(hardLimit(soft));
		expect(withTools).toBeLessThanOrEqual(hardLimit(soft) + 1);
		// Reported as a process child's budget stop: partial, naming the limit, with its last words as last progress.
		expect(outcome.outcome).toBe("partial");
		expect(outcome.budget).toEqual({ requests: hardLimit(soft), limit: soft });
		expect(outcome.text).toContain("Stopping here: the report so far.");
		// The run left the parent's table: a grant has nothing to raise.
		expect(budgets.grant(child.run.identity.id, 5)).toEqual(expect.stringContaining("not running"));
	}, 120_000);

	it("a child that keeps asking for tools after its last request is stopped, not run on", async () => {
		const soft = 2;
		const budgets = new RunningBudgets();
		const { child, requests } = await endlessChild(soft, budgets);
		child.faux.setResponses(
			Array.from(
				{ length: hardLimit(soft) + 6 },
				() => (context: TranscriptContext, options?: { toolChoice?: unknown }) => {
					requests.push({ context, toolChoice: options?.toolChoice });
					const file = inside(child.prepared, `stubborn-${requests.length}.txt`);
					return fauxAssistantMessage([fauxToolCall("file", writeInput(file, "x\n"))], { stopReason: "toolUse" });
				},
			),
		);
		const outcome = await child.execute();
		expect(outcome.outcome).toBe("partial");
		expect(outcome.budget?.limit).toBe(soft);
		// The final request has no tools, and so has every one after it; the stop is made from the reply to the first of them,
		// by which time the next request is already under way. So the run makes at most the hard limit, the request that was
		// under way when the final one was decided, and two without tools.
		const first = requests.findIndex((request) => request.toolChoice === "none");
		expect(first).toBeGreaterThanOrEqual(hardLimit(soft));
		expect(requests.slice(first).every((request) => request.toolChoice === "none")).toBe(true);
		expect(requests.length).toBeLessThanOrEqual(hardLimit(soft) + 3);
	}, 120_000);

	it("a grant from the parent extends a run past its soft limit and its hard limit", async () => {
		const soft = 3;
		const budgets = new RunningBudgets();
		const { child, requests } = await endlessChild(soft, budgets);
		const grant = 10;
		let granted: unknown;
		child.faux.setResponses(
			Array.from({ length: 40 }, () => (context: TranscriptContext, options?: { toolChoice?: unknown }) => {
				requests.push({ context, toolChoice: options?.toolChoice });
				// Enough requests have been made to be well past what the limits allowed without the grant.
				if (requests.length > hardLimit(soft) + grant - 2) return fauxAssistantMessage("Done: all within the grant.");
				const file = inside(child.prepared, `grant-${requests.length}.txt`);
				return fauxAssistantMessage([fauxToolCall("file", writeInput(file, "x\n"))], { stopReason: "toolUse" });
			}),
		);
		let asked = false;
		child.run.onProgress = () => {
			if (asked || requests.length < soft) return;
			asked = true;
			// The child is registered for the grant while it runs, with its standing.
			expect(budgets.usage(child.run.identity.id)).toMatchObject({ soft, hard: hardLimit(soft) });
			granted = budgets.grant(child.run.identity.id, grant);
		};
		const outcome = await child.execute();
		expect(granted).toMatchObject({ soft: soft + grant, hard: hardLimit(soft) + grant });
		expect(outcome.error).toBeUndefined();
		// Not stopped: it finished on its own answer, past what the limits were before the grant.
		expect(outcome.budget).toBeUndefined();
		expect(outcome.text).toContain("Done: all within the grant.");
		expect(requests.length).toBeGreaterThan(hardLimit(soft) + 1);
		expect(requests.some((request) => request.toolChoice === "none")).toBe(false);
	}, 120_000);

	it.each([
		{ parentWaits: true, ask: false },
		{ parentWaits: false, ask: true },
	])(
		"the soft-limit steer is sent once, and tells the child to ask its parent only if the parent can answer (waits: $parentWaits)",
		async ({ parentWaits, ask }) => {
			const soft = 3;
			const hard = hardLimit(soft);
			const budgets = new RunningBudgets();
			const child = await pooledChild("implementer", {
				identity: { maxRequests: soft, parentId: "parent-example", parentWaits },
				relayHost: parentWith(budgets),
			});
			open.push(child);
			const requests: Array<{ context: TranscriptContext; toolChoice: unknown }> = [];
			const steer = JSON.stringify(steerMessage(soft, soft, hard, { ask })).slice(1, -1);
			child.faux.setResponses(
				Array.from({ length: hard + 4 }, () => (context: TranscriptContext, options?: { toolChoice?: unknown }) => {
					requests.push({ context, toolChoice: options?.toolChoice });
					if (options?.toolChoice === "none") return fauxAssistantMessage("done");
					const file = inside(child.prepared, `soft-${requests.length}.txt`);
					return fauxAssistantMessage([fauxToolCall("file", writeInput(file, "x\n"))], { stopReason: "toolUse" });
				}),
			);
			await child.execute();
			const last = carried(requests.at(-1)!.context);
			expect(last.split(steer)).toHaveLength(2);
			// The steer is sent when the soft-limit reply ends, so no request before the next can carry it.
			expect(requests.findIndex((request) => carried(request.context).includes(steer))).toBeGreaterThanOrEqual(soft);
		},
		120_000,
	);
});

describe.runIf(hostRuns)("a hosted run resumed at its soft limit", () => {
	it("is told where its run stops in its first prompt, as a process child is", async () => {
		const budgets = new RunningBudgets();
		const child = await pooledChild("implementer", { identity: { maxRequests: 2 }, relayHost: parentWith(budgets) });
		open.push(child);
		const prompts: string[] = [];
		const round = () =>
			turns(
				callThenSay(
					[{ name: "file", input: writeInput(inside(child.prepared, "r.txt"), "x\n") }],
					"done",
					[],
					(context) => prompts.push(carried(context)),
				),
			);
		child.faux.setResponses(round());
		expect((await child.execute()).error).toBeUndefined();
		// The first run made two requests: the saved history is at the soft limit.
		// The note a process child gets for the same saved count and limit, from the same budget class.
		const note = new RequestBudget(
			2,
			() => undefined,
			() => undefined,
			2,
			{ resumeIsGrant: true },
		)
			.prompt("")
			.trim();
		const escaped = JSON.stringify(note).slice(1, -1);
		expect(note.length).toBeGreaterThan(0);
		expect(prompts[0]).not.toContain(escaped);
		const before = prompts.length;
		child.faux.setResponses(round());
		expect((await child.execute()).error).toBeUndefined();
		expect(prompts[before]).toContain(escaped);
	}, 120_000);
});
