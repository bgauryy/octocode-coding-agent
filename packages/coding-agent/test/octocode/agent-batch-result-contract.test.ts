import { TurnRun } from "../../src/octocode/ui/turn-run.ts";
import { expect, it } from "vitest";
import { Type } from "typebox";
import type { ToolDefinition } from "../../src/core/features/index.ts";
import { agentSurface } from "../../src/octocode/native/tools/agent/tool.ts";
import { batchCallText } from "../../src/octocode/native/tools/agent/batch.ts";
import { sessionChildren } from "../../src/octocode/child-sessions/session-children.ts";
import { spendOf } from "../../src/octocode/shared/util.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";

function usage(cost = 3) {
	return {
		input: 100,
		output: 50,
		cacheRead: 25,
		cacheWrite: 10,
		reasoning: 5,
		totalTokens: 185,
		cost: { input: 1, output: cost - 1, cacheRead: 0, cacheWrite: 0, total: cost },
	};
}

const taskParameters = Type.Object({
	goal: Type.Optional(Type.String()),
	item: Type.Optional(Type.String()),
	task: Type.String(),
	background: Type.Optional(Type.Boolean()),
});

function unified(execute: ToolDefinition<typeof taskParameters>["execute"]) {
	const host = fakeHost();
	const modes = agentSurface(host.api);
	modes.register({
		name: "agent",
		label: "Task",
		description: "Task",
		parameters: taskParameters,
		execute,
	});
	const tool = host.tools.get("agent")!;
	const run = (args: Record<string, unknown>) =>
		tool.execute(
			"batch",
			{ reason: "contract regression", ...args },
			undefined,
			undefined,
			fakeCtx({ cwd: process.cwd() }),
		);
	return { tool, run };
}

function result(id: string, goal: unknown, extra: Partial<Awaited<ReturnType<ToolDefinition["execute"]>>> = {}) {
	return {
		content: [{ type: "text" as const, text: "Child report" }],
		details: { id, goal, profile: "fixture", status: "done", outcome: "done" },
		...extra,
	};
}

it("preserves foreground batch spend and unpriced indication", async () => {
	const { run } = unified(async (id, args) =>
		result(id, args.goal, {
			usage: usage(args.task === "first" ? 3 : 7),
			details: {
				id,
				goal: args.goal,
				profile: "fixture",
				status: "done",
				outcome: "done",
				unpriced: args.task === "second",
			},
		}),
	);
	const actual = await run({
		tasks: [
			{ goal: "one", task: "first" },
			{ goal: "two", task: "second" },
		],
	});
	expect(actual.usage).toMatchObject({ input: 200, reasoning: 10, cost: { total: 10 } });
	expect(actual.details.unpriced).toBe(true);
	expect(spendOf({ role: "toolResult", ...actual })?.usage).toMatchObject({ cost: { total: 10 } });
});

