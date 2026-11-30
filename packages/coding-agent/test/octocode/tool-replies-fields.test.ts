import fs from "node:fs";
import path from "node:path";
import { validateToolArguments } from "@octocodeai/octocode-ai";
import { describe, expect, it, vi } from "vitest";
import { openDatabase } from "../../../db/src/api.ts";
import { registeredWorkspace } from "../../src/storage/workspace-database.ts";
import { agentSurface } from "../../src/octocode/native/tools/agent/tool.ts";
import { agentToolSpec } from "../../src/octocode/native/tools/agent/spec.ts";
import { timerTool } from "../../src/octocode/native/tools/notify/tool.ts";
import { registerRender } from "../../src/octocode/native/tools/render/tool.ts";
import { RequestBudget, RunningBudgets } from "../../src/octocode/subagents/budget.ts";
import { registerSendMessageTool } from "../../src/octocode/team/tools/messages.ts";
import type { ConditionDeps } from "../../src/octocode/timer/conditions/types.ts";
import { fakeCtx, fakeHost } from "./fake-host.ts";
import { tmp } from "./helpers.ts";

/**
 * What a tool's reply tells the model to send next must be something the tool accepts: an error names only fields of the
 * tool's served schema, and the call it advises validates against it. A reply also says what it did not do.
 */

const declaredFields = (tool: { parameters: unknown }) =>
	new Set(Object.keys((tool.parameters as { properties: object }).properties));

/** The words of `text` that are field names, of the served schema or of `others` (internal or retired names). */
const namedFields = (text: string, served: Set<string>, others: readonly string[]) => {
	const known = new Set([...served, ...others]);
	return [...new Set(text.match(/[A-Za-z]+/g))].filter((word) => known.has(word));
};

