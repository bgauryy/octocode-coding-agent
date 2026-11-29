import { runToolCall } from "@octocodeai/octocode-agent-core";
import { fauxAssistantMessage } from "@octocodeai/octocode-ai";
import { Type } from "typebox";
import { describe, expect, it } from "vitest";
import { wrapToolDefinition } from "../../src/core/tools/tool-definition-wrapper.ts";
import { agentSurface } from "../../src/octocode/native/tools/agent/tool.ts";
import { withNativePermissionOwners } from "../../src/octocode/permission/native-tools.ts";
import { evaluateSourcePolicy } from "../../src/octocode/permission/source-policy.ts";
import { parseSourcePolicy } from "../../src/octocode/permission/source-policy/rules.ts";
import { setItemTitles } from "../../src/octocode/render/item-titles.ts";
import { fakeCtx, fakeHost, rendered, theme } from "./fake-host.ts";

/** The real unified tool over a fake task mode that records when each spawn starts and ends. */
function unified() {
	const fake = fakeHost();
	const modes = agentSurface(withNativePermissionOwners(fake.api));
	const log: { id: string; input: Record<string, unknown>; start: number; end: number }[] = [];
	const tick = { now: 0 };
	const task = {
		name: "agent",
		label: "task",
		description: "task",
		parameters: Type.Object({
			goal: Type.Optional(Type.String()),
			item: Type.Optional(Type.String()),
			task: Type.String(),
			background: Type.Optional(Type.Boolean()),
			profile: Type.Optional(Type.String()),
			reason: Type.Optional(Type.String()),
		}),
		async execute(id: string, input: Record<string, unknown>) {
			if (input.task === "crashes") throw new Error("Subagent killed by SIGKILL: (stderr)");
			const entry = { id, input, start: tick.now++, end: -1 };
			log.push(entry);
			await new Promise((resolve) => setTimeout(resolve, input.background ? 0 : 20));
			entry.end = tick.now++;
			return {
				content: [{ type: "text" as const, text: input.background ? `Started kid-${id}` : `report for ${input.goal}` }],
				details: {
					id,
					...(input.task === "fails" ? { outcome: "failed" } : input.task === "ends" ? { outcome: "done" } : {}),
				},
			};
		},
	};
	modes.register(task as never);
	const tool = fake.tools.get("agent")!;
	const run = (params: Record<string, unknown>) =>
		tool.execute("call1", { reason: "batch", ...params }, undefined, undefined, fakeCtx({ cwd: process.cwd() }));
	const wrapped = wrapToolDefinition(tool, () => fakeCtx({ cwd: process.cwd() }) as never);
	const call = (args: Parameters<typeof runToolCall>[0]["arguments"]) =>
		runToolCall(
			{ type: "toolCall", id: "call1", name: "agent", arguments: args },
			{
				tools: [wrapped],
				context: { messages: [], tools: [wrapped] },
				assistantMessage: fauxAssistantMessage("Start the tasks"),
			},
		);
	return { tool, run, call, log };
}

const text = (result: { content: { text: string }[] }) => result.content.map((part) => part.text).join("\n");

