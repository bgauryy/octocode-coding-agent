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

/** Lets a child use the tool `name` its feature registers. */
const allowTool = (child: PooledChild, name: string): void => {
	child.run.args = child.run.args.map((arg, at, all) => (all[at - 1] === "--tools" ? `${arg},+${name}` : arg));
};

describe.runIf(hostRuns)("a pooled child is supervised as a process child is", () => {
	it("stops a child whose model stream goes silent past the idle limit, and says so", async () => {
		const child = await pooledChild("implementer");
		open.push(child);
		child.run.limits = { idleMs: 1_000, busyMs: 60_000 };
		child.faux.setResponses([
			async (_context, options) => {
				// A stream that never speaks: only the stop ends it.
				await new Promise<void>((resolve) =>
					options?.signal?.addEventListener("abort", () => resolve(), { once: true }),
				);
				return fauxAssistantMessage("late");
			},
		]);
		await expect(child.execute()).rejects.toThrow(/no output for/);
		expect(child.pool.runtime()).toMatchObject({ running: 0, active: 0 });
	}, 120_000);

	// A timer scheduled for 10 ms can run after the default 50 ms grace on a busy host.
	// Release cleanup explicitly, either after the tool sees the abort or after the run has settled.
	it.each([
		{ label: "keeps a tool result when cleanup finishes within its declared grace", grace: 1000 },
		{ label: "warns about possible side effects when cleanup exceeds the default grace", grace: undefined },
	])(
		"$label and settles as cancelled",
		async ({ grace }) => {
			const running = Promise.withResolvers<void>();
			const aborted = Promise.withResolvers<void>();
			const cleanup = Promise.withResolvers<void>();
			const feature: FeatureRegister = (api) => {
				api.tools.register({
					name: "stoppable",
					label: "Stoppable",
					description: "Cleans up when it is stopped",
					...(grace === undefined ? {} : { abortGraceMs: grace }),
					parameters: Type.Object({}),
					execute: async (_id, _params, signal) => {
						signal?.addEventListener("abort", () => aborted.resolve(), { once: true });
						running.resolve();
						await cleanup.promise;
						return { content: [{ type: "text", text: "cleaned up after the stop" }], details: {} };
					},
				});
			};
			const child = await pooledChild("implementer", { features: [feature] });
			open.push(child);
			allowTool(child, "stoppable");
			const stop = new AbortController();
			child.run.signal = stop.signal;
			child.faux.setResponses([fauxAssistantMessage([fauxToolCall("stoppable", {})], { stopReason: "toolUse" })]);
			const outcome = child.execute();
			const rejected = expect(outcome).rejects.toThrow(/cancelled/);
			await running.promise;
			stop.abort();
			try {
				await aborted.promise;
				if (grace !== undefined) cleanup.resolve();
				await rejected;
			} finally {
				cleanup.resolve();
			}
			expect(child.pool.runtime()).toMatchObject({ running: 0, active: 0 });
			const results = sessionLines(child.sessionFile()!).flatMap((line) =>
				line.type === "message" && line.message.role === "toolResult" ? [JSON.stringify(line.message.content)] : [],
			);
			expect(results).toHaveLength(1);
			if (grace === undefined) {
				expect(results[0]).toContain("check the current state before retrying");
				expect(results[0]).not.toContain("cleaned up after the stop");
			} else {
				expect(results[0]).toContain("cleaned up after the stop");
			}
		},
		120_000,
	);
});