/** The call an error advises: each inline `field: value` or `field` it names, a bare field with a placeholder value. */
const advisedCall = (text: string, served: Set<string>): Record<string, unknown> =>
	Object.fromEntries(
		[...text.matchAll(/`([A-Za-z]+)(?::\s*([^`]+))?`/g)]
			.filter(([, field]) => served.has(field))
			.map(([, field, value]) => [field, value?.trim() ?? "placeholder"]),
	);

const errorOf = async (run: () => Promise<unknown>): Promise<string> => {
	try {
		await run();
	} catch (error) {
		return (error as Error).message;
	}
	throw new Error("expected the call to be refused");
};

describe("notify errors name only the fields notify serves", () => {
	function setup() {
		const root = tmp();
		const agent = openDatabase({
			file: path.join(root, "workspaces.db"),
			mirrorFile: path.join(root, "transcripts.db"),
			archiveDir: path.join(root, "archive"),
			privateParent: false,
		});
		const workspace = registeredWorkspace(root, agent).id;
		const tool = timerTool({
			db: () => agent,
			workspaceId: () => workspace,
			agent: () => "me",
			now: () => Date.UTC(2026, 10, 6, 12),
			deps: { agentEnd: () => undefined } as unknown as ConditionDeps,
			children: () => [],
			implicit: () => "",
			checkRefusal: async () => undefined,
			cronRefusal: async () => undefined,
			cronCap: () => 2,
			sessionUsd: () => 0,
			changed: () => undefined,
		});
		const ctx = { cwd: root, sessionManager: { getSessionId: () => "s1" } } as never;
		const run = (args: object) => tool.execute("c", { note: "n", ...args } as never, undefined, undefined, ctx);
		const close = () => {
			agent.close();
			fs.rmSync(root, { recursive: true, force: true });
		};
		return { tool, run, close };
	}
	// The stored timer's field for a condition: the tool maps `on`'s event to it, and never serves it.
	const internal = ["until"];

	it.each([
		["a condition checked too often", { op: "on", event: "check.result", filter: { command: "test -f a" }, every: 1 }],
		["a repeat too often", { op: "set", every: 10 }],
		["a set with no time", { op: "set" }],
		["a one-shot with a bound", { op: "set", after: 60, maxRuns: 2 }],
	])("refuses %s naming only served fields", async (_name, args) => {
		const t = setup();
		try {
			const served = declaredFields(t.tool);
			const error = await errorOf(() => t.run(args));
			expect(namedFields(error, served, internal).filter((field) => !served.has(field))).toEqual([]);
		} finally {
			t.close();
		}
	});

	it("accepts the retry its interval error asks for", async () => {
		const t = setup();
		try {
			const args = { op: "on", event: "check.result", filter: { command: "test -f a" } };
			const error = await errorOf(() => t.run({ ...args, every: 1 }));
			const minimum = Number(/\d+/.exec(error)?.[0]);
			await expect(t.run({ ...args, every: minimum })).resolves.toBeDefined();
		} finally {
			t.close();
		}
	});
});

describe("grant refusals advise an agent call the agent tool accepts", () => {
	const fake = fakeHost();
	agentSurface(fake.api).register({
		...agentToolSpec(),
		execute: async () => ({ content: [], details: {} }),
	} as never);
	const agent = fake.tools.get("agent");
	const served = declaredFields(agent);
	// Fields of earlier `agent` call shapes, which the tool refuses.
	const retired = ["type", "context", "workingCopy", "mcp", "headless"];

	const refusals = () => {
		const budgets = new RunningBudgets();
		const notRunning = budgets.grant("a-1", 2) as string;
		const budget = new RequestBudget(1, vi.fn(), vi.fn());
		budgets.add("b-1", budget);
		budget.onReply(2, true);
		return [notRunning, budgets.grant("b-1", 2) as string];
	};

	it("names only fields the agent tool serves", () => {
		for (const refusal of refusals())
			expect(namedFields(refusal, served, retired).filter((field) => !served.has(field))).toEqual([]);
	});

	it("advises a call that validates against the agent tool's schema", () => {
		for (const refusal of refusals()) {
			const call = advisedCall(refusal, served);
			expect(call.resume).toBeDefined();
			expect(() =>
				validateToolArguments(agent, { type: "toolCall", id: "c", name: "agent", arguments: { reason: "r", ...call } }),
			).not.toThrow();
		}
	});
});

describe("render says what a table it drew left out", () => {
	const host = fakeHost();
	registerRender(host.api, { isSubagent: false });
	const render = host.tools.get("render");
	const ctx = fakeCtx({ cwd: ".", hasUI: true });
	const draw = (rows: string[][]) =>
		render.execute("1", { type: "table", title: "Totals", rows }, undefined, undefined, ctx) as Promise<{
			details?: unknown;
		}>;

	it("reports the shown and total rows, columns and clipped cells", async () => {
		const header = Array.from({ length: 10 }, (_, column) => `h${column}`);
		const body = Array.from({ length: 60 }, (_, row) =>
			Array.from({ length: 10 }, (_, column) => (row === 0 && column === 0 ? "x".repeat(50) : `${row}.${column}`)),
		);
		const result = await draw([header, ...body]);
		expect(result.details).toMatchObject({
			rows: { shown: 50, total: 60 },
			columns: { shown: 8, total: 10 },
			clippedCells: 1,
		});
	});

	it("reports a table it drew whole as whole", async () => {
		const result = await draw([
			["a", "b"],
			["1", "22"],
		]);
		expect(result.details).toMatchObject({
			rows: { shown: 1, total: 1 },
			columns: { shown: 2, total: 2 },
			clippedCells: 0,
		});
	});
});

describe("sendMessage declares item only where a hand-over exists", () => {
	const declared = (hand?: Parameters<typeof registerSendMessageTool>[4]) => {
		const fake = fakeHost();
		registerSendMessageTool(fake.api, {} as never, agentSurface(fake.api).register, undefined, hand);
		return declaredFields(fake.tools.get("sendMessage"));
	};

	it("leaves item out for a session that starts no children, and declares it for one that does", () => {
		expect(declared().has("item")).toBe(false);
		expect(declared(() => ({ notice: "", summary: "", undo: () => undefined })).has("item")).toBe(true);
	});
});