describe("agent task batch", () => {
	it("admits tasks with individual briefs through the agent loop", async () => {
		const { call, log } = unified();
		const valid = await call({
			tasks: [
				{ goal: "one", task: "first" },
				{ goal: "two", task: "second" },
			],
		});
		expect(valid.isError, JSON.stringify(valid.result.content)).toBe(false);
		expect(log.map((entry) => entry.input.task)).toEqual(["first", "second"]);
		const missing = await call({ reason: "try", goal: "missing brief" });
		expect(missing.isError).toBe(true);
		expect(log).toHaveLength(2);
	});

	it("evaluates source permission rules against each task's resolved profile", () => {
		const source = { path: "/home/test/.claude/settings.json", anchor: "/home/test/.claude" };
		const policy = parseSourcePolicy({ permissions: { allow: ["Agent(scout)"], deny: ["Agent(coder)"] } }, source);
		const decision = (input: Record<string, unknown>) =>
			evaluateSourcePolicy(policy, { toolCallId: "call1", toolName: "agent", input, active: true }, "/work").decision;
		expect(decision({ profile: "scout", tasks: [{ task: "first" }, { task: "second" }] })).toBe("allow");
		expect(decision({ profile: "scout", tasks: [{ task: "first" }, { task: "second", profile: "reviewer" }] })).toBe(
			"none",
		);
		expect(decision({ profile: "scout", tasks: [{ task: "first" }, { task: "second", profile: "coder" }] })).toBe(
			"deny",
		);
	});

	it("starts background entries concurrently and lists both ids", async () => {
		const { run, log } = unified();
		const result = await run({
			background: true,
			tasks: [
				{ goal: "one", task: "a" },
				{ goal: "two", task: "b" },
			],
		});
		expect(log).toHaveLength(2);
		expect(log[1].start).toBeLessThan(log[0].end);
		expect(text(result)).toContain("Started kid-call1#1");
		expect(text(result)).toContain("Started kid-call1#2");
		expect(result.details.batch).toHaveLength(2);
	});

	it("names the goal of an entry whose child crashed", async () => {
		const { run } = unified();
		const result = await run({
			tasks: [
				{ goal: "child C1", task: "a" },
				{ goal: "child C2", task: "crashes" },
			],
		});
		const out = text(result);
		expect(out).toContain("#1 ok: child C1");
		expect(out).toContain("#2 error: child C2\nSubagent killed by SIGKILL");
		expect(out).not.toContain("(no goal)");
	});

	it("returns an invalid entry's error while the other starts", async () => {
		const { run, log } = unified();
		const result = await run({ tasks: [{ goal: "fine", task: "a" }, { goal: "no brief" }] });
		expect(log.map((entry) => entry.id)).toEqual(["call1#1"]);
		const out = text(result);
		expect(out).toContain("#1 ok: fine");
		expect(out).toContain("#2 error: no brief");
		expect(out).toContain("Invalid agent call");
		expect(result.details.batch.map((entry: { ok: boolean }) => entry.ok)).toEqual([true, false]);
	});

	it("labels a row by the child's outcome, so a child that ran and failed does not read ok", async () => {
		const { run } = unified();
		const result = await run({
			tasks: [
				{ goal: "broke", task: "fails" },
				{ goal: "finished", task: "ends" },
			],
		});
		const out = text(result);
		expect(out).toContain("#1 failed: broke");
		expect(out).toContain("#2 ok: finished");
		expect(result.details.batch.map((entry: { ok: boolean }) => entry.ok)).toEqual([true, true]);
	});

	it("waits for every foreground entry", async () => {
		const { run, log } = unified();
		const result = await run({
			tasks: [
				{ goal: "x", task: "a" },
				{ goal: "y", task: "b" },
			],
		});
		expect(log.every((entry) => entry.end >= 0)).toBe(true);
		expect(log[1].start).toBeLessThan(log[0].end);
		expect(text(result)).toContain("report for x");
		expect(text(result)).toContain("report for y");
	});

	it("applies top-level defaults and lets an entry win", async () => {
		const { run, log } = unified();
		await run({
			profile: "scout",
			task: "shared brief",
			background: true,
			tasks: [{ goal: "a" }, { goal: "b", profile: "coder", task: "own brief" }],
		});
		expect(log[0].input).toMatchObject({ profile: "scout", task: "shared brief", background: true, reason: "batch" });
		expect(log[1].input).toMatchObject({ profile: "coder", task: "own brief" });
	});

	it("refuses an unknown entry field", async () => {
		const { run, log } = unified();
		await expect(run({ tasks: [{ goal: "a", task: "b", bogus: 1 }] })).rejects.toThrow("does not take bogus");
		expect(log).toHaveLength(0);
	});

	it("renders the batch as a list of goals", () => {
		const { tool } = unified();
		const row = tool.renderCall({ task: "t", tasks: [{ goal: "one" }, { goal: "two" }] }, theme, {});
		expect(rendered(row)).toMatch(/×2\n\s+1\. one\n\s+2\. two/);
	});

	it("labels entries without a goal by their item's title, else a task excerpt", async () => {
		setItemTitles(new Map([["B7", "Fix the parser"]]));
		try {
			const { tool, run } = unified();
			const tasks = [{ item: "B7", task: "a" }, { item: "B9", task: "second brief\nmore" }, { task: "third" }, {}];
			const row = tool.renderCall({ tasks }, theme, {});
			expect(rendered(row)).toMatch(/×4\n\s+1\. Fix the parser\n\s+2\. second brief\n\s+3\. third\n\s+4\. \(no goal\)/);
			const result = await run({ tasks: tasks.slice(0, 2) });
			const out = (result.content[0] as { text: string }).text;
			expect(out).toContain("#1 ok: Fix the parser");
			expect(out).toContain("#2 ok: second brief");
			expect(out).not.toContain("(no goal)");
		} finally {
			setItemTitles(new Map());
		}
	});
});
