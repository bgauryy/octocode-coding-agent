import { describe, expect, it, vi } from "vitest";
import { Type } from "typebox";
import type { ToolDefinition } from "../../src/core/features/index.ts";
import { runBatch } from "../../src/octocode/native/tools/agent/batch.ts";
import { newChildState, reduceEvent } from "../../src/octocode/subagents/events.ts";
import { runDetails, tracker } from "../../src/octocode/subagents/tracking.ts";
import { fakeCtx } from "./fake-host.ts";

function worker() {
	const state = newChildState();
	const identity = { id: "agent-A", role: "reviewer", goal: "verify" };
	const details = runDetails({ identity, route: {} } as Parameters<typeof runDetails>[0]);
	const updates: string[] = [];
	const send = tracker(
		identity,
		details,
		() => undefined,
	)((u) => updates.push(u.content[0]?.type === "text" ? u.content[0].text : ""));
	return {
		details,
		updates,
		apply(event: Record<string, unknown>) {
			for (const e of reduceEvent(state, event, { idleMs: 1000, busyMs: 5000 }, 1000))
				if (e.kind === "progress") send(e.update);
		},
	};
}
describe("Child progress", () => {
	it("shows rate waits only on their worker and clears them at dispatch without adding tool calls", () => {
		const a = worker(),
			b = worker();
		a.apply({ type: "model_wait", idleMs: 0, cooldown: { until: 3900, provider: "gateway" } });
		expect(a.updates.at(-1)).toMatch(/rate limit.*3s/);
		expect(b.updates).toEqual([]);
		a.apply({ type: "model_wait", idleMs: 0 });
		expect(a.updates.at(-1)).toBe("working");
		expect(a.details.toolCalls).toBe(0);
		expect(a.details.activity).toEqual([]);
	});
	it("distinguishes silence and backoff and clears on stream recovery", () => {
		const a = worker();
		a.apply({ type: "model_wait", idleMs: 21000 });
		expect(a.updates.at(-1)).toMatch(/21s/);
		a.apply({
			type: "model_wait",
			idleMs: 0,
			cooldown: { until: 5000, attempt: 2, maxAttempts: 4, reason: "private", provider: "gateway" },
		});
		expect(a.updates.at(-1)).toMatch(/Retry 2 of 4.*4s/);
		expect(a.updates.join(" ")).not.toContain("private");
		a.apply({ type: "message_update", assistantMessageEvent: { type: "text_delta", delta: "new" } });
		expect(a.updates.at(-1)).toBe("working");
	});
	it("keeps batch rows ordered, coalesces a burst and retires stale progress without dropping a sibling", async () => {
		const first = Promise.withResolvers<void>(),
			second = Promise.withResolvers<void>();
		const updates: string[] = [];
		const late: Array<() => void> = [];
		const tool: ToolDefinition = {
			name: "agent",
			label: "Agent",
			description: "test",
			parameters: Type.Object({ task: Type.String() }),
			async execute(id, _input, _signal, update) {
				const emit = (text: string) => update?.({ content: [{ type: "text", text }], details: {} });
				if (id === "b#1") await Promise.resolve();
				emit("early");
				emit("running " + id);
				late.push(() => emit("late"));
				await (id === "b#1" ? first : second).promise;
				return { content: [{ type: "text", text: "private report" }], details: { status: "done" } };
			},
		};
		const work = runBatch(tool, "b", { tasks: [{ task: "one" }, { task: "two" }] }, undefined, {
			signal: undefined,
			ctx: fakeCtx({ cwd: process.cwd() }) as never,
			onUpdate: (u) => updates.push(u.content[0]?.type === "text" ? u.content[0].text : ""),
		});
		await vi.waitFor(() => expect(updates.at(-1)).toBe("#1 running b#1\n#2 running b#2"));
		expect(updates.length).toBeLessThanOrEqual(2);
		first.resolve();
		await vi.waitFor(() => expect(updates.at(-1)).toBe("#1 ok\n#2 running b#2"));
		late[1]();
		second.resolve();
		await work;
		const before = updates.length;
		late[0]();
		await Promise.resolve();
		expect(updates.length).toBe(before);
		expect(updates.join(" ")).not.toMatch(/late|private report/);
	});
});