it("preserves an explicit schema failure and still discovers the dispatched child", async () => {
	const { run } = unified(async (id, args) =>
		result(id, args.goal, {
			isError: true,
			usage: usage(),
			details: {
				id,
				goal: args.goal,
				profile: "fixture",
				status: "done",
				outcome: "done",
				structured: { status: "invalid" },
			},
		}),
	);
	const args = { tasks: [{ goal: "one", task: "invalid final schema" }] };
	const actual = await run(args);
	expect(actual.isError).toBe(true);
	expect(actual.details.batch[0]).toMatchObject({ ok: true, isError: true });
	expect(actual.content[0].text).not.toMatch(/#1 ok:/);
	const children = sessionChildren([
		{
			type: "message",
			message: {
				role: "assistant",
				content: [{ type: "toolCall", id: "batch", name: "agent", arguments: { ...args } }],
			},
		},
		{ type: "message", message: { role: "toolResult", toolName: "agent", toolCallId: "batch", ...actual } },
	]);
	expect(children.map((child) => child.id)).toEqual(["batch#1"]);
});

it("keeps spend, and flags no error, when one entry is refused and another runs fine", async () => {
	const { run } = unified(async (id, args) => {
		if (args.task === "refused") throw new Error("Refused before launch");
		return result(id, args.goal, { usage: usage() });
	});
	const actual = await run({
		tasks: [
			{ goal: "no", task: "refused" },
			{ goal: "yes", task: "runs" },
		],
	});
	expect(actual.isError).toBeUndefined();
	expect(actual.details.batch.map((row: { ok: boolean }) => row.ok)).toEqual([false, true]);
	expect(actual.usage.cost.total).toBe(3);
});

it("does not copy a top-level item into every entry, nor a top-level goal over an entry's item", async () => {
	const seen: Record<string, unknown>[] = [];
	const { run } = unified(async (id, args) => {
		seen.push(args);
		return result(id, args.goal);
	});
	await run({
		item: "B1",
		goal: "Shared",
		tasks: [{ task: "a" }, { task: "b", item: "B2" }, { task: "c", goal: "Own" }],
	});
	const byTask = Object.fromEntries(seen.map((args) => [args.task as string, args]));
	expect(byTask.a).not.toHaveProperty("item");
	expect(byTask.a?.goal).toBe("Shared");
	expect(byTask.b?.item).toBe("B2");
	expect(byTask.b).not.toHaveProperty("goal");
	expect(byTask.c).toMatchObject({ goal: "Own" });
	expect(byTask.c).not.toHaveProperty("item");
});

it("adds no spend for background starts before their eventual reports", async () => {
	const { run } = unified(async (id, args) =>
		result(id, args.goal, {
			details: { id, goal: args.goal, profile: "fixture", status: "background" },
		}),
	);
	const actual = await run({
		background: true,
		tasks: [
			{ goal: "one", task: "runs" },
			{ goal: "two", task: "runs" },
		],
	});
	expect(actual.usage).toBeUndefined();
	expect(spendOf({ role: "toolResult", ...actual })).toBeUndefined();
	expect(spendOf({ role: "custom", details: { usage: usage() } })?.usage).toEqual(usage());
});

it("resolves inherited goals consistently in application and terminal displays", () => {
	const { tool } = unified(async () => result("unused", "unused"));
	const args = {
		goal: "Shared objective",
		tasks: [{ task: "first" }, { goal: "Own objective", task: "second" }],
	};
	expect(tool.display({ args, status: "running" }).subjects).toEqual(["1. Shared objective", "2. Own objective"]);
	expect(batchCallText(args)).toContain("1. Shared objective");
});

it("counts dispatched identities once without usage and keeps background launches distinct from completion", async () => {
	const { run } = unified(async (id, args) => {
		if (args.task === "refused") throw new Error("no slot");
		return result(id, args.goal, { details: { id, status: args.task } });
	});
	const actual = await run({
		tasks: ["background", "waiting", "refused", "running"].map((task) => ({ task, goal: task })),
	});
	const text = actual.content[0].text;
	expect(text).toContain("#1 background:");
	expect(text).toContain("#2 waiting:");
	expect(text).toContain("#3 error:");
	expect(text).toContain("#4 running:");
	const totals = new TurnRun();
	totals.message({ role: "toolResult", toolName: "agent", ...actual });
	expect(totals.totals().agents).toBe(3);
	totals.message({ role: "custom", customType: "octocode-agent-result", details: { id: "batch#1", usage: usage() } });
	expect(totals.totals()).toMatchObject({ agents: 3, cost: 3 });
});

it("does not mark the whole batch as an error when some tasks start and one returns isError", async () => {
	const { run } = unified(async (id, args) => {
		if (args.task === "reserved") {
			return { ...result(id, "paths reserved", { details: { id, status: "failed" } }), isError: true };
		}
		return result(id, args.goal, { details: { id, status: "background" } });
	});
	const partial = await run({
		tasks: [
			{ task: "ok", goal: "ok" },
			{ task: "reserved", goal: "reserved" },
		],
	});
	expect(partial.isError).toBeUndefined();
	expect(partial.content[0].text).toContain("#1 background:");
	expect(partial.content[0].text).toContain("#2 failed:");

	const allFailed = await run({ tasks: [{ task: "reserved", goal: "reserved" }] });
	expect(allFailed.isError).toBe(true);
});

it("counts wave members once and only charges the digest total", () => {
	const totals = new TurnRun();
	totals.message({
		role: "custom",
		customType: "octocode-agent-result",
		details: {
			id: "digest",
			usage: usage(7),
			waveReports: [{ details: { id: "one", usage: usage(3) } }, { details: { id: "two", usage: usage(4) } }],
		},
	});
	totals.message({ role: "toolResult", toolName: "agent", details: { id: "one", profile: "worker" } });
	expect(totals.totals()).toMatchObject({ agents: 2, cost: 7 });
});
