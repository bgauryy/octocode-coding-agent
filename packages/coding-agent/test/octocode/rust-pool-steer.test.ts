import { fauxAssistantMessage, fauxToolCall, type TranscriptContext } from "@octocodeai/octocode-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as ChildModule from "../../src/octocode/subagents/run-host/child.ts";
import { hardLimit, steerMessage } from "../../src/octocode/subagents/budget.ts";
import { hostRuns, inside, type PooledChild, pooledChild, turns, writeInput } from "./run-host/pool-harness.ts";

/** Makes a child host's steer and follow-up reject while `failing` is set; otherwise the real host runs. */
const delivery = vi.hoisted(() => ({ failing: false }));
vi.mock("../../src/octocode/subagents/run-host/child.ts", async (importOriginal) => {
	const real = await importOriginal<typeof ChildModule>();
	return {
		...real,
		createChildHost: async (...args: Parameters<typeof real.createChildHost>) => {
			const host = await real.createChildHost(...args);
			return new Proxy(host, {
				get(target, key) {
					if (delivery.failing && (key === "steer" || key === "followUp"))
						return () => Promise.reject(new Error(`${key} refused`));
					const value = Reflect.get(target, key, target);
					return typeof value === "function" ? value.bind(target) : value;
				},
			});
		},
	};
});

const open: PooledChild[] = [];
afterEach(async () => {
	for (const each of open.splice(0)) {
		await each.pool.close();
		each.prepared.cleanup();
	}
});
const keep = async (child: Promise<PooledChild>): Promise<PooledChild> => {
	const made = await child;
	open.push(made);
	return made;
};
/** The id the pool gives the child's first run. */
const runIdOf = (child: PooledChild): string => `${child.run.identity.runId ?? child.run.identity.id}-1`;
/** What a request carried, as one string. */
const carried = (context: TranscriptContext): string => JSON.stringify(context.messages);

