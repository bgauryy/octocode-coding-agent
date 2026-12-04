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

	it("keeps the result of a tool that stops when the run is cancelled, and settles as cancelled", async () => {
		let toolRunning!: () => void;
		const running = new Promise<void>((resolve) => (toolRunning = resolve));
		const feature: FeatureRegister = (api) => {
			api.tools.register({
				name: "stoppable",
				label: "Stoppable",
				description: "Cleans up when it is stopped",
				parameters: Type.Object({}),
				execute: async (_id, _params, signal) => {
					toolRunning();
					await new Promise<void>((resolve) => signal?.addEventListener("abort", () => resolve(), { once: true }));
					await new Promise((resolve) => setTimeout(resolve, 10));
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
		await running;
		stop.abort();
		await rejected;
		expect(child.pool.runtime()).toMatchObject({ running: 0, active: 0 });
		const results = sessionLines(child.sessionFile()!).flatMap((line) =>
			line.type === "message" && line.message.role === "toolResult" ? [JSON.stringify(line.message.content)] : [],
		);
		expect(results.join("\n")).toContain("cleaned up after the stop");
	}, 120_000);
});