describe.runIf(hostRuns)("a pooled run's steering through the runtime", () => {
	it("executor.steer reaches the model's next request, and a stray run id disturbs nothing", async () => {
		const child = await keep(pooledChild("implementer"));
		const contexts: TranscriptContext[] = [];
		const target = inside(child.prepared, "steered.txt");
		// The steer follows the tool result, so the reply tells "tools ran" by any result in the context.
		child.faux.setResponses(
			turns((context: TranscriptContext) => {
				contexts.push(context);
				if (context.messages.some((message) => message.role === "toolResult"))
					return fauxAssistantMessage("Done: finished");
				return fauxAssistantMessage([fauxToolCall("file", writeInput(target, "x\n"))], {
					stopReason: "toolUse",
				});
			}),
		);
		let sent = false;
		child.run.onProgress = () => {
			if (sent) return;
			sent = true;
			expect(child.pool.steer("no-such-run", "stray steer")).toBe(false);
			expect(child.pool.steer(child.run.identity.id, "take the other path")).toBe(true);
		};
		const outcome = await child.execute();
		expect(outcome.error).toBeUndefined();
		expect(outcome.text).toContain("finished");
		expect(contexts).toHaveLength(2);
		expect(carried(contexts[0])).not.toContain("take the other path");
		expect(carried(contexts[1])).toContain("take the other path");
		expect(contexts.map(carried).join("")).not.toContain("stray steer");
	}, 120_000);

	it("executor.steer also resolves an explicit identity.runId and the internal sequenced slot key", async () => {
		const child = await keep(pooledChild("implementer", { identity: { runId: "explicit-run-42" } }));
		const contexts: TranscriptContext[] = [];
		const target = inside(child.prepared, "steered-runid.txt");
		child.faux.setResponses(
			turns((context: TranscriptContext) => {
				contexts.push(context);
				if (context.messages.some((message) => message.role === "toolResult"))
					return fauxAssistantMessage("Done: finished");
				return fauxAssistantMessage([fauxToolCall("file", writeInput(target, "x\n"))], {
					stopReason: "toolUse",
				});
			}),
		);
		let sent = false;
		child.run.onProgress = () => {
			if (sent) return;
			sent = true;
			expect(child.pool.steer("explicit-run-42", "by explicit runId")).toBe(true);
			expect(child.pool.steer(runIdOf(child), "by sequenced key")).toBe(true);
		};
		const outcome = await child.execute();
		expect(outcome.error).toBeUndefined();
		expect(contexts).toHaveLength(2);
		expect(carried(contexts[1])).toContain("by explicit runId");
		expect(carried(contexts[1])).toContain("by sequenced key");
	}, 120_000);

	it("executor.followUp starts another turn after the run would have settled", async () => {
		const child = await keep(pooledChild("implementer"));
		const contexts: TranscriptContext[] = [];
		child.faux.setResponses([
			(context) => (contexts.push(context), fauxAssistantMessage("Done: first answer")),
			(context) => (contexts.push(context), fauxAssistantMessage("Done: second answer")),
		]);
		let sent = false;
		child.run.onProgress = () => {
			if (sent) return;
			sent = true;
			expect(child.pool.followUp(child.run.identity.id, "one more question")).toBe(true);
		};
		const outcome = await child.execute();
		expect(outcome.error).toBeUndefined();
		expect(contexts).toHaveLength(2);
		expect(carried(contexts[0])).not.toContain("one more question");
		expect(carried(contexts[1])).toContain("one more question");
	}, 120_000);

	it("refuses steer and follow-up once the pool is closing", async () => {
		const child = await keep(pooledChild("implementer"));
		child.faux.setResponses(turns(() => fauxAssistantMessage("Done: finished")));
		const accepted: boolean[] = [];
		let closing: Promise<void> | undefined;
		child.run.onProgress = () => {
			if (closing) return;
			closing = child.pool.close();
			accepted.push(child.pool.steer(runIdOf(child), "too late"), child.pool.followUp(runIdOf(child), "too late"));
		};
		await child.execute();
		await closing;
		expect(accepted).toEqual([false, false]);
	}, 120_000);

	it("steers a pooled run once when it reaches its soft request limit, and the hard limit still ends it", async () => {
		const soft = 3;
		const hard = hardLimit(soft);
		const child = await keep(pooledChild("implementer", { identity: { maxRequests: soft } }));
		const contexts: TranscriptContext[] = [];
		// The child is a background child of a parent that is in the team, so it may ask that parent for more.
		const steer = JSON.stringify(steerMessage(soft, soft, hard, { ask: true })).slice(1, -1);
		// Every reply asks for another tool call (each to a file of its own), so only the limits end the run.
		const endless = (context: TranscriptContext) => {
			contexts.push(context);
			const name = inside(child.prepared, `loop-${contexts.length}.txt`);
			return fauxAssistantMessage([fauxToolCall("file", writeInput(name, "x\n"))], { stopReason: "toolUse" });
		};
		child.faux.setResponses(Array.from({ length: hard + 2 }, () => endless));
		const outcome = await child.execute();
		// The request budget (TypeScript's) ends it: the hard limit, one request that was already under way when the final one
		// was decided, and the final requests without tools (this scripted provider ignores the choice and keeps asking).
		expect(outcome.budget).toBeDefined();
		expect(contexts.length).toBeGreaterThanOrEqual(hard);
		expect(contexts.length).toBeLessThanOrEqual(hard + 3);
		const firstWithSteer = contexts.findIndex((context) => carried(context).includes(steer));
		// The steer is sent when the soft-limit reply ends, so no request before the third can carry it.
		expect(firstWithSteer).toBeGreaterThanOrEqual(soft);
		// It is sent once.
		expect(carried(contexts[hard - 1]).split(steer).length).toBe(2);
		expect(carried(contexts.at(-1)!).split(steer).length).toBe(2);
	}, 120_000);

	it("warns instead of swallowing when a running child's steer or follow-up delivery rejects", async () => {
		const child = await keep(pooledChild("implementer"));
		child.faux.setResponses(turns(() => fauxAssistantMessage("Done: finished")));
		const warn = vi.spyOn(process, "emitWarning").mockImplementation(() => {});
		delivery.failing = true;
		try {
			let sent = false;
			child.run.onProgress = () => {
				if (sent) return;
				sent = true;
				expect(child.pool.steer(runIdOf(child), "lost steer")).toBe(true);
				expect(child.pool.followUp(runIdOf(child), "lost follow-up")).toBe(true);
			};
			await child.execute();
			await vi.waitFor(() => expect(warn).toHaveBeenCalledTimes(2));
			const said = warn.mock.calls.map(([warning]) => String(warning));
			expect(said.some((text) => text.includes("steer") && text.includes("steer refused"))).toBe(true);
			expect(said.some((text) => text.includes("follow-up") && text.includes("followUp refused"))).toBe(true);
		} finally {
			delivery.failing = false;
			warn.mockRestore();
		}
	}, 120_000);
});
